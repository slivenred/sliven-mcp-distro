import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { serve } from '../../../test/support/http.mjs';
import { runFullAeoAudit } from '../../aeo-readiness-mcp/src/auditors.js';
import { createProviderServer } from '../src/providerServer.js';

const quotePath = '/v1/batch-quote';
const auditPath = '/v1/tools/aeo-audit';
const mediaPath = '/v1/tools/upscale-quote';
const headers = { 'content-type': 'application/json' };
const post = (request, path, input) => request(path, { method: 'POST', headers, body: JSON.stringify(input) });

function verifyMeter(value, provenance, units = 0) {
  assert.equal(value.mode, 'dry-run');
  assert.equal(value.provenance, provenance);
  assert.equal(new Date(value.collected_at).toISOString(), value.collected_at);
  assert.equal(value.empty_result_free, true);
  assert.equal(value.billable_units, units);
  assert.equal(value.charged_usd, units * 0.002);
}

test('RFC 9727 linkset names local API, OpenAPI 3.1 and provider terms without trusting Host', async t => {
  const { request, origin } = await serve(t, createProviderServer());
  const response = await request('/.well-known/api-catalog', { headers: { host: 'other.invalid' } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/linkset\+json/);
  const { linkset: [api] } = await response.json();
  assert.equal(api.anchor, origin + '/');
  assert.equal(api['service-desc'][0].href, origin + '/openapi.json');
  assert.equal(api['service-doc'][1].href, origin + '/pricing.md');
  const spec = await (await request(api['service-desc'][0].href)).json();
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.servers[0].url, origin);
  assert.equal(spec['x-aisa-provider'].network, 'https://aisa.one/');
  assert.equal(spec['x-aisa-pricing'].model, 'pay-per-valid-result');
  assert.deepEqual(spec['x-aisa-pricing'].tools.map(x => x.price_usd), [0.002, 0.05, 0.25]);
  for (const path of [quotePath, mediaPath, auditPath]) {
    const { post } = spec.paths[path];
    assert.equal(post['x-aisa-pricing'].empty_result_free, true);
    assert.equal(post['x-aisa-pricing'].failed_result_free, true);
    assert.equal(post.requestBody.content['application/json'].schema.additionalProperties, false);
    assert.ok(post.responses['200'].content['application/json'].schema.properties.provenance);
  }
});

test('discovered SHA-256 digests match the original skill files and served bytes', async t => {
  const { request, origin } = await serve(t, createProviderServer());
  const index = await request('/.well-known/agent-skills/index.json');
  assert.equal(index.status, 200);
  const { skills } = await index.json();
  assert.deepEqual(skills.map(s => s.name).sort(), ['aeo-readiness-mcp', 'downscale-mcp']);
  for (const skill of skills) {
    assert.ok(skill.description);
    assert.equal(skill.url, origin + '/.well-known/agent-skills/' + skill.name + '/SKILL.md');
    const bytes = await readFile(new URL(`../../${skill.name}/SKILL.md`, import.meta.url));
    assert.equal(skill.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(skill.digest, 'sha256:' + skill.sha256);
    const file = await request(skill.url);
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  }
  assert.equal((await request('/.well-known/agent-skills/unknown/SKILL.md')).status, 404);
});

test('pricing and agent instructions vary on Accept and honor media weights', async t => {
  const { request } = await serve(t, createProviderServer());
  for (const path of ['/pricing.md', '/llms.txt']) {
    const get = accept => request(path, { headers: { accept } });
    const md = await get('text/markdown');
    assert.equal(md.status, 200);
    assert.equal(md.headers.get('vary'), 'Accept');
    assert.match(md.headers.get('content-type'), /^text\/markdown/);
    const text = await md.text();
    assert.match(text, /\$0/);
    if (path === '/pricing.md') for (const price of ['$0.002', '$0.05', '$0.25']) assert.ok(text.includes(price));
    const plain = await get('text/markdown;q=0, text/plain');
    assert.equal(plain.headers.get('vary'), 'Accept');
    assert.match(plain.headers.get('content-type'), /^text\/plain/);
    assert.equal((await get('text/html')).status, 406);
  }
});

test('batch and media quotes aggregate integer credits with a per-unit margin ceiling and no debit', async t => {
  const { request } = await serve(t, createProviderServer());
  const items = [
    { tool: 'aeo-readiness-audit', quantity: 3 },
    { tool: 'downscale-8k-upscale', quantity: 2 },
    { tool: 'downscale-4k-video-upscale' }
  ];
  const res = await post(request, quotePath, { items });
  assert.equal(res.status, 200);
  const quote = await res.json();
  verifyMeter(quote, 'estimated');
  assert.equal(quote.total_usd, 0.356);
  assert.equal(quote.credits, 356);
  assert.deepEqual(quote.items.map(i => i.max_cogs_usd_per_unit), [0.0016, 0.04, 0.2]);
  assert.ok(quote.items.every(i => i.margin_tier && i.sla_seconds > 0 && i.cost_status === 'unverified'));
  const image = await (await post(request, mediaPath, items[1])).json();
  verifyMeter(image, 'estimated');
  assert.equal(image.total_usd, 0.1);
  assert.equal(image.credits, 100);
});

test('cost guard refuses an entire batch above the margin ceiling before any work', async t => {
  const costs = { 'aeo-readiness-audit': 0.002, 'downscale-8k-upscale': 0.04 };
  let ran = false;
  const { request } = await serve(t, createProviderServer({ costs, audit: () => { ran = true; } }));
  const image = { tool: 'downscale-8k-upscale' };
  const quote = await (await post(request, mediaPath, image)).json();
  assert.equal(quote.items[0].cost_status, 'within-ceiling');
  const batch = await post(request, quotePath, { items: [image, { tool: 'aeo-readiness-audit' }] });
  assert.equal(batch.status, 409);
  verifyMeter(await batch.json(), 'reported');
  const audit = await post(request, auditPath, { url: 'example.org' });
  assert.equal(audit.status, 409);
  verifyMeter(await audit.json(), 'reported');
  assert.equal(ran, false);
});

test('reject invalid quantities, extra fields and unsupported tools before quoting', async t => {
  const { request } = await serve(t, createProviderServer());
  const item = { tool: 'downscale-8k-upscale' };
  for (const items of [[], [{ tool: 'unknown' }], [item, { ...item, price_usd: 0 }], Array(51).fill(item),
    ...[0, -1, 1.5, '2', null, 101].map(quantity => [{ ...item, quantity }])]) {
    const res = await post(request, quotePath, { items });
    assert.equal(res.status, 400);
    verifyMeter(await res.json(), 'reported');
  }
  const wrongLane = await post(request, mediaPath, { tool: 'aeo-readiness-audit' });
  assert.equal(wrongLane.status, 400);
  assert.equal((await post(request, auditPath, { url: 'example.org', allowPrivateForTest: true })).status, 400);
});

test('AEO gateway uses the real auditor with offline fixtures, charges only a simulated valid result', async t => {
  const audit = url => runFullAeoAudit(url, {
    resolver: async () => ['93.184.216.34'],
    fetcher: async () => new Response('<html><body>Fixture</body></html>', { headers: { 'content-type': 'text/html' } })
  });
  const { request } = await serve(t, createProviderServer({ audit }));
  const res = await post(request, auditPath, { url: 'https://example.org/' });
  assert.equal(res.status, 200);
  const report = await res.json();
  verifyMeter(report, 'observed', 1);
  assert.ok(report.result.successfulFetches > 0);
  assert.ok(report.result.score >= 0 && report.result.score <= 100);
  const denied = await post(request, auditPath, { url: 'http://127.0.0.1' });
  assert.ok(denied.status >= 400);
  verifyMeter(await denied.json(), 'reported');
});

test('failed and empty audits are always free, while a valid zero score still counts', async t => {
  const usable = { score: 0, successfulFetches: 1, checks: { robots: { score: 0 } } };
  const replies = [undefined, {}, { ...usable, successfulFetches: 0 }, { ...usable, checks: {} },
    { ...usable, checks: {robots: {score: null}} }, usable];
  const audit = async () => {
    if (!replies.length) throw new Error('sensitive upstream detail');
    return replies.shift();
  };
  const { request } = await serve(t, createProviderServer({ audit }));
  for (const billable of [false, false, false, false, false, true, false]) {
    const res = await post(request, auditPath, { url: 'example.org' });
    assert.equal(res.status, billable ? 200 : 502);
    const value = await res.json();
    verifyMeter(value, billable ? 'observed' : 'reported', Number(billable));
    assert.doesNotMatch(JSON.stringify(value), /sensitive/);
  }
});

test('real runFullAeoAudit rejects comment-HTML, plain Page-not-found, and binary image errors as unbillable while billing valid zero-score robots', async t => {
  const resolver = async () => ['93.184.216.34'];
  const fixtures = [
    {
      label: 'comment-prefixed HTML error page on robots.txt only',
      billable: false,
      fetcher: async url => url.endsWith('/robots.txt')
        ? new Response('<!-- gateway error --><html><body>502</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
    {
      label: 'plain text Page not found on robots.txt only',
      billable: false,
      fetcher: async url => url.endsWith('/robots.txt')
        ? new Response('Page not found', { status: 200, headers: { 'content-type': 'text/plain' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
    {
      label: 'binary image returned as only 200 response',
      billable: false,
      fetcher: async url => url.endsWith('/robots.txt')
        ? new Response('PNGDATA', { status: 200, headers: { 'content-type': 'image/png' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
    {
      label: 'valid robots.txt blocking all crawlers (score 0, billable)',
      billable: true,
      fetcher: async url => url.endsWith('/robots.txt')
        ? new Response('User-agent: *\nDisallow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
    {
      label: 'HTTP 200 JSON error on /llms.txt only',
      billable: false,
      fetcher: async url => url.endsWith('/llms.txt')
        ? new Response('{"error":"unavailable"}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
    {
      label: 'HTTP 200 JSON error on /llms-full.txt only',
      billable: false,
      fetcher: async url => url.endsWith('/llms-full.txt')
        ? new Response('{"error":"unavailable"}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
    {
      label: 'HTTP 200 JSON error on HTML page only',
      billable: false,
      fetcher: async (url, init) => (new URL(url).pathname === '/' && !(init?.headers?.get?.('accept') || '').includes('text/markdown'))
        ? new Response('{"error":"unavailable"}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    },
  ];
  for (const fx of fixtures) {
    const audit = url => runFullAeoAudit(url, { resolver, fetcher: fx.fetcher });
    const { request } = await serve(t, createProviderServer({ audit }));
    const res = await post(request, auditPath, { url: 'https://example.org/' });
    assert.equal(res.status, fx.billable ? 200 : 502, fx.label);
    const body = await res.json();
    verifyMeter(body, fx.billable ? 'observed' : 'reported', Number(fx.billable));
    if (fx.billable) assert.equal(body.result.score, 0);
  }
});

test('bounded request bodies, invalid JSON, cross-origin calls and HTTP errors stay isolated', async t => {
  const { request } = await serve(t, createProviderServer());
  const send = (body, extra = {}) => request(quotePath, { method: 'POST', body, headers: { ...headers, ...extra } });
  assert.equal((await send('x'.repeat(16 * 1024 + 1))).status, 413);
  assert.equal((await send('{')).status, 400);
  assert.equal((await send('{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('{}', { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request(quotePath)).status, 405);
  assert.equal((await request('/openapi.json')).status, 200);
});

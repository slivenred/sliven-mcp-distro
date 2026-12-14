import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { serve } from '../../../test/support/http.mjs';
import { fetchPublic, isPublicIp, normalizeUrl } from '../src/ssrf.js';
import { handleRpc, createMcpServer } from '../src/mcpServer.js';
import { runFullAeoAudit } from '../src/auditors.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const resolver = async () => [{ address: '93.184.216.34', family: 4 }];
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 21, method, params });
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const blocked = { code: 'SSRF_BLOCKED' };

test('URL and IP guard rejects private, special, mapped, ambiguous and credential-bearing targets', () => {
  for (const input of [
    'file:///etc/hosts', 'ftp://example.org', 'javascript:alert(1)', 'user:pass@example.org',
    'https://@example.org', 'https://user:pass@example.org', 'https://example.org:80', 'http://example.org:443',
    'example.org:8000', '127.0.0.1', '127.2.3.4', '127.1', '0x7f000001', '2130706433', '0177.0.0.1',
    'localhost.', 'foo.localhost', '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.255',
    '192.168.0.1', '100.64.0.1', '169.254.169.254', '[::]', '[::1]', '[::ffff:7f00:1]', '[fc01::1]',
    '[fdff::1]', '[fe80::a]', '[febf::1]', '[64:ff9b::a00:1]', '224.0.0.1', '255.255.255.255',
  ]) assert.throws(() => normalizeUrl(input), blocked, input);
  assert.equal(normalizeUrl('example.org/hello#frag').href, 'https://example.org/hello');
  assert.equal(normalizeUrl('http://example.org:80').port, '');
  assert.ok(isPublicIp('2606:4700:4700::1111'));
  assert.ok(isPublicIp('172.32.0.1'));
  assert.throws(() => normalizeUrl('10.0.0.1', { allowPrivateForTest: true }), blocked);
});

test('all DNS answers, redirect targets and DNS rebinding are checked before each fetch', async () => {
  let sends = 0;
  const fetcher = async () => { sends++; return Response.redirect('http://169.254.169.254/'); };
  for (const addresses of [[], ['10.0.0.1'], ['1.1.1.1', 'fc00::1'], [{address: '::1'}]]) {
    await assert.rejects(fetchPublic('example.org', { fetcher, resolver: async () => addresses }), blocked);
  }
  assert.equal(sends, 0);
  await assert.rejects(runFullAeoAudit('example.org', { resolver, fetcher }), blocked);
  assert.ok(sends > 0);
  let lookups = 0;
  await assert.rejects(fetchPublic('example.org', {
    resolver: async () => ++lookups === 1 ? ['1.1.1.1'] : ['192.168.0.1'],
    fetcher: async () => new Response(null, { status: 302, headers: { location: '/again' } }),
  }), blocked);
  assert.equal(lookups, 2);
});

test('deadlines include DNS and stalled fetches, with redirect and streamed byte limits', async () => {
  const stalled = () => new Promise(() => {});
  await assert.rejects(fetchPublic('example.org', { resolver: stalled, timeoutMs: 20 }), /timed out/);
  await assert.rejects(fetchPublic('example.org', { resolver, fetcher: stalled, timeoutMs: 20 }), /timed out/);
  await assert.rejects(fetchPublic('example.org', {
    resolver, fetcher: async url => Response.redirect(url),
  }), /Too many redirects/);
  for (const response of [new Response('你好'), new Response('a', {headers: {'content-length':'9'}})]) {
    await assert.rejects(fetchPublic('example.org', { resolver, fetcher: async () => response, maxBytes: 5 }), /byte limit/);
  }
});

test('full audit uses the actual native HTTP client, five local requests and both negotiated variants', async t => {
  const visits = [];
  const local = await serve(t, http.createServer((req, res) => {
    visits.push([req.url, req.headers.accept]);
    if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /\nSitemap: https://example.org/map.xml');
    if (req.url === '/llms.txt') return res.end('# Intent\n## Facts\n## Key pages\n[Docs](/docs)\n## What X is NOT');
    if (req.url === '/llms-full.txt') return res.end('Expanded reference');
    res.setHeader('Vary', 'Accept');
    if (req.headers.accept === 'text/markdown') {
      res.setHeader('Content-Type', 'text/markdown');
      res.setHeader('X-Robots-Tag', 'noindex');
      res.setHeader('Link', '<https://example.org/article>; rel="canonical"');
      return res.end('# Hello');
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<link href="/article" rel="canonical"><link rel="alternate" hreflang="en" href="/en">' +
      '<script type="application/ld+json">{"@type":["Organization","TechArticle"]}</script>');
  }));
  // Bind-restricted machines still use native http.get and the real HTTP wire format.
  if (!local.bound) {
    const get = http.get;
    t.mock.method(http, 'get', (url, options, callback) => {
      assert.equal(url.origin, local.origin);
      return get(url, { ...options, agent: undefined, createConnection: local.connect }, callback);
    });
  }
  const target = local.origin + '/article';
  await assert.rejects(runFullAeoAudit(target), blocked);
  const report = await runFullAeoAudit(target, { allowPrivateForTest: true });
  assert.equal(visits.length, 5);
  assert.equal(report.successfulFetches, 5);
  assert.equal(report.score, 100);
  assert.equal(report.grade, 'A');
  assert.deepEqual(report.topFixes, []);
  assert.match(report.footer, /https:\/\/seo\.whoops\.com\.tw\//);
  assert.match(report.footer, /https:\/\/aidotseo\.com\//);
});

test('MCP request validation, offline audits, strict schemas and failure isolation', async () => {
  const invoke = async (...args) => (await handleRpc(call(...args))).result;
  const { tools } = (await handleRpc(rpc('tools/list'))).result;
  assert.equal(tools.length, 5);
  for (const tool of tools) {
    assert.ok(tool.title);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    for (const args of [{}, { url: 10 }, { url: 'example.org', allowPrivateForTest: true }, { url: 'http://127.0.0.1' }]) {
      assert.equal((await invoke(tool.name, args)).isError, true);
    }
  }
  const response = { status: 200, headers: {}, body: '# test' };
  for (const [name, args] of [
    ['audit_robots_ai_policy', { robotsTxt: 'User-agent: *\nDisallow: /' }],
    ['audit_llms_txt', { llmsTxt: '月'.repeat(6145) }],
    ['audit_markdown_negotiation', { mdResponse: response, htmlResponse: response }],
    ['audit_schema_and_hygiene', {
      html: '<script type="application/ld+json">{&quot;@type&quot;:1}</script><a href="//x.pages.dev">',
      finalUrl: 'https://example.org/',
    }],
  ]) {
    const result = await invoke(name, args);
    assert.equal(result.isError, false);
    const report = JSON.parse(result.content[0].text);
    assert.ok(report.issues.length);
    if (name === 'audit_schema_and_hygiene') {
      assert.equal(report.entityCorruption, true);
      assert.deepEqual(report.pagesDevLeaks, ['https://x.pages.dev']);
    }
    assert.equal((await invoke(name, { ...args, url: 'example.org' })).isError, true);
  }
  assert.equal((await invoke('audit_markdown_negotiation', { mdResponse: { ...response, extra: 1 }, htmlResponse: response })).isError, true);
  assert.equal((await invoke('bogus', {})).isError, true);
  assert.equal((await handleRpc(rpc('unknown'))).error.code, -32601);
  assert.equal((await handleRpc([])).error.code, -32600);
  assert.deepEqual((await handleRpc(rpc('ping'))).result, {});
});

test('Streamable HTTP handles discovery, notifications, RPC methods and failed calls in isolation', async t => {
  const { request } = await serve(t, createMcpServer({ resolver, fetcher: async () => new Response('User-agent: *\nAllow: /') }));
  const post = (msg, headers = {}) => request('/mcp', { method: 'POST', body: JSON.stringify(msg),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } });
  const send = async msg => (await post(msg)).json();
  assert.equal((await (await request('/live')).json()).status, 'ok');
  assert.equal((await (await request('/.well-known/mcp.json')).json()).tools.length, 5);
  assert.equal((await request('/mcp')).status, 405);
  assert.equal((await post(rpc('ping'), { origin: 'https://malicious.invalid' })).status, 403);
  assert.equal((await post(rpc('ping'), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(rpc('ping'), { 'mcp-protocol-version': 'bad' })).status, 400);
  const malformed = await request('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, -32700);
  assert.equal((await post(rpc('ping', { data: 'x'.repeat(3 * 1024 * 1024) }))).status, 413);
  const init = await send(rpc('initialize', { protocolVersion: '2025-06-18' }));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual((await send(rpc('resources/list'))).result, { resources: [] });
  assert.deepEqual((await send(rpc('prompts/list'))).result, { prompts: [] });
  const list = (await send(rpc('tools/list'))).result.tools;
  assert.equal(list.length, 5);
  assert.equal((await send(call('run_full_aeo_audit', { url: 'http://127.0.0.1' }))).result.isError, true);
  for (const { name } of list) {
    const resp = await send(call(name, {url: 'example.org'}));
    assert.equal(resp.result.isError, false);
    assert.ok(Number.isFinite(JSON.parse(resp.result.content[0].text).score));
  }
  assert.deepEqual((await send(rpc('ping'))).result, {});
});

test('CLI stdio is pure NDJSON, parse errors recover, and HTTP test exceptions stay unavailable in normal processes', () => {
  const input = ['oops', JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}),
    JSON.stringify(rpc('initialize')), JSON.stringify(rpc('ping'))].join('\n');
  const child = spawnSync(process.execPath, [cli, '--stdio'], { input, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const messages = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(messages.length, 3);
  assert.equal(messages[0].error.code, -32700);
  assert.ok(messages[1].result.serverInfo.name);
  assert.deepEqual(messages[2].result, {});
  for (const args of [['audit','http://127.0.0.1'], ['--http','--port','70000'], ['--allow-private']]) {
    assert.equal(spawnSync(process.execPath, [cli, ...args], {timeout: 5000}).status, 1);
  }
  const code = "import { normalizeUrl } from '" + new URL('../src/ssrf.js', import.meta.url) +
    "'; normalizeUrl('127.0.0.1',{allowPrivateForTest:true})";
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {env: {}, encoding: 'utf8'});
  assert.match(result.stderr, /SSRF_BLOCKED/);
});

test('offline audit_markdown_negotiation accepts optional final url for relative canonical links', async () => {
  const { handleRpc } = await import('../src/mcpServer.js');
  const res = await handleRpc({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: 'audit_markdown_negotiation',
      arguments: {
        mdResponse: {
          status: 200,
          url: 'https://example.org/docs',
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            vary: 'Accept',
            'x-robots-tag': 'noindex, follow',
            link: '</docs>; rel="canonical"',
          },
          body: '# Docs\nClean markdown body.',
        },
        htmlResponse: {
          status: 200,
          url: 'https://example.org/docs',
          headers: { 'content-type': 'text/html; charset=utf-8', vary: 'Accept' },
          body: '<!doctype html><html><body>Docs</body></html>',
        },
      },
    },
  });
  assert.equal(res.result.isError, false);
  const parsed = JSON.parse(res.result.content[0].text);
  assert.equal(parsed.score, 100);
  assert.equal(parsed.canonical, 'https://example.org/docs');
});

test('aeo-readiness stdio cancels queued audits before fetching cancelled host while completing later pings', async () => {
  const { PassThrough } = await import('node:stream');
  const { runStdio } = await import('../src/mcpServer.js');
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const requestedHosts = [];
  const fetcher = async (targetUrl) => {
    const host = new URL(targetUrl).hostname;
    requestedHosts.push(host);
    if (host === 'first.example') await gate;
    return new Response('User-agent: *\nAllow: /', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let stdout = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { stdout += chunk; });

  const done = runStdio(input, output, { resolver: async () => ['93.184.216.34'], fetcher });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_full_aeo_audit', arguments: { url: 'https://first.example/' } } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_full_aeo_audit', arguments: { url: 'https://cancelled.example/' } } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }) + '\n');
  input.end();

  await new Promise(resolve => setTimeout(resolve, 25));
  releaseFirst();
  await done;

  assert.equal(requestedHosts.filter(h => h === 'cancelled.example').length, 0);
  const replies = stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(replies.map(r => r.id), [1, 3]);
});

test('aeo-readiness stdio exits cleanly without unhandled EPIPE when output closes early', async () => {
  const { PassThrough } = await import('node:stream');
  const { runStdio } = await import('../src/mcpServer.js');
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const requestedHosts = [];
  const fetcher = async targetUrl => {
    const host = new URL(targetUrl).hostname;
    requestedHosts.push(host);
    if (host === 'first.example') await gate;
    return new Response('User-agent: *\nAllow: /', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runStdio(input, output, { resolver: async () => ['93.184.216.34'], fetcher });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_full_aeo_audit', arguments: { url: 'https://first.example/' } } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_full_aeo_audit', arguments: { url: 'https://second.example/' } } }) + '\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  output.destroy();
  releaseFirst();
  await done;
  assert.equal(requestedHosts.filter(h => h === 'second.example').length, 0);
});

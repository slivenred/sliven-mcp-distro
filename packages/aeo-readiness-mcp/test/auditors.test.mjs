import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditRobotsAiPolicy, auditLlmsTxt, auditMarkdownNegotiation,
  auditSchemaAndHygiene, runSingleAudit, runFullAeoAudit,
} from '../src/auditors.js';

const base = 'https://example.org/docs';
const robots = `User-agent: *
Disallow: /account
Sitemap: https://example.org/sitemap.xml`;
const guide = `# Example
## When to use
Consult this site when building a reader.
## Key facts
HTML and Markdown are supported.
## Key pages
- [Reference](/docs)
## What Example is NOT
It does not provide hosting.`;
const md = { status: 200, body: '# Reader', headers: {
  'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept-Encoding, ACCEPT',
  'X-Robots-Tag': 'noindex, follow',
  Link: `</image.png>; rel=preload, <${base}>; type="text/html"; rel="canonical"`,
} };
const html = { status: 200, headers: new Headers({ 'Content-Type': 'text/html', Vary: 'Accept' }),
  body: `<!doctype html>
  <!-- <a href="https://ignored.pages.dev/">preview</a> -->
  <link HREF='/docs' REL='canonical'>
  <link hreflang="en" rel="alternate" href="/en/docs">
  <script>const text = '<link rel="canonical" href="https://ignored.pages.dev/">';</script>
  <SCRIPT data-hint="x > y" TYPE="Application/ld+json; charset=utf-8">
   {"@graph":[{"@type":"Organization"},{"@type":["https://schema.org/TechArticle","FAQPage"]}]}
  </script>
  <script type=application/ld+json>[{"@type":"WebApplication"},{"@type":"SoftwareApplication"}]</script>
  <a href="//preview.pages.dev.example.org/">Production</a>` };

test('robots root policy merges matching groups and applies the wildcard only to unmatched agents', () => {
  const report = auditRobotsAiPolicy(`\uFEFFUser-agent: *
  Disallow: /*
  User-Agent: OAI-SearchBot
  User-agent: Bravebot # shared group
  Disallow: /
  User-agent: oai-searchbot
  Allow: /$
  User-agent: Claude-SearchBot
  Disallow:
  User-Agent: PerplexityBot
  Disallow: /private
  Sitemap: /invalid.xml
  sItemap: https://example.org/map.xml # trailing comment`);
  assert.equal(report.classification, 'search-blocked-critical');
  assert.equal(report.searchBots['OAI-SearchBot'], true);
  assert.equal(report.searchBots['Claude-SearchBot'], true);
  assert.equal(report.searchBots.PerplexityBot, true);
  assert.equal(report.searchBots.Bravebot, false);
  assert.equal(report.searchBots['Google-Extended'], false);
  assert.equal(report.trainingBots.ClaudeBot, false);
  assert.deepEqual(report.sitemaps, ['https://example.org/map.xml']);
  assert.match(report.fixSnippet, /User-agent: Bravebot/);
  assert.match(report.fixSnippet, /Sitemap: https:\/\/example.org\/map.xml/);
  assert.match(report.issues[0], /Bravebot/);
});

test('training policy is independent from search access', () => {
  const open = auditRobotsAiPolicy(robots);
  const restricted = auditRobotsAiPolicy(robots + `
  User-agent: GPTBot
  User-agent: ClaudeBot
  User-agent: CCBot
  User-agent: Meta-ExternalAgent
  User-agent: Bytespider
  Disallow: /$`);
  assert.equal(open.classification, 'all-open');
  assert.equal(restricted.classification, 'search-open-training-blocked');
  assert.equal(restricted.score, 100);
  assert.equal(open.score, restricted.score);
  assert.equal(Object.keys(open.searchBots).length, 8);
  assert.equal(Object.keys(open.trainingBots).length, 5);
  assert.equal(auditRobotsAiPolicy('').score, 0);
  assert.equal(auditRobotsAiPolicy('Page not found').score, 0);
  assert.equal(auditRobotsAiPolicy('User-agent: *\nDisallow: /').score, 0);

  // Exact root anchor `/$` must outrank prefix `/` regardless of directive order.
  const disallowFirst = auditRobotsAiPolicy('User-agent: *\nDisallow: /$\nAllow: /\nSitemap: https://example.org/sitemap.xml');
  const allowFirst = auditRobotsAiPolicy('User-agent: *\nAllow: /\nDisallow: /$\nSitemap: https://example.org/sitemap.xml');
  assert.equal(disallowFirst.searchBots['OAI-SearchBot'], false);
  assert.equal(allowFirst.searchBots['OAI-SearchBot'], false);
  assert.equal(disallowFirst.classification, 'search-blocked-critical');
  assert.equal(allowFirst.classification, 'search-blocked-critical');
});

test('llms.txt enforces a UTF-8 byte limit and rejects duplicate or HTML fallback documents', () => {
  const exact = guide + '\n' + '中'.repeat(5) + ' '.repeat(18432 - Buffer.byteLength(guide) - 16);
  const ok = auditLlmsTxt(exact, 'Long reference');
  assert.equal(ok.bytes, 18432);
  assert.equal(ok.score, 100);
  assert.equal(Object.keys(ok.sections).length, 4);
  const oversized = auditLlmsTxt(exact + '!', 'Long reference');
  assert.equal(oversized.bytes, 18433);
  assert.match(oversized.issues.join(' '), /18432/);
  assert.ok(oversized.score < ok.score);
  assert.equal(auditLlmsTxt(guide, guide.replaceAll('\n', '\r\n  ')).distinct, false);
  assert.equal(auditLlmsTxt('<!DOCTYPE html><title>Not found</title>', guide).score, 0);
  assert.equal(auditLlmsTxt(' ', guide).exists, false);
  assert.equal(auditLlmsTxt(guide.split('## What')[0], '').sections.negativeBoundary, false);
  assert.equal(auditLlmsTxt('何時使用\n核心事實\n關鍵頁面 [文件](/docs)\n不適用情境', '補充內容').score, 100);
});

test('markdown negotiation validates both representations, Vary tokens, Link and template leakage', () => {
  const report = auditMarkdownNegotiation(md, html);
  assert.equal(report.score, 100);
  assert.equal(report.canonical, base);
  const bad = auditMarkdownNegotiation({
    status: 200, body: '# title\n<NaV class="top">', headers: {
      Vary: 'Accept-Encoding', Link: `<${base}>; rel="alternate"`,
    },
  }, { ...html, status: 503, headers: {} });
  assert.equal(bad.score < 50, true);
  for (const key of ['canonical', 'robotsTag', 'cleanMarkdown', 'htmlVary', 'markdownVary', 'html200']) {
    assert.equal(bad.checks[key], false, key);
  }
  assert.equal(auditMarkdownNegotiation({ ...md, body: '<script>alert()</script>' }, html).checks.cleanMarkdown, false);
  assert.equal(auditMarkdownNegotiation(md, { ...html, body: '' }).checks.htmlBody, false);
});

test('schema parser handles array, @graph, mixed case and unquoted MIME without parsing comments or script source', () => {
  const report = auditSchemaAndHygiene(html.body, base, html.headers);
  assert.equal(report.score, 100);
  assert.equal(report.canonical, base);
  assert.deepEqual(report.types, ['FAQPage', 'Organization', 'SoftwareApplication', 'TechArticle', 'WebApplication']);
  assert.deepEqual(report.hreflang, ['en']);
  assert.deepEqual(report.pagesDevLeaks, []);
});

test('schema hygiene flags broken JSON-LD, entity corruption, preview canonical and outbound preview links', () => {
  const broken = `<script type='application/ld+json'>{&quot;@type&quot;:1}</script>
    <script type="application/ld+json">{}</script>
    <script type="application/ld+json">{oops</script>
    <link rel="canonical" href="//preview.pages.dev/">
    <a href="https://test.pages.dev/path?q=1">leak</a>`;
  const report = auditSchemaAndHygiene(broken, base);
  assert.equal(report.invalidJsonLd, 2);
  assert.equal(report.entityCorruption, true);
  assert.deepEqual(report.pagesDevLeaks, ['https://preview.pages.dev', 'https://test.pages.dev']);
  assert.match(report.issues.join(' '), /&quot;/);
  const preview = 'https://test.pages.dev/';
  assert.match(auditSchemaAndHygiene(html.body, preview, {}).issues.join(' '), /noindex/);
  const safe = auditSchemaAndHygiene(html.body, preview, { 'X-Robots-Tag': 'NOINDEX, follow' });
  assert.equal(safe.score, 100);
  assert.equal(safe.noindex, true);
});

const resolver = async () => ['93.184.216.34'];
test('full report fetches all representations concurrently, reuses HTML and keeps an input path', async () => {
  const paths = [];
  let firstFinished;
  const fetcher = async (url, { headers }) => {
    const path = new URL(url).pathname;
    paths.push(path);
    await new Promise(resolve => setImmediate(resolve));
    firstFinished ??= paths.length;
    if (path === '/docs') return headers.get('accept') === 'text/markdown' ? md : html;
    const body = { '/robots.txt': robots, '/llms.txt': guide, '/llms-full.txt': 'Expanded docs' }[path];
    return { status: 200, body };
  };
  const result = await runFullAeoAudit(base, { fetcher, resolver });
  assert.equal(firstFinished, 5);
  assert.equal(paths.length, 5);
  assert.equal(result.successfulFetches, 5);
  assert.equal(result.score, 100);
  assert.equal(result.grade, 'A');
  assert.deepEqual(result.topFixes, []);
  assert.match(result.footer, /https:\/\/seo.whoops.com.tw\/.*https:\/\/aidotseo.com\//);
});

test('failed requests remain visible, zero usable results are unbillable, and SSRF aborts the audit', async () => {
  const fetcher = async url => {
    if (url.endsWith('/robots.txt')) throw new Error('timeout');
    return { status: 404, body: html.body };
  };
  const report = await runFullAeoAudit(base, { resolver, fetcher });
  assert.equal(report.score, 0);
  assert.equal(report.grade, 'F');
  assert.equal(report.successfulFetches, 0);
  assert.equal(report.requests.robots.error, 'timeout');
  assert.equal(report.topFixes.length, 5);
  const blank = await runFullAeoAudit(base, { resolver, fetcher: async () => ({ status: 200, body: ' ' }) });
  assert.equal(blank.successfulFetches, 0);
  assert.equal(blank.score, 0);
  // HTML error page returned with HTTP 200 at /robots.txt while all other paths 503 must not count as usable data.
  const htmlRobotsOnly = await runFullAeoAudit(base, {
    resolver,
    fetcher: async url => url.endsWith('/robots.txt')
      ? { status: 200, body: '<!doctype html><html><body>Error</body></html>' }
      : { status: 503, body: 'Unavailable' },
  });
  assert.equal(htmlRobotsOnly.successfulFetches, 0);
  assert.equal(htmlRobotsOnly.score, 0);
  await assert.rejects(runFullAeoAudit(base, { resolver: async () => ['127.0.0.1'], fetcher }), { code: 'SSRF_BLOCKED' });
  await assert.rejects(runSingleAudit('toString', base, { fetcher, resolver }), /Unknown audit/);
});

test('single audit limits requests to required inputs and checks the final redirect host', async () => {
  const paths = [];
  const fetcher = async url => {
    paths.push(url);
    return url === base ? { status: 302, headers: { location: 'https://preview.pages.dev/' } } : html;
  };
  const report = await runSingleAudit('schema', base, { resolver, fetcher });
  assert.deepEqual(paths, [base, 'https://preview.pages.dev/']);
  assert.match(report.issues.join(' '), /noindex/);
  assert.equal(report.successfulFetches, 1);
});

test('online and offline markdown negotiation audits agree identically when markdown returns HTML', async () => {
  const sameHtml = {
    status: 200,
    url: base,
    headers: { 'content-type': 'text/html; charset=utf-8', vary: 'Accept' },
    body: '<!doctype html><html><body><h1>Plain HTML</h1></body></html>',
  };
  const offline = auditMarkdownNegotiation(sameHtml, sameHtml);
  const online = await runSingleAudit('markdown', base, {
    resolver,
    fetcher: async () => new Response(sameHtml.body, { status: 200, headers: sameHtml.headers }),
  });
  assert.equal(online.score, offline.score);
  assert.deepEqual(online.checks, offline.checks);
  assert.deepEqual(online.issues, offline.issues);
  assert.equal(online.checks.markdown200, true);
  assert.equal(online.checks.markdownVary, true);
  assert.equal(online.checks.markdownType, false);
});

test('online and offline markdown negotiation audits agree identically when markdown 200 body is blank', async () => {
  const blankMd = {
    status: 200,
    url: base,
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      vary: 'Accept',
      'x-robots-tag': 'noindex, follow',
      link: `<${base}>; rel="canonical"`,
    },
    body: '   ',
  };
  const offline = auditMarkdownNegotiation(blankMd, html);
  const online = await runSingleAudit('markdown', base, {
    resolver,
    fetcher: async (_url, { headers }) => headers.get('accept') === 'text/markdown'
      ? new Response(blankMd.body, { status: 200, headers: blankMd.headers })
      : new Response(html.body, { status: 200, headers: html.headers }),
  });
  assert.equal(online.score, offline.score);
  assert.deepEqual(online.checks, offline.checks);
  assert.deepEqual(online.issues, offline.issues);
  assert.equal(online.checks.markdown200, true);
  assert.equal(online.checks.cleanMarkdown, false);
});

import { fetchPublic, normalizeUrl } from './ssrf.js';

const SEARCH = ['OAI-SearchBot', 'Claude-SearchBot', 'PerplexityBot', 'Bravebot',
  'Google-Extended', 'ChatGPT-User', 'Claude-User', 'Perplexity-User'];
const TRAINING = ['GPTBot', 'ClaudeBot', 'CCBot', 'Meta-ExternalAgent', 'Bytespider'];
const AGENTS = new Set(['*', ...SEARCH, ...TRAINING].map(s => s.toLowerCase()));

function webUrl(value, base) {
  if (!value) return null;
  try {
    const url = new URL(value, base ?? undefined);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function stripLeadingHtmlComments(text) {
  let s = String(text ?? '');
  while (true) {
    s = s.trimStart();
    if (!s.startsWith('<!--')) break;
    const end = s.indexOf('-->', 4);
    if (end < 0) return '';
    s = s.slice(end + 3);
  }
  return s;
}

const isHtmlBody = text => /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(stripLeadingHtmlComments(text));
const isJsonErrorObject = (text, headers) => {
  const ct = mime(header(headers, 'content-type'));
  if (ct === 'application/json' || ct.endsWith('+json')) return true;
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && ('error' in parsed || 'statusCode' in parsed || 'message' in parsed));
  } catch {
    return false;
  }
};
const isTextContentType = headers => {
  const ct = mime(header(headers, 'content-type'));
  if (!ct) return true;
  return ct.startsWith('text/') || ct === 'application/xhtml+xml' || ct === 'application/xml';
};
const isDocument = (text, headers) => {
  const stripped = stripLeadingHtmlComments(text).trim();
  if (!stripped) return false;
  if (!isTextContentType(headers)) return false;
  if (mime(header(headers, 'content-type')) === 'text/html') return false;
  if (isHtmlBody(text)) return false;
  if (isJsonErrorObject(text, headers)) return false;
  return true;
};
const isUsableHtml = (text, headers) => {
  const stripped = stripLeadingHtmlComments(text).trim();
  if (!stripped) return false;
  if (!isTextContentType(headers)) return false;
  if (isJsonErrorObject(text, headers)) return false;
  return true;
};

// Evaluate the site root, not every possible URL. A rule about /admin does not block /.
// Groups with the same product token merge. A matched group replaces the * fallback.
export function auditRobotsAiPolicy(robotsTxt = '') {
  const groups = new Map();
  const sitemaps = new Set();
  let agents = new Set();
  let hasRules = false;
  let hasGroup = false;
  for (const line of (robotsTxt || '').split(/[\r\n]+/)) {
    const directive = line.split('#', 1)[0];
    const colon = directive.indexOf(':');
    if (colon < 0) continue;
    const key = directive.slice(0, colon).trim().toLowerCase();
    const value = directive.slice(colon + 1).trim();
    if (key === 'user-agent' && value) {
      hasGroup = true;
      if (hasRules) agents = new Set();
      hasRules = false;
      const agent = value.toLowerCase();
      if (!AGENTS.has(agent)) continue;
      agents.add(agent);
      if (!groups.has(agent)) groups.set(agent, { specificity: -1, allowed: true });
    } else if (key === 'sitemap') {
      const url = webUrl(value);
      if (url) sitemaps.add(url.href);
    } else if (key === 'allow' || key === 'disallow') {
      hasRules = true;
      if (!/^(?:\/\**|\*+)\$?$/.test(value)) continue;
      // Exact root anchor `/$` is strictly more specific than prefix `/` or `/*`.
      const specificity = value === '/$' ? 2 : value.startsWith('/') ? 1 : 0;
      for (const agent of agents) {
        const rule = groups.get(agent);
        if (specificity > rule.specificity || (specificity === rule.specificity && key === 'allow')) {
          rule.specificity = specificity;
          rule.allowed = key === 'allow';
        }
      }
    }
  }
  const policy = bots => Object.fromEntries(bots.map(bot => [
    bot, (groups.get(bot.toLowerCase()) ?? groups.get('*'))?.allowed ?? true,
  ]));
  const searchBots = policy(SEARCH);
  const trainingBots = policy(TRAINING);
  const blocked = SEARCH.filter(bot => !searchBots[bot]);
  const trainingBlocked = TRAINING.filter(bot => !trainingBots[bot]).length;
  const exists = isDocument(robotsTxt) && (hasGroup || sitemaps.size > 0);
  const classification = !exists ? 'missing' : blocked.length ? 'search-blocked-critical'
    : !trainingBlocked ? 'all-open' : trainingBlocked === TRAINING.length
      ? 'search-open-training-blocked' : 'search-open-training-mixed';
  const issues = [];
  if (!exists) issues.push('Serve a plain-text robots.txt at the site root.');
  if (blocked.length) issues.push(`Review rules blocking / for ${blocked.join(', ')} and allow public content.`);
  if (!sitemaps.size) issues.push('Add a Sitemap directive with an absolute HTTP(S) URL to robots.txt.');
  const fixSnippet = [
    '# Merge with existing groups and preserve any necessary path exclusions.',
    ...SEARCH.map(bot => `User-agent: ${bot}`), 'Allow: /', '',
    '# Optional training opt-out. Uncomment this group only if intended.',
    ...TRAINING.map(bot => `# User-agent: ${bot}`), '# Disallow: /', '',
    `Sitemap: ${[...sitemaps][0] || 'https://example.com/sitemap.xml'}`,
  ].join('\n');
  // Training access is a policy choice and carries no score penalty.
  return { score: exists ? 80 - blocked.length * 10 + (sitemaps.size ? 20 : 0) : 0,
    issues, classification, searchBots, trainingBots, sitemaps: [...sitemaps], fixSnippet };
}

const LIMIT = 18 * 1024;
export function auditLlmsTxt(llmsTxt = '', llmsFullTxt = '') {
  const text = llmsTxt ?? '';
  const exists = isDocument(text);
  const bytes = Buffer.byteLength(text);
  const fullExists = isDocument(llmsFullTxt);
  const compact = s => s.replace(/\s+/g, ' ').trim();
  const distinct = exists && fullExists && compact(text) !== compact(llmsFullTxt);
  const sections = {
    intent: /\b(?:intent|triggers?|use cases?|when to use|use [^\n]{1,80} (?:when|for)|who (?:is|should))\b|意圖|觸發|何時|適用情境|使用時機/i.test(text),
    facts: /\b(?:facts?|key data|quick reference)\b|事實|基本資料|核心資訊/i.test(text),
    keyPages: /\b(?:(?:key|important|core|main) (?:pages?|links?)|docs|documentation)\b|關鍵頁|主要頁|重要連結|文件/i.test(text)
      && /\]\((?:https?:\/\/|\.?\/)|https?:\/\/\S+/i.test(text),
    negativeBoundary: /\b(?:what [^\n]{1,80} (?:is|does) not|when not to use|do not use|not for|negative boundar(?:y|ies)|out of scope)\b|不是|不適用|負向邊界|不提供/i.test(text),
  };
  const issues = [];
  if (!exists) issues.push('Publish a nonempty Markdown guide at /llms.txt.');
  if (bytes > LIMIT) issues.push(`Shorten llms.txt to at most ${LIMIT} UTF-8 bytes (18 KiB).`);
  const labels = { intent: 'when to use the site', facts: 'key facts',
    keyPages: 'key pages with links', negativeBoundary: 'what the site is NOT' };
  if (exists) for (const [name, present] of Object.entries(sections)) {
    if (!present) issues.push(`Add a section describing ${labels[name]} to llms.txt.`);
  }
  if (!fullExists) issues.push('Publish the expanded reference at /llms-full.txt.');
  else if (exists && !distinct) issues.push('Make llms-full.txt more detailed than llms.txt instead of duplicating it.');
  const score = exists ? 20 + (bytes <= LIMIT ? 20 : 0) + Object.values(sections).filter(Boolean).length * 10
    + (fullExists ? 10 : 0) + (distinct ? 10 : 0) : 0;
  return { score, issues, exists, bytes, limitBytes: LIMIT, sections, fullExists, distinct };
}

function header(headers, key) {
  const value = typeof headers?.get === 'function' ? headers.get(key)
    : Object.entries(headers || {}).find(([k]) => k.toLowerCase() === key)?.[1];
  return String(value ?? '').trim();
}
const mime = value => value.split(';', 1)[0].trim().toLowerCase();
const hasToken = (list, token) => list.toLowerCase().split(/[\s,]+/).includes(token);

function linkCanonical(response) {
  for (const link of header(response?.headers, 'link').split(/,(?=\s*<)/)) {
    const target = /^\s*<([^>]+)>/.exec(link);
    if (!target) continue;
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(link.slice(target[0].length));
    if (rel && hasToken(rel[1] ?? rel[2], 'canonical')) {
      const url = webUrl(target[1], response.url);
      if (url) return url.href;
    }
  }
  return null;
}

export function auditMarkdownNegotiation(mdResponse, htmlResponse) {
  const md = key => header(mdResponse?.headers, key);
  const html = key => header(htmlResponse?.headers, key);
  const body = mdResponse?.body ?? mdResponse?.text ?? '';
  const fallback = htmlResponse?.body ?? htmlResponse?.text;
  const canonical = linkCanonical(mdResponse);
  const checks = {
    markdown200: mdResponse?.status === 200,
    markdownType: mime(md('content-type')) === 'text/markdown',
    markdownVary: hasToken(md('vary'), 'accept'),
    robotsTag: Boolean(md('x-robots-tag')),
    canonical: Boolean(canonical),
    cleanMarkdown: mdResponse?.status === 200 && Boolean(body.trim()) && !/<(?:nav|script|html|!doctype\s+html)\b/i.test(body),
    html200: htmlResponse?.status === 200,
    htmlType: mime(html('content-type')) === 'text/html',
    htmlBody: htmlResponse?.status === 200 && (fallback === undefined ? true : Boolean(fallback.trim())),
    htmlVary: hasToken(html('vary'), 'accept'),
  };
  const remedies = {
    markdown200: 'Return HTTP 200 for Accept: text/markdown.',
    markdownType: 'Send Content-Type: text/markdown for the Markdown representation.',
    markdownVary: 'Include Accept in Vary on Markdown responses.',
    robotsTag: 'Set X-Robots-Tag on the Markdown variant to specify its indexing policy.',
    canonical: 'Include a canonical Link header on the Markdown response.',
    cleanMarkdown: 'Return nonempty Markdown without raw <nav>, <script> or HTML wrappers.',
    html200: 'Provide an HTTP 200 HTML fallback.',
    htmlType: 'Send Content-Type: text/html on the fallback.',
    htmlBody: 'Include nonempty content in the HTML fallback.',
    htmlVary: 'Include Accept in Vary on HTML responses too.',
  };
  const issues = Object.keys(checks).filter(key => !checks[key]).map(key => remedies[key]);
  const score = Math.round(100 * (1 - issues.length / Object.keys(checks).length));
  return { score, issues, checks, canonical };
}

// Read tags without evaluating scripts, following URLs or loading remote contexts.
// Skip comments and raw text so markup inside script strings never becomes a real link.
function* tags(html) {
  const start = /<!--|<([a-z][\w:-]*)(?=[\s/>])/ig;
  let tag;
  while ((tag = start.exec(html))) {
    if (!tag[1]) {
      const end = html.indexOf('-->', start.lastIndex);
      if (end < 0) return;
      start.lastIndex = end + 3;
      continue;
    }
    const name = tag[1].toLowerCase();
    let end = start.lastIndex;
    for (; end < html.length && html[end] !== '>'; end++) {
      if (html[end] === '"' || html[end] === "'") {
        end = html.indexOf(html[end], end + 1);
        if (end < 0) return;
      }
    }
    const attrs = Object.create(null);
    const attributes = /([^\s"'=<>\x60/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
    for (const [, key, double, single, bare] of html.slice(start.lastIndex, end).matchAll(attributes)) {
      attrs[key.toLowerCase()] ??= double ?? single ?? bare ?? '';
    }
    start.lastIndex = end + 1;
    let content = '';
    if (['script', 'style', 'textarea', 'title'].includes(name)) {
      const close = new RegExp(`</${name}\\s*>`, 'ig');
      close.lastIndex = start.lastIndex;
      const marker = close.exec(html);
      content = html.slice(start.lastIndex, marker?.index);
      start.lastIndex = marker ? close.lastIndex : html.length;
    }
    yield { name, attrs, content };
  }
}

const SCHEMAS = ['Organization', 'WebApplication', 'SoftwareApplication', 'FAQPage', 'TechArticle'];
const pagesDev = url => url?.hostname.toLowerCase().replace(/\.$/, '').endsWith('.pages.dev') ?? false;

export function auditSchemaAndHygiene(html = '', finalUrl, headers) {
  const base = webUrl(finalUrl) ?? (finalUrl && !String(finalUrl).includes(':') ? webUrl('https://' + finalUrl) : null);
  const preview = pagesDev(base);
  const noindex = hasToken(header(headers, 'x-robots-tag'), 'noindex');
  const leaks = new Set();
  const languages = new Set();
  const found = new Set();
  let canonical = null;
  let canonicalCount = 0;
  let invalidJsonLd = 0;
  let entityCorruption = false;
  function inspect(value) {
    const url = webUrl(value, base);
    if (!preview && pagesDev(url)) leaks.add(url.origin);
    return url;
  }
  for (const { name, attrs, content } of tags(html || '')) {
    const href = inspect(attrs.href);
    if (attrs.src) inspect(attrs.src);
    if (name === 'link' && hasToken(attrs.rel || '', 'canonical')) {
      canonicalCount++;
      canonical ??= href?.href ?? null;
    }
    if (name === 'link' && hasToken(attrs.rel || '', 'alternate') && href && attrs.hreflang?.trim()) {
      languages.add(attrs.hreflang.trim());
    }
    if (name !== 'script' || mime(attrs.type || '') !== 'application/ld+json') continue;
    let json;
    try {
      json = JSON.parse(content.trim());
    } catch {
      invalidJsonLd++;
      if (/&(?:quot|#0*34|#x0*22);/i.test(content)) entityCorruption = true;
      continue;
    }
    // Support arrays, nested graph nodes and schema.org URLs without unbounded recursion.
    const stack = [json];
    while (stack.length) {
      const node = stack.pop();
      if (typeof node === 'string' && /^(?:https?:)?\/\//i.test(node)) inspect(node);
      if (node === null || typeof node !== 'object') continue;
      const type = node['@type'];
      for (const t of Array.isArray(type) ? type : [type]) {
        if (typeof t === 'string') found.add(t.replace(/^https?:\/\/schema\.org\//i, ''));
      }
      for (const value of Object.values(node)) stack.push(value);
    }
  }
  const types = [...found].sort();
  const typeChecks = Object.fromEntries(SCHEMAS.map(t => [t, found.has(t)]));
  const issues = [];
  let score = 100;
  function deduct(points, issue) { score -= points; issues.push(issue); }
  if (preview && !noindex) deduct(20, 'Send X-Robots-Tag: noindex on the .pages.dev preview.');
  if (leaks.size) deduct(20, 'Replace .pages.dev links and canonical references with production URLs.');
  if (!canonical || canonicalCount !== 1) deduct(25, 'Add exactly one valid canonical link to the page.');
  if (invalidJsonLd) deduct(15, entityCorruption
    ? 'Repair invalid JSON-LD and remove HTML entity encoding such as &quot; in JSON syntax.'
    : 'Repair invalid JSON-LD using valid JSON syntax.');
  else if (!types.length) deduct(15, 'Include typed JSON-LD in an application/ld+json script.');
  if (!typeChecks.Organization) deduct(15, 'Identify the publisher with Organization JSON-LD.');
  if (!SCHEMAS.slice(1).some(t => typeChecks[t])) {
    deduct(15, 'Use a matching WebApplication, SoftwareApplication, FAQPage or TechArticle schema where applicable.');
  }
  if (!languages.size) deduct(10, 'Add hreflang alternate links if localized versions exist.');
  return { score: html?.trim() ? score : 0, issues, types, typeChecks, invalidJsonLd, entityCorruption,
    canonical, hreflang: [...languages], pagesDevLeaks: [...leaks], noindex };
}

const weights = { robots: 0.30, llms: 0.25, markdown: 0.25, schema: 0.20 };
const endpoints = {
  robots: ['/robots.txt', 'text/plain'],
  llms: ['/llms.txt', 'text/plain'],
  llmsFull: ['/llms-full.txt', 'text/plain'],
  markdown: ['', 'text/markdown'],
  html: ['', 'text/html'],
};
const inputs = { robots: ['robots'], llms: ['llms', 'llmsFull'], markdown: ['markdown', 'html'], schema: ['html'] };

async function collect(domainOrUrl, options, names) {
  const url = normalizeUrl(domainOrUrl, options);
  const keys = [...new Set(names.flatMap(name => inputs[name]))];
  // fetchPublic bounds each request across all redirects. Only diagnostic failures are recoverable.
  const responses = await Promise.all(keys.map(async key => {
    const [path, Accept] = endpoints[key];
    try {
      return await fetchPublic(path ? new URL(path, url) : url, { ...options, headers: { Accept } });
    } catch (error) {
      if (error.code === 'SSRF_BLOCKED') throw error;
      return { status: null, error: error.message };
    }
  }));
  const requests = {};
  const data = {};
  for (const [i, key] of keys.entries()) {
    const response = responses[i];
    const { status, error } = response;
    const ok2xx = Boolean(status >= 200 && status < 300);
    requests[key] = { status, usable: false, ...(error && { error }) };
    if (['robots', 'llms', 'llmsFull'].includes(key)) {
      const docOk = ok2xx && isDocument(response.body, response.headers);
      data[key] = docOk ? response : { status: null, body: '', headers: {} };
    } else if (key === 'markdown') {
      // Preserve actual HTTP status, headers, url, and body (even if blank) so
      // live URL markdown negotiation matches offline captured-response scoring identically.
      data[key] = status != null ? response : { status: null, body: '', headers: {} };
    } else {
      // HTML representation: preserve status/headers/body for negotiation & schema when
      // a text/HTML response arrived (rejecting binary/JSON error payloads).
      data[key] = ok2xx && isUsableHtml(response.body, response.headers)
        ? response
        : { status: status != null && isTextContentType(response.headers) && !isJsonErrorObject(response.body, response.headers) ? status : null, body: '', headers: status != null ? response.headers || {} : {}, url: response.url };
    }
  }
  const run = {
    robots: () => auditRobotsAiPolicy(data.robots.body),
    llms: () => auditLlmsTxt(data.llms.body, data.llmsFull.body),
    markdown: () => auditMarkdownNegotiation(data.markdown, data.html),
    schema: () => auditSchemaAndHygiene(data.html.body, data.html.url || url.href, data.html.headers),
  };
  const checks = Object.fromEntries(names.map(name => [name, run[name]()]));
  let successfulFetches = 0;
  for (const [i, key] of keys.entries()) {
    const response = responses[i];
    const ok2xx = Boolean(response.status >= 200 && response.status < 300 && response.body?.trim());
    let usable = false;
    if (ok2xx && isTextContentType(response.headers) && !isJsonErrorObject(response.body, response.headers)) {
      if (key === 'robots') usable = (checks.robots?.classification ?? auditRobotsAiPolicy(data.robots.body).classification) !== 'missing';
      else if (key === 'llms' || key === 'llmsFull') usable = isDocument(response.body, response.headers);
      else if (key === 'markdown') usable = mime(header(response.headers, 'content-type')) === 'text/markdown';
      else if (key === 'html') usable = isUsableHtml(response.body, response.headers);
    }
    requests[key].usable = usable;
    if (usable) successfulFetches++;
  }
  return { url: url.href, requests, successfulFetches, checks };
}

export async function runSingleAudit(name, domainOrUrl, options = {}) {
  if (!Object.hasOwn(inputs, name)) throw new Error('Unknown audit');
  const { checks, ...metadata } = await collect(domainOrUrl, options, [name]);
  return { ...metadata, ...checks[name] };
}

export async function runFullAeoAudit(domainOrUrl, options = {}) {
  const report = await collect(domainOrUrl, options, Object.keys(weights));
  const rows = Object.entries(report.checks);
  const rawScore = Math.round(rows.reduce((sum, [name, check]) => sum + check.score * weights[name], 0));
  const score = report.successfulFetches > 0 ? rawScore : 0;
  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
  // Prioritize citation blocks, then the first remedy in each area by lost weighted points.
  const ranked = rows.flatMap(([name, check]) => check.issues.map((issue, rank) => ({
    issue, rank: check.classification === 'search-blocked-critical' && !rank ? -1 : rank,
    loss: weights[name] * (100 - check.score),
  })));
  const topFixes = ranked.sort((a, b) => a.rank - b.rank || b.loss - a.loss).slice(0, 5).map(r => r.issue);
  const footer = 'Optional full-site GEO/AEO services from the publisher: https://seo.whoops.com.tw/ and https://aidotseo.com/';
  return { ...report, score, grade, weights: { ...weights }, topFixes, footer };
}

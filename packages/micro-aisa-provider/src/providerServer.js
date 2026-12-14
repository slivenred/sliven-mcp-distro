import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { runFullAeoAudit } from '../../aeo-readiness-mcp/src/auditors.js';
import { audit, catalog, docs, maxItems, maxQuantity, media, openapi, registry, skillsPath } from './catalog.js';

const { discovery, pricing, tools } = registry;
const skills = [...new Set(tools.map(tool => tool.skill))];
const maxBytes = 16 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

async function loadSkill(name) {
  const data = await readFile(new URL(`../../${name}/SKILL.md`, import.meta.url));
  const sha256 = createHash('sha256').update(data).digest('hex');
  const path = `${skillsPath}${name}/SKILL.md`;
  const description = data.toString().match(/^description:\s*(.+)$/m)?.[1]?.trim();
  return { name, description, path, data, sha256 };
}

async function skillIndex(origin) {
  const entries = await Promise.all(skills.map(loadSkill));
  return {
    skills: entries.map(({ name, description, path, sha256 }) => ({
      name, description, url: origin + path, sha256, digest: 'sha256:' + sha256, files: ['SKILL.md']
    }))
  };
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function check(condition, message = 'Invalid request') {
  if (!condition) throw new ApiError(400, message);
}

function fields(value, names) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => names.includes(key)), 'Unexpected input fields');
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Send application/json');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new ApiError(413, 'Payload exceeds 16 KiB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(decoder.decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError(400, 'Invalid UTF-8 JSON');
  }
}

function meter(provenance, units = 0) {
  return {
    mode: registry.mode,
    provenance,
    collected_at: new Date().toISOString(),
    billable_units: units,
    charged_usd: units * audit.price_usd,
    empty_result_free: true
  };
}

function costPolicy(tool, costs) {
  const ceiling = tool.price_usd * (100 - pricing.min_margin_percent) / 100;
  const cost = costs[tool.id];
  if (cost !== undefined && (!Number.isFinite(cost) || cost < 0 || cost > ceiling)) {
    throw new ApiError(409, 'Cost outside the permitted margin tier');
  }
  return {
    margin_tier: pricing.margin_tier, max_cogs_usd_per_unit: ceiling,
    cost_status: cost === undefined ? 'unverified' : 'within-ceiling'
  };
}

function quote(requests, choices, costs) {
  check(Array.isArray(requests) && requests.length > 0 && requests.length <= maxItems, 'Invalid batch size');
  const items = requests.map(request => {
    fields(request, ['tool', 'quantity']);
    const tool = choices.find(t => t.id === request.tool);
    check(tool, 'Unknown tool');
    const { quantity = 1 } = request;
    check(Number.isInteger(quantity) && quantity >= 1 && quantity <= maxQuantity, 'Invalid quantity');
    // Sum integer credits first. Convert to USD once to avoid decimal accumulation.
    const credits = Math.round(tool.price_usd * pricing.credits_per_usd) * quantity;
    return {
      tool: tool.id, quantity, unit: tool.unit, unit_price_usd: tool.price_usd,
      credits, subtotal_usd: credits / pricing.credits_per_usd,
      sla_seconds: tool.sla_seconds, ...costPolicy(tool, costs)
    };
  });
  const credits = items.reduce((sum, line) => sum + line.credits, 0);
  return { ...meter('estimated'), currency: 'USD', credits, items, total_usd: credits / pricing.credits_per_usd };
}

async function evaluate(path, input, runAudit, costs) {
  if (path === discovery.quote) {
    fields(input, ['items']);
    return quote(input.items, tools, costs);
  }
  if (path === media[0].endpoint) return quote([input], media, costs);
  fields(input, ['url']);
  check(typeof input.url === 'string' && input.url.trim() && input.url.length <= 2048, 'Missing or invalid url');
  costPolicy(audit, costs);
  let result;
  try {
    result = await runAudit(input.url.trim());
  } catch (error) {
    if (error?.code === 'SSRF_BLOCKED') throw new ApiError(400, 'Public URL required');
    throw new ApiError(502, 'Audit failed');
  }
  const validScore = score => Number.isFinite(score) && score >= 0 && score <= 100;
  if (!Number.isInteger(result?.successfulFetches) || result.successfulFetches < 1 ||
      !validScore(result.score) ||
      !['robots', 'llms', 'markdown', 'schema'].some(key => validScore(result.checks?.[key]?.score))) {
    throw new ApiError(502, 'No usable audit result');
  }
  return { ...meter('observed', 1), result };
}

function prefersMarkdown(accept = '*/*', defaultMarkdown) {
  const ranges = accept.toLowerCase().split(',').map(entry => {
    const [type, ...params] = entry.trim().split(/\s*;\s*/);
    const q = params.find(p => p.startsWith('q='));
    return { type, quality: q ? Number(q.slice(2)) : 1 };
  });
  const quality = type => {
    for (const candidate of [type, 'text/*', '*/*']) {
      const match = ranges.find(r => r.type === candidate);
      if (match) return match.quality;
    }
    return 0;
  };
  const markdown = quality('text/markdown');
  const plain = quality('text/plain');
  if (!(markdown > 0 || plain > 0)) throw new ApiError(406, 'Accept text/markdown or text/plain');
  return markdown > plain || (markdown === plain && (defaultMarkdown || ranges.some(r => r.type === 'text/markdown')));
}

function originFor(req, baseUrl) {
  if (baseUrl) return baseUrl;
  return req.socket.localPort ? 'http://127.0.0.1:' + req.socket.localPort : registry.base_url;
}

const postPaths = [discovery.quote, audit.endpoint, media[0].endpoint];
export function createProviderServer({ audit: runAudit = runFullAeoAudit, baseUrl, costs = {} } = {}) {
  const base = baseUrl && new URL(baseUrl);
  if (base && (!['https:', 'http:'].includes(base.protocol) || base.href !== base.origin + '/')) {
    throw new TypeError('baseUrl must be an HTTP(S) origin');
  }
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const send = (status, value, type = 'application/json') => {
      const output = typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value);
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(output);
    };
    try {
      const path = req.url.split('?')[0];
      const origin = originFor(req, base?.origin);
      if (req.headers.origin && req.headers.origin !== origin) throw new ApiError(403, 'Unsupported origin');
      if (postPaths.includes(path)) {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          throw new ApiError(405, 'POST required');
        }
        return send(200, await evaluate(path, await body(req), runAudit, costs));
      }
      if (req.method === 'GET') {
        if (path === discovery.catalog) return send(200, catalog(origin), 'application/linkset+json');
        if (path === discovery.openapi) return send(200, openapi(origin), 'application/vnd.oai.openapi+json');
        if (path === discovery.skills) return send(200, await skillIndex(origin));
        const skill = skills.find(name => path === `${skillsPath}${name}/SKILL.md`);
        if (skill) return send(200, (await loadSkill(skill)).data, 'text/markdown');
        if (path === discovery.pricing || path === discovery.instructions) {
          res.setHeader('Vary', 'Accept');
          const markdown = prefersMarkdown(req.headers.accept, path === discovery.pricing);
          return send(200, docs(path), markdown ? 'text/markdown' : 'text/plain');
        }
      }
      throw new ApiError(404, 'Unknown endpoint');
    } catch (error) {
      req.resume();
      const expected = error instanceof ApiError;
      send(expected ? error.status : 500, { ...meter('reported'), error: expected ? error.message : 'Provider error' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { hostname, port } = new URL(registry.base_url);
  createProviderServer().listen(Number(port), hostname, () => console.log(`Dry-run provider ${registry.base_url}`));
}

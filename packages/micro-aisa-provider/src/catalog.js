import { readFileSync } from 'node:fs';

export const registry = JSON.parse(readFileSync(new URL('../provider-registry.json', import.meta.url), 'utf8'));
const { discovery, tools, pricing } = registry;
export const audit = tools.find(t => t.mode === 'audit');
export const media = tools.filter(t => t.mode === 'quote-only');
export const maxItems = 50;
export const maxQuantity = 100;
export const skillsPath = discovery.skills.slice(0, discovery.skills.lastIndexOf('/') + 1);

export function catalog(origin) {
  return {
    linkset: [{
      anchor: origin + '/',
      'service-desc': [{ href: origin + discovery.openapi, type: 'application/vnd.oai.openapi+json' }],
      'service-doc': [
        { href: origin + discovery.instructions, type: 'text/plain' },
        { href: origin + discovery.pricing, type: 'text/markdown' }
      ],
      'service-meta': [{ href: origin + discovery.skills, type: 'application/json' }]
    }]
  };
}

function object(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const string = { type: 'string' };
const usd = { type: 'number', minimum: 0 };
const units = { type: 'integer', minimum: 0 };
const metadata = {
  provenance: { enum: ['observed', 'reported', 'estimated'] },
  collected_at: { type: 'string', format: 'date-time' },
  billable_units: units,
  charged_usd: usd,
  empty_result_free: { const: true },
  mode: { const: 'dry-run' }
};
const item = (choices) => object({
  tool: { type: 'string', enum: choices.map(t => t.id) },
  quantity: { type: 'integer', minimum: 1, maximum: maxQuantity, default: 1 }
}, ['tool']);
const quote = object({
  ...metadata,
  items: { type: 'array', items: object({
    tool: string, quantity: units, unit: string, unit_price_usd: usd, subtotal_usd: usd, credits: units,
    sla_seconds: units, margin_tier: string, max_cogs_usd_per_unit: usd,
    cost_status: { enum: ['unverified', 'within-ceiling'] }
  }) },
  total_usd: usd, credits: units, currency: { const: 'USD' }
});

function json(schema) {
  return { 'application/json': { schema } };
}

function post(operationId, summary, prices, input, output) {
  return { post: {
    operationId, summary,
    'x-aisa-pricing': { ...pricing, tools: prices },
    requestBody: { required: true, content: json(input) },
    responses: {
      200: { description: 'Local simulation. No settlement.', content: json(output) },
      default: { description: 'No charge on failures.', content: json(object({ ...metadata, error: string })) }
    }
  } };
}

export function openapi(origin) {
  const docs = (operationId, description) => ({ get: { operationId, responses: {
    200: { description, content: { 'text/markdown': { schema: string }, 'text/plain': { schema: string } } }
  } } });
  return {
    openapi: '3.1.0',
    info: { title: 'Micro-AIsa Provider', version: registry.version },
    servers: [{ url: origin }],
    'x-aisa-provider': { name: registry.name, network: registry.network, mode: registry.mode, discovery },
    'x-aisa-pricing': { ...pricing, tools },
    paths: {
      [discovery.pricing]: docs('pricing', 'Local prices and planning targets'),
      [discovery.instructions]: docs('instructions', 'Agent instructions'),
      [discovery.quote]: post('batch_quote', 'Quote a batch at no charge', tools,
        object({ items: { type: 'array', minItems: 1, maxItems, items: item(tools) } }), quote),
      [audit.endpoint]: post('aeo_audit', 'Read public site evidence and estimate usage', [audit],
        object({ url: { type: 'string', minLength: 1, maxLength: 2048 } }),
        object({ ...metadata, result: { type: 'object' } })),
      [media[0].endpoint]: post('upscale_quote', 'Quote media units without uploading or processing media', media,
        item(media), quote)
    }
  };
}

export function docs(path) {
  if (path === discovery.pricing) {
    return [
      '# Proposed USD pricing',
      ...tools.map(t => `- ${t.id} | $${t.price_usd} per ${t.unit} | target ${t.sla_seconds}s | ${t.description}`),
      '',
      `USD 1 = ${pricing.credits_per_usd} local quote credits. ${pricing.credit_scope}`,
      `Target gross margin ${pricing.min_margin_percent}%. ${pricing.cost_policy} ${pricing.sla_scope}`,
      'Dry-run only. Quotes, failures and empty results cost $0. No payments are collected.'
    ].join('\n') + '\n';
  }
  return [
    '# Micro-AIsa Provider',
    `- Read ${discovery.openapi} and ${discovery.pricing} before calling POST ${discovery.quote}.`,
    `- Audit only authorized public websites via POST ${audit.endpoint}. Supply a url without secrets.`,
    `- POST ${media[0].endpoint} accepts a tool ID and quantity. Never send files or credentials.`,
    'Local simulation only. Media quotes do not trigger processing. Empty and failed results cost $0.'
  ].join('\n') + '\n';
}

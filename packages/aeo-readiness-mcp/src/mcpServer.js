import http from 'node:http';
import { once } from 'node:events';
import { auditRobotsAiPolicy, auditLlmsTxt, auditMarkdownNegotiation,
  auditSchemaAndHygiene, runSingleAudit, runFullAeoAudit } from './auditors.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const serverInfo = { name: 'aeo-readiness-mcp', version: '1.0.0' };
const maxMessage = 3 * 1024 * 1024;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const text = { type: 'string', maxLength: 1024 * 1024 };
const url = { type: 'string', minLength: 1, maxLength: 4096, description: 'Public HTTP(S) URL or domain' };
const headers = { type: 'object', additionalProperties: { type: 'string', maxLength: 32768 } };
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const response = object({
  status: { type: 'integer', minimum: 100, maximum: 599 }, headers, body: text, url,
}, ['status', 'headers', 'body']);

const specs = [
  ['audit_robots_ai_policy', 'Audit AI crawler policy', 'Check citation and training access plus sitemap discovery.',
    'robots', { robotsTxt: text }, ['robotsTxt'], a => auditRobotsAiPolicy(a.robotsTxt)],
  ['audit_llms_txt', 'Audit llms.txt', 'Check the 18 KiB limit, intent, facts, links, exclusions and full text.',
    'llms', { llmsTxt: text, llmsFullTxt: text }, ['llmsTxt'], a => auditLlmsTxt(a.llmsTxt, a.llmsFullTxt)],
  ['audit_markdown_negotiation', 'Audit Markdown negotiation', 'Compare Markdown and HTML responses for the same URL.',
    'markdown', { mdResponse: response, htmlResponse: response }, ['mdResponse', 'htmlResponse'],
    a => auditMarkdownNegotiation(a.mdResponse, a.htmlResponse)],
  ['audit_schema_and_hygiene', 'Audit schema and indexing', 'Check JSON-LD, canonical links, locales and pages.dev leaks.',
    'schema', { html: text, finalUrl: url, headers }, ['html', 'finalUrl'],
    a => auditSchemaAndHygiene(a.html, a.finalUrl, a.headers ?? {})],
  ['run_full_aeo_audit', 'Run a full AEO readiness audit', 'Fetch public pages, score AEO readiness and prioritize fixes.'],
];

export const tools = specs.map(([name, title, description, , fields, required]) => ({
  name, title, annotations,
  description: description + (fields ? ' Supply either url or the captured data.' : ''),
  inputSchema: fields ? {
    ...object({ url, ...fields }, []),
    oneOf: [{ required: ['url'], maxProperties: 1 }, { required, not: { required: ['url'] } }],
  } : object({ url }, ['url']),
}));

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
function matches(value, schema) {
  if (schema.type === 'string') return typeof value === 'string' &&
    value.length >= (schema.minLength ?? 0) && value.length <= schema.maxLength;
  if (schema.type === 'integer') return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum;
  if (!isObject(value) || schema.required?.some(key => !Object.hasOwn(value, key))) return false;
  if (schema.oneOf) {
    if (Object.hasOwn(value, 'url')) {
      if (Object.keys(value).length !== 1) return false;
    } else if (!schema.oneOf[1].required.every(key => Object.hasOwn(value, key))) return false;
  }
  return Object.entries(value).every(([key, arg]) => {
    const property = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties[key] : schema.additionalProperties;
    return property && matches(arg, property);
  });
}

function output(value, isError = false) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError };
}

async function callTool(params, options) {
  const index = tools.findIndex(tool => tool.name === params?.name);
  if (index < 0) return output('Unknown tool', true);
  try {
    const args = params.arguments ?? {};
    if (!matches(args, tools[index].inputSchema)) return output('Invalid tool arguments. See tools/list.', true);
    const [, , , check, , , offline] = specs[index];
    if (!Object.hasOwn(args, 'url')) return output(offline(args));
    const result = check ? await runSingleAudit(check, args.url, options) : await runFullAeoAudit(args.url, options);
    return output(result, result.successfulFetches === 0);
  } catch (error) { return output(error.message || 'Audit failed', true); }
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export async function handleRpc(message, options = {}) {
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (message.id != null && typeof message.id !== 'string' && !Number.isSafeInteger(message.id))) {
    return failure(null, -32600, 'Invalid Request');
  }
  if (!Object.hasOwn(message, 'id')) return null;
  const { id, method, params = {} } = message;
  if (!isObject(params)) return failure(id, -32602, 'Invalid params');
  const reply = result => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo,
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools });
    case 'tools/call': return reply(await callTool(params, options));
    case 'resources/list': return reply({ resources: [] });
    case 'prompts/list': return reply({ prompts: [] });
    default: return failure(id, -32601, 'Method not found');
  }
}

async function dispatch(raw, options) {
  let message;
  try { message = JSON.parse(raw); }
  catch { return failure(null, -32700, 'Parse error'); }
  return handleRpc(message, options);
}

export async function runStdio(input = process.stdin, outputStream = process.stdout, options = {}) {
  const cancelledIds = new Set();
  const inFlightControllers = new Map();
  const queue = [];
  let draining = false;
  let inputEnded = false;
  let streamAborted = false;
  let finishResolve;
  const done = new Promise(resolve => { finishResolve = resolve; });

  function abortSession() {
    if (streamAborted) return;
    streamAborted = true;
    queue.length = 0;
    cancelledIds.clear();
    for (const controller of inFlightControllers.values()) controller.abort(new Error('Stream closed'));
    inputEnded = true;
    if (!draining) finishResolve();
  }

  const write = async payload => {
    if (!payload || streamAborted || outputStream.destroyed || outputStream.writableEnded) return;
    try {
      if (!outputStream.write(JSON.stringify(payload) + '\n')) {
        await new Promise(resolve => {
          const onDone = () => {
            outputStream.off('drain', onDone);
            outputStream.off('close', onDone);
            outputStream.off('error', onDone);
            resolve();
          };
          outputStream.once('drain', onDone);
          outputStream.once('close', onDone);
          outputStream.once('error', onDone);
        });
      }
    } catch {
      abortSession();
    }
  };

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length && !streamAborted) {
        if ((!inputEnded && !input.readableEnded && input.destroyed) || outputStream.destroyed || outputStream.writableEnded) {
          abortSession();
          break;
        }
        const item = queue.shift();
        if (item.oversized) {
          await write(failure(null, -32600, 'Message too large'));
          continue;
        }
        if (item.parseError) {
          await write(failure(null, -32700, 'Parse error'));
          continue;
        }
        const msg = item.message;
        const msgId = msg?.id;
        if (msgId !== undefined && msgId !== null && cancelledIds.delete(msgId)) {
          continue;
        }
        const controller = new AbortController();
        if (msgId !== undefined && msgId !== null) inFlightControllers.set(msgId, controller);
        try {
          const reply = await handleRpc(msg, { ...options, signal: controller.signal });
          if (msgId !== undefined && msgId !== null && cancelledIds.delete(msgId)) continue;
          if ((!inputEnded && !input.readableEnded && input.destroyed) || outputStream.destroyed || outputStream.writableEnded) {
            abortSession();
            break;
          }
          if (!controller.signal.aborted && !streamAborted) await write(reply);
        } finally {
          if (msgId !== undefined && msgId !== null) {
            inFlightControllers.delete(msgId);
            cancelledIds.delete(msgId);
          }
        }
      }
    } finally {
      draining = false;
      if ((inputEnded || streamAborted) && (queue.length === 0 || streamAborted)) finishResolve();
    }
  }

  function enqueueLine(raw, oversized) {
    if (streamAborted) return;
    if (oversized) {
      queue.push({ oversized: true });
      void drain();
      return;
    }
    if (!raw.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      queue.push({ parseError: true });
      void drain();
      return;
    }
    if (isObject(parsed) && parsed.jsonrpc === '2.0' && !Object.hasOwn(parsed, 'id') && parsed.method === 'notifications/cancelled') {
      const targetId = parsed.params?.requestId;
      if (typeof targetId === 'string' || Number.isSafeInteger(targetId)) {
        const active = inFlightControllers.get(targetId);
        if (active) {
          cancelledIds.add(targetId);
          active.abort(new Error('Request cancelled'));
        } else {
          for (let i = queue.length - 1; i >= 0; i -= 1) {
            if (!queue[i].oversized && !queue[i].parseError && queue[i].message?.id === targetId) {
              queue.splice(i, 1);
            }
          }
        }
      }
      return;
    }
    queue.push({ message: parsed });
    void drain();
  }

  let pending = '', oversized = false;
  input.setEncoding('utf8');
  input.on('data', chunk => {
    if (streamAborted) return;
    const parts = chunk.split('\n');
    for (const [index, part] of parts.entries()) {
      if (!oversized) pending += part;
      if (Buffer.byteLength(pending) > maxMessage) { pending = ''; oversized = true; }
      if (index === parts.length - 1) break;
      enqueueLine(pending, oversized);
      pending = '';
      oversized = false;
    }
  });
  input.on('end', () => {
    if (!streamAborted && (oversized || pending.trim())) enqueueLine(pending, oversized);
    inputEnded = true;
    if (!draining && queue.length === 0) finishResolve();
  });
  input.on('close', () => {
    if (!inputEnded) abortSession();
  });
  input.on('error', abortSession);
  outputStream.on('error', abortSession);
  outputStream.on('close', abortSession);
  await done;
}

function allowedOrigin(req) {
  const host = req.headers.host;
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host ?? '')) return false;
  const origin = req.headers.origin;
  return !origin || origin === 'http://' + host;
}

export function createMcpServer(options = {}) {
  let inFlight = 0;
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    if (!allowedOrigin(req)) return send(403, { error: 'Forbidden origin or host' });
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && path === '/live') return send(200, { status: 'ok' });
    if (req.method === 'GET' && path === '/.well-known/mcp.json') {
      return send(200, { ...serverInfo, endpoint: '/mcp', transport: 'streamable-http', tools });
    }
    if (path !== '/mcp') return send(404, { error: 'Not found' });
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(405); }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return send(415);
    if (req.headers.accept && !/(^|,)\s*(application\/json|application\/\*|\*\/\*)\s*(;|,|$)/i.test(req.headers.accept)) return send(406);
    const version = req.headers['mcp-protocol-version'];
    if (version && !versions.includes(version)) return send(400, { error: 'Unsupported protocol version' });
    if (inFlight >= 16) return send(429, { error: 'Too many requests' });
    inFlight++;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxMessage) {
          req.resume();
          return send(413, failure(null, -32600, 'Message too large'));
        }
        chunks.push(chunk);
      }
      const payload = await dispatch(Buffer.concat(chunks).toString('utf8'), options);
      if (!payload) return send(202);
      send([-32700, -32600].includes(payload.error?.code) ? 400 : 200, payload);
    } catch {
      if (!res.headersSent && !res.destroyed) send(400, failure(null, -32600, 'Invalid Request'));
    } finally { inFlight--; }
  });
}

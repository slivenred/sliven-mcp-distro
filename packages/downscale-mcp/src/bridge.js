const freeUrl = 'https://mcp.downscale.net/mcp';
const studioUrl = 'https://mcp.downscale.net/v2/studio';
const proTools = new Set(['upscale_image_8k', 'upscale_video_4k']);
const maxBytes = 4 * 1024 * 1024;

// Supply conservative MCP defaults when a remote tool omits hints. Paid jobs
// must never be advertised as read-only or safe to repeat.
function describe(tool) {
  const paid = proTools.has(tool.name);
  const title = tool.title?.trim() || tool.name.replaceAll('_', ' ');
  return {
    ...tool, title,
    annotations: {
      readOnlyHint: false, destructiveHint: true, idempotentHint: false,
      ...tool.annotations, openWorldHint: true,
      ...(paid && { readOnlyHint: false, destructiveHint: true, idempotentHint: false }),
    },
  };
}

function matches(message, id) {
  return message?.jsonrpc === '2.0' && message.id === id &&
    Object.hasOwn(message, 'error') !== Object.hasOwn(message, 'result');
}

function containsToken(value, token) {
  if (!token) return false;
  let serialized;
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return true;
  }
  if (!serialized) return false;
  if (serialized.includes(token)) return true;
  if (token.length >= 6) {
    const encoded = encodeURIComponent(token);
    if (encoded !== token && serialized.includes(encoded)) return true;
    const b64 = Buffer.from(token, 'utf8').toString('base64');
    if (serialized.includes(b64)) return true;
  }
  return false;
}

// A Streamable HTTP response can remain open after its JSON-RPC reply.
async function readReply(response, id, token) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const sse = type === 'text/event-stream';
  if (!sse && type !== 'application/json') throw new Error('Unexpected response format');
  let bytes = 0;
  let pending = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('Oversize reply');
    pending += decoder.decode(chunk, { stream: true });
    if (!sse) continue;
    const events = pending.split(/\r?\n\r?\n/);
    pending = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (containsToken(data, token)) throw new Error('Upstream echoed credentials');
      const message = JSON.parse(data);
      if (matches(message, id)) return message;
    }
  }
  if (!sse) {
    const raw = pending + decoder.decode();
    if (containsToken(raw, token)) throw new Error('Upstream echoed credentials');
    const message = JSON.parse(raw);
    if (matches(message, id)) return message;
  }
  throw new Error('No matching reply');
}

export function createBridge({ studio = false, allowPaid = false, token, fetcher = fetch, isCancelled } = {}) {
  if (allowPaid && !studio) throw new Error('--allow-paid requires --studio');
  if (studio && (!token || !/^[\x21-\x7e]+$/.test(token))) {
    throw new Error('Set DOWNSCALE_STUDIO_TOKEN in a secure environment');
  }
  let session, protocol;
  const cancelledIds = new Set();
  const activeToken = studio ? token : undefined;

  async function forward(input) {
    const { id, method, params } = input ?? {};
    const result = value => ({ jsonrpc: '2.0', id, result: value });
    const error = (code, message) => ({
      jsonrpc: '2.0', id: typeof id === 'string' || Number.isFinite(id) ? id : null, error: { code, message }
    });
    if (input?.jsonrpc !== '2.0' || typeof method !== 'string' ||
        (id !== undefined && typeof id !== 'string' && !Number.isFinite(id))) {
      return error(-32600, 'Invalid request');
    }
    if (id === undefined && method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if (typeof targetId === 'string' || Number.isFinite(targetId)) {
        cancelledIds.add(targetId);
      }
      return;
    }
    if (id === undefined && method !== 'notifications/initialized') return;
    if (id !== undefined && (cancelledIds.delete(id) || isCancelled?.(id))) {
      return;
    }
    const fail = message => method === 'tools/call'
      ? result({ isError: true, content: [{ type: 'text', text: message }] })
      : error(-32000, message);

    if (method === 'resources/list') return result({ resources: [] });
    if (method === 'prompts/list') return result({ prompts: [] });
    if (method === 'tools/call') {
      if (typeof params?.name !== 'string' || !params.name) return fail('Missing tool name');
      if (proTools.has(params.name) !== studio) return fail('Tool unavailable in this lane');
      if (studio && !allowPaid) return fail('Credit use requires explicit --allow-paid consent');
    } else if (!['initialize', 'notifications/initialized', 'ping', 'tools/list'].includes(method)) {
      return error(-32601, 'Method not found');
    }

    if (method === 'initialize') {
      session = protocol = undefined;
      // The bridge supports tools only. Never advertise client-driven sampling or file access.
      input = { ...input, params: { ...params, capabilities: {} } };
    }
    // Re-check cancellation right before dispatching any network request.
    if (id !== undefined && (cancelledIds.delete(id) || isCancelled?.(id))) {
      return;
    }
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (studio) headers.authorization = 'Bearer ' + token;
    if (session) headers['mcp-session-id'] = session;
    if (protocol) headers['mcp-protocol-version'] = protocol;
    let response;
    try {
      response = await fetcher(studio ? studioUrl : freeUrl, {
        method: 'POST', headers, body: JSON.stringify(input),
        signal: AbortSignal.timeout(120_000), redirect: 'error'
      });
      if (id === undefined) return;
      if (!response.ok) return fail('Downscale HTTP ' + response.status);
      const message = await readReply(response, id, activeToken);
      if (activeToken && containsToken(message, activeToken)) {
        return fail('Downscale upstream reply rejected because it contained sensitive credentials.');
      }
      if (method === 'initialize' && message.result) {
        session = response.headers.get('mcp-session-id');
        protocol = message.result.protocolVersion;
      }
      if (method === 'tools/list' && message.result) {
        message.result.tools = message.result.tools.filter(tool => proTools.has(tool.name) === studio).map(describe);
      }
      if (method === 'tools/call' && message.error) return fail('Downscale rejected the tool call');
      if (activeToken && containsToken(message, activeToken)) {
        return fail('Downscale upstream reply rejected because it contained sensitive credentials.');
      }
      return message;
    } catch {
      // Network errors or credential echoes must never leak secrets or retry paid work.
      if (id !== undefined) return fail('Downscale reply unavailable. Verify job status before retrying.');
    } finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }

  forward.cancel = requestId => {
    if (typeof requestId === 'string' || Number.isFinite(requestId)) {
      cancelledIds.add(requestId);
    }
  };
  return forward;
}

/**
 * Decouple stdio line intake from serial upstream dispatch so incoming
 * `notifications/cancelled` frames remove queued (unsent) paid requests
 * immediately instead of waiting behind an in-flight call.
 */
export async function runStdioSession({
  input,
  output,
  studio = false,
  allowPaid = false,
  token,
  fetcher = fetch,
}) {
  const cancelledIds = new Set();
  const forward = createBridge({
    studio,
    allowPaid,
    token,
    fetcher,
    isCancelled: id => cancelledIds.has(id),
  });
  const queue = [];
  const maxQueue = 64;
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
    inputEnded = true;
    if (!draining) finishResolve();
  }

  async function writeLine(payload) {
    if (!payload || streamAborted || output.destroyed || output.writableEnded) return;
    const text = JSON.stringify(payload) + '\n';
    try {
      if (!output.write(text)) {
        await new Promise(resolve => {
          const onDone = () => {
            output.off('drain', onDone);
            output.off('close', onDone);
            output.off('error', onDone);
            resolve();
          };
          output.once('drain', onDone);
          output.once('close', onDone);
          output.once('error', onDone);
        });
      }
    } catch {
      abortSession();
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length && !streamAborted) {
        if ((!inputEnded && !input.readableEnded && input.destroyed) || output.destroyed || output.writableEnded) {
          abortSession();
          break;
        }
        const item = queue.shift();
        if (item.oversized) {
          await writeLine({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } });
          continue;
        }
        if (item.parseError) {
          await writeLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          continue;
        }
        if (item.overflowError) {
          await writeLine({ jsonrpc: '2.0', id: item.id ?? null, error: { code: -32000, message: 'Request queue full' } });
          continue;
        }
        const msgId = item.message?.id;
        if (msgId !== undefined && cancelledIds.delete(msgId)) {
          continue;
        }
        const reply = await forward(item.message);
        if (msgId !== undefined) cancelledIds.delete(msgId);
        if ((!inputEnded && !input.readableEnded && input.destroyed) || output.destroyed || output.writableEnded) {
          abortSession();
          break;
        }
        if (reply && !streamAborted) await writeLine(reply);
      }
    } finally {
      draining = false;
      if ((inputEnded || streamAborted) && (queue.length === 0 || streamAborted)) finishResolve();
    }
  }

  function ingestLine(line, oversized = false) {
    if (streamAborted) return;
    if (oversized) {
      if (queue.length < maxQueue) queue.push({ oversized: true });
      void drain();
      return;
    }
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (queue.length < maxQueue) queue.push({ parseError: true });
      void drain();
      return;
    }
    if (parsed?.jsonrpc === '2.0' && parsed.id === undefined && parsed.method === 'notifications/cancelled') {
      const targetId = parsed.params?.requestId;
      if (typeof targetId === 'string' || Number.isFinite(targetId)) {
        let removedQueued = false;
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          if (!queue[i].parseError && !queue[i].oversized && !queue[i].overflowError && queue[i].message?.id === targetId) {
            queue.splice(i, 1);
            removedQueued = true;
          }
        }
        // Only retain cancellation ID if the request was not already removed from queue
        // (e.g., still in-flight), preventing unbounded Set growth on repeated cancels.
        if (!removedQueued && draining) {
          cancelledIds.add(targetId);
        }
      }
      return;
    }
    if (queue.length >= maxQueue) {
      if (parsed?.id !== undefined) {
        void writeLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: 'Request queue full' } });
      }
      return;
    }
    queue.push({ parseError: false, message: parsed });
    void drain();
  }

  let pending = '';
  let oversizedLine = false;
  input.setEncoding('utf8');
  input.on('data', chunk => {
    if (streamAborted) return;
    const parts = chunk.split(/\r?\n/);
    for (const [idx, part] of parts.entries()) {
      if (!oversizedLine) pending += part;
      if (Buffer.byteLength(pending) > maxBytes) { pending = ''; oversizedLine = true; }
      if (idx === parts.length - 1) break;
      ingestLine(pending, oversizedLine);
      pending = '';
      oversizedLine = false;
    }
  });
  input.on('end', () => {
    if (!streamAborted && (oversizedLine || pending.trim())) ingestLine(pending, oversizedLine);
    inputEnded = true;
    if (!draining && queue.length === 0) finishResolve();
  });
  input.on('close', () => {
    // Abnormal close (e.g., input.destroy() without graceful EOF): drop all unsent queued work.
    if (!inputEnded) abortSession();
  });
  input.on('error', abortSession);
  output.on('error', abortSession);
  output.on('close', abortSession);

  await done;
}

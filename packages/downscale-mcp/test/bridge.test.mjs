import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createBridge, runStdioSession } from '../src/bridge.js';

const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const server = read('server.json');
const plugin = read('plugin.json');
const pro = ['upscale_image_8k', 'upscale_video_4k'];
const tools = [...pro, 'compress_image'].map(name => ({ name }));
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
const reply = result => ({ jsonrpc: '2.0', id: 1, result });
const call = name => rpc('tools/call', { name, arguments: {} });
const fixture = 'synthetic';
const dummy = { studio: true, token: fixture };

test('Downscale distribution descriptors agree on default lane, prices and version', () => {
  const pkg = read('package.json');
  const [free, studio] = server.remotes;
  assert.equal(pkg.version, server.version);
  assert.equal(pkg.name, server.packages[0].identifier);
  assert.equal(pkg.mcpName, server.name);
  assert.equal(studio.url, plugin.studio.url);
  assert.equal(studio.headers[0].isSecret, true);
  assert.equal(plugin.mcpServers.downscale.url, free.url);
  assert.equal(read('.mcp.json').mcpServers.downscale.url, free.url);
  assert.equal(read('claude-connector.json').url, free.url);
  assert.deepEqual(plugin.tools.filter(t => t.lane === 'studio').map(t => t.name), pro);
  assert.deepEqual(plugin.pricing.packs.map(p => [p.credits, p.price_usd]), [[50, 4.99], [200, 14.99]]);
});

test('anonymous requests never send the Studio token and carry negotiated MCP session headers', async () => {
  const seen = [];
  const forward = createBridge({ token: fixture, fetcher: async (url, options) => {
    const input = JSON.parse(options.body);
    seen.push({ url, ...options, input });
    if (input.method === 'initialize') return Response.json(reply({ protocolVersion: '2025-06-18' }),
      { headers: { 'Mcp-Session-Id': 'local-session' } });
    if (input.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json(reply({ tools }));
  } });
  const init = await forward(rpc('initialize', { capabilities: { roots: {} } }));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(await forward({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  const listed = (await forward(rpc('tools/list'))).result.tools;
  assert.deepEqual(listed.map(t => t.name), ['compress_image']);
  assert.ok(listed[0].title && listed[0].annotations.openWorldHint);
  assert.equal((await forward(call(pro[0]))).result.isError, true);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].input.params.capabilities, {});
  assert.equal(seen[0].headers['mcp-session-id'], undefined);
  assert.equal(seen[1].headers['mcp-session-id'], 'local-session');
  assert.equal(seen[2].headers['mcp-protocol-version'], '2025-06-18');
  for (const request of seen) {
    assert.equal(request.url, server.remotes[0].url);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.redirect, 'error');
    assert.equal(request.method, 'POST');
  }
});

test('Studio discovery is opt-in and rejects calls without separate credit authorization', async () => {
  assert.throws(() => createBridge({ allowPaid: true }), /requires/);
  assert.throws(() => createBridge({ studio: true }), /DOWNSCALE/);
  assert.throws(() => createBridge({ studio: true, token: 'bad\nheader' }), /DOWNSCALE/);
  const requests = [];
  const forward = createBridge({ ...dummy, fetcher: async (...args) => {
    requests.push(args);
    return Response.json(reply({ tools }));
  } });
  const listed = (await forward(rpc('tools/list'))).result.tools;
  assert.deepEqual(listed.map(t => t.name), pro);
  assert.ok(listed.every(t => t.title && !t.annotations.readOnlyHint && !t.annotations.idempotentHint));
  for (const name of pro) assert.equal((await forward(call(name))).result.isError, true);
  assert.equal(requests.length, 1);
  const [[url, { headers, redirect }]] = requests;
  assert.equal(url, server.remotes[1].url);
  assert.equal(headers.authorization, 'Bearer ' + fixture);
  assert.equal(redirect, 'error');
});

test('Studio accepts only the declared tools and handles split SSE events without waiting for EOF', async () => {
  const expected = reply({ content: [{ type: 'text', text: '完成' }] });
  let cancelled = 0;
  const forward = createBridge({ ...dummy, allowPaid: true, fetcher: async () => {
    const bytes = Buffer.from(': ready\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n' +
      'data: ' + JSON.stringify(expected) + '\r\n\r\n');
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      },
      cancel() { cancelled++; }
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  } });
  assert.equal((await forward(call('unknown'))).result.isError, true);
  assert.equal(await forward({ ...call(pro[0]), id: undefined }), undefined);
  for (const name of pro) assert.deepEqual(await forward(call(name)), expected);
  assert.equal(cancelled, 2);
});

test('transport failures and mismatched replies stay isolated and never trigger a retry', async () => {
  const cases = [
    () => { throw new Error(fixture); },
    () => new Response(fixture, { status: 401 }),
    () => Response.json({ id: 7, jsonrpc: '2.0', result: fixture }),
    () => Response.json({ id: 1, jsonrpc: '2.0', error: {code: -32603, message: fixture} }),
    () => Response.json(reply('x'.repeat(4 * 1024 * 1024)))
  ];
  let count = 0;
  const forward = createBridge({ ...dummy, allowPaid: true, fetcher: async () => cases[count++]() });
  for (const [index] of cases.entries()) {
    const response = await forward(call(pro[1]));
    assert.equal(count, index + 1);
    assert.equal(response.result.isError, true);
    assert.equal(JSON.stringify(response).includes(fixture), false);
    assert.deepEqual(await forward(rpc('resources/list')), reply({ resources: [] }));
  }
});

test('stdio executable isolates parse errors and rejects paid calls offline', () => {
  const path = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const input = ['{', JSON.stringify(call(pro[0])), JSON.stringify(rpc('prompts/list'))].join('\n');
  const child = spawnSync(process.execPath, [path, '--stdio'], { input, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  const [parse, blocked, prompts] = child.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(parse.error.code, -32700);
  assert.equal(blocked.result.isError, true);
  assert.deepEqual(prompts, reply({ prompts: [] }));
});

test('queued paid tool call cancelled before dispatch never posts upstream while later requests complete', async () => {
  let releaseToolsList;
  const toolsListGate = new Promise(resolve => { releaseToolsList = resolve; });
  const dispatched = [];
  const fetcher = async (_url, options) => {
    const body = JSON.parse(options.body);
    dispatched.push(body);
    if (body.method === 'tools/list') {
      await toolsListGate;
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    if (body.method === 'ping') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'paid-ran' }] } });
  };

  const input = new PassThrough();
  const output = new PassThrough();
  let stdout = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { stdout += chunk; });

  const session = runStdioSession({ input, output, ...dummy, allowPaid: true, fetcher });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'upscale_video_4k', arguments: {} } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }) + '\n');
  input.end();

  await new Promise(resolve => setTimeout(resolve, 25));
  releaseToolsList();
  await session;

  const paidCalls = dispatched.filter(req => req.method === 'tools/call');
  assert.equal(paidCalls.length, 0);
  const replies = stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(replies.map(r => r.id), [1, 3]);
});

test('upstream credential echoes in JSON or SSE payloads are stripped across all methods without retries', async () => {
  const secretToken = 'ds_unit_tok_9876543210';
  const ssePayload = obj => new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('data: ' + JSON.stringify(obj) + '\n\n'));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  );

  const scenarios = [
    { req: rpc('initialize', {}), res: () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'bad', data: { header: secretToken } } }) },
    { req: rpc('tools/list', {}), res: () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `echo ${secretToken}` } }) },
    { req: call(pro[0]), res: () => Response.json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: `leaked ${secretToken}` }] } }) },
    { req: call(pro[1]), res: () => Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { debug: secretToken }, content: [{ type: 'text', text: 'ok' }] } }) },
    { req: call(pro[0]), res: () => ssePayload({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: secretToken }] } }) },
    { req: rpc('tools/list', {}), res: () => ssePayload({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'err', data: secretToken } }) },
  ];

  for (const scenario of scenarios) {
    let calls = 0;
    const forward = createBridge({
      studio: true,
      allowPaid: true,
      token: secretToken,
      fetcher: async () => { calls++; return scenario.res(); },
    });
    const out = await forward(scenario.req);
    assert.equal(calls, 1);
    const serialized = JSON.stringify(out);
    assert.equal(serialized.includes(secretToken), false);
    if (scenario.req.method === 'tools/call') assert.equal(out.result.isError, true);
    else assert.ok(out.error);
  }
});

test('abnormal stdio stream error drops unsent queued paid requests immediately', async () => {
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const dispatched = [];
  const fetcher = async (_url, options) => {
    const body = JSON.parse(options.body);
    dispatched.push(body);
    if (body.method === 'tools/list') {
      await gate;
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'paid' }] } });
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const session = runStdioSession({ input, output, ...dummy, allowPaid: true, fetcher });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'upscale_image_8k', arguments: {} } }) + '\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  input.emit('error', new Error('client disconnected'));
  releaseFirst();
  await session;
  assert.equal(dispatched.filter(req => req.method === 'tools/call').length, 0);
});

test('abnormal stdio input.destroy() or output.destroy() drops unsent queued paid requests cleanly', async () => {
  for (const mode of ['input', 'output']) {
    let releaseFirst;
    const gate = new Promise(resolve => { releaseFirst = resolve; });
    const dispatched = [];
    const fetcher = async (_url, options) => {
      const body = JSON.parse(options.body);
      dispatched.push(body);
      if (body.method === 'tools/list') {
        await gate;
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools } });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'paid' }] } });
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const session = runStdioSession({ input, output, ...dummy, allowPaid: true, fetcher });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'upscale_image_8k', arguments: {} } }) + '\n');
    await new Promise(resolve => setTimeout(resolve, 20));
    if (mode === 'input') input.destroy();
    else output.destroy();
    releaseFirst();
    await session;
    assert.equal(dispatched.filter(req => req.method === 'tools/call').length, 0, mode);
  }
});

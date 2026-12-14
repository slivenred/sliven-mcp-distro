import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';

// On hosts without bind permission, pass real connected OS sockets to the
// Node HTTP parsers. The child only relays bytes between two inherited pipes.
function socketPair(server) {
  const relay = spawn(process.execPath, ['-e', `
    const { Socket } = require('node:net');
    const wrap = fd => new Socket({ fd, readable: true, writable: true });
    const a = wrap(3), b = wrap(4);
    for (const socket of [a, b]) socket.on('error', () => process.exit(0));
    a.pipe(b).pipe(a);
  `], { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] });
  const [, , , peer, client] = relay.stdio;
  relay.on('error', err => client.destroy(err));
  client.once('close', () => { peer.destroy(); relay.kill(); });
  server.emit('connection', peer);
  return client;
}

export async function serve(t, server) {
  let bound = true;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    bound = false;
  }
  t.after(() => {
    if (bound) return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  const port = bound ? server.address().port : 4030;
  const origin = 'http://127.0.0.1:' + port;
  function request(path, { method = 'GET', headers = {}, body, signal } = {}) {
    const url = new URL(path, origin);
    if (url.origin !== origin) throw new Error('Test requests must remain local');
    return new Promise((resolve, reject) => {
      const req = http.request(url, {
        method, headers: { connection: 'close', ...Object.fromEntries(new Headers(headers)) }, signal,
        ...(bound ? { agent: false } : { createConnection: () => socketPair(server) }),
      }, response => {
        const chunks = [];
        response.on('error', reject);
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const status = response.statusCode;
          const empty = [204, 205, 304].includes(status) || method === 'HEAD';
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: response.headers }));
        });
      });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('Local HTTP test timeout')));
      req.end(body);
    });
  }
  return { request, origin, bound, connect: () => socketPair(server) };
}

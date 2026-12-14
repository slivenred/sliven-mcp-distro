import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

const denied = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) denied.addSubnet(address, bits);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  denied.addSubnet(address, bits, 'ipv6');
}

function block(message) {
  throw Object.assign(new Error(message), { code: 'SSRF_BLOCKED' });
}

export function isPublicIp(ip) {
  if (isIP(ip) === 4) return !denied.check(ip);
  // Only global unicast IPv6. This also excludes IPv4-mapped, NAT64 and zone-scoped addresses.
  return isIP(ip) === 6 && !ip.includes('%') && globalV6.check(ip, 'ipv6') && !denied.check(ip, 'ipv6');
}

const hostOf = url => url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
const localTest = (host, options) => options.allowPrivateForTest === true &&
  !!process.env.NODE_TEST_CONTEXT && ['127.0.0.1', '::1', 'localhost'].includes(host);

// WHATWG URL canonicalizes integer, hexadecimal and short forms of IPv4 before checks.
export function normalizeUrl(input, options = {}) {
  if (typeof input !== 'string' && !(input instanceof URL)) block('Expected a public URL');
  const raw = String(input).trim();
  if (!raw || raw.length > 4096 || /[\x00-\x20\x7f\\]/.test(raw)) block('Invalid URL');
  let url;
  try {
    url = new URL(/^[a-z][\w.+-]*:\/\//i.test(raw) ? raw : 'https://' + raw);
  } catch { block('Invalid URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      /^(?:[\w.+-]+:\/\/)?[^/?#]*@/i.test(raw)) block('Only HTTP(S) URLs without credentials are allowed');
  const host = hostOf(url);
  if (!localTest(host, options)) {
    if (url.port) block('Non-standard ports are blocked');
    if (isIP(host) ? !isPublicIp(host) : !host.includes('.') ||
        /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/.test(host) ||
        host.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
      block('Non-public host');
    }
  }
  url.hash = '';
  return url;
}

async function resolveAddress(url, options) {
  const host = hostOf(url);
  if (localTest(host, options)) return host === 'localhost' ? '127.0.0.1' : host;
  if (isIP(host)) return host;
  const answers = await (options.resolver ?? lookup)(host, { all: true, verbatim: true });
  const ips = (Array.isArray(answers) ? answers : [answers]).map(item =>
    typeof item === 'string' ? item : item?.address);
  if (!ips.length || ips.some(ip => !ip || !isPublicIp(ip))) block('DNS returned a non-public address');
  return ips[0];
}

// Keep the original host for TLS/SNI and Host, and never perform an unchecked second DNS lookup.
function pinnedGet(url, address, headers, signal) {
  const client = url.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const family = isIP(address);
    const req = client.get(url, {
      agent: false, headers: Object.fromEntries(headers), signal,
      autoSelectFamily: false, family, maxHeaderSize: 32 * 1024,
      lookup: (_host, _opts, callback) => callback(null, address, family),
    }, res => {
      res.on('error', reject);
      resolve({ status: res.statusCode, headers: new Headers(res.headers), body: res });
    });
    req.on('error', reject);
  });
}

function discard(body) {
  if (body?.destroy) body.destroy();
  else if (body?.cancel) body.cancel().catch(() => {});
}

async function readBody(body, limit) {
  const chunks = [];
  let size = 0;
  const add = data => {
    const bytes = Buffer.from(data);
    size += bytes.length;
    if (size > limit) throw new Error('Response exceeds byte limit');
    chunks.push(bytes);
  };
  if (typeof body === 'string' || body instanceof Uint8Array) add(body);
  else if (body) for await (const chunk of body) add(chunk);
  return Buffer.concat(chunks, size).toString('utf8');
}

export async function fetchPublic(input, options = {}) {
  let url = normalizeUrl(input, options);
  const timeout = Math.min(options.timeoutMs ?? 8000, 15000);
  const maxBytes = Math.min(options.maxBytes ?? 1024 * 1024, 2 * 1024 * 1024);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Invalid request limits');
  }
  const headers = new Headers(options.headers);
  headers.set('user-agent', 'AEO-Readiness-MCP/1.0');
  headers.set('accept-encoding', 'identity');
  const controller = new AbortController();
  const signal = controller.signal;
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort(externalSignal.reason || new Error('Request cancelled'));
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw externalSignal.reason || new Error('Request cancelled');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Public request timed out');
      reject(error);
      controller.abort(error);
    }, timeout);
  });
  async function follow() {
    for (let hop = 0; hop <= 4; hop++) {
      const address = await resolveAddress(url, options);
      signal.throwIfAborted();
      const response = options.fetcher
        ? await options.fetcher(url.href, { headers, signal, redirect: 'manual' })
        : await pinnedGet(url, address, headers, signal);
      const { status, body } = response;
      const received = new Headers(response.headers);
      if (response.redirected) {
        discard(body);
        block('Automatic redirects are not allowed');
      }
      if ([301, 302, 303, 307, 308].includes(status)) {
        discard(body);
        const location = received.get('location');
        if (!location) throw new Error('Missing redirect location');
        url = normalizeUrl(new URL(location, url), options);
        continue;
      }
      if (Number(received.get('content-length')) > maxBytes) {
        discard(body);
        throw new Error('Response exceeds byte limit');
      }
      if (!options.fetcher && !['identity', null].includes(received.get('content-encoding'))) {
        discard(body);
        throw new Error('Unexpected compressed response');
      }
      return { status, headers: received, body: await readBody(body, maxBytes), url: url.href };
    }
    throw new Error('Too many redirects');
  }
  try { return await Promise.race([follow(), deadline]); }
  finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

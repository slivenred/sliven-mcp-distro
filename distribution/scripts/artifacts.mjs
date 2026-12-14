import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const root = fileURLToPath(new URL('../../', import.meta.url));
const baseline = 'distribution/artifacts.sha256.json';
const patterns = [
  /\b(?:sk-|gh[pousr]_|github_pat_|polar_|npm_|pypi-|xox[baprs]-)[a-zA-Z0-9_.-]{8,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /\b(?:token|secret|authorization)["']?\s*[:=]\s*["'][A-Za-z0-9._~+/-]{12,}/i,
  /\b(?:api[_-]?key|access[_-]?token|password|client[_-]?secret|auth[_-]?token)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}/i,
  // Matches env (.env), JSON, TOML (spaces around =), and YAML (key: value) while ignoring JS ternary `DOWNSCALE_STUDIO_TOKEN : undefined`.
  /\bDOWNSCALE_STUDIO_TOKEN(?:["']?\s*=\s*["']?|["']?\s*:\s*["']?)(?!<|your[_-]|example|placeholder|synthetic|undefined|null|true|false|\$\{)[A-Za-z0-9._~+/-]{8,}/i,
];

export function containsSecret(value) {
  return patterns.some(pattern => pattern.test(value));
}

// File contents never enter error messages. Refuse symbolic links and new, unreviewed files.
export function inventory() {
  const files = new Map();
  function walk(path) {
    if (/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|.*\.p12|.*\.key)$/i.test(path)) {
      throw new Error('Potential secret in credential file');
    }
    const absolute = join(root, path);
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) {
        if (name !== 'node_modules') walk(path + '/' + name);
      }
      return;
    }
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024 || containsSecret(path)) {
      throw new Error('Unsafe artifact path, type or size');
    }
    const data = readFileSync(absolute);
    const text = data.toString('utf8');
    if (containsSecret(text)) throw new Error('Potential secret in ' + path);
    // Scan other top-level files too, but a redirected report or a local log is
    // not a distribution input and must not change the verified manifest.
    if (!path.includes('/') && path !== 'README.md' && path !== 'package.json') return;
    files.set(path, { text, sha256: createHash('sha256').update(data).digest('hex') });
  }
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === '.DS_Store') continue;
    if (!entry.isDirectory() || ['distribution', 'packages', 'test'].includes(entry.name)) walk(entry.name);
  }
  const lock = files.get(baseline)?.text;
  files.delete(baseline);
  const hashes = Object.fromEntries([...files].map(([path, data]) => [path, data.sha256]));
  return { files, hashes, lock };
}

export function verifyHashes({ hashes, lock }) {
  let expected;
  try { expected = JSON.parse(lock); } catch { throw new Error('Missing or invalid SHA-256 baseline'); }
  if (!expected || Array.isArray(expected) || typeof expected !== 'object' ||
      Object.keys(expected).length !== Object.keys(hashes).length) throw new Error('Artifact inventory changed');
  for (const [path, hash] of Object.entries(hashes)) {
    if (expected[path] !== hash) throw new Error('SHA-256 mismatch for ' + path);
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { root, containsSecret, inventory } from '../distribution/scripts/artifacts.mjs';
import { validateManifests } from '../distribution/scripts/validate.mjs';

const invoke = (args = [], cwd = root) => spawnSync(process.execPath,
  ['distribution/scripts/publish-all.mjs', ...args], { cwd, encoding: 'utf8', timeout: 10000, env: {} });

test('publisher defaults to the same dry-run table and never invokes submission commands', () => {
  const byDefault = invoke();
  const explicit = invoke(['--dry-run']);
  assert.equal(byDefault.status, 0, byDefault.stderr);
  assert.equal(explicit.status, 0);
  assert.equal(byDefault.stderr + explicit.stderr, '');
  assert.equal(explicit.stdout, byDefault.stdout);
  assert.match(byDefault.stdout, /12\/12 DRY_RUN_READY/);
  assert.match(byDefault.stdout, /No remote calls/);
  for (const flag of ['--publish', '--live', '--dry-run=false']) {
    const blocked = invoke([flag, '--json']);
    assert.notEqual(blocked.status, 0);
    assert.equal(JSON.parse(blocked.stdout).status, 'FAILED');
  }
});

test('JSON report matches disk bytes and the live MCP stdio contract for all 12 groups', () => {
  const child = invoke(['--dry-run', '--json']);
  assert.equal(child.status, 0, child.stdout);
  assert.equal(child.stderr, '');
  const report = JSON.parse(child.stdout);
  assert.ok(report.dryRun);
  assert.equal(report.status, 'DRY_RUN_READY');
  assert.equal(report.validation.secretsFound, 0);
  assert.equal(containsSecret(child.stdout), false);
  assert.equal(report.validation.packages, 3);
  assert.deepEqual(report.validation.mcp, { transport: 'stdio', tools: 5, resources: 0, prompts: 0 });
  assert.equal(report.channels.length, 12);
  assert.equal(new Set(report.channels.map(c => c.id)).size, 12);
  for (const channel of report.channels) {
    assert.equal(channel.status, 'DRY_RUN_READY');
    assert.ok(channel.auth && channel.command && channel.payload && channel.handoff);
    assert.equal(channel.sha256, report.hashes[channel.payload]);
    assert.ok(channel.artifacts.every(file => report.hashes[file]));
  }
  assert.equal(report.validation.sha256Verified, Object.keys(report.hashes).length);
  for (const [path, hash] of Object.entries(report.hashes)) {
    const digest = createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
    assert.equal(hash, digest, path);
  }
});

test('required manifest fields and safety boundaries are enforced independently of the hashes', () => {
  const { files } = inventory();
  for (const [path, field] of [
    ['packages/aeo-readiness-mcp/server.json', 'packages'],
    ['packages/downscale-mcp/package.json', 'bin'],
    ['packages/downscale-mcp/plugin.json', 'pricing'],
    ['packages/micro-aisa-provider/provider-registry.json', 'pricing'],
    ['packages/aeo-readiness-mcp/.cursor-plugin/plugin.json', 'description'],
    ['distribution/channels.json', 'channels'],
  ]) {
    const changed = new Map(files);
    const parsed = JSON.parse(files.get(path).text);
    delete parsed[field];
    changed.set(path, { text: JSON.stringify(parsed) });
    assert.throws(() => validateManifests(changed), path);
  }
  const path = 'packages/aeo-readiness-mcp/SKILL.md';
  for (const line of ['name:', 'description:', '## Safety boundaries']) {
    const changed = new Map(files);
    changed.set(path, {text: files.get(path).text.replace(line, '')});
    assert.throws(() => validateManifests(changed), /SKILL.md/);
  }
  for (const marker of ['TODO','TBD']) {
    const changed = new Map(files);
    changed.set(path, {text: files.get(path).text + marker});
    assert.throws(() => validateManifests(changed), /SKILL.md/);
  }
});

test('an isolated copy fails closed on changed content, unexpected files and synthetic secrets without printing them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sliven-mcp-publisher-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  for (const path of ['package.json', 'README.md', 'distribution', 'packages', 'test']) {
    cpSync(join(root, path), join(dir, path), { recursive: true, filter: name => !name.endsWith('/node_modules') });
  }
  function fails(reason) {
    const result = invoke(['--dry-run', '--json'], dir);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    const message = JSON.parse(result.stdout);
    assert.equal(message.status, 'FAILED');
    assert.deepEqual(message.channels, []);
    assert.match(message.error, reason);
    return result.stdout;
  }
  const doc = join(dir, 'README.md');
  const output = join(dir, 'report.json');
  writeFileSync(output, '');
  const first = invoke(['--json'], dir);
  assert.equal(first.status, 0, first.stdout);
  writeFileSync(output, first.stdout);
  assert.equal(invoke(['--json'], dir).stdout, first.stdout);
  const original = readFileSync(doc, 'utf8');
  writeFileSync(doc, original + '\n');
  fails(/SHA-256 mismatch/);
  writeFileSync(doc, original);
  const unexpected = join(dir, 'packages/downscale-mcp/.extra');
  writeFileSync(unexpected, 'new artifact');
  fails(/inventory changed/);
  for (const prefix of ['sk-', 'ghp_', 'polar_', 'pypi-', 'github_pat_', 'npm_', 'Bearer ']) {
    const fake = prefix + 'synthetic'.repeat(3);
    writeFileSync(unexpected, fake);
    assert.ok(!fails(/Potential secret/).includes(fake));
  }
  const studioSecretValue = 'ds_live_' + '9a8b7c6d5e4f3a2b';
  const studioSecret = 'DOWNSCALE_STUDIO_' + 'TOKEN=' + studioSecretValue;
  writeFileSync(unexpected, studioSecret);
  assert.ok(!fails(/Potential secret/).includes(studioSecretValue));
  assert.equal(containsSecret('Set DOWNSCALE_STUDIO_TOKEN in env'), false);
  assert.equal(containsSecret('DOWNSCALE_STUDIO_TOKEN=<your-token>'), false);
  assert.equal(containsSecret(studioSecret), true);
  assert.equal(containsSecret('DOWNSCALE_STUDIO_' + 'TOKEN = "' + studioSecretValue + '"'), true);
  assert.equal(containsSecret('DOWNSCALE_STUDIO_' + 'TOKEN: ' + studioSecretValue), true);
  rmSync(unexpected);
  writeFileSync(join(dir, '.env'), 'EXAMPLE=synthetic');
  fails(/Potential secret in credential file/);
});

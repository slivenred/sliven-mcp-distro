import { accessSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inventory, root, verifyHashes } from './artifacts.mjs';

const aeo = 'packages/aeo-readiness-mcp/';
const downscale = 'packages/downscale-mcp/';
const provider = 'packages/micro-aisa-provider/';
function check(condition, name) {
  if (!condition) throw new Error('Validation failed for ' + name);
}
function fields(obj, keys, label) {
  check(keys.every(key => typeof obj?.[key] === 'string' && obj[key].trim()), label);
}

function validateSkill(path, text, name) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1];
  check(front && /^name: (.+)$/m.exec(front)?.[1].trim() === name &&
    /^description: [^\s].{15,}$/m.test(front) && !/\b(TODO|TBD)\b/i.test(text) &&
    /^## Safety boundaries\s*$/mi.test(text) && /read-only/i.test(text) &&
    /never/i.test(text) && /credentials/i.test(text), path);
}

function verifyToolContract() {
  const requests = ['initialize', 'notifications/initialized', 'ping', 'resources/list', 'prompts/list', 'tools/list', 'tools/call', 'ping']
    .map((method, id) => ({ jsonrpc: '2.0', method, ...(id === 1 ? {} : { id }),
      params: id === 0 ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local-check', version: '1' } }
        : id === 6 ? { name: 'audit_robots_ai_policy', arguments: { invalid: 1 } } : {} }));
  // Exercise the packed entry point via stdio. No target URLs or inherited credentials are needed.
  const child = spawnSync(process.execPath, [join(root, aeo, 'src/cli.js'), '--stdio'], {
    input: requests.map(q => JSON.stringify(q)).join('\n') + '\n', cwd: root,
    encoding: 'utf8', timeout: 5000, env: {},
  });
  check(child.status === 0 && !child.stderr, 'MCP stdio startup');
  const messages = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  check(messages.length === 7 && messages.every((m, i) => m.jsonrpc === '2.0' && m.id === (i ? i + 1 : 0) && m.result), 'RPC framing');
  const [init, ping, resources, prompts, list, error, recovery] = messages.map(m => m.result);
  check(init.serverInfo.name === 'aeo-readiness-mcp' && init.protocolVersion === '2025-06-18' &&
    isDeepStrictEqual(ping, {}) && isDeepStrictEqual(recovery, {}), 'MCP initialization and ping');
  check(isDeepStrictEqual(resources, { resources: [] }) && isDeepStrictEqual(prompts, { prompts: [] }), 'MCP empty discovery');
  const names = ['audit_robots_ai_policy', 'audit_llms_txt', 'audit_markdown_negotiation', 'audit_schema_and_hygiene', 'run_full_aeo_audit'];
  check(list.tools.length === names.length && names.every(name => list.tools.some(t => t.name === name)), 'MCP tool set');
  for (const tool of list.tools) {
    fields(tool, ['name', 'title', 'description'], 'MCP tool metadata');
    check(tool.inputSchema.type === 'object' && tool.inputSchema.additionalProperties === false &&
      isDeepStrictEqual(tool.annotations, {
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true
      }), 'MCP schema and annotations');
  }
  check(error.isError === true && error.content[0].type === 'text', 'MCP tool error isolation');
  return { transport: 'stdio', tools: names.length, resources: 0, prompts: 0 };
}

export function validateManifests(files) {
  const read = path => {
    check(files.get(path)?.text.trim(), path);
    return files.get(path).text;
  };
  const json = path => {
    try { return JSON.parse(read(path)); } catch { throw new Error('Missing or invalid JSON at ' + path); }
  };
  const monorepo = json('package.json');
  check(monorepo.private === true && monorepo.type === 'module' && monorepo.workspaces.includes('packages/*'), 'workspace');
  fields(monorepo.scripts, ['test', 'validate:all', 'dry-run:publish'], 'workspace scripts');
  for (const [dir, name, namespace, bin] of [
    [aeo, 'aeo-readiness-mcp', 'tw.com.whoops.seo/aeo-readiness-mcp', 'aeo-readiness-mcp'],
    [downscale, '@downscale/mcp-client', 'net.downscale/image-upscale-mcp', 'downscale-mcp'],
    [provider, 'micro-aisa-provider'],
  ]) {
    const pkg = json(dir + 'package.json');
    fields(pkg, ['name', 'description', 'version', 'license'], dir + 'package.json');
    check(pkg.name === name && /^\d+\.\d+\.\d+$/.test(pkg.version) && pkg.type === 'module' &&
      pkg.license === 'MIT' && !Object.keys(pkg.dependencies ?? {}).length, dir + 'package metadata');
    read(dir + 'README.md');
    if (!namespace) {
      check(pkg.private === true && pkg.scripts.start === 'node src/providerServer.js', 'local provider');
      continue;
    }
    check(pkg.mcpName === namespace && pkg.bin[bin] === './src/cli.js' && !pkg.private, dir + 'bin');
    check(read(dir + 'src/cli.js').startsWith('#!/usr/bin/env node'), dir + 'CLI');
    accessSync(join(root, dir, 'src/cli.js'), constants.X_OK);
    read(dir + 'LICENSE');
    read(dir + 'llms-install.md');
    validateSkill(dir + 'SKILL.md', read(dir + 'SKILL.md'), dir.split('/')[1]);
    const cursor = json(dir + '.cursor-plugin/plugin.json');
    fields(cursor, ['name', 'description', 'version', 'mcpServers'], dir + 'Cursor plugin');
    check(cursor.version === pkg.version && cursor.mcpServers === './.mcp.json' &&
      Object.keys(json(dir + '.mcp.json').mcpServers).length > 0, dir + 'Cursor connection');
    const server = json(dir + 'server.json');
    fields(server, ['$schema', 'name', 'title', 'description', 'version'], dir + 'server.json');
    check(/^https:\/\/static\.modelcontextprotocol\.io\/schemas\/[\d-]+\/server\.schema\.json$/.test(server.$schema) &&
      server.name === namespace && server.version === pkg.version &&
      server.packages.some(p => p.registryType === 'npm') && server.packages.every(p =>
        p.identifier === name && p.version === pkg.version && p.transport.type === 'stdio'), dir + 'registry metadata');
    if (dir === aeo) {
      const python = read(dir + 'pyproject.toml');
      check(server.packages.some(p => p.registryType === 'pypi') && python.includes('version = "' + pkg.version + '"') &&
        python.includes('aeo-readiness-mcp = "aeo_readiness_mcp:main"'), 'PyPI wrapper');
    } else {
      const [free, studio] = server.remotes;
      check(free.type === 'streamable-http' && free.url === 'https://mcp.downscale.net/mcp' &&
        studio.type === free.type && studio.url === 'https://mcp.downscale.net/v2/studio' &&
        studio.headers.some(h => h.name === 'Authorization' && h.isRequired && h.isSecret && !h.value), 'Downscale remotes');
      const plugin = json(dir + 'plugin.json');
      fields(plugin, ['schema_version', 'name', 'description', 'version'], 'plugin.json');
      check(plugin.schema_version === '1.0.0' && plugin.version === pkg.version &&
        plugin.mcpServers.downscale.url === free.url && plugin.studio.url === studio.url &&
        plugin.studio.enabledByDefault === false && plugin.studio.requiresUserApproval === true &&
        plugin.tools.some(t => t.lane === 'free') && ['upscale_image_8k', 'upscale_video_4k'].every(name =>
          plugin.tools.some(t => t.name === name && t.lane === 'studio' && t.models?.length)), 'Downscale plugin tools');
      check(plugin.pricing.provider === 'Polar' && plugin.pricing.automaticPurchase === false &&
        isDeepStrictEqual(plugin.pricing.packs.map(p => [p.credits,p.price_usd]), [[50,4.99],[200,14.99]]) &&
        plugin.referral.disclosure && plugin.attribution.publisher && json(dir + 'claude-connector.json').url === free.url, 'pricing and attribution');
    }
  }

  const registry = json(provider + 'provider-registry.json');
  fields(registry, ['name', 'network', 'version', 'publisher', 'base_url'], 'provider-registry.json');
  fields(registry.discovery, ['catalog', 'skills', 'openapi', 'pricing', 'instructions', 'quote'], 'discovery');
  check(registry.name === 'micro-aisa-provider' && registry.version === json(provider + 'package.json').version &&
    registry.network === 'https://aisa.one/' && registry.mode === 'dry-run' &&
    registry.pricing.model === 'pay-per-valid-result' && registry.pricing.empty_result_free === true &&
    registry.pricing.failed_result_free === true && registry.referral.disclosure, 'provider defaults');
  for (const [id, price] of [['aeo-readiness-audit', .002], ['downscale-8k-upscale', .05], ['downscale-4k-video-upscale', .25]]) {
    check(registry.tools.some(t => t.id === id && t.price_usd === price && t.sla_seconds > 0 &&
      t.endpoint.startsWith('/v1/tools/') && t.unit && files.has('packages/' + t.skill + '/SKILL.md')), 'provider price and SLA');
  }
  for (const platform of ['Smithery', 'Apify', 'LobeHub']) {
    check(registry.cross_listings.some(c => c.platform === platform && files.has(c.payload)), 'cross-listing ' + platform);
  }

  const { channels, telemetry, version } = json('distribution/channels.json');
  const ids = ['github','package-registries','clawhub','skills','modelscope','lobehub','dsh','mcp-registry','openai','claude','aggregators','aisa'];
  check(version === '1.0.0' && telemetry.source === 'GoSailGlobal' && telemetry.reported_channels === 17 &&
    channels.length === ids.length && ids.every(id => channels.some(c => c.id === id)), '12 distribution groups');
  for (const channel of channels) {
    fields(channel, ['id','name','tier','target','auth','payload','command','handoff'], 'channel metadata');
    check(channel.target.startsWith('https://') && Array.isArray(channel.artifacts) &&
      [channel.payload, ...channel.artifacts].every(path => files.has(path)), 'channel payloads');
  }
  return channels;
}

export function validate() {
  const snapshot = inventory();
  const channels = validateManifests(snapshot.files);
  verifyHashes(snapshot);
  const mcp = verifyToolContract();
  return {
    mode: 'dry-run', dryRun: true, status: 'DRY_RUN_READY',
    validation: { packages: 3, secretsFound: 0, sha256Verified: Object.keys(snapshot.hashes).length, mcp },
    hashes: snapshot.hashes,
    channels: channels.map(channel => ({ ...channel, status: 'DRY_RUN_READY', sha256: snapshot.hashes[channel.payload] })),
  };
}

#!/usr/bin/env node
import { validate } from './validate.mjs';

const flags = process.argv.slice(2);
const json = flags.includes('--json');
try {
  if (flags.includes('--confirm-live')) throw new Error('Live publishing is not implemented in this local build.');
  if (flags.some(flag => !['--json', '--dry-run'].includes(flag))) {
    throw new Error('Only --dry-run and --json are supported. Live publication requires --confirm-live and a separate release process.');
  }
  const report = validate();
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log('DRY RUN | packages 3 | SHA-256 verified ' + report.validation.sha256Verified +
      ' | secrets 0 | MCP tools ' + report.validation.mcp.tools);
    console.log('CHANNEL'.padEnd(36) + 'STATUS'.padEnd(18) + 'PAYLOAD / AUTH / LOCAL COMMAND');
    for (const c of report.channels) {
      console.log(c.name.padEnd(36) + c.status.padEnd(18) + c.payload);
      console.log(' '.repeat(54) + c.auth);
      console.log(' '.repeat(54) + c.command);
    }
    console.log(report.channels.length + '/12 DRY_RUN_READY | No remote calls, submissions or charges.');
  }
} catch (error) {
  const safe = /^(?:Potential secret|Validation failed|Missing or invalid|Artifact inventory|SHA-256 mismatch|Unsafe artifact|Live publishing|Only --dry-run)/.test(error.message);
  const message = safe ? error.message : 'Invalid or missing distribution inputs';
  if (json) console.log(JSON.stringify({ mode: 'dry-run', status: 'FAILED', error: message, channels: [] }));
  else console.error('FAILED | ' + message);
  process.exitCode = 1;
}

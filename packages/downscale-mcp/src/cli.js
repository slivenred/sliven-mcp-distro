#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runStdioSession } from './bridge.js';

const usage = 'downscale-mcp [--stdio] [--studio [--allow-paid]]';
async function main() {
  const { values } = parseArgs({
    options: {
      stdio: { type: 'boolean' },
      studio: { type: 'boolean' },
      'allow-paid': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  await runStdioSession({
    input: process.stdin,
    output: process.stdout,
    studio: Boolean(values.studio),
    allowPaid: Boolean(values['allow-paid']),
    token: values.studio ? process.env.DOWNSCALE_STUDIO_TOKEN : undefined,
  });
}
main().catch(() => {
  console.error(usage + '\nStudio requires DOWNSCALE_STUDIO_TOKEN. Never pass credentials in arguments.');
  process.exitCode = 1;
});

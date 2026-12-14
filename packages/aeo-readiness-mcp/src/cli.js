#!/usr/bin/env node
import { runFullAeoAudit } from './auditors.js';
import { createMcpServer, runStdio } from './mcpServer.js';

const [action, ...args] = process.argv.slice(2);
const usage = 'aeo-readiness-mcp --stdio | --http [--port 4020] | audit <url>';
try {
  if (action === '--stdio' && !args.length) {
    await runStdio();
  } else if (action === '--http' && (!args.length || (args.length === 2 && args[0] === '--port'))) {
    const port = Number(args[1] ?? 4020);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
    const server = createMcpServer();
    server.on('error', error => { console.error(error.message); process.exitCode = 1; });
    server.listen(port, '127.0.0.1', () => console.error('Serving http://127.0.0.1:' + port + '/mcp'));
  } else if (action === 'audit' && args.length === 1) {
    const result = await runFullAeoAudit(args[0]);
    console.log(JSON.stringify(result, null, 2));
    if (!result.successfulFetches) process.exitCode = 1;
  } else if (action === '--help') console.log(usage);
  else throw new Error(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

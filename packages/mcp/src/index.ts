// Servidor MCP stdio do insta-scrapper: só fala com o daemon por HTTP (POST /rpc em 127.0.0.1 com o token).
// stdout é do protocolo MCP: nada de console.log aqui (avisos vão para stderr).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolveConfigDir, resolvePort } from '@insta/shared/node';
import { DaemonClient } from './client';
import { createMcpServer } from './server';

let port: number;
try {
  port = resolvePort();
} catch (err) {
  console.error('[insta-mcp] ' + (err as Error).message);
  process.exit(1);
}
const client = new DaemonClient({ port, configDir: resolveConfigDir() });
await createMcpServer(client).connect(new StdioServerTransport());

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DaemonClient } from './client';
import { igStatusHandler } from './tools';

export const SERVER_NAME = 'insta';
export const SERVER_VERSION = '0.1.0';

export function createMcpServer(client: DaemonClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  server.registerTool(
    'ig_status',
    {
      description:
        'Estado da ponte com o Instagram: se a extensão do Chrome está conectada ao daemon local, se há aba de www.instagram.com aberta, ' +
        'se está logada, a URL atual e se a aba está visível (ativa numa janela não minimizada). Não lê nem devolve conteúdo da página. ' +
        'Erros vêm com código (DAEMON_DOWN, NO_TOKEN, NO_IG_TAB...) e o que fazer.',
    },
    () => igStatusHandler(client),
  );
  return server;
}

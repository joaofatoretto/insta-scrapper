import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DaemonClient } from './client';
import { igLimitsHandler, igStatusHandler } from './tools';

export const SERVER_NAME = 'insta';
export const SERVER_VERSION = '0.1.0';

export function createMcpServer(client: DaemonClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  server.registerTool(
    'ig_status',
    {
      description:
        'Estado da ponte com o Instagram: se a extensão do Chrome está conectada ao daemon local, se há aba de www.instagram.com aberta, ' +
        'se está logada, a URL atual, se a aba está visível (ativa numa janela não minimizada) e o disjuntor (aberto por um sinal de ' +
        'bloqueio do Instagram: código, origem e até quando; aberto = parar tudo). Não lê nem devolve conteúdo da página. ' +
        'Erros vêm com código (DAEMON_DOWN, NO_TOKEN, NO_IG_TAB...) e o que fazer.',
    },
    () => igStatusHandler(client),
  );
  server.registerTool(
    'ig_limits',
    {
      description:
        'Orçamentos do governador de ritmo: para cada classe de ação (page_view, list_scroll, direct_call, follow, like, comment, ' +
        'dm_new, dm_reply), o uso na última hora e nas últimas 24 h, o limite e o que resta, o teto diário efetivo da rampa de ' +
        'aquecimento; e também o horário ativo (dentro ou fora, próxima troca, fuso), o descanso entre blocos de uso e o disjuntor ' +
        '(aberto = parar tudo até o prazo). Só números e horários; não toca no Instagram.',
    },
    () => igLimitsHandler(client),
  );
  return server;
}

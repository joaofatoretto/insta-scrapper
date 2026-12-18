import { ErrorCode, Method, igStatusResultSchema } from '@insta/shared';
import type { IgStatusResult } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';

const text = (value: unknown, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

/** Como resolver cada erro conhecido. */
export const HINTS: Record<string, string> = {
  [ErrorCode.EXTENSION_NOT_CONNECTED]: 'Carregue a extensão no perfil dedicado do Chrome e cole o token de ~/.config/insta/token (e a porta) nas opções dela.',
  [ErrorCode.EXTENSION_DISCONNECTED]: 'A extensão caiu no meio do pedido; tente de novo em alguns segundos.',
  [ErrorCode.NO_IG_TAB]: 'Abra https://www.instagram.com no perfil dedicado do Chrome, numa janela própria e não minimizada.',
  [ErrorCode.CONTENT_SCRIPT_UNAVAILABLE]: 'Recarregue a aba do Instagram (F5) e tente de novo.',
  [ErrorCode.TIMEOUT]: 'A extensão não respondeu a tempo: confira se o Chrome não está travado e tente de novo.',
  [ErrorCode.UNAUTHORIZED]: 'O token de ~/.config/insta/token não bate com o do daemon: reinicie o daemon (pnpm daemon).',
  [ErrorCode.INVALID_RESPONSE]: 'A extensão e o daemon estão em versões diferentes? Rode pnpm build, reinicie o daemon e rode o deploy:win.',
};

/** Dica para quando a extensão não está conectada (ig_status responde, mas sem aba). */
export const NOT_CONNECTED_HINT =
  'A extensão não está conectada ao daemon. No Windows, no perfil dedicado do Chrome: carregue a extensão sem compactação a partir de ' +
  '%USERPROFILE%\\insta-extension em chrome://extensions (rode antes pnpm --filter @insta/extension deploy:win no WSL) e cole o token ' +
  '(cat ~/.config/insta/token no WSL) e a porta na página de opções dela.';
export const NOT_LOGGED_IN_HINT = 'A aba do Instagram está aberta, mas sem sessão: faça login nela (a conta é escolha sua).';
export const NOT_VISIBLE_HINT =
  'A aba não está visível: deixe-a como aba ativa numa janela própria, não minimizada (em segundo plano o Chrome estica os timers e não redesenha).';

function failure(code: string, message: string): CallToolResult {
  const hint = HINTS[code];
  return text(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}

/** ig_status: extensão conectada, aba do Instagram aberta, logada ou não, URL atual e se a aba está visível. */
export async function igStatusHandler(client: DaemonClient): Promise<CallToolResult> {
  try {
    const r = await client.rpc(Method.ig_status);
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = igStatusResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    const s: IgStatusResult = parsed.data;
    const hints: string[] = [];
    if (!s.extensionConnected) hints.push(NOT_CONNECTED_HINT);
    else {
      if (!s.loggedIn) hints.push(NOT_LOGGED_IN_HINT);
      if (!s.visible) hints.push(NOT_VISIBLE_HINT);
    }
    return text(hints.length > 0 ? { ...s, hints } : s);
  } catch (err) {
    if (err instanceof DaemonError) return text(err.code + ': ' + err.message, true);
    // Nunca devolve detalhes crus (podem trazer dados); só o tipo do erro.
    return text('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

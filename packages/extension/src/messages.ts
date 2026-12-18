// Mensagens internas da extensão (service worker, content script e página de opções).

/** service worker -> content script: estado da aba (logada? visível?). */
export const CONTENT_STATUS = 'insta:status';
/** opções -> service worker: estado da conexão com o daemon. */
export const GET_STATUS = 'insta:getStatus';
/** opções -> service worker: reconectar agora (token ou porta salvos; também tira do estado "token recusado"). */
export const RECONNECT = 'insta:reconnect';
/** content script -> service worker: acorda o worker (e a conexão) quando o Instagram abre. */
export const HELLO = 'insta:hello';
/** Alarme que acorda o service worker para reconectar (setTimeout não acorda um worker parado). */
export const RECONNECT_ALARM = 'insta-reconnect';

/** Resposta do content script a CONTENT_STATUS: só dois fatos, nenhum conteúdo da página. */
export interface ContentStatus {
  loggedIn: boolean;
  visibility: 'visible' | 'hidden';
}

/** Valida a resposta do content script; null se vier fora do formato. Campos extras são descartados. */
export function parseContentStatus(raw: unknown): ContentStatus | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { loggedIn, visibility } = raw as { loggedIn?: unknown; visibility?: unknown };
  if (typeof loggedIn !== 'boolean') return null;
  if (visibility !== 'visible' && visibility !== 'hidden') return null;
  return { loggedIn, visibility };
}

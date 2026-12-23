// Mensagens internas da extensão (service worker, content script e página de opções).
// Sem zod: este arquivo entra no content script.
import {
  ACCOUNT_REASONS, DIRECT_MEDIA_ID_PATTERN, IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, IG_USER_ID_PATTERN, NET_BATCH_MAX_BYTES,
  NET_RESPONSES_MAX_LIMIT, NET_WAIT_MAX_TIMEOUT_MS, PAGE_ID_PATTERN, PAGE_NOTICES,
} from '@insta/shared/constants';
import type { AccountReason, DirectCallKind, FollowAction, LikeAction, PageNotice, ThreadVia } from '@insta/shared/constants';
import type { ActiveAccount, Box, NetFilter, Typing } from '@insta/shared';
import { isBlockCode, isBlockSource } from '@insta/shared/block';
import type { BlockCode, BlockSource } from '@insta/shared/block';
import { parseNetFilter } from './net-validate';

/** service worker -> content script: estado da aba (logada? visível?). */
export const CONTENT_STATUS = 'insta:status';
/** opções -> service worker: estado da conexão com o daemon. */
export const GET_STATUS = 'insta:getStatus';
/** opções -> service worker: reconectar agora (token ou porta salvos; também tira do estado "token recusado"). */
export const RECONNECT = 'insta:reconnect';
/** content script -> service worker: acorda o worker (e a conexão) quando o Instagram abre. */
export const HELLO = 'insta:hello';
/** service worker -> content script: lote de respostas capturadas depois de um cursor. */
export const NET_LIST = 'insta:netList';
/** service worker -> content script: espera a primeira resposta capturada que case com um filtro. */
export const NET_WAIT = 'insta:netWait';
/** service worker -> content script: navegar até uma URL (link visível ou location). */
export const NAV_GO = 'insta:navigate';
/** service worker -> content script: rolar a página como pessoa (passos de roda, sessão 2.2). */
export const SCROLL_GO = 'insta:scroll';
/** service worker -> content script: abrir as respostas de um comentário do post aberto (sessão 4.1). */
export const REPLIES_GO = 'insta:replies';
/** service worker -> content script: abrir a lista de quem curtiu o post aberto (sessão 4.2). */
export const LIKES_GO = 'insta:likes';
/** service worker -> content script: abrir a lista de seguidores ou de seguindo do perfil aberto (sessão 4.3). */
export const CONNECTIONS_GO = 'insta:connections';
/** service worker -> content script: abrir uma conversa, escrever, enviar, seguir ou curtir (sessão 6.1; act-page.ts). */
export const ACT_GO = 'insta:act';
/** O gesto pedido com ACT_GO, com o prazo dele. */
export type ActRequest =
  | { op: 'open'; handle: string; via: ThreadVia; budgetMs: number }
  | { op: 'type'; box: Box; text: string; typing: Typing; budgetMs: number }
  | { op: 'submit'; box: Box; text: string; accountId: string; budgetMs: number }
  | { op: 'follow'; handle: string; action: FollowAction; budgetMs: number }
  | { op: 'like'; shortcode: string; action: LikeAction; budgetMs: number };
/** service worker -> content script: digitar um texto na caixa de busca como pessoa (sessão 2.4). */
export const SEARCH_TYPE_GO = 'insta:searchType';
/**
 * service worker -> content script: da caixa (texto já digitado) à página de resultados, com um gesto de pessoa (clique na
 * sugestão dos resultados do texto exato ou Enter na caixa), ou só contar o que a tela oferece (inspect; sessão 2.7).
 */
export const SEARCH_OPEN_GO = 'insta:searchOpen';
/** service worker -> content script: quais pedidos da chamada direta têm modelo vivo na página (sessão 2.6). */
export const DIRECT_STATUS = 'insta:directStatus';
/** service worker -> content script: a página refaz o modelo do kind com outro alvo (chamada direta, sessão 2.6). */
export const DIRECT_GO = 'insta:directGo';
/** content script -> service worker: sinal de bloqueio visto na página (só código e origem). */
export const BLOCK_SIGNAL = 'insta:blockSignal';
/** Alarme que acorda o service worker para reconectar (setTimeout não acorda um worker parado). */
export const RECONNECT_ALARM = 'insta-reconnect';

/**
 * Resposta do content script a CONTENT_STATUS: dois fatos, se houver um sinal de bloqueio e, desde a sessão 1.6, a conta
 * ativa; nenhum conteúdo da página. O id e o handle da conta são dado local: nunca em log.
 */
export interface ContentStatus {
  loggedIn: boolean;
  visibility: 'visible' | 'hidden';
  /** Sinal de bloqueio visto agora na página (URL em /challenge/ ou aviso na tela). */
  block?: { code: BlockCode; source: BlockSource };
  /** Conta ativa lida agora; null = não legível (motivo em accountReason). Ausente = content script anterior à 1.6. */
  account?: ActiveAccount | null;
  /** Por que account é null, ou por que account.handle é null. */
  accountReason?: AccountReason;
  /** Aviso de página visto agora (sessão 2.1): só o tipo ('unavailable'), nunca o texto. */
  pageNotice?: PageNotice;
  /** Uma lista de seguidores ou de seguindo está aberta na tela (sessão 4.3): navegar daqui é sempre uma carga nova. */
  listOpen?: true;
}

/** Conta { id, handle, viewerChecked } válida (só esses campos), ou null. */
export function parseAccountFields(raw: unknown): ActiveAccount | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { id, handle, viewerChecked } = raw as { id?: unknown; handle?: unknown; viewerChecked?: unknown };
  if (typeof id !== 'string' || !IG_USER_ID_PATTERN.test(id)) return null;
  if (handle !== null && (typeof handle !== 'string' || !IG_HANDLE_PATTERN.test(handle))) return null;
  if (typeof viewerChecked !== 'boolean') return null;
  return { id, handle, viewerChecked };
}

function isAccountReason(v: unknown): v is AccountReason {
  return typeof v === 'string' && (ACCOUNT_REASONS as readonly string[]).includes(v);
}

function isPageNotice(v: unknown): v is PageNotice {
  return typeof v === 'string' && (PAGE_NOTICES as readonly string[]).includes(v);
}

/** Sinal de bloqueio { code, source } válido, ou null. */
export function parseBlockFields(raw: unknown): { code: BlockCode; source: BlockSource } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { code, source } = raw as { code?: unknown; source?: unknown };
  return isBlockCode(code) && isBlockSource(source) ? { code, source } : null;
}

/**
 * Valida a resposta do content script; null se vier fora do formato. Campos extras são descartados (e um block inválido).
 * Conta: ausente fica ausente (content script anterior à 1.6); presente e fora do formato vira null (conta não legível, o
 * lado seguro: o job pausa em vez de seguir sem conferir); accountReason fora da lista é descartado. pageNotice fora da lista
 * também é descartado.
 */
export function parseContentStatus(raw: unknown): ContentStatus | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { loggedIn, visibility, block, account, accountReason, pageNotice, listOpen } = raw as {
    listOpen?: unknown;
    loggedIn?: unknown;
    visibility?: unknown;
    block?: unknown;
    account?: unknown;
    accountReason?: unknown;
    pageNotice?: unknown;
  };
  if (typeof loggedIn !== 'boolean') return null;
  if (visibility !== 'visible' && visibility !== 'hidden') return null;
  const b = parseBlockFields(block);
  const hasAccount = Object.hasOwn(raw, 'account') && account !== undefined;
  return {
    loggedIn,
    visibility,
    ...(b ? { block: b } : {}),
    ...(hasAccount ? { account: parseAccountFields(account) } : {}),
    ...(hasAccount && isAccountReason(accountReason) ? { accountReason } : {}),
    ...(isPageNotice(pageNotice) ? { pageNotice } : {}),
    ...(listOpen === true ? { listOpen } : {}),
  };
}

export interface BlockSignalRequest {
  type: typeof BLOCK_SIGNAL;
  code: BlockCode;
  source: BlockSource;
}

/** Valida a mensagem de sinal do content script; null se fora do formato ou com código desconhecido. */
export function parseBlockSignalMessage(raw: unknown): BlockSignalRequest | null {
  if (typeof raw !== 'object' || raw === null || (raw as { type?: unknown }).type !== BLOCK_SIGNAL) return null;
  const b = parseBlockFields(raw);
  return b ? { type: BLOCK_SIGNAL, ...b } : null;
}

/** Cursor recebido do service worker: seq e pageId (pageId de outra página zera o cursor). */
function cursorFields(raw: Record<string, unknown>): { afterSeq?: number; pageId?: string } | null {
  const out: { afterSeq?: number; pageId?: string } = {};
  if (raw.afterSeq !== undefined) {
    if (typeof raw.afterSeq !== 'number' || !Number.isInteger(raw.afterSeq) || raw.afterSeq < 0) return null;
    out.afterSeq = raw.afterSeq;
  }
  if (raw.pageId !== undefined) {
    if (typeof raw.pageId !== 'string' || !PAGE_ID_PATTERN.test(raw.pageId)) return null;
    out.pageId = raw.pageId;
  }
  return out;
}

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export interface NetListRequest {
  type: typeof NET_LIST;
  afterSeq?: number;
  pageId?: string;
  limit?: number;
  maxBytes?: number;
}

/** Valida o pedido de lote; null se fora do formato. */
export function parseNetListRequest(raw: unknown): NetListRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== NET_LIST) return null;
  const cursor = cursorFields(r);
  if (!cursor) return null;
  if (r.limit !== undefined && !isInt(r.limit, 1, NET_RESPONSES_MAX_LIMIT)) return null;
  if (r.maxBytes !== undefined && !isInt(r.maxBytes, 1, NET_BATCH_MAX_BYTES)) return null;
  return {
    type: NET_LIST,
    ...cursor,
    ...(r.limit !== undefined ? { limit: r.limit as number } : {}),
    ...(r.maxBytes !== undefined ? { maxBytes: r.maxBytes as number } : {}),
  };
}

export interface NetWaitRequest {
  type: typeof NET_WAIT;
  filter: NetFilter;
  timeoutMs: number;
  afterSeq?: number;
  pageId?: string;
}

/** Valida o pedido de espera; null se fora do formato. */
export function parseNetWaitRequest(raw: unknown): NetWaitRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== NET_WAIT) return null;
  const filter = parseNetFilter(r.filter);
  if (!filter) return null;
  if (!isInt(r.timeoutMs, 1, NET_WAIT_MAX_TIMEOUT_MS)) return null;
  const cursor = cursorFields(r);
  if (!cursor) return null;
  return { type: NET_WAIT, filter, timeoutMs: r.timeoutMs, ...cursor };
}

export interface DirectGoRequest {
  type: typeof DIRECT_GO;
  kind: DirectCallKind;
  target: string;
}

/** Valida o pedido de chamada direta (só type, kind e target; alvo no formato do kind); null se fora do formato. */
export function parseDirectGoRequest(raw: unknown): DirectGoRequest | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== DIRECT_GO || Object.keys(r).some((k) => k !== 'type' && k !== 'kind' && k !== 'target')) return null;
  const { kind, target } = r;
  if (typeof target !== 'string') return null;
  if (kind === 'post_shortcode' && IG_SHORTCODE_PATTERN.test(target)) return { type: DIRECT_GO, kind, target };
  if (kind === 'media_comments' && DIRECT_MEDIA_ID_PATTERN.test(target)) return { type: DIRECT_GO, kind, target };
  return null;
}

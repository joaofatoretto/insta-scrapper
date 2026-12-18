// Mensagens internas da extensão (service worker, content script e página de opções).
// Sem zod: este arquivo entra no content script.
import { NET_BATCH_MAX_BYTES, NET_RESPONSES_MAX_LIMIT, NET_WAIT_MAX_TIMEOUT_MS, PAGE_ID_PATTERN } from '@insta/shared/constants';
import type { NetFilter } from '@insta/shared';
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
/** content script -> service worker: sinal de bloqueio visto na página (só código e origem). */
export const BLOCK_SIGNAL = 'insta:blockSignal';
/** Alarme que acorda o service worker para reconectar (setTimeout não acorda um worker parado). */
export const RECONNECT_ALARM = 'insta-reconnect';

/** Resposta do content script a CONTENT_STATUS: dois fatos e, se houver, um sinal de bloqueio; nenhum conteúdo da página. */
export interface ContentStatus {
  loggedIn: boolean;
  visibility: 'visible' | 'hidden';
  /** Sinal de bloqueio visto agora na página (URL em /challenge/ ou aviso na tela). */
  block?: { code: BlockCode; source: BlockSource };
}

/** Sinal de bloqueio { code, source } válido, ou null. */
export function parseBlockFields(raw: unknown): { code: BlockCode; source: BlockSource } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { code, source } = raw as { code?: unknown; source?: unknown };
  return isBlockCode(code) && isBlockSource(source) ? { code, source } : null;
}

/** Valida a resposta do content script; null se vier fora do formato. Campos extras são descartados (e um block inválido). */
export function parseContentStatus(raw: unknown): ContentStatus | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { loggedIn, visibility, block } = raw as { loggedIn?: unknown; visibility?: unknown; block?: unknown };
  if (typeof loggedIn !== 'boolean') return null;
  if (visibility !== 'visible' && visibility !== 'hidden') return null;
  const b = parseBlockFields(block);
  return { loggedIn, visibility, ...(b ? { block: b } : {}) };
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

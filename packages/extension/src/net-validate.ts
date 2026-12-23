// Validação sem zod (roda no content script, que não leva o zod): entradas vindas do main world, respostas da chamada direta
// (sessão 2.6) e filtros de espera. Mesmas regras dos schemas de @insta/shared (netEntrySchema com request, netFilterSchema); o
// teste net-validate.test.ts confere os dois.
import {
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, NET_DOC_ID_PATTERN, NET_ENTRY_KINDS, NET_FIELD_NAME_PATTERN, NET_FILTER_MAX_CHARS,
  NET_FRIENDLY_NAME_PATTERN, NET_HEADER_NAME_PATTERN, NET_METHOD_PATTERN, NET_REQUEST_NAMES_MAX, NET_TARGET_ID_PATTERN,
} from '@insta/shared/constants';
import type { DirectCallKind, NetEntryKind } from '@insta/shared/constants';
import type { NetEntry, NetFilter, NetRequestNames } from '@insta/shared';

/** Uma resposta como o hook manda (sem seq; o buffer numera). */
export type CapturedResponse = Omit<NetEntry, 'seq'>;

const ENTRY_KEYS = new Set(['kind', 'method', 'url', 'status', 'docId', 'friendlyName', 'startedAt', 'endedAt', 'body', 'targetId', 'request']);
const REQUEST_KEYS = new Set(['headers', 'fields', 'variables']);
const FILTER_KEYS = new Set(['path', 'pathRegex', 'docId', 'friendlyName', 'method', 'kind']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** Lista de nomes no formato (array de strings que casam com o padrão, até NET_REQUEST_NAMES_MAX), copiada; ou null. */
function nameList(v: unknown, pattern: RegExp): string[] | null {
  if (!Array.isArray(v) || v.length > NET_REQUEST_NAMES_MAX) return null;
  const out: string[] = [];
  for (const s of v) {
    if (typeof s !== 'string' || !pattern.test(s)) return null;
    out.push(s);
  }
  return out;
}

/** Nomes do pedido (sessão 2.6): { headers, fields?, variables? }, só nomes no formato; null se fora dele. */
export function validateRequestNames(raw: unknown): NetRequestNames | null {
  if (!isPlainObject(raw)) return null;
  for (const k of Object.keys(raw)) if (!REQUEST_KEYS.has(k)) return null;
  const headers = nameList(raw.headers, NET_HEADER_NAME_PATTERN);
  if (!headers) return null;
  const out: NetRequestNames = { headers };
  if (raw.fields !== undefined) {
    const fields = nameList(raw.fields, NET_FIELD_NAME_PATTERN);
    if (!fields) return null;
    out.fields = fields;
  }
  if (raw.variables !== undefined) {
    const variables = nameList(raw.variables, NET_FIELD_NAME_PATTERN);
    if (!variables) return null;
    out.variables = variables;
  }
  return out;
}

/**
 * Valida estritamente uma resposta vinda do main world (tipos, tamanhos, chaves conhecidas, URL da origem esperada).
 * Devolve uma cópia só com os campos conhecidos, ou null.
 */
export function validateCapturedResponse(raw: unknown, origin: string): CapturedResponse | null {
  if (!isPlainObject(raw)) return null;
  for (const k of Object.keys(raw)) if (!ENTRY_KEYS.has(k)) return null;
  const { kind, method, url, status, docId, friendlyName, startedAt, endedAt, body, targetId, request } = raw;
  // Só a rede vem do main world: 'embedded' é lido pelo próprio content script e nunca é aceito daqui.
  if (kind !== 'fetch' && kind !== 'xhr') return null;
  if (typeof method !== 'string' || !NET_METHOD_PATTERN.test(method)) return null;
  if (typeof url !== 'string' || url.length > CAPTURE_MAX_URL_CHARS || !url.startsWith(origin + '/')) return null;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 999) return null;
  if (docId !== undefined && (typeof docId !== 'string' || !NET_DOC_ID_PATTERN.test(docId))) return null;
  if (friendlyName !== undefined && (typeof friendlyName !== 'string' || !NET_FRIENDLY_NAME_PATTERN.test(friendlyName))) return null;
  if (!isTime(startedAt) || !isTime(endedAt) || endedAt < startedAt) return null;
  if (typeof body !== 'string' || body.length > CAPTURE_MAX_BODY_CHARS) return null;
  if (targetId !== undefined && (typeof targetId !== 'string' || !NET_TARGET_ID_PATTERN.test(targetId))) return null;
  const names = request !== undefined ? validateRequestNames(request) : undefined;
  if (names === null) return null;
  return {
    kind,
    method,
    url,
    status,
    ...(docId !== undefined ? { docId } : {}),
    ...(friendlyName !== undefined ? { friendlyName } : {}),
    startedAt,
    endedAt,
    body,
    ...(targetId !== undefined ? { targetId } : {}),
    ...(names !== undefined ? { request: names } : {}),
  };
}

// Chamada direta (sessão 2.6) ----------------------------------------------------------------------------------------

/** Id de um pedido do content script ao hook (eco na resposta). */
export const DIRECT_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/;
/** Recusas e falhas que o hook responde sem resposta da página (TOO_LARGE vem com status e companhia, sem corpo). */
export const DIRECT_REPLY_ERRORS = ['NO_TEMPLATE', 'BUSY', 'TIMEOUT', 'FAILED', 'BAD_REQUEST'] as const;
export type DirectReplyError = (typeof DIRECT_REPLY_ERRORS)[number] | 'TOO_LARGE';
/** Tetos do caminho final e do content-type na resposta do hook. */
export const DIRECT_FINAL_PATH_MAX = 2_048;
export const DIRECT_CONTENT_TYPE_MAX = 256;

/** Pedido do content script ao hook: status (quais modelos estão vivos) ou call (refazer o modelo do kind com outro alvo). */
export interface DirectRequest {
  op: 'status' | 'call';
  id: string;
  kind?: DirectCallKind;
  target?: string;
}

/** Por que um pedido candidato não virou modelo (código só; diagnóstico do status). */
export const DIRECT_REJECTS = ['sync', 'user', 'url', 'query', 'header', 'body', 'variables', 'shortcode', 'status'] as const;
export type DirectReject = (typeof DIRECT_REJECTS)[number];
/**
 * Estado do modelo de um kind no hook: ok, none (nenhum candidato), rejected_<motivo> (o último candidato não serviu),
 * expired, nonce_varies (um cabeçalho com nonce no nome mudou de valor entre pedidos da página) ou nonce_unseen (visto em
 * menos de 2 pedidos). Fora do hook: no_hook (o hook não respondeu), not_logged_in e blocked (o service worker nem perguntou).
 */
export type DirectReason =
  | 'ok' | 'none' | 'expired' | 'nonce_varies' | 'nonce_unseen' | `rejected_${DirectReject}` | 'no_hook' | 'not_logged_in' | 'blocked';
export const DIRECT_REASONS: readonly DirectReason[] = [
  'ok', 'none', 'expired', 'nonce_varies', 'nonce_unseen', 'no_hook', 'not_logged_in', 'blocked',
  'rejected_sync', 'rejected_user', 'rejected_url', 'rejected_query', 'rejected_header', 'rejected_body', 'rejected_variables',
  'rejected_shortcode', 'rejected_status',
];
/** Motivo por kind (mesmas chaves de DIRECT_CALL_KINDS). */
export interface DirectReasons {
  post_shortcode: DirectReason;
  media_comments: DirectReason;
}

/** Quais pedidos têm modelo vivo agora (mesmas chaves de DIRECT_CALL_KINDS). */
export interface DirectReady {
  post_shortcode: boolean;
  media_comments: boolean;
}

/**
 * Resposta do hook a um pedido do content script (sempre com o id do pedido). Formas:
 * { id, ready } (status); { id, error } (recusa ou falha); { id, error: 'TOO_LARGE', status, finalPath, sameOrigin, contentType }
 * (corpo acima do teto, não enviado); { id, status, finalPath, sameOrigin, contentType, body } (a resposta da página).
 * Nunca a URL, nunca cabeçalhos do pedido, nunca o corpo do pedido.
 */
export interface DirectReply {
  id: string;
  ready?: DirectReady;
  /** Com ready: o motivo de cada kind (só códigos). */
  reasons?: DirectReasons;
  error?: DirectReplyError;
  status?: number;
  finalPath?: string | null;
  sameOrigin?: boolean;
  contentType?: string | null;
  body?: string;
}

export const isDirectReason = (v: unknown): v is DirectReason => typeof v === 'string' && (DIRECT_REASONS as readonly string[]).includes(v);

const sameKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
};
const ANSWER_KEYS = ['id', 'status', 'finalPath', 'sameOrigin', 'contentType'] as const;

/** Campos da resposta da página (status, finalPath, sameOrigin, contentType) no formato? */
function answerFields(o: Record<string, unknown>): boolean {
  const { status, finalPath, sameOrigin, contentType } = o;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 999) return false;
  if (finalPath !== null && (typeof finalPath !== 'string' || !finalPath.startsWith('/') || finalPath.length > DIRECT_FINAL_PATH_MAX)) return false;
  if (typeof sameOrigin !== 'boolean') return false;
  if (contentType !== null && (typeof contentType !== 'string' || contentType.length > DIRECT_CONTENT_TYPE_MAX)) return false;
  return true;
}

/** Valida estritamente uma resposta do hook (vinda do main world); devolve uma cópia, ou null. */
export function validateDirectReply(raw: unknown): DirectReply | null {
  if (!isPlainObject(raw)) return null;
  const id = raw.id;
  if (typeof id !== 'string' || !DIRECT_ID_PATTERN.test(id)) return null;
  if (sameKeys(raw, ['id', 'ready', 'reasons'])) {
    const r = raw.ready;
    const why = raw.reasons;
    if (!isPlainObject(r) || !sameKeys(r, ['post_shortcode', 'media_comments'])) return null;
    if (typeof r.post_shortcode !== 'boolean' || typeof r.media_comments !== 'boolean') return null;
    if (!isPlainObject(why) || !sameKeys(why, ['post_shortcode', 'media_comments'])) return null;
    if (!isDirectReason(why.post_shortcode) || !isDirectReason(why.media_comments)) return null;
    // ready e motivo têm que concordar (pronto só com ok).
    if (r.post_shortcode !== (why.post_shortcode === 'ok') || r.media_comments !== (why.media_comments === 'ok')) return null;
    return {
      id,
      ready: { post_shortcode: r.post_shortcode, media_comments: r.media_comments },
      reasons: { post_shortcode: why.post_shortcode, media_comments: why.media_comments },
    };
  }
  if (sameKeys(raw, ['id', 'error'])) {
    const e = raw.error;
    return typeof e === 'string' && (DIRECT_REPLY_ERRORS as readonly string[]).includes(e) ? { id, error: e as DirectReplyError } : null;
  }
  const pick = (): Omit<DirectReply, 'id'> => ({
    status: raw.status as number,
    finalPath: raw.finalPath as string | null,
    sameOrigin: raw.sameOrigin as boolean,
    contentType: raw.contentType as string | null,
  });
  if (sameKeys(raw, [...ANSWER_KEYS, 'error'])) {
    if (raw.error !== 'TOO_LARGE' || !answerFields(raw)) return null;
    return { id, error: 'TOO_LARGE', ...pick() };
  }
  if (sameKeys(raw, [...ANSWER_KEYS, 'body'])) {
    if (!answerFields(raw) || typeof raw.body !== 'string' || raw.body.length > CAPTURE_MAX_BODY_CHARS) return null;
    return { id, ...pick(), body: raw.body };
  }
  return null;
}

function compiles(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** Valida um filtro de espera; null se fora do formato. method volta em maiúsculas. */
export function parseNetFilter(raw: unknown): NetFilter | null {
  if (!isPlainObject(raw)) return null;
  for (const k of Object.keys(raw)) if (!FILTER_KEYS.has(k)) return null;
  const out: NetFilter = {};
  const text = (v: unknown) => typeof v === 'string' && v.length >= 1 && v.length <= NET_FILTER_MAX_CHARS;
  if (raw.path !== undefined) {
    if (!text(raw.path) || !(raw.path as string).startsWith('/')) return null;
    out.path = raw.path as string;
  }
  if (raw.pathRegex !== undefined) {
    if (!text(raw.pathRegex) || !compiles(raw.pathRegex as string)) return null;
    out.pathRegex = raw.pathRegex as string;
  }
  if (raw.docId !== undefined) {
    if (typeof raw.docId !== 'string' || !NET_DOC_ID_PATTERN.test(raw.docId)) return null;
    out.docId = raw.docId;
  }
  if (raw.friendlyName !== undefined) {
    if (typeof raw.friendlyName !== 'string' || !NET_FRIENDLY_NAME_PATTERN.test(raw.friendlyName)) return null;
    out.friendlyName = raw.friendlyName;
  }
  if (raw.method !== undefined) {
    if (typeof raw.method !== 'string' || !/^[A-Za-z]{1,16}$/.test(raw.method)) return null;
    out.method = raw.method.toUpperCase();
  }
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string' || !(NET_ENTRY_KINDS as readonly string[]).includes(raw.kind)) return null;
    out.kind = raw.kind as NetEntryKind;
  }
  return out;
}

/** Função que diz se uma entrada casa com o filtro (já validado). A regex é compilada uma vez. */
export function compileFilter(filter: NetFilter): (entry: NetEntry) => boolean {
  const re = filter.pathRegex !== undefined ? new RegExp(filter.pathRegex) : undefined;
  return (entry) => {
    if (filter.kind !== undefined && entry.kind !== filter.kind) return false;
    if (filter.method !== undefined && entry.method !== filter.method) return false;
    if (filter.docId !== undefined && entry.docId !== filter.docId) return false;
    if (filter.friendlyName !== undefined && entry.friendlyName !== filter.friendlyName) return false;
    if (filter.path !== undefined || re) {
      let pathname: string;
      try {
        pathname = new URL(entry.url).pathname;
      } catch {
        return false;
      }
      if (filter.path !== undefined && !pathname.startsWith(filter.path)) return false;
      if (re && !re.test(pathname)) return false;
    }
    return true;
  };
}

// Validação sem zod (roda no content script, que não leva o zod): entradas vindas do main world e filtros de espera.
// Mesmas regras dos schemas de @insta/shared (netEntrySchema, netFilterSchema); o teste net-validate.test.ts confere os dois.
import {
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, NET_DOC_ID_PATTERN, NET_ENTRY_KINDS, NET_FILTER_MAX_CHARS, NET_FRIENDLY_NAME_PATTERN,
  NET_METHOD_PATTERN,
} from '@insta/shared/constants';
import type { NetEntryKind } from '@insta/shared/constants';
import type { NetEntry, NetFilter } from '@insta/shared';

/** Uma resposta como o hook manda (sem seq; o buffer numera). */
export type CapturedResponse = Omit<NetEntry, 'seq'>;

const ENTRY_KEYS = new Set(['kind', 'method', 'url', 'status', 'docId', 'friendlyName', 'startedAt', 'endedAt', 'body']);
const FILTER_KEYS = new Set(['path', 'pathRegex', 'docId', 'friendlyName', 'method', 'kind']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/**
 * Valida estritamente uma resposta vinda do main world (tipos, tamanhos, chaves conhecidas, URL da origem esperada).
 * Devolve uma cópia só com os campos conhecidos, ou null.
 */
export function validateCapturedResponse(raw: unknown, origin: string): CapturedResponse | null {
  if (!isPlainObject(raw)) return null;
  for (const k of Object.keys(raw)) if (!ENTRY_KEYS.has(k)) return null;
  const { kind, method, url, status, docId, friendlyName, startedAt, endedAt, body } = raw;
  // Só a rede vem do main world: 'embedded' é lido pelo próprio content script e nunca é aceito daqui.
  if (kind !== 'fetch' && kind !== 'xhr') return null;
  if (typeof method !== 'string' || !NET_METHOD_PATTERN.test(method)) return null;
  if (typeof url !== 'string' || url.length > CAPTURE_MAX_URL_CHARS || !url.startsWith(origin + '/')) return null;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 999) return null;
  if (docId !== undefined && (typeof docId !== 'string' || !NET_DOC_ID_PATTERN.test(docId))) return null;
  if (friendlyName !== undefined && (typeof friendlyName !== 'string' || !NET_FRIENDLY_NAME_PATTERN.test(friendlyName))) return null;
  if (!isTime(startedAt) || !isTime(endedAt) || endedAt < startedAt) return null;
  if (typeof body !== 'string' || body.length > CAPTURE_MAX_BODY_CHARS) return null;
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
  };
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

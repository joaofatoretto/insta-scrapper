// data.viewer de uma resposta capturada (ou de um data embutido): o id da conta logada que o Instagram diz estar vendo a
// página (sessão 1.6, conferência da conta ativa). Sem zod: roda no content script (subpath @insta/shared/ig/viewer).
// Observado em PolarisProfilePageContentQuery: data.viewer.user.{id, pk} (strings numéricas). Só o pk é o id do Instagram: a consulta que a página
// faz ao abrir uma conversa (PolarisViewerSettingsQuery, sessão 6.1) traz em viewer.user.id outro número da mesma conta (17 dígitos), sem pk, e
// comparado com o cookie ele pareceria uma troca de conta. O id é dado local: nunca em log.
import { IG_USER_ID_PATTERN, VIEWER_SCAN_MAX_CHARS } from '../constants';

/** Filtro barato antes do parse: a chave "viewer" (não can_viewer_reshare e afins, que não começam com aspas+viewer). */
const VIEWER_KEY = /"viewer"\s*:/;
const ANTI_JSON_PREFIX = /^\s*for\s*\(\s*;\s*;\s*\)\s*;/;
/** Partes de um corpo GraphQL em várias linhas examinadas, no máximo. */
const MAX_PARTS = 8;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Id em string ou número (inteiro seguro) → string validada por IG_USER_ID_PATTERN, ou null. */
function idText(v: unknown): string | null {
  if (typeof v === 'string') return IG_USER_ID_PATTERN.test(v) ? v : null;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  return null;
}

/** data.viewer.user.pk de um objeto data; null se não houver ou se id e pk divergirem. Nunca lança. */
export function viewerIdOfData(data: unknown): string | null {
  try {
    if (!isPlainObject(data)) return null;
    const viewer = data['viewer'];
    const user = isPlainObject(viewer) ? viewer['user'] : undefined;
    if (!isPlainObject(user)) return null;
    const id = idText(user['id']);
    const pk = idText(user['pk']);
    return id !== null && id !== pk ? null : pk;
  } catch {
    return null;
  }
}

/**
 * Corpo de uma resposta capturada → id do data.viewer, ou null. Só parseia corpos até VIEWER_SCAN_MAX_CHARS que têm a
 * chave "viewer"; aceita o prefixo for (;;); e JSON por linha (GraphQL em partes). Nunca lança.
 */
export function viewerIdOfBody(body: unknown, maxChars = VIEWER_SCAN_MAX_CHARS): string | null {
  try {
    if (typeof body !== 'string' || body.length > maxChars || !VIEWER_KEY.test(body)) return null;
    const text = body.replace(ANTI_JSON_PREFIX, '');
    try {
      const json: unknown = JSON.parse(text);
      return isPlainObject(json) ? viewerIdOfData(json['data']) : null;
    } catch {
      // várias partes, uma por linha
    }
    let parts = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!VIEWER_KEY.test(line)) continue;
      if (++parts > MAX_PARTS) break;
      try {
        const json: unknown = JSON.parse(line);
        const id = isPlainObject(json) ? viewerIdOfData(json['data']) : null;
        if (id !== null) return id;
      } catch {
        // parte ilegível
      }
    }
    return null;
  } catch {
    return null;
  }
}

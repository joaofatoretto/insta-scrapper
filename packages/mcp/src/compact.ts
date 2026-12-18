// Convenção das respostas compactas das tools (docs/tools.md): fields por lista branca, limit (padrão e teto), textos
// cortados com "…", teto total de caracteres (corta a lista e marca truncated) e o aviso de conteúdo não confiável.
// Fica no MCP porque é a forma de responder ao modelo; os números e as listas brancas ficam em @insta/shared (COMPACT,
// JOB_*_FIELDS), que o daemon usa para validar os mesmos parâmetros no /rpc.
import { COMPACT } from '@insta/shared';

export type Check<T> = { ok: true; value: T } | { ok: false; message: string };

/** fields: lista branca da tool; ausente = padrão; desconhecido = erro com a lista válida. */
export function checkFields<F extends string>(given: unknown, allowed: readonly F[], defaults: readonly F[]): Check<F[]> {
  if (given === undefined) return { ok: true, value: [...defaults] };
  if (!Array.isArray(given) || given.some((f) => typeof f !== 'string')) {
    return { ok: false, message: 'fields precisa ser uma lista de nomes. Válidos: ' + allowed.join(', ') + '.' };
  }
  const unknown = given.filter((f) => !(allowed as readonly string[]).includes(f));
  if (unknown.length > 0) {
    return { ok: false, message: 'Campos desconhecidos em fields: ' + unknown.slice(0, 5).map((f) => JSON.stringify(f.slice(0, 32))).join(', ') + '. Válidos: ' + allowed.join(', ') + '.' };
  }
  return { ok: true, value: [...new Set(given as F[])] };
}

/** limit: inteiro de 1 ao teto; ausente = padrão. */
export function checkLimit(given: unknown): Check<number> {
  if (given === undefined) return { ok: true, value: COMPACT.defaultLimit };
  if (typeof given !== 'number' || !Number.isInteger(given) || given < 1 || given > COMPACT.maxLimit) {
    return { ok: false, message: 'limit precisa ser um inteiro de 1 a ' + COMPACT.maxLimit + ' (padrão ' + COMPACT.defaultLimit + ').' };
  }
  return { ok: true, value: given };
}

/** Corta um texto em max caracteres (o último vira "…"). */
export function cutText(s: string, max: number = COMPACT.textChars): { text: string; cut: boolean } {
  const chars = [...s];
  if (chars.length <= max) return { text: s, cut: false };
  return { text: chars.slice(0, Math.max(0, max - 1)).join('') + '…', cut: true };
}

/** Corta todos os campos de texto de um objeto raso; conta quantos foram cortados em counter. */
export function cutStrings<T extends Record<string, unknown>>(obj: T, counter: { cut: number }, max: number = COMPACT.textChars): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      const c = cutText(v, max);
      if (c.cut) counter.cut++;
      out[k] = c.text;
    } else out[k] = v;
  }
  return out as T;
}

/** JSON de uma linha (a resposta da tool). */
export const toJson = (value: unknown): string => JSON.stringify(value);

/**
 * Cabe no teto: build(n) monta a resposta com os n primeiros itens da lista; reduz n até o JSON caber em maxChars.
 * Devolve o texto e quantos itens couberam (shown menor que total = cortou).
 */
export function fitList(total: number, build: (n: number) => unknown, maxChars: number = COMPACT.maxChars): { text: string; shown: number } {
  let n = total;
  let text = toJson(build(n));
  if (text.length <= maxChars) return { text, shown: n };
  // Busca binária pelo maior n que cabe.
  let lo = 0;
  let hi = n - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (toJson(build(mid)).length <= maxChars) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  n = best;
  text = toJson(build(n));
  return { text, shown: n };
}

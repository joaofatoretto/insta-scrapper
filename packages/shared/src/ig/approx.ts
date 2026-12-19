// Contagem aproximada escrita por extenso (sessão 2.4): o texto de contexto da caixa de busca traz os seguidores assim
// ("12,3 mi seguidores", "381 mil seguidores", "2.6M followers"). Função pura: nunca lança e nunca guarda o texto.

/** Multiplicador de cada sufixo (pt-BR: mil, mi, bi; en: K, M, B). */
const SUFFIX: Readonly<Record<string, number>> = { mil: 1e3, mi: 1e6, bi: 1e9, k: 1e3, m: 1e6, b: 1e9 };

/** número, sufixo opcional e a palavra seguidores/followers opcional (espaços comuns ou não separáveis entre eles). */
const PATTERN = /^(\d+(?:[.,]\d+)*)\s*(mil|mi|bi|k|m|b)?\.?\s*(seguidores|seguidor|followers|follower)?$/iu;

/**
 * "2,6 mi" (pt-BR: vírgula decimal, mil = milhar, mi = milhão, bi = bilhão), "381 mil", "4 mi", "123 seguidores",
 * "1.234 seguidores" (ponto de milhar) e o inglês "2.6M followers", "381K followers", "1,234 followers" → o número inteiro
 * aproximado. Com sufixo, a parte depois do separador é decimal (até 2 dígitos); sem sufixo, os separadores são de milhar
 * (grupos de 3) e a palavra seguidores/followers é obrigatória. Qualquer outra coisa (texto de seguidores em comum, vazio,
 * outro idioma) = null.
 */
export function parseApproxCount(text: unknown): number | null {
  if (typeof text !== 'string' || text.length > 64) return null;
  const m = PATTERN.exec(text.trim());
  if (!m) return null;
  const digits = m[1]!;
  const suffix = m[2]?.toLowerCase();
  const word = m[3];
  if (suffix !== undefined) {
    const parts = /^(\d{1,4})(?:[.,](\d{1,2}))?$/.exec(digits);
    if (!parts) return null;
    const value = Number(parts[1] + '.' + (parts[2] ?? '0')) * SUFFIX[suffix]!;
    return Number.isFinite(value) ? Math.round(value) : null;
  }
  if (word === undefined) return null;
  if (!/^\d{1,3}(?:([.,])\d{3}(?:\1\d{3})*)?$/.test(digits) && !/^\d+$/.test(digits)) return null;
  const value = Number(digits.replace(/[.,]/g, ''));
  return Number.isSafeInteger(value) ? value : null;
}

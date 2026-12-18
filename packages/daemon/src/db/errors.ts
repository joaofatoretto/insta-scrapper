/** Banco ilegível, de versão futura ou com migração que falhou: o daemon não sobe (nunca recomeça um banco em silêncio). */
export class DatabaseError extends Error {
  override name = 'DatabaseError';
}

/** Código do erro do SQLite/Node (nunca a mensagem, que pode citar valores). */
export function errCode(err: unknown): string {
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown };
  if (typeof e?.errstr === 'string' && /^[a-z ]{1,64}$/i.test(e.errstr)) return e.errstr;
  if (typeof e?.code === 'string' && /^[A-Z_]{1,64}$/.test(e.code)) return e.code;
  return 'erro';
}

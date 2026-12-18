import { createHash, timingSafeEqual } from 'node:crypto';

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

/** Compara tokens em tempo constante (hashes de tamanho fixo, então o tamanho do token não vaza). */
export function tokensEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/** Token do header Authorization: Bearer <token>; null se ausente ou malformado. */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer ([^\s]+)$/.exec(header);
  return m?.[1] ?? null;
}

/** Anti DNS rebinding: o Host tem que ser o loopback com a porta do daemon. */
export function hostAllowed(host: string | undefined, port: number): boolean {
  return host === '127.0.0.1:' + port || host === 'localhost:' + port;
}

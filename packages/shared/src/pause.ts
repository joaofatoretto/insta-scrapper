// Pausas aleatórias de ritmo humano (sem zod nem APIs do Node: o governador do daemon e a extensão usam).

/** Pausa log-normal: mediana, desvio do logaritmo e limites, em ms. */
export interface DelaySpec {
  /** Mediana da pausa (ms). */
  medianMs: number;
  /** Desvio do logaritmo (0 = sempre a mediana). */
  sigma: number;
  minMs: number;
  maxMs: number;
}

/**
 * Atraso log-normal: mediana * e^(sigma * z), z normal padrão (Box-Muller com dois sorteios de rng em [0, 1)),
 * preso entre minMs e maxMs e arredondado para ms inteiros.
 */
export function randomDelay(spec: DelaySpec, rng: () => number = Math.random): number {
  const u1 = 1 - rng(); // (0, 1]: log definido
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const v = spec.medianMs * Math.exp(spec.sigma * z);
  const clamped = Math.min(spec.maxMs, Math.max(spec.minMs, Number.isFinite(v) ? v : spec.medianMs));
  return Math.round(clamped);
}

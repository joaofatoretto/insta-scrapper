// Pausas aleatórias de ritmo humano (log-normal com mediana, sigma, mínimo e máximo; RNG injetável para os testes).
// Sem governador ainda: a sessão 1.4 pode mover isto para lá e contar page_view em cada navegação.

export interface DelaySpec {
  /** Mediana da pausa (ms). */
  medianMs: number;
  /** Desvio do logaritmo (0 = sempre a mediana). */
  sigma: number;
  minMs: number;
  maxMs: number;
}

/** Antes de clicar num link (olhar, mirar). */
export const PAUSE_BEFORE_CLICK: DelaySpec = { medianMs: 700, sigma: 0.45, minMs: 250, maxMs: 2_500 };
/** Depois de rolar até o link (a rolagem suave termina e a pessoa acha o link). */
export const PAUSE_AFTER_SCROLL: DelaySpec = { medianMs: 900, sigma: 0.35, minMs: 400, maxMs: 2_500 };
/** Antes de digitar/ir para uma URL sem link na tela. */
export const PAUSE_BEFORE_LOCATION: DelaySpec = { medianMs: 1_100, sigma: 0.45, minMs: 400, maxMs: 3_500 };
/** Depois de chegar (a página termina de desenhar e a pessoa olha). */
export const PAUSE_AFTER_ARRIVAL: DelaySpec = { medianMs: 1_500, sigma: 0.5, minMs: 600, maxMs: 5_000 };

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

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

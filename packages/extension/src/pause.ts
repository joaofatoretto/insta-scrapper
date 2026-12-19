// Micro-pausas de ritmo humano da extensão (olhar, mirar, esperar a página desenhar). A distribuição (randomDelay) e o
// formato (DelaySpec) ficam em @insta/shared/pause, que o governador do daemon também usa.
import type { DelaySpec } from '@insta/shared/pause';

export { randomDelay } from '@insta/shared/pause';
export type { DelaySpec } from '@insta/shared/pause';

/** Antes de clicar num link (olhar, mirar). */
export const PAUSE_BEFORE_CLICK: DelaySpec = { medianMs: 700, sigma: 0.45, minMs: 250, maxMs: 2_500 };
/** Depois de rolar até o link (a rolagem suave termina e a pessoa acha o link). */
export const PAUSE_AFTER_SCROLL: DelaySpec = { medianMs: 900, sigma: 0.35, minMs: 400, maxMs: 2_500 };
/** Antes de digitar/ir para uma URL sem link na tela. */
export const PAUSE_BEFORE_LOCATION: DelaySpec = { medianMs: 1_100, sigma: 0.45, minMs: 400, maxMs: 3_500 };
/** Depois de chegar (a página termina de desenhar e a pessoa olha). */
export const PAUSE_AFTER_ARRIVAL: DelaySpec = { medianMs: 1_500, sigma: 0.5, minMs: 600, maxMs: 5_000 };

/** Entre dois passos de rolagem da roda (a pessoa olha a grade e rola de novo). O ritmo entre pedidos é do governador. */
export const PAUSE_BETWEEN_SCROLL_STEPS: DelaySpec = { medianMs: 550, sigma: 0.4, minMs: 300, maxMs: 900 };
/** Depois do último passo de rolagem (a página reage: pede a próxima página da lista). */
export const PAUSE_AFTER_SCROLL_STEPS: DelaySpec = { medianMs: 500, sigma: 0.35, minMs: 250, maxMs: 1_000 };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

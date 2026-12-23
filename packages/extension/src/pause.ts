// Micro-pausas de ritmo humano da extensão (olhar, mirar, esperar a página desenhar). A distribuição (randomDelay) e o
// formato (DelaySpec) ficam em @insta/shared/pause, que o governador do daemon também usa.
import type { DelaySpec } from '@insta/shared/pause';

export { randomDelay } from '@insta/shared/pause';
export type { DelaySpec } from '@insta/shared/pause';

// Navegação e rolagem no ritmo de uma pessoa rápida (decisão do usuário em 22/12/2026, sessão 2.9). Digitação e busca não mudaram.

/** Antes de clicar num link (olhar, mirar). */
export const PAUSE_BEFORE_CLICK: DelaySpec = { medianMs: 550, sigma: 0.45, minMs: 200, maxMs: 2_000 };
/** Depois de rolar até o link (a rolagem suave termina e a pessoa acha o link). */
export const PAUSE_AFTER_SCROLL: DelaySpec = { medianMs: 700, sigma: 0.35, minMs: 300, maxMs: 2_000 };
/** Antes de digitar/ir para uma URL sem link na tela. */
export const PAUSE_BEFORE_LOCATION: DelaySpec = { medianMs: 800, sigma: 0.45, minMs: 300, maxMs: 2_500 };
/** Depois de chegar (a página termina de desenhar e a pessoa olha). */
export const PAUSE_AFTER_ARRIVAL: DelaySpec = { medianMs: 1_000, sigma: 0.5, minMs: 400, maxMs: 4_000 };

/** Entre dois passos de rolagem da roda (a pessoa olha a grade e rola de novo). O ritmo entre pedidos é do governador. */
export const PAUSE_BETWEEN_SCROLL_STEPS: DelaySpec = { medianMs: 350, sigma: 0.4, minMs: 150, maxMs: 800 };
/** Depois do último passo de rolagem (a página reage: pede a próxima página da lista). */
export const PAUSE_AFTER_SCROLL_STEPS: DelaySpec = { medianMs: 350, sigma: 0.35, minMs: 150, maxMs: 800 };

/**
 * Busca (sessão 2.4). Depois do clique na caixa, antes de olhar se o foco chegou (a caixa abre e a pessoa vê o cursor).
 */
export const PAUSE_AFTER_SEARCH_CLICK: DelaySpec = { medianMs: 400, sigma: 0.35, minMs: 200, maxMs: 1_000 };
/** Depois de apagar o texto que já estava na caixa, antes da primeira tecla. */
export const PAUSE_AFTER_SEARCH_CLEAR: DelaySpec = { medianMs: 350, sigma: 0.35, minMs: 150, maxMs: 900 };
/** Entre duas teclas da busca: digitação comum (mediana 140 ms). */
export const PAUSE_BETWEEN_KEYS: DelaySpec = { medianMs: 140, sigma: 0.4, minMs: 60, maxMs: 450 };
/** Hesitação ocasional entre duas teclas (a pessoa pensa ou confere o que escreveu), com a chance KEY_HESITATION_CHANCE. */
export const PAUSE_KEY_HESITATION: DelaySpec = { medianMs: 650, sigma: 0.35, minMs: 400, maxMs: 1_200 };
/**
 * Da caixa aos resultados (sessão 2.7): antes do Enter na caixa (a pessoa olha as sugestões e confirma). Antes do clique na
 * sugestão vale PAUSE_BEFORE_CLICK.
 */
export const PAUSE_BEFORE_ENTER: DelaySpec = { medianMs: 600, sigma: 0.4, minMs: 250, maxMs: 1_800 };
/** Chance de uma tecla vir depois de uma hesitação (PAUSE_KEY_HESITATION) em vez da pausa comum. */
export const KEY_HESITATION_CHANCE = 0.05;

/**
 * Escrever uma mensagem (sessão 6.1). Entre duas teclas; depois de um espaço ou de uma pontuação a pessoa demora mais, e de vez em quando
 * para para pensar. outreach.typing.speed divide todas.
 */
export const PAUSE_WRITING: DelaySpec = { medianMs: 130, sigma: 0.45, minMs: 50, maxMs: 500 };
export const PAUSE_WRITING_WORD: DelaySpec = { medianMs: 190, sigma: 0.45, minMs: 80, maxMs: 800 };
export const PAUSE_WRITING_SENTENCE: DelaySpec = { medianMs: 480, sigma: 0.45, minMs: 200, maxMs: 1_800 };
export const PAUSE_WRITING_THINK: DelaySpec = { medianMs: 1_300, sigma: 0.5, minMs: 600, maxMs: 4_000 };
export const WRITING_THINK_CHANCE = 0.02;
/** Percebe o erro de digitação antes de apagar. */
export const PAUSE_WRITING_TYPO: DelaySpec = { medianMs: 350, sigma: 0.4, minMs: 150, maxMs: 1_200 };
/** Relê a mensagem antes de enviar. */
export const PAUSE_BEFORE_SEND: DelaySpec = { medianMs: 1_500, sigma: 0.4, minMs: 700, maxMs: 5_000 };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

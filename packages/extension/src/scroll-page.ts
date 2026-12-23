// Rolagem humana no content script (sessão 2.2), sem APIs do Chrome: rola o documento em passos de roda (700 a 1000 px,
// sorteados), cada um suave, com pausas curtas entre eles e uma no fim para a página reagir (a lista pede a próxima página).
// Nenhum clique, nenhuma tecla e nenhum seletor: só a posição de rolagem do documento. O DOM entra por ScrollPage
// (testável sem layout). O intervalo entre um pedido e outro (2 a 3,5 s observados) é do governador do daemon.
import { SCROLL_MAX_STEPS, SCROLL_MAX_TIMEOUT_MS, SCROLL_STEP_MAX_PX, SCROLL_STEP_MIN_PX } from '@insta/shared/constants';
import { PAUSE_AFTER_SCROLL_STEPS, PAUSE_BETWEEN_SCROLL_STEPS, randomDelay, sleep } from './pause';
import type { DelaySpec } from './pause';
import { COMMENT_LINK, findConnectionsDialog, findLikersDialog } from './selectors';
import type { ElementLike } from './selectors';

export interface ScrollPage {
  /** Posição vertical do documento (window.scrollY). */
  scrollY(): number;
  /** Altura da janela (window.innerHeight). */
  viewportHeight(): number;
  /** Altura do documento (scrollingElement.scrollHeight). */
  documentHeight(): number;
  /** Rola o documento top px para baixo, suave (window.scrollBy com behavior smooth). */
  scrollBy(top: number): void;
  /** A página está visível (document.visibilityState). */
  visible(): boolean;
  sleep(ms: number): Promise<void>;
  delay(spec: DelaySpec): number;
  /** Sorteio em [0, 1) para o tamanho do passo. */
  random(): number;
  now(): number;
}

/** Fim do documento com esta folga (px): o rodapé e o carregador da lista ficam abaixo da última linha. */
export const SCROLL_BOTTOM_MARGIN_PX = 100;
/** Folga entre a última pausa e o fim do prazo (a resposta precisa caber). */
export const SCROLL_REPLY_RESERVE_MS = 50;
/** Menos que isto até o prazo: não começa um passo (a rolagem suave não terminaria a tempo). */
export const SCROLL_MIN_STEP_ROOM_MS = 400;
/** Espera a rolagem suave parar: lê scrollY neste intervalo até duas leituras iguais, por no máximo SCROLL_SETTLE_MAX_MS. */
export const SCROLL_SETTLE_POLL_MS = 100;
export const SCROLL_SETTLE_MAX_MS = 1_500;
/** A rolagem suave pode levar um quadro ou dois para começar: parada antes disto não conta. */
export const SCROLL_SETTLE_MIN_MS = 200;

export interface ScrollAnswer {
  /** Pixels rolados (diferença de scrollY do início ao fim). */
  moved: number;
  atBottom: boolean;
  visible: boolean;
  /** Passos feitos. */
  steps: number;
}

/**
 * Recusa sem agir: prazo curto demais para um passo, outra rolagem em andamento nesta aba, ou (list) a lista pedida não está na
 * tela.
 */
export interface ScrollRefusal {
  error: 'TIMEOUT' | 'BUSY' | 'NO_LIST';
}

export const SCROLL_LISTS = ['comments', 'likers', 'followers', 'following'] as const;
export type ScrollListName = (typeof SCROLL_LISTS)[number];

export interface ScrollOptions {
  /** Passos (1 a SCROLL_MAX_STEPS). */
  steps: number;
  /** Prazo (ms a partir de agora): as pausas encolhem para caber; sem espaço para o primeiro passo = TIMEOUT sem rolar. */
  budgetMs: number;
  /**
   * Rola uma lista do post aberto em vez do documento: os comentários (sessão 4.1) ou o diálogo de quem curtiu (sessão 4.2),
   * ou o diálogo de seguidores ou de seguindo do perfil aberto (sessão 4.3). */
  list?: ScrollListName;
}

/** Tamanho de um passo: inteiro entre SCROLL_STEP_MIN_PX e SCROLL_STEP_MAX_PX. */
export function stepPx(random: () => number): number {
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.min(SCROLL_STEP_MAX_PX, Math.round(SCROLL_STEP_MIN_PX + r * (SCROLL_STEP_MAX_PX - SCROLL_STEP_MIN_PX)));
}

/** Chegou ao fim do documento (com a folga SCROLL_BOTTOM_MARGIN_PX). */
export function atBottom(page: ScrollPage): boolean {
  return page.scrollY() + page.viewportHeight() >= page.documentHeight() - SCROLL_BOTTOM_MARGIN_PX;
}

/**
 * Rola como pessoa: steps passos de roda, o primeiro na hora, os seguintes depois de a rolagem anterior parar e de uma
 * pausa curta (para antes se o documento já chegou ao fim), e no fim uma pausa curta e a espera de a rolagem parar. Nunca
 * passa do prazo: as pausas encolhem e um passo sem espaço não começa.
 */
export async function performScroll(page: ScrollPage, opts: ScrollOptions): Promise<ScrollAnswer | ScrollRefusal> {
  const deadline = page.now() + opts.budgetMs;
  const room = () => deadline - page.now() - SCROLL_REPLY_RESERVE_MS;
  if (room() < SCROLL_MIN_STEP_ROOM_MS) return { error: 'TIMEOUT' };
  const pause = async (spec: DelaySpec) => {
    const d = Math.max(0, Math.min(page.delay(spec), room()));
    if (d > 0) await page.sleep(d);
  };
  // Espera a rolagem suave parar (duas leituras iguais seguidas), sem passar do prazo.
  const settle = async () => {
    const began = page.now();
    const until = Math.min(began + SCROLL_SETTLE_MAX_MS, deadline - SCROLL_REPLY_RESERVE_MS);
    let last = page.scrollY();
    while (page.now() + SCROLL_SETTLE_POLL_MS <= until) {
      await page.sleep(SCROLL_SETTLE_POLL_MS);
      const y = page.scrollY();
      if (y === last && page.now() - began >= SCROLL_SETTLE_MIN_MS) return;
      last = y;
    }
  };
  const startY = page.scrollY();
  const steps = Math.max(1, Math.min(SCROLL_MAX_STEPS, Math.floor(opts.steps)));
  let done = 0;
  for (let i = 0; i < steps; i++) {
    if (i > 0) {
      await settle();
      if (atBottom(page)) break;
      await pause(PAUSE_BETWEEN_SCROLL_STEPS);
      if (room() < SCROLL_MIN_STEP_ROOM_MS) break;
    }
    page.scrollBy(stepPx(() => page.random()));
    done++;
  }
  await pause(PAUSE_AFTER_SCROLL_STEPS);
  await settle();
  return { moved: Math.round(page.scrollY() - startY), atBottom: atBottom(page), visible: page.visible(), steps: done };
}

/**
 * Rolador da aba com trava: uma segunda rolagem enquanto outra não terminou responde BUSY sem agir. lists: as listas do post aberto,
 * achadas na hora (null = não está na tela).
 */
export function createScroller(document: ScrollPage, lists: Partial<Record<ScrollListName, () => ScrollPage | null>> = {}): (opts: ScrollOptions) => Promise<ScrollAnswer | ScrollRefusal> {
  let busy = false;
  return async (opts) => {
    if (busy) return { error: 'BUSY' };
    const page = opts.list === undefined ? document : (lists[opts.list]?.() ?? null);
    if (page === null) return { error: 'NO_LIST' };
    busy = true;
    try {
      return await performScroll(page, opts);
    } finally {
      busy = false;
    }
  };
}

/** Pedido SCROLL_GO do service worker: { steps, budgetMs, list? }. null se fora do formato. */
export function parseScrollRequest(raw: unknown): ScrollOptions | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { steps, budgetMs, list } = raw as { steps?: unknown; budgetMs?: unknown; list?: unknown };
  if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 1 || steps > SCROLL_MAX_STEPS) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > SCROLL_MAX_TIMEOUT_MS) return null;
  if (list !== undefined && !(SCROLL_LISTS as readonly unknown[]).includes(list)) return null;
  return { steps, budgetMs, ...(list !== undefined ? { list: list as ScrollListName } : {}) };
}

/** ScrollPage sobre o documento de verdade (a página do perfil rola o documento). */
export function domScrollPage(win: Window & typeof globalThis): ScrollPage {
  const doc = win.document;
  return {
    scrollY: () => win.scrollY,
    viewportHeight: () => win.innerHeight,
    documentHeight: () => (doc.scrollingElement ?? doc.documentElement).scrollHeight,
    scrollBy: (top) => win.scrollBy({ top, left: 0, behavior: 'smooth' }),
    visible: () => doc.visibilityState === 'visible',
    sleep,
    delay: (spec) => randomDelay(spec),
    random: () => Math.random(),
    now: () => Date.now(),
  };
}

/**
 * ScrollPage sobre a lista de comentários do post aberto (sessão 4.1): o contêiner com barra de rolagem própria em volta dos
 * comentários (findCommentsList) ou, num layout em que ela não tem uma, o documento. null = nenhum comentário na tela.
 */
export function domCommentsPage(win: Window & typeof globalThis): ScrollPage | null {
  const doc = win.document;
  const first = doc.querySelector(COMMENT_LINK);
  if (first === null) return null;
  const el = scrollerOf(win, first);
  return el === null ? domScrollPage(win) : elementScrollPage(win, el);
}

/**
 * ScrollPage sobre o diálogo de quem curtiu o post (sessão 4.2): o contêiner com barra de rolagem dentro dele ou, numa lista que cabe
 * inteira, o próprio diálogo (não anda, já no fim). null = o diálogo não está aberto. Só rola: nada nele é clicado.
 */
export function domLikersPage(win: Window & typeof globalThis): ScrollPage | null {
  return dialogPage(win, findLikersDialog(win.document));
}

/** ScrollPage sobre o diálogo de seguidores ou de seguindo (sessão 4.3), como domLikersPage. */
export function domConnectionsListPage(win: Window & typeof globalThis, list: 'followers' | 'following'): ScrollPage | null {
  return dialogPage(win, findConnectionsDialog(win.document, list));
}

function dialogPage(win: Window & typeof globalThis, found: ElementLike | null): ScrollPage | null {
  const dialog = found as Element | null;
  if (dialog === null) return null;
  return elementScrollPage(win, [dialog, ...Array.from(dialog.querySelectorAll('div'))].find((d) => scrolls(win, d)) ?? dialog);
}

function elementScrollPage(win: Window & typeof globalThis, el: Element): ScrollPage {
  return {
    ...domScrollPage(win),
    scrollY: () => el.scrollTop,
    viewportHeight: () => el.clientHeight,
    documentHeight: () => el.scrollHeight,
    scrollBy: (top) => el.scrollBy({ top, left: 0, behavior: 'smooth' }),
  };
}

/** O elemento tem barra de rolagem própria: conteúdo maior que ele e overflow-y auto ou scroll. */
function scrolls(win: Window & typeof globalThis, el: Element): boolean {
  return el.scrollHeight > el.clientHeight && /^(?:auto|scroll)$/.test(win.getComputedStyle(el).overflowY);
}

/** O ancestral mais próximo que rola (conteúdo maior que ele e overflow-y auto ou scroll), sem contar o documento; null = nenhum. */
export function scrollerOf(win: Window & typeof globalThis, el: Element): Element | null {
  const root = win.document.scrollingElement ?? win.document.documentElement;
  for (let p = el.parentElement; p !== null && p !== root && p !== win.document.body; p = p.parentElement) {
    if (scrolls(win, p)) return p;
  }
  return null;
}

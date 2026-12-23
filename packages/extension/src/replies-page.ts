// Abrir as respostas de um comentário no content script (sessão 4.1), sem APIs do Chrome: acha o botão "Ver N respostas" do
// comentário pedido (findRepliesButton, só selectors.ts conhece o DOM), rola até ele e clica como pessoa. É o único clique que a
// extensão dá na área de comentários. O botão é achado de novo logo antes do clique: se a lista mudou, nada é clicado. O DOM entra
// por RepliesPage (testável com a medição injetada).
import { IG_COMMENT_ID_PATTERN, IG_SHORTCODE_PATTERN, REPLIES_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import { dispatchClick, domNavigatePage, inViewport, isRendered } from './navigate-page';
import type { Measure } from './navigate-page';
import { PAUSE_AFTER_SCROLL, PAUSE_BEFORE_CLICK, randomDelay, sleep } from './pause';
import type { DelaySpec } from './pause';
import { findRepliesButton, openPostOf } from './selectors';

export interface RepliesPage<E> {
  /** O post aberto (/p/<shortcode>/), ou null em qualquer outra página. */
  shortcode(): string | null;
  /** O botão de respostas do comentário deste post agora, ou null. */
  button(shortcode: string, commentId: string): E | null;
  measure(el: E): Measure;
  scrollIntoView(el: E): void;
  click(el: E): void;
  visible(): boolean;
  sleep(ms: number): Promise<void>;
  delay(spec: DelaySpec): number;
  now(): number;
}

export interface RepliesRequest {
  shortcode: string;
  commentId: string;
  /** Prazo (ms a partir de agora): as pausas inteiras precisam caber; se comerem o prazo, TIMEOUT sem clicar. */
  budgetMs: number;
}
export interface RepliesAnswer {
  visible: boolean;
}
/** Recusa sem clicar. */
export interface RepliesRefusal {
  error: 'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_REPLIES';
}

/** Folga entre a última pausa e o fim do prazo. */
export const REPLIES_REPLY_RESERVE_MS = 50;
/** Espaço mínimo para as pausas e o clique. */
export const REPLIES_MIN_ACT_MS = 600;

export async function performReplies<E>(page: RepliesPage<E>, req: RepliesRequest): Promise<RepliesAnswer | RepliesRefusal> {
  const deadline = page.now() + req.budgetMs;
  const room = () => deadline - page.now() - REPLIES_REPLY_RESERVE_MS;
  if (room() < REPLIES_MIN_ACT_MS) return { error: 'TIMEOUT' };
  const pause = async (spec: DelaySpec) => {
    const d = Math.max(0, Math.min(page.delay(spec), room()));
    if (d > 0) await page.sleep(d);
  };
  const find = (): { el: E } | RepliesRefusal => {
    if (page.shortcode() !== req.shortcode) return { error: 'WRONG_PAGE' };
    const el = page.button(req.shortcode, req.commentId);
    return el !== null && isRendered(page.measure(el)) ? { el } : { error: 'NO_REPLIES' };
  };
  const first = find();
  if ('error' in first) return first;
  page.scrollIntoView(first.el);
  await pause(PAUSE_AFTER_SCROLL);
  await pause(PAUSE_BEFORE_CLICK);
  if (room() <= 0) return { error: 'TIMEOUT' };
  const now = find();
  if ('error' in now) return now;
  if (!inViewport(page.measure(now.el))) return { error: 'NO_REPLIES' };
  page.click(now.el);
  return { visible: page.visible() };
}

/** Um pedido por vez nesta aba: o segundo responde BUSY sem agir. */
export function createRepliesOpener<E>(page: RepliesPage<E>): (req: RepliesRequest) => Promise<RepliesAnswer | RepliesRefusal> {
  let busy = false;
  return async (req) => {
    if (busy) return { error: 'BUSY' };
    busy = true;
    try {
      return await performReplies(page, req);
    } finally {
      busy = false;
    }
  };
}

/** Pedido REPLIES_GO do service worker, ou null se fora do formato. */
export function parseRepliesRequest(raw: unknown): RepliesRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { shortcode, commentId, budgetMs } = raw as Record<string, unknown>;
  if (typeof shortcode !== 'string' || !IG_SHORTCODE_PATTERN.test(shortcode)) return null;
  if (typeof commentId !== 'string' || !IG_COMMENT_ID_PATTERN.test(commentId)) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > REPLIES_MAX_TIMEOUT_MS) return null;
  return { shortcode, commentId, budgetMs };
}

/** RepliesPage sobre o DOM de verdade. */
export function domRepliesPage(win: Window & typeof globalThis): RepliesPage<Element> {
  const doc = win.document;
  const nav = domNavigatePage(win);
  return {
    shortcode: () => openPostOf(win.location.pathname),
    button: (shortcode, commentId) => findRepliesButton(doc, shortcode, commentId) as Element | null,
    measure: (el) => nav.measure(el as HTMLAnchorElement),
    scrollIntoView: (el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }),
    click: (el) => dispatchClick(el, win),
    visible: () => doc.visibilityState === 'visible',
    sleep,
    delay: (spec) => randomDelay(spec),
    now: () => Date.now(),
  };
}

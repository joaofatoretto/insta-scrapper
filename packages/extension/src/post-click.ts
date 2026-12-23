// Um clique num controle do post aberto (/p/<shortcode>/) ou do perfil aberto, como pessoa (sessões 4.1 a 4.3), sem APIs do Chrome: acha o controle, rola até
// ele, faz as pausas e o acha DE NOVO logo antes do clique: se a tela mudou, nada é clicado. Qual controle é decide quem chama
// (selectors.ts); aqui só o gesto. O DOM entra por ClickPage (testável com a medição injetada).
import { dispatchClick, domNavigatePage, inViewport, isRendered } from './navigate-page';
import type { Measure } from './navigate-page';
import { PAUSE_AFTER_SCROLL, PAUSE_BEFORE_CLICK, randomDelay, sleep } from './pause';
import type { DelaySpec } from './pause';
import { openPostOf } from './selectors';

export interface ClickPage<E> {
  measure(el: E): Measure;
  scrollIntoView(el: E): void;
  click(el: E): void;
  visible(): boolean;
  sleep(ms: number): Promise<void>;
  delay(spec: DelaySpec): number;
  now(): number;
}

export interface PostClickPage<E> extends ClickPage<E> {
  /** O post aberto (/p/<shortcode>/), ou null em qualquer outra página. */
  shortcode(): string | null;
}

export interface PostClickRequest {
  shortcode: string;
  /** Prazo (ms a partir de agora): as pausas inteiras precisam caber; se comerem o prazo, TIMEOUT sem clicar. */
  budgetMs: number;
}
export interface PostClickAnswer {
  visible: boolean;
}

/** Folga entre a última pausa e o fim do prazo. */
export const POST_CLICK_REPLY_RESERVE_MS = 50;
/** Espaço mínimo para as pausas e o clique. */
export const POST_CLICK_MIN_ACT_MS = 600;

/** O gesto no post aberto (as sessões 4.1 e 4.2). */
export function clickInPost<E, M extends string>(
  page: PostClickPage<E>, req: PostClickRequest, find: () => E | null, missing: M,
): Promise<PostClickAnswer | { error: 'TIMEOUT' | 'WRONG_PAGE' | M }> {
  return clickOnPage(page, req, () => page.shortcode() === req.shortcode, find, missing);
}

/** onPage: a aba está na página do controle; find: o controle agora, ou null (recusa com missing, sem clicar). */
export async function clickOnPage<E, M extends string>(
  page: ClickPage<E>, req: { budgetMs: number }, onPage: () => boolean, find: () => E | null, missing: M,
): Promise<PostClickAnswer | { error: 'TIMEOUT' | 'WRONG_PAGE' | M }> {
  const deadline = page.now() + req.budgetMs;
  const room = () => deadline - page.now() - POST_CLICK_REPLY_RESERVE_MS;
  if (room() < POST_CLICK_MIN_ACT_MS) return { error: 'TIMEOUT' };
  const pause = async (spec: DelaySpec) => {
    const d = Math.max(0, Math.min(page.delay(spec), room()));
    if (d > 0) await page.sleep(d);
  };
  const look = (): { el: E } | { error: 'WRONG_PAGE' | M } => {
    if (!onPage()) return { error: 'WRONG_PAGE' };
    const el = find();
    return el !== null && isRendered(page.measure(el)) ? { el } : { error: missing };
  };
  const first = look();
  if ('error' in first) return first;
  page.scrollIntoView(first.el);
  await pause(PAUSE_AFTER_SCROLL);
  await pause(PAUSE_BEFORE_CLICK);
  if (room() <= 0) return { error: 'TIMEOUT' };
  const now = look();
  if ('error' in now) return now;
  if (!inViewport(page.measure(now.el))) return { error: missing };
  page.click(now.el);
  return { visible: page.visible() };
}

/** Um pedido por vez nesta aba: o segundo responde BUSY sem agir. */
export function oneAtATime<Q, A>(act: (req: Q) => Promise<A>): (req: Q) => Promise<A | { error: 'BUSY' }> {
  let busy = false;
  return async (req) => {
    if (busy) return { error: 'BUSY' };
    busy = true;
    try {
      return await act(req);
    } finally {
      busy = false;
    }
  };
}

/** PostClickPage sobre o DOM de verdade. */
export function domPostClickPage(win: Window & typeof globalThis): PostClickPage<Element> {
  return { ...domClickPage(win), shortcode: () => openPostOf(win.location.pathname) };
}

/** ClickPage sobre o DOM de verdade. */
export function domClickPage(win: Window & typeof globalThis): ClickPage<Element> {
  const nav = domNavigatePage(win);
  return {
    measure: (el) => nav.measure(el as HTMLAnchorElement),
    scrollIntoView: (el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }),
    click: (el) => dispatchClick(el, win),
    visible: () => win.document.visibilityState === 'visible',
    sleep,
    delay: (spec) => randomDelay(spec),
    now: () => Date.now(),
  };
}

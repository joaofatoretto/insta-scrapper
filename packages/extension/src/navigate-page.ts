// Navegação humana no content script, sem APIs do Chrome: acha um link visível da SPA para o destino e clica nele (rolando
// até ele se preciso, com pausas), ou, sem link, usa location.assign. O DOM e a medição entram por NavigatePage (testável
// com DOM inventado: o jsdom não faz layout, então os testes injetam retângulo e estilo).
import { NAVIGATE_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import { navigableUrl, sameDestination } from '@insta/shared/navigation';
import { PAUSE_AFTER_SCROLL, PAUSE_BEFORE_CLICK, PAUSE_BEFORE_LOCATION, randomDelay, sleep } from './pause';
import { SELECTORS } from './selectors';
import type { DelaySpec } from './pause';

export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** O que a escolha do link precisa saber de um elemento. */
export interface Measure {
  rect: Box;
  /** getComputedStyle: display e visibility (a visibility já vem herdada). */
  display: string;
  visibility: string;
  viewport: { width: number; height: number };
}

export interface NavigatePage<E> {
  /** Links candidatos (SELECTORS.link). */
  links(): E[];
  /** href resolvido do link (absoluto), ou null. */
  href(el: E): string | null;
  measure(el: E): Measure;
  /** Rola até o elemento (suave, no centro). */
  scrollIntoView(el: E): void;
  click(el: E): void;
  assign(url: string): void;
  sleep(ms: number): Promise<void>;
  delay(spec: DelaySpec): number;
  /** Roda depois de a resposta sair (setTimeout 0): o service worker recebe a resposta antes de a página mudar. */
  defer(fn: () => void): void;
  now(): number;
}

/** Desenhado: tem tamanho e não está display:none nem visibility:hidden/collapse. */
export function isRendered(m: Measure): boolean {
  return m.rect.width > 0 && m.rect.height > 0 && m.display !== 'none' && m.visibility !== 'hidden' && m.visibility !== 'collapse';
}

/** O centro do elemento está dentro da janela (já na tela, sem rolar). */
export function inViewport(m: Measure): boolean {
  const cx = m.rect.left + m.rect.width / 2;
  const cy = m.rect.top + m.rect.height / 2;
  return cx >= 0 && cy >= 0 && cx <= m.viewport.width && cy <= m.viewport.height;
}

/**
 * Link visível cujo href resolvido aponta para o destino (sameDestination: origem e caminho, barra final indiferente, query
 * igual se o destino tiver query). Prefere um já na tela; senão o primeiro desenhado (dá para rolar até ele).
 */
export function findLink<E>(page: NavigatePage<E>, target: string): { el: E; inView: boolean } | null {
  let offscreen: E | null = null;
  for (const el of page.links()) {
    const href = page.href(el);
    if (!href || !sameDestination(href, target)) continue;
    const m = page.measure(el);
    if (!isRendered(m)) continue;
    if (inViewport(m)) return { el, inView: true };
    offscreen ??= el;
  }
  return offscreen === null ? null : { el: offscreen, inView: false };
}

export interface NavigateAnswer {
  method: 'click' | 'location';
  /** Pausas e rolagem antes da ação (o service worker não conta isso no tempo da navegação). */
  pausedMs: number;
}

/** Recusa sem agir: prazo acabou antes da ação, ou outra navegação em andamento nesta aba. */
export interface NavigateRefusal {
  error: 'TIMEOUT' | 'BUSY';
}

export interface PerformOptions {
  /** Ignora links e vai direto por location (fallback do service worker quando o clique não levou a nada). */
  forceLocation?: boolean;
  /** Prazo para agir (ms a partir de agora): as pausas encolhem para caber; acabou antes da ação = TIMEOUT sem agir. */
  budgetMs?: number;
}

/** Folga mínima entre a última pausa e o fim do prazo (a ação e a resposta precisam caber). */
export const ACTION_RESERVE_MS = 50;

/**
 * Leva a página ao destino como pessoa: link visível (rola até ele e pausa se estiver fora da tela; pausa antes de clicar)
 * ou, sem link, pausa e location.assign. A ação roda depois de a resposta sair (defer). Com prazo, as pausas encolhem
 * para caber e, se o prazo acabar antes da ação, nada acontece (TIMEOUT).
 */
export async function performNavigate<E>(page: NavigatePage<E>, url: string, opts: PerformOptions = {}): Promise<NavigateAnswer | NavigateRefusal> {
  const deadline = opts.budgetMs === undefined ? Number.POSITIVE_INFINITY : page.now() + opts.budgetMs;
  let paused = 0;
  const pause = async (spec: DelaySpec) => {
    const room = deadline - page.now() - ACTION_RESERVE_MS;
    const d = Math.max(0, Math.min(page.delay(spec), room));
    paused += d;
    await page.sleep(d);
  };
  const late = () => page.now() > deadline - ACTION_RESERVE_MS;
  const link = opts.forceLocation ? null : findLink(page, url);
  if (link) {
    if (!link.inView) {
      page.scrollIntoView(link.el);
      await pause(PAUSE_AFTER_SCROLL);
    }
    // O DOM da SPA pode ter mudado durante a pausa: só clica se o link ainda estiver desenhado.
    if (isRendered(page.measure(link.el))) {
      await pause(PAUSE_BEFORE_CLICK);
      if (late()) return { error: 'TIMEOUT' };
      const el = link.el;
      page.defer(() => page.click(el));
      return { method: 'click', pausedMs: paused };
    }
  }
  await pause(PAUSE_BEFORE_LOCATION);
  if (late()) return { error: 'TIMEOUT' };
  page.defer(() => page.assign(url));
  return { method: 'location', pausedMs: paused };
}

/**
 * Navegador da aba com trava: uma segunda navegação enquanto outra não terminou a ação responde BUSY sem agir.
 * A trava sai quando a ação (clique ou location) roda, ou quando a navegação desiste.
 */
export function createNavigator<E>(page: NavigatePage<E>): (url: string, opts?: PerformOptions) => Promise<NavigateAnswer | NavigateRefusal> {
  let busy = false;
  return async (url, opts = {}) => {
    if (busy) return { error: 'BUSY' };
    busy = true;
    const release = () => {
      busy = false;
    };
    const guarded: NavigatePage<E> = {
      ...page,
      defer: (fn) =>
        page.defer(() => {
          try {
            fn();
          } finally {
            release();
          }
        }),
    };
    try {
      const out = await performNavigate(guarded, url, opts);
      if ('error' in out) release();
      return out;
    } catch (err) {
      release();
      throw err;
    }
  };
}

/** URL do pedido; null se não for navegável (outra origem, caminho bloqueado). */
export function parseNavigateUrl(raw: unknown): string | null {
  return typeof raw === 'string' ? navigableUrl(raw) : null;
}

export interface NavigateRequest {
  url: string;
  forceLocation: boolean;
  budgetMs: number;
}

/** Pedido NAV_GO do service worker: { url, mode?: 'location', budgetMs }. null se fora do formato. */
export function parseNavigateRequest(raw: unknown): NavigateRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as { url?: unknown; mode?: unknown; budgetMs?: unknown };
  const url = parseNavigateUrl(r.url);
  if (!url) return null;
  if (r.mode !== undefined && r.mode !== 'location') return null;
  const b = r.budgetMs;
  if (typeof b !== 'number' || !Number.isInteger(b) || b < 1 || b > NAVIGATE_MAX_TIMEOUT_MS) return null;
  return { url, forceLocation: r.mode === 'location', budgetMs: b };
}

/**
 * Clique sintético no centro do elemento: pointer/mouse over, down, up e click, com coordenadas. Os eventos têm
 * isTrusted false (follow-up para as sessões de ações e do governador; aqui só navegação).
 */
export function dispatchClick(el: Element, win: Window & typeof globalThis): void {
  const r = el.getBoundingClientRect();
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    clientX: Math.round(r.left + r.width / 2),
    clientY: Math.round(r.top + r.height / 2),
    button: 0,
  };
  const Pointer = typeof win.PointerEvent === 'function' ? win.PointerEvent : win.MouseEvent;
  el.dispatchEvent(new Pointer('pointerover', { ...base, pointerType: 'mouse' } as PointerEventInit));
  el.dispatchEvent(new win.MouseEvent('mouseover', base));
  el.dispatchEvent(new Pointer('pointerdown', { ...base, pointerType: 'mouse', buttons: 1 } as PointerEventInit));
  el.dispatchEvent(new win.MouseEvent('mousedown', { ...base, buttons: 1 }));
  if (el instanceof win.HTMLElement) el.focus({ preventScroll: true });
  el.dispatchEvent(new Pointer('pointerup', { ...base, pointerType: 'mouse' } as PointerEventInit));
  el.dispatchEvent(new win.MouseEvent('mouseup', base));
  el.dispatchEvent(new win.MouseEvent('click', { ...base, detail: 1 }));
}

/** NavigatePage sobre o DOM de verdade (o content script usa esta; os testes injetam a medição). */
export function domNavigatePage(win: Window & typeof globalThis): NavigatePage<HTMLAnchorElement> {
  const doc = win.document;
  return {
    // Nunca um link de um diálogo: nas listas de pessoas só se rola, e um diálogo inesperado é do usuário.
    links: () => Array.from(doc.querySelectorAll<HTMLAnchorElement>(SELECTORS.link)).filter((a) => a.closest('[role="dialog"]') === null),
    href: (a) => {
      try {
        return new URL(a.getAttribute('href') ?? '', doc.baseURI).href;
      } catch {
        return null;
      }
    },
    measure: (el) => {
      const r = el.getBoundingClientRect();
      const s = win.getComputedStyle(el);
      return {
        rect: { top: r.top, left: r.left, width: r.width, height: r.height },
        display: s.display,
        visibility: s.visibility,
        viewport: { width: win.innerWidth, height: win.innerHeight },
      };
    },
    scrollIntoView: (el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }),
    click: (el) => dispatchClick(el, win),
    assign: (url) => win.location.assign(url),
    sleep,
    delay: (spec) => randomDelay(spec),
    defer: (fn) => void win.setTimeout(fn, 0),
    now: () => Date.now(),
  };
}

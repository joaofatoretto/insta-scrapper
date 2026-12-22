import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  ACTION_RESERVE_MS, createNavigator, dispatchClick, domNavigatePage, findLink, inViewport, isRendered, parseNavigateRequest, parseNavigateUrl,
  performNavigate,
} from '../src/navigate-page';
import type { Measure, NavigatePage } from '../src/navigate-page';
import { PAUSE_AFTER_SCROLL, PAUSE_BEFORE_CLICK, PAUSE_BEFORE_LOCATION, randomDelay } from '../src/pause';
import type { DelaySpec } from '../src/pause';
import { SELECTORS } from '../src/selectors';

const IG = 'https://www.instagram.com';
const VIEW = { width: 1_000, height: 800 };

describe('randomDelay (pausas log-normais)', () => {
  const spec: DelaySpec = { medianMs: 1_000, sigma: 0.5, minMs: 300, maxMs: 3_000 };
  it('RNG fixo: mediana quando z = 0, e sempre dentro dos limites', () => {
    // u1 = 1 - 0 = 1 -> ln 1 = 0 -> z = 0 -> a mediana.
    expect(randomDelay(spec, () => 0)).toBe(1_000);
    let seed = 42;
    const lcg = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    const xs = Array.from({ length: 2_000 }, () => randomDelay(spec, lcg));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(300);
    expect(Math.max(...xs)).toBeLessThanOrEqual(3_000);
    expect(xs.every(Number.isInteger)).toBe(true);
    const sorted = [...xs].sort((a, b) => a - b);
    const median = sorted[1_000]!;
    expect(median).toBeGreaterThan(850);
    expect(median).toBeLessThan(1_150);
    // Extremos presos no mínimo e no máximo.
    expect(randomDelay(spec, () => 0.9999999999)).toBeGreaterThanOrEqual(300);
    expect(randomDelay({ ...spec, sigma: 50 }, () => 0.5)).toBe(300);
  });
  it('as pausas definidas têm limites coerentes', () => {
    for (const s of [PAUSE_AFTER_SCROLL, PAUSE_BEFORE_CLICK, PAUSE_BEFORE_LOCATION]) {
      expect(s.minMs).toBeLessThanOrEqual(s.medianMs);
      expect(s.medianMs).toBeLessThanOrEqual(s.maxMs);
    }
    // Pessoa rápida (sessão 2.9).
    expect(PAUSE_BEFORE_CLICK).toEqual({ medianMs: 550, sigma: 0.45, minMs: 200, maxMs: 2_000 });
    expect(PAUSE_AFTER_SCROLL).toEqual({ medianMs: 700, sigma: 0.35, minMs: 300, maxMs: 2_000 });
    expect(PAUSE_BEFORE_LOCATION).toEqual({ medianMs: 800, sigma: 0.45, minMs: 300, maxMs: 2_500 });
  });
});

/** Página inventada; a medição (que o jsdom não faz) vem de data-* no próprio link. */
function fakePage(html: string, url = IG + '/') {
  const dom = new JSDOM('<!doctype html><html><body>' + html + '</body></html>', { url });
  const win = dom.window as unknown as Window & typeof globalThis;
  const log: string[] = [];
  const deferred: (() => void)[] = [];
  let clock = 1_000;
  const real = domNavigatePage(win);
  const page: NavigatePage<HTMLAnchorElement> = {
    ...real,
    measure: (el): Measure => {
      const [top, left, width, height] = (el.dataset.rect ?? '0,0,0,0').split(',').map(Number) as [number, number, number, number];
      return { rect: { top, left, width, height }, display: el.dataset.display ?? 'inline', visibility: el.dataset.visibility ?? 'visible', viewport: VIEW };
    },
    scrollIntoView: (el) => {
      log.push('scroll:' + el.id);
      el.dataset.rect = '300,10,100,20';
    },
    click: (el) => log.push('click:' + el.id),
    assign: (u) => log.push('assign:' + u),
    sleep: async (ms) => {
      log.push('sleep:' + ms);
      clock += ms;
    },
    now: () => clock,
    delay: (spec) => (spec === PAUSE_BEFORE_CLICK ? 11 : spec === PAUSE_AFTER_SCROLL ? 22 : 33),
    defer: (fn) => void deferred.push(fn),
  };
  return { win, page, log, flush: () => deferred.splice(0).forEach((f) => f()) };
}

const ON = 'data-rect="100,10,80,20"';
const BELOW = 'data-rect="2000,10,80,20"';

describe('findLink', () => {
  it('acha o link visível para o destino (barra final indiferente; href relativo ou absoluto)', () => {
    const { page } = fakePage('<a id="a" href="/outro/" ' + ON + '>x</a><a id="b" href="/perfil_inventado" ' + ON + '>y</a>');
    expect(findLink(page, IG + '/perfil_inventado/')?.el.id).toBe('b');
    const abs = fakePage('<a id="c" href="' + IG + '/perfil_inventado/" ' + ON + '>y</a>');
    expect(findLink(abs.page, IG + '/perfil_inventado')).toMatchObject({ inView: true });
  });
  it('ignora oculto (sem tamanho, display:none, visibility:hidden) e outra origem', () => {
    const { page } = fakePage(
      '<a id="z" href="/p/" data-rect="100,10,0,0">a</a>' +
        '<a id="n" href="/p/" ' + ON + ' data-display="none">b</a>' +
        '<a id="h" href="/p/" ' + ON + ' data-visibility="hidden">c</a>' +
        '<a id="e" href="https://evil.example/p/" ' + ON + '>d</a>',
    );
    expect(findLink(page, IG + '/p/')).toBeNull();
  });
  it('prefere um já na tela; senão um fora da tela (para rolar até ele)', () => {
    const both = fakePage('<a id="longe" href="/p/" ' + BELOW + '>a</a><a id="perto" href="/p/" ' + ON + '>b</a>');
    expect(findLink(both.page, IG + '/p/')).toMatchObject({ inView: true, el: { id: 'perto' } });
    const far = fakePage('<a id="longe" href="/p/" ' + BELOW + '>a</a>');
    expect(findLink(far.page, IG + '/p/')).toMatchObject({ inView: false, el: { id: 'longe' } });
  });
  it('destino com query: só casa link com a mesma query; sem query no destino, a do link não importa', () => {
    const { page } = fakePage('<a id="q1" href="/explore/search/?q=a" ' + ON + '>a</a><a id="q2" href="/explore/search/?q=b" ' + ON + '>b</a>');
    expect(findLink(page, IG + '/explore/search/?q=b')?.el.id).toBe('q2');
    expect(findLink(page, IG + '/explore/search/?q=c')).toBeNull();
    expect(findLink(page, IG + '/explore/search/')?.el.id).toBe('q1');
  });
  it('isRendered e inViewport', () => {
    const m = (top: number, extra: Partial<Measure> = {}): Measure => ({ rect: { top, left: 10, width: 10, height: 10 }, display: 'block', visibility: 'visible', viewport: VIEW, ...extra });
    expect(isRendered(m(0))).toBe(true);
    expect(isRendered(m(0, { visibility: 'collapse' }))).toBe(false);
    expect(inViewport(m(100))).toBe(true);
    expect(inViewport(m(-100))).toBe(false);
    expect(inViewport(m(900))).toBe(false);
  });
  it('o seletor de links está em selectors.ts', () => {
    expect(SELECTORS.link).toBe('a[href]');
  });
});

describe('performNavigate', () => {
  it('link na tela: pausa, responde e só depois clica', async () => {
    const f = fakePage('<a id="p" href="/p/" ' + ON + '>a</a>');
    expect(await performNavigate(f.page, IG + '/p/')).toEqual({ method: 'click', pausedMs: 11 });
    expect(f.log).toEqual(['sleep:11']);
    f.flush();
    expect(f.log).toEqual(['sleep:11', 'click:p']);
  });
  it('link fora da tela: rola até ele (suave), pausa, pausa de novo e clica', async () => {
    const f = fakePage('<a id="p" href="/p/" ' + BELOW + '>a</a>');
    expect(await performNavigate(f.page, IG + '/p/')).toEqual({ method: 'click', pausedMs: 33 });
    f.flush();
    expect(f.log).toEqual(['scroll:p', 'sleep:22', 'sleep:11', 'click:p']);
  });
  it('sem link visível: pausa e usa location.assign (depois da resposta)', async () => {
    const f = fakePage('<a id="o" href="/outro/" ' + ON + '>a</a>');
    expect(await performNavigate(f.page, IG + '/p/')).toEqual({ method: 'location', pausedMs: 33 });
    expect(f.log).toEqual(['sleep:33']);
    f.flush();
    expect(f.log).toEqual(['sleep:33', 'assign:' + IG + '/p/']);
  });
  it('o link some durante a rolagem: cai para location; forceLocation ignora o link', async () => {
    const f = fakePage('<a id="p" href="/p/" ' + BELOW + '>a</a>');
    f.page.scrollIntoView = (el) => {
      el.dataset.display = 'none';
    };
    expect(await performNavigate(f.page, IG + '/p/')).toMatchObject({ method: 'location' });
    const g = fakePage('<a id="p" href="/p/" ' + ON + '>a</a>');
    expect(await performNavigate(g.page, IG + '/p/', { forceLocation: true })).toMatchObject({ method: 'location' });
  });
  it('com prazo: as pausas encolhem para caber; sem tempo para agir, TIMEOUT e nenhuma ação', async () => {
    const f = fakePage('<a id="p" href="/p/" ' + BELOW + '>a</a>');
    // Pausas pedidas: 22 (rolagem) + 11 (clique); prazo 25 ms: a segunda encolhe para caber antes da folga.
    expect(await performNavigate(f.page, IG + '/p/', { budgetMs: 25 + ACTION_RESERVE_MS })).toEqual({ method: 'click', pausedMs: 25 });
    expect(f.log).toEqual(['scroll:p', 'sleep:22', 'sleep:3']);
    const g = fakePage('<a id="p" href="/p/" ' + ON + '>a</a>');
    g.page.sleep = async (ms) => {
      g.log.push('sleep:' + ms);
    };
    let t = 0;
    g.page.now = () => (t += 40);
    expect(await performNavigate(g.page, IG + '/p/', { budgetMs: 60 })).toEqual({ error: 'TIMEOUT' });
    g.flush();
    expect(g.log.filter((l) => l.startsWith('click') || l.startsWith('assign'))).toEqual([]);
    const h = fakePage('');
    expect(await performNavigate(h.page, IG + '/p/', { budgetMs: 1 })).toEqual({ error: 'TIMEOUT' });
    h.flush();
    expect(h.log).toEqual(['sleep:0']);
  });
  it('trava por aba: uma segunda navegação antes da ação da primeira responde BUSY; depois da ação, libera', async () => {
    const f = fakePage('<a id="p" href="/p/" ' + ON + '>a</a>');
    let release!: () => void;
    f.page.sleep = () => new Promise<void>((r) => (release = r));
    const nav = createNavigator(f.page);
    const first = nav(IG + '/p/');
    expect(await nav(IG + '/p/')).toEqual({ error: 'BUSY' });
    release();
    expect(await first).toMatchObject({ method: 'click' });
    expect(await nav(IG + '/p/').then((r) => r)).toEqual({ error: 'BUSY' }); // a ação ainda não rodou (defer)
    f.flush();
    f.page.sleep = async () => {};
    expect(await nav(IG + '/p/')).toMatchObject({ method: 'click' });
    // Desistência (TIMEOUT) também libera.
    const g = fakePage('');
    const nav2 = createNavigator(g.page);
    expect(await nav2(IG + '/p/', { budgetMs: 1 })).toEqual({ error: 'TIMEOUT' });
    expect(await nav2(IG + '/p/', { budgetMs: 10_000 })).toMatchObject({ method: 'location' });
  });
  it('parseNavigateRequest: URL navegável, mode só location, prazo obrigatório', () => {
    expect(parseNavigateRequest({ url: IG + '/p/', budgetMs: 100 })).toEqual({ url: IG + '/p/', forceLocation: false, budgetMs: 100 });
    expect(parseNavigateRequest({ url: IG + '/p/', budgetMs: 100, mode: 'location' })).toMatchObject({ forceLocation: true });
    for (const bad of [{ url: IG + '/p/' }, { url: IG + '/p/', budgetMs: 0 }, { url: IG + '/p/', budgetMs: 100, mode: 'x' }, { url: IG + '/accounts/logout/', budgetMs: 100 }, null]) {
      expect(parseNavigateRequest(bad)).toBeNull();
    }
  });
  it('parseNavigateUrl recusa outra origem e caminho bloqueado', () => {
    expect(parseNavigateUrl(IG + '/p/')).toBe(IG + '/p/');
    expect(parseNavigateUrl('https://evil.example/')).toBeNull();
    expect(parseNavigateUrl(IG + '/accounts/logout/')).toBeNull();
    expect(parseNavigateUrl(42)).toBeNull();
  });
});

describe('dispatchClick e o DOM de verdade (jsdom)', () => {
  it('dispara pointer/mouse over, down, up e click no elemento (eventos sintéticos: isTrusted false)', () => {
    const { win } = fakePage('<a id="p" href="/p/">a</a>');
    const a = win.document.getElementById('p')!;
    const seen: string[] = [];
    for (const t of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      a.addEventListener(t, (e) => {
        seen.push(t + ':' + (e as MouseEvent).isTrusted + ':' + (e as MouseEvent).button);
        if (t === 'click') e.preventDefault();
      });
    }
    dispatchClick(a, win);
    expect(seen.map((s) => s.split(':')[0])).toEqual(['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
    expect(seen.every((s) => s.endsWith(':false:0'))).toBe(true);
  });
  it('domNavigatePage: links pelo seletor e href resolvido contra a página', () => {
    const { win } = fakePage('<a id="r" href="perfil_inventado/">a</a><span>x</span><a id="s" href="' + IG + '/explore/">b</a><a>sem href</a>', IG + '/base/');
    const page = domNavigatePage(win);
    expect(page.links().map((a) => page.href(a))).toEqual([IG + '/base/perfil_inventado/', IG + '/explore/']);
  });
});

// Rolagem no content script: página inventada (sem layout) com documento de altura fixa e rolagem suave simulada (o scrollY
// anda a cada sleep até o alvo), relógio falso.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { SCROLL_MAX_TIMEOUT_MS, SCROLL_STEP_MAX_PX, SCROLL_STEP_MIN_PX } from '@insta/shared/constants';
import { PAUSE_AFTER_SCROLL_STEPS, PAUSE_BETWEEN_SCROLL_STEPS } from '../src/pause';
import type { DelaySpec } from '../src/pause';
import {
  SCROLL_BOTTOM_MARGIN_PX, SCROLL_MIN_STEP_ROOM_MS, SCROLL_REPLY_RESERVE_MS, atBottom, createScroller, domCommentsPage, domConnectionsListPage, domLikersPage, domScrollPage,
  parseScrollRequest, performScroll, scrollerOf, stepPx,
} from '../src/scroll-page';
import type { ScrollPage } from '../src/scroll-page';
import { C1, C2, postPage } from './comments-dom';
import { likersDialog, likesPage } from './likes-dom';
import { connectionsDialog, profilePage, unfollowDialog } from './connections-dom';

interface FakeOpts {
  docHeight?: number;
  viewport?: number;
  /** Sorteios do tamanho do passo, em ordem (repete o último). */
  randoms?: number[];
  /** Pausa devolvida por spec (padrão: a mediana). */
  delay?: (spec: DelaySpec) => number;
  /** Pixels que a rolagem suave anda por ms (padrão 4: 1000 px em 250 ms). */
  speed?: number;
  visible?: boolean;
}

function fakePage(o: FakeOpts = {}) {
  const docHeight = o.docHeight ?? 20_000;
  const viewport = o.viewport ?? 900;
  const speed = o.speed ?? 4;
  const randoms = o.randoms ?? [0.5];
  let r = 0;
  let clock = 10_000;
  let y = 0;
  let target = 0;
  const log: string[] = [];
  const maxY = () => Math.max(0, docHeight - viewport);
  const advance = (ms: number) => {
    const step = speed * ms;
    y = y < target ? Math.min(target, y + step) : y;
  };
  const page: ScrollPage = {
    scrollY: () => y,
    viewportHeight: () => viewport,
    documentHeight: () => docHeight,
    scrollBy: (top) => {
      log.push('scrollBy:' + top);
      target = Math.min(maxY(), Math.max(target, y) + top);
    },
    visible: () => o.visible ?? true,
    sleep: async (ms) => {
      log.push('sleep:' + ms);
      clock += ms;
      advance(ms);
    },
    delay: (spec) => {
      const d = o.delay ? o.delay(spec) : spec.medianMs;
      log.push('delay:' + (spec === PAUSE_BETWEEN_SCROLL_STEPS ? 'entre' : spec === PAUSE_AFTER_SCROLL_STEPS ? 'fim' : '?'));
      return d;
    },
    random: () => randoms[Math.min(r++, randoms.length - 1)]!,
    now: () => clock,
  };
  return { page, log, get y() { return y; }, get clock() { return clock; }, scrolls: () => log.filter((l) => l.startsWith('scrollBy:')).map((l) => Number(l.slice(9))) };
}

describe('stepPx e atBottom', () => {
  it('passo inteiro entre 700 e 1000 px, preso nos limites', () => {
    expect(stepPx(() => 0)).toBe(SCROLL_STEP_MIN_PX);
    expect(stepPx(() => 0.5)).toBe(850);
    expect(stepPx(() => 0.9999999)).toBe(SCROLL_STEP_MAX_PX);
    expect(stepPx(() => 1)).toBe(SCROLL_STEP_MAX_PX);
    expect(stepPx(() => -3)).toBe(SCROLL_STEP_MIN_PX);
    expect(stepPx(() => 7)).toBe(SCROLL_STEP_MAX_PX);
    let seed = 7;
    const lcg = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 500; i++) {
      const px = stepPx(lcg);
      expect(Number.isInteger(px)).toBe(true);
      expect(px).toBeGreaterThanOrEqual(700);
      expect(px).toBeLessThanOrEqual(1_000);
    }
  });

  it('fim do documento com a margem pequena', () => {
    const f = fakePage({ docHeight: 2_000, viewport: 900 });
    expect(atBottom(f.page)).toBe(false);
    const near = { ...f.page, scrollY: () => 2_000 - 900 - SCROLL_BOTTOM_MARGIN_PX };
    expect(atBottom(near)).toBe(true);
    expect(atBottom({ ...near, scrollY: () => 2_000 - 900 - SCROLL_BOTTOM_MARGIN_PX - 1 })).toBe(false);
  });
});

describe('performScroll', () => {
  it('um passo: rola 700 a 1000 px suave, pausa curta no fim e espera a rolagem parar; moved = o que andou', async () => {
    const f = fakePage({ randoms: [0.2] });
    const out = await performScroll(f.page, { steps: 1, budgetMs: 10_000 });
    expect(f.scrolls()).toEqual([760]);
    expect(out).toEqual({ moved: 760, atBottom: false, visible: true, steps: 1 });
    expect(f.log[0]).toBe('scrollBy:760');
    expect(f.log).toContain('delay:fim');
    expect(f.log).not.toContain('delay:entre');
  });

  it('três passos: cada um no intervalo, com uma pausa entre eles (300 a 900 ms) depois de a anterior parar', async () => {
    const f = fakePage({ randoms: [0, 0.5, 1] });
    const out = await performScroll(f.page, { steps: 3, budgetMs: 15_000 });
    expect(f.scrolls()).toEqual([700, 850, 1_000]);
    expect(out).toEqual({ moved: 2_550, atBottom: false, visible: true, steps: 3 });
    expect(f.log.filter((l) => l === 'delay:entre')).toHaveLength(2);
    // Cada passo seguinte só sai depois de a rolagem anterior chegar ao alvo.
    const second = f.log.indexOf('scrollBy:850');
    expect(f.log.slice(0, second)).toContain('delay:entre');
    // Pessoa rápida (sessão 2.9): 150 a 800 ms entre passos e no fim.
    expect(PAUSE_BETWEEN_SCROLL_STEPS).toEqual({ medianMs: 350, sigma: 0.4, minMs: 150, maxMs: 800 });
    expect(PAUSE_AFTER_SCROLL_STEPS).toEqual({ medianMs: 350, sigma: 0.35, minMs: 150, maxMs: 800 });
  });

  it('chegou ao fim do documento: para antes dos passos que faltam e responde atBottom', async () => {
    const f = fakePage({ docHeight: 2_400, viewport: 900, randoms: [1] });
    const out = await performScroll(f.page, { steps: 3, budgetMs: 15_000 });
    // 1500 px possíveis: o primeiro passo (1000) não chega ao fim, o segundo para no fim (500) e o terceiro não sai.
    expect(out).toEqual({ moved: 1_500, atBottom: true, visible: true, steps: 2 });
    expect(f.scrolls()).toEqual([1_000, 1_000]);
    // Documento menor: o primeiro passo já chega ao fim.
    const g = fakePage({ docHeight: 1_500, viewport: 900, randoms: [1] });
    expect(await performScroll(g.page, { steps: 3, budgetMs: 15_000 })).toEqual({ moved: 600, atBottom: true, visible: true, steps: 1 });
    expect(g.scrolls()).toHaveLength(1);
  });

  it('rolagem suave que demora a começar: espera ela andar antes de medir (moved inteiro)', async () => {
    const f = fakePage({ randoms: [1] });
    let sleeps = 0;
    const lazy: ScrollPage = {
      ...f.page,
      // A animação só aparece no scrollY depois de dois quadros de espera (a primeira leitura ainda vê a posição antiga).
      scrollY: () => (sleeps >= 2 ? f.page.scrollY() : 0),
      sleep: async (ms) => {
        await f.page.sleep(ms);
        sleeps++;
      },
      delay: () => 0,
    };
    expect(await performScroll(lazy, { steps: 1, budgetMs: 5_000 })).toMatchObject({ moved: 1_000, steps: 1 });
  });

  it('documento que não anda (já no fim): moved 0 e atBottom', async () => {
    const f = fakePage({ docHeight: 900, viewport: 900 });
    expect(await performScroll(f.page, { steps: 2, budgetMs: 10_000 })).toEqual({ moved: 0, atBottom: true, visible: true, steps: 1 });
  });

  it('prazo: nunca passa dele; as pausas encolhem e o passo sem espaço não começa', async () => {
    const f = fakePage({ delay: () => 5_000, randoms: [0.5] });
    const start = f.clock;
    const out = await performScroll(f.page, { steps: 3, budgetMs: 2_000 });
    expect(f.clock - start).toBeLessThanOrEqual(2_000 - SCROLL_REPLY_RESERVE_MS);
    expect(out).toMatchObject({ steps: 1, moved: 850 });
    // Pausas grandes sorteadas e prazo folgado o bastante para dois passos, não três.
    const g = fakePage({ delay: (s) => (s === PAUSE_BETWEEN_SCROLL_STEPS ? 900 : 1_000) });
    const t0 = g.clock;
    const two = await performScroll(g.page, { steps: 3, budgetMs: 2_600 });
    expect(g.clock - t0).toBeLessThanOrEqual(2_600 - SCROLL_REPLY_RESERVE_MS);
    expect((two as { steps: number }).steps).toBe(2);
  });

  it('prazo curto demais para um passo: TIMEOUT sem rolar', async () => {
    const f = fakePage();
    expect(await performScroll(f.page, { steps: 1, budgetMs: SCROLL_MIN_STEP_ROOM_MS })).toEqual({ error: 'TIMEOUT' });
    expect(f.scrolls()).toEqual([]);
    expect(f.log).toEqual([]);
  });

  it('página escondida: rola e responde visible false', async () => {
    const f = fakePage({ visible: false });
    expect(await performScroll(f.page, { steps: 1, budgetMs: 5_000 })).toMatchObject({ visible: false, steps: 1 });
  });
});

describe('createScroller: uma rolagem por vez', () => {
  it('a segunda enquanto a primeira não terminou responde BUSY sem rolar; depois a aba fica livre', async () => {
    const f = fakePage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: ScrollPage = { ...f.page, sleep: async (ms) => { await gate; await f.page.sleep(ms); } };
    const scroll = createScroller(slow);
    const first = scroll({ steps: 1, budgetMs: 5_000 });
    expect(await scroll({ steps: 1, budgetMs: 5_000 })).toEqual({ error: 'BUSY' });
    release();
    expect(await first).toMatchObject({ steps: 1 });
    expect(f.scrolls()).toHaveLength(1);
    expect(await scroll({ steps: 1, budgetMs: 5_000 })).toMatchObject({ steps: 1 });
  });

  it('erro inesperado solta a trava', async () => {
    const f = fakePage();
    let fail = true;
    const scroll = createScroller({ ...f.page, scrollBy: (t) => { if (fail) throw new Error('x'); f.page.scrollBy(t); } });
    await expect(scroll({ steps: 1, budgetMs: 5_000 })).rejects.toThrow('x');
    fail = false;
    expect(await scroll({ steps: 1, budgetMs: 5_000 })).toMatchObject({ steps: 1 });
  });
});

describe('parseScrollRequest', () => {
  it('aceita { steps 1..3, budgetMs 1..30 s }; o resto é null', () => {
    expect(parseScrollRequest({ type: 'insta:scroll', steps: 2, budgetMs: 9_000 })).toEqual({ steps: 2, budgetMs: 9_000 });
    for (const bad of [
      null, 'x', {}, { steps: 0, budgetMs: 1 }, { steps: 4, budgetMs: 1 }, { steps: 1.5, budgetMs: 1 }, { steps: 1, budgetMs: 0 },
      { steps: 1, budgetMs: SCROLL_MAX_TIMEOUT_MS + 1 }, { steps: '1', budgetMs: 1 }, { steps: 1 },
    ]) {
      expect(parseScrollRequest(bad)).toBeNull();
    }
  });
});

describe('domScrollPage', () => {
  it('rola o documento com window.scrollBy suave (sem clique nem tecla) e lê a posição e a visibilidade', () => {
    const dom = new JSDOM('<!doctype html><html><body><p>x</p></body></html>', { url: 'https://www.instagram.com/conta_exemplo/' });
    const win = dom.window as unknown as Window & typeof globalThis;
    const calls: unknown[] = [];
    win.scrollBy = ((opts: unknown) => void calls.push(opts)) as typeof win.scrollBy;
    const events: string[] = [];
    for (const t of ['click', 'keydown', 'keyup', 'mousedown', 'pointerdown', 'wheel']) win.document.addEventListener(t, () => events.push(t), true);
    const page = domScrollPage(win);
    page.scrollBy(820);
    expect(calls).toEqual([{ top: 820, left: 0, behavior: 'smooth' }]);
    expect(events).toEqual([]);
    expect(page.scrollY()).toBe(0);
    expect(typeof page.viewportHeight()).toBe('number');
    expect(typeof page.documentHeight()).toBe('number');
    expect(typeof page.visible()).toBe('boolean');
  });
});

describe('a lista de comentários de um post (sessão 4.1)', () => {
  it('createScroller: com comments rola a lista, não o documento', async () => {
    const doc = fakePage();
    const list = fakePage();
    const scroll = createScroller(doc.page, { comments: () => list.page });
    expect(await scroll({ steps: 1, budgetMs: 5_000, list: 'comments' })).toMatchObject({ steps: 1 });
    expect(list.scrolls()).toHaveLength(1);
    expect(doc.scrolls()).toEqual([]);
    await scroll({ steps: 1, budgetMs: 5_000 });
    expect(doc.scrolls()).toHaveLength(1);
  });

  it('createScroller: sem lista na tela responde NO_LIST sem rolar, e a aba fica livre', async () => {
    const doc = fakePage();
    const scroll = createScroller(doc.page, { comments: () => null });
    expect(await scroll({ steps: 1, budgetMs: 5_000, list: 'comments' })).toEqual({ error: 'NO_LIST' });
    expect(doc.scrolls()).toEqual([]);
    expect(await scroll({ steps: 1, budgetMs: 5_000 })).toMatchObject({ steps: 1 });
  });

  it('parseScrollRequest: só as listas conhecidas', () => {
    expect(parseScrollRequest({ steps: 1, budgetMs: 9_000, list: 'comments' })).toEqual({ steps: 1, budgetMs: 9_000, list: 'comments' });
    expect(parseScrollRequest({ steps: 1, budgetMs: 9_000, list: 'likers' })).toEqual({ steps: 1, budgetMs: 9_000, list: 'likers' });
    for (const list of [true, 'seguidores', 1, null, 'constructor']) {
      expect(parseScrollRequest({ steps: 1, budgetMs: 9_000, list }), String(list)).toBeNull();
    }
  });

  /** jsdom não faz layout: as alturas entram por defineProperty. */
  function sized(el: Element, scrollHeight: number, clientHeight: number): void {
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  }
  function post(body: string) {
    const dom = new JSDOM('<!doctype html><html><body>' + body + '</body></html>', { url: 'https://www.instagram.com/p/EXEMPLO01/' });
    const win = dom.window as unknown as Window & typeof globalThis;
    const byId = (id: string) => win.document.getElementById(id)!;
    return { win, byId };
  }
  const PAGE = '<div id="fora" style="overflow-y: auto"><div id="perto" style="overflow-y: scroll"><div id="sem-barra" style="overflow-y: hidden">' +
    postPage([{ id: C1 }, { id: C2 }]) + '</div></div></div>';

  it('scrollerOf: o ancestral mais próximo que rola (conteúdo maior e overflow-y auto ou scroll)', () => {
    const { win, byId } = post(PAGE);
    for (const id of ['fora', 'perto', 'sem-barra']) sized(byId(id), 3_000, 600);
    // Tem barra, mas o conteúdo cabe: não conta.
    byId('lista').setAttribute('style', 'overflow-y: auto');
    sized(byId('lista'), 600, 600);
    expect(scrollerOf(win, byId('item-' + C1))?.id).toBe('perto');
    sized(byId('perto'), 600, 600);
    expect(scrollerOf(win, byId('item-' + C1))?.id).toBe('fora');
    sized(byId('fora'), 600, 600);
    expect(scrollerOf(win, byId('item-' + C1))).toBeNull();
  });

  it('scrollerOf: nunca o documento nem o body', () => {
    const { win, byId } = post(postPage([{ id: C1 }]));
    win.document.body.setAttribute('style', 'overflow-y: auto');
    win.document.documentElement.setAttribute('style', 'overflow-y: auto');
    sized(win.document.body, 3_000, 600);
    sized(win.document.documentElement, 3_000, 600);
    expect(scrollerOf(win, byId('item-' + C1))).toBeNull();
  });

  it('domCommentsPage: mede e rola o contêiner da lista, não a janela', () => {
    const { win, byId } = post(PAGE);
    const el = byId('perto');
    sized(el, 3_000, 600);
    el.scrollTop = 120;
    const calls: unknown[] = [];
    Object.assign(el, { scrollBy: (o: unknown) => void calls.push(o) });
    win.scrollBy = (() => void calls.push('janela')) as typeof win.scrollBy;
    const page = domCommentsPage(win)!;
    expect([page.viewportHeight(), page.documentHeight()]).toEqual([600, 3_000]);
    expect(page.scrollY()).toBe(el.scrollTop);
    page.scrollBy(820);
    expect(calls).toEqual([{ top: 820, left: 0, behavior: 'smooth' }]);
  });

  it('domCommentsPage: sem contêiner com barra, o documento; sem comentário na tela, null', () => {
    const { win } = post(postPage([{ id: C1 }]));
    const calls: unknown[] = [];
    win.scrollBy = ((o: unknown) => void calls.push(o)) as typeof win.scrollBy;
    domCommentsPage(win)!.scrollBy(700);
    expect(calls).toEqual([{ top: 700, left: 0, behavior: 'smooth' }]);
    expect(domCommentsPage(post('<main><p>sem comentários</p></main>').win)).toBeNull();
  });

  it('domLikersPage (sessão 4.2): rola o contêiner dentro do diálogo "Curtidas", sem nenhum clique; outro diálogo ou nenhum, null', () => {
    const { win, byId } = post(likesPage({}, likersDialog()));
    const el = byId('linhas');
    el.setAttribute('style', 'overflow-y: auto');
    sized(el, 6_000, 600);
    const calls: unknown[] = [];
    for (const id of ['linhas', 'dialogo']) Object.assign(byId(id), { scrollBy: (o: unknown) => void calls.push([id, o]) });
    const events: string[] = [];
    for (const t of ['click', 'mousedown', 'pointerdown', 'keydown']) win.document.addEventListener(t, () => events.push(t), true);
    const page = domLikersPage(win)!;
    expect([page.viewportHeight(), page.documentHeight()]).toEqual([600, 6_000]);
    page.scrollBy(820);
    expect(calls).toEqual([['linhas', { top: 820, left: 0, behavior: 'smooth' }]]);
    expect(events).toEqual([]);
    // Uma lista que cabe inteira: o próprio diálogo, já no fim.
    sized(el, 300, 300);
    expect(atBottom(domLikersPage(win)!)).toBe(true);
    expect(domLikersPage(post(likesPage()).win)).toBeNull();
    expect(domLikersPage(post('<div role="dialog"><h2>Seguidores</h2></div>').win)).toBeNull();
  });

  it('as listas de seguidores e seguindo (sessão 4.3): rolam o contêiner do diálogo delas, sem nenhum clique', () => {
    for (const [list, title] of [['followers', 'Seguidores'], ['following', 'Seguindo']] as const) {
      const { win, byId } = post(profilePage() + connectionsDialog(title));
      const el = byId('linhas');
      el.setAttribute('style', 'overflow-y: auto');
      sized(el, 6_000, 600);
      const calls: unknown[] = [];
      for (const id of ['linhas', 'dialogo']) Object.assign(byId(id), { scrollBy: (o: unknown) => void calls.push([id, o]) });
      win.scrollBy = (() => void calls.push('janela')) as typeof win.scrollBy;
      const events: string[] = [];
      for (const t of ['click', 'mousedown', 'pointerdown', 'keydown']) win.document.addEventListener(t, () => events.push(t), true);
      const page = domConnectionsListPage(win, list)!;
      expect([page.viewportHeight(), page.documentHeight()]).toEqual([600, 6_000]);
      page.scrollBy(820);
      expect(calls).toEqual([['linhas', { top: 820, left: 0, behavior: 'smooth' }]]);
      expect(events).toEqual([]);
    }
  });

  it('domConnectionsListPage: o diálogo da outra lista, outro diálogo, dois ou nenhum, null', () => {
    const none = (html: string, list: 'followers' | 'following') => expect(domConnectionsListPage(post(profilePage() + html).win, list), list + ' ' + html.slice(0, 60)).toBeNull();
    none('', 'followers');
    none('', 'following');
    none(connectionsDialog('Seguindo'), 'followers');
    none(connectionsDialog('Seguidores'), 'following');
    none(unfollowDialog, 'followers');
    none(likersDialog(), 'following');
    none(connectionsDialog() + unfollowDialog, 'followers');
  });

  it('createScroller e parseScrollRequest: followers e following rolam a lista deles; sem ela, NO_LIST', async () => {
    for (const list of ['followers', 'following'] as const) {
      const doc = fakePage();
      const dialog = fakePage();
      const scroll = createScroller(doc.page, { [list]: () => dialog.page });
      expect(await scroll({ steps: 1, budgetMs: 5_000, list })).toMatchObject({ steps: 1 });
      expect(dialog.scrolls()).toHaveLength(1);
      expect(doc.scrolls()).toEqual([]);
      const without = createScroller(doc.page, { [list]: () => null });
      expect(await without({ steps: 1, budgetMs: 5_000, list })).toEqual({ error: 'NO_LIST' });
      expect(doc.scrolls()).toEqual([]);
      expect(parseScrollRequest({ steps: 1, budgetMs: 9_000, list })).toEqual({ steps: 1, budgetMs: 9_000, list });
    }
  });
});

// Abrir as respostas de um comentário no content script (sessão 4.1): página inventada com relógio falso e um registro do que foi
// feito; e o domRepliesPage sobre o jsdom, com medição injetada. Só dados inventados.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { REPLIES_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import type { Measure } from '../src/navigate-page';
import { PAUSE_AFTER_SCROLL, PAUSE_BEFORE_CLICK } from '../src/pause';
import type { DelaySpec } from '../src/pause';
import {
  REPLIES_MIN_ACT_MS, REPLIES_REPLY_RESERVE_MS, createRepliesOpener, domRepliesPage, parseRepliesRequest, performReplies,
} from '../src/replies-page';
import type { RepliesPage, RepliesRequest } from '../src/replies-page';
import { C1, C2, C3, OTHER_SC, SC, postPage } from './comments-dom';

const VIEW = { width: 1_280, height: 800 };
const at = (top: number): Measure => ({ rect: { top, left: 100, width: 120, height: 20 }, display: 'block', visibility: 'visible', viewport: VIEW });
const gone: Measure = { rect: { top: 0, left: 0, width: 0, height: 0 }, display: 'none', visibility: 'visible', viewport: VIEW };

interface El {
  name: string;
  m: Measure;
}

interface FakeOpts {
  shortcode?: string | null;
  /** O botão no começo; null = não há. */
  button?: El | null;
  /** Roda em cada pausa, com o número dela (a tela muda enquanto a pessoa olha). */
  onSleep?: (n: number, state: State) => void;
  delay?: (spec: DelaySpec) => number;
  /** Quanto cada pausa realmente demora a mais (timer atrasado). */
  lag?: number;
  visible?: boolean;
  /** A medição depois de rolar. */
  after?: Measure;
}

interface State {
  shortcode: string | null;
  button: El | null;
}

function fakePage(o: FakeOpts = {}) {
  const state: State = {
    shortcode: o.shortcode === undefined ? SC : o.shortcode,
    button: o.button === undefined ? { name: 'botao', m: at(2_000) } : o.button,
  };
  const log: string[] = [];
  let clock = 1_000;
  let sleeps = 0;
  const page: RepliesPage<El> = {
    shortcode: () => state.shortcode,
    button: (shortcode, commentId) => {
      log.push('find:' + shortcode + '/' + commentId);
      return state.button;
    },
    measure: (el) => el.m,
    scrollIntoView: (el) => {
      log.push('scroll:' + el.name);
      el.m = o.after ?? at(400);
    },
    click: (el) => log.push('click:' + el.name),
    visible: () => o.visible ?? true,
    sleep: async (ms) => {
      log.push('sleep:' + ms);
      clock += ms + (o.lag ?? 0);
      o.onSleep?.(++sleeps, state);
    },
    delay: (spec) => (o.delay ? o.delay(spec) : spec === PAUSE_AFTER_SCROLL ? 700 : spec === PAUSE_BEFORE_CLICK ? 500 : 0),
    now: () => clock,
  };
  return { page, log, state, get clock() { return clock; } };
}

const REQ: RepliesRequest = { shortcode: SC, commentId: C1, budgetMs: 10_000 };
const clicks = (log: string[]) => log.filter((l) => l.startsWith('click:'));
const FIND = 'find:' + SC + '/' + C1;

describe('performReplies', () => {
  it('rola até o botão, pausa, acha de novo e só então clica', async () => {
    const f = fakePage();
    expect(await performReplies(f.page, REQ)).toEqual({ visible: true });
    expect(f.log).toEqual([FIND, 'scroll:botao', 'sleep:700', 'sleep:500', FIND, 'click:botao']);
  });

  it('o clique vai no botão achado logo antes dele (a lista redesenhou)', async () => {
    const f = fakePage({ onSleep: (n, s) => { if (n === 2) s.button = { name: 'botao-novo', m: at(420) }; } });
    expect(await performReplies(f.page, REQ)).toEqual({ visible: true });
    expect(clicks(f.log)).toEqual(['click:botao-novo']);
  });

  it('aba escondida: clica e responde visible false', async () => {
    expect(await performReplies(fakePage({ visible: false }).page, REQ)).toEqual({ visible: false });
  });

  it('outra página ou sem botão desenhado: recusa sem rolar nem pausar', async () => {
    for (const [o, error] of [
      [{ shortcode: OTHER_SC }, 'WRONG_PAGE'], [{ shortcode: null }, 'WRONG_PAGE'], [{ button: null }, 'NO_REPLIES'],
      [{ button: { name: 'oculto', m: gone } }, 'NO_REPLIES'],
    ] as [FakeOpts, string][]) {
      const f = fakePage(o);
      expect(await performReplies(f.page, REQ)).toEqual({ error });
      expect(f.log.filter((l) => !l.startsWith('find:'))).toEqual([]);
    }
  });

  it('a página muda durante a pausa: WRONG_PAGE sem clicar', async () => {
    const f = fakePage({ onSleep: (n, s) => { if (n === 1) s.shortcode = OTHER_SC; } });
    expect(await performReplies(f.page, REQ)).toEqual({ error: 'WRONG_PAGE' });
    expect(clicks(f.log)).toEqual([]);
  });

  it('o botão some durante a pausa: NO_REPLIES sem clicar', async () => {
    const f = fakePage({ onSleep: (n, s) => { if (n === 2) s.button = null; } });
    expect(await performReplies(f.page, REQ)).toEqual({ error: 'NO_REPLIES' });
    expect(clicks(f.log)).toEqual([]);
  });

  it('fora da janela mesmo depois de rolar: NO_REPLIES sem clicar', async () => {
    const f = fakePage({ after: at(3_000) });
    expect(await performReplies(f.page, REQ)).toEqual({ error: 'NO_REPLIES' });
    expect(clicks(f.log)).toEqual([]);
  });

  it('sem espaço no prazo: TIMEOUT sem olhar a página', async () => {
    const f = fakePage();
    expect(await performReplies(f.page, { ...REQ, budgetMs: REPLIES_MIN_ACT_MS + REPLIES_REPLY_RESERVE_MS - 1 })).toEqual({ error: 'TIMEOUT' });
    expect(f.log).toEqual([]);
  });

  it('prazo curto: as pausas encolhem para caber e o clique não passa dele', async () => {
    const f = fakePage({ delay: () => 5_000 });
    const start = f.clock;
    const out = await performReplies(f.page, { ...REQ, budgetMs: 800 });
    // As pausas gastam todo o espaço: não sobra nada para o clique.
    expect(out).toEqual({ error: 'TIMEOUT' });
    expect(f.clock - start).toBeLessThanOrEqual(800 - REPLIES_REPLY_RESERVE_MS);
    expect(clicks(f.log)).toEqual([]);
  });

  it('pausas atrasadas que estouram o prazo: TIMEOUT sem clicar', async () => {
    const f = fakePage({ lag: 2_000 });
    expect(await performReplies(f.page, { ...REQ, budgetMs: 2_000 })).toEqual({ error: 'TIMEOUT' });
    expect(clicks(f.log)).toEqual([]);
  });
});

describe('createRepliesOpener: um pedido por vez', () => {
  it('o segundo enquanto o primeiro não terminou responde BUSY sem agir; depois a aba fica livre', async () => {
    const f = fakePage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const open = createRepliesOpener({ ...f.page, sleep: async (ms) => { await gate; await f.page.sleep(ms); } });
    const first = open(REQ);
    const before = f.log.length;
    expect(await open(REQ)).toEqual({ error: 'BUSY' });
    expect(f.log).toHaveLength(before);
    release();
    expect(await first).toEqual({ visible: true });
    expect(await open(REQ)).toEqual({ visible: true });
    expect(clicks(f.log)).toHaveLength(2);
  });

  it('erro inesperado solta a trava', async () => {
    const f = fakePage();
    let fail = true;
    const open = createRepliesOpener({ ...f.page, scrollIntoView: (el) => { if (fail) throw new Error('x'); f.page.scrollIntoView(el); } });
    await expect(open(REQ)).rejects.toThrow('x');
    fail = false;
    expect(await open(REQ)).toEqual({ visible: true });
  });
});

describe('parseRepliesRequest', () => {
  it('aceita { shortcode, commentId, budgetMs 1..30 s }; o resto é null', () => {
    expect(parseRepliesRequest({ type: 'insta:replies', ...REQ })).toEqual(REQ);
    for (const bad of [
      null, 'x', {}, { ...REQ, shortcode: 'a/b' }, { ...REQ, shortcode: 1 }, { ...REQ, commentId: 'abc' }, { ...REQ, commentId: 7000000101 },
      { ...REQ, budgetMs: 0 }, { ...REQ, budgetMs: 1.5 }, { ...REQ, budgetMs: REPLIES_MAX_TIMEOUT_MS + 1 }, { shortcode: SC, commentId: C1 },
    ]) {
      expect(parseRepliesRequest(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('domRepliesPage', () => {
  function realPage(path = '/p/' + SC + '/') {
    const dom = new JSDOM('<!doctype html><body>' + postPage([{ id: C1 }, { id: C2 }, { id: C3, replies: null }]) + '</body>', {
      url: 'https://www.instagram.com' + path,
    });
    const win = dom.window as unknown as Window & typeof globalThis;
    const events: [string, string][] = [];
    for (const t of ['pointerover', 'pointerdown', 'mousedown', 'mouseup', 'click', 'keydown', 'submit']) {
      win.document.addEventListener(t, (e) => events.push([t, (e.target as Element).id]), true);
    }
    const scrolled: string[] = [];
    const page: RepliesPage<Element> = {
      ...domRepliesPage(win),
      measure: () => at(400),
      scrollIntoView: (el) => void scrolled.push(el.id),
      sleep: async () => {},
      delay: () => 0,
    };
    return { page, events, scrolled };
  }

  it('o clique chega só no botão de respostas do comentário pedido: nenhum curtir, responder, seguir, tradução ou link', async () => {
    const r = realPage();
    expect(await performReplies(r.page, { ...REQ, commentId: C2 })).toEqual({ visible: expect.any(Boolean) });
    expect(r.scrolled).toEqual(['respostas-' + C2]);
    expect([...new Set(r.events.map(([, id]) => id))]).toEqual(['respostas-' + C2]);
    expect(r.events.filter(([t]) => t === 'click')).toEqual([['click', 'respostas-' + C2]]);
  });

  it('sem botão ou noutra página: nenhum evento', async () => {
    const none = realPage();
    expect(await performReplies(none.page, { ...REQ, commentId: C3 })).toEqual({ error: 'NO_REPLIES' });
    expect(none.events).toEqual([]);
    const other = realPage('/conta_exemplo/');
    expect(await performReplies(other.page, REQ)).toEqual({ error: 'WRONG_PAGE' });
    expect(other.events).toEqual([]);
  });
});

// search_open no service worker: navegador simulado com uma aba do Instagram cujo content script responde o estado, faz o
// gesto e, depois dele, a URL da aba anda por uma sequência (a SPA trocando de rota). Relógio falso: nada espera de verdade.
import { describe, expect, it } from 'vitest';
import { LOCAL_HARD_CAPS, SEARCH_OPEN_ARRIVE_MS } from '@insta/shared';
import { handleRequest } from '../src/logic';
import { CONTENT_STATUS, NET_LIST, SEARCH_OPEN_GO } from '../src/messages';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { SEARCH_OPEN_REPLY_MARGIN_MS, parseSearchOpenAnswer, parseSearchOpenDiag, searchOpenTab } from '../src/search-open';
import type { SearchOpenTabOptions } from '../src/search-open';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const EXPLORE = IG + '/explore/';
const RESULTS = IG + '/explore/search/keyword/?q=%23tag_falsa';
const TAGS = IG + '/explore/tags/tag_falsa/';
const Q = '#tag_falsa';
const PAGE_A = 'a'.repeat(32);
const PAGE_B = 'b'.repeat(32);
const DIAG = {
  inputs: 1, visibleInputs: 1, valueMatches: true, inputFocused: true, links: 6, resultsExact: 1, resultsOther: 0, tagExact: 1, tagOther: 0,
  profile: 3, post: 1, location: 0, other: 0, seeAll: 0, seeAllLinks: 0, seeAllLinkClass: 'none',
  target: { kind: 'results', tag: 'a', role: 'none', containerRole: 'listbox', inDialog: false, nearInput: 9 }, focusCalled: false,
  queryTextExact: 0, queryTextContains: 0, queryRow: null, nearClickables: 4, nearNoHref: 0, inputInForm: false, formHasSubmit: false, willSubmit: false,
};
const ROW = { kind: 'exact', clickable: true, tag: 'div', role: 'button', hrefClass: 'none', hasTabindex: false, inDialog: true, nearInput: 3, siblingRows: 5 };

interface Behavior {
  /** Resposta do content script ao pedido (padrão: o método que combina com how e o DIAG). */
  answer?: (m: { query: string; how: string; budgetMs: number }) => unknown;
  /** URLs (e status) que a aba mostra a cada leitura depois do gesto; a última fica. */
  after?: (string | { url: string; status: string })[];
  /** pageId que o content script responde depois do gesto (padrão: o mesmo, troca de rota da SPA). */
  pageAfter?: string | null;
  loggedIn?: boolean;
  delayMs?: number;
  dropOnOpen?: boolean;
}

class FakeTab implements BrowserApi {
  tab: TabInfo & { id: number } = { id: 7, windowId: 1, url: EXPLORE, active: true, status: 'complete' };
  sent: unknown[] = [];
  logs: string[] = [];
  gestured = false;
  closed = false;
  #reads = 0;
  constructor(private readonly b: Behavior = {}) {}
  async queryTabs() {
    return [this.tab];
  }
  async getWindow() {
    return { state: 'normal', type: 'normal', focused: true };
  }
  async getTab(id: number) {
    if (this.closed || id !== this.tab.id) return undefined;
    if (this.gestured && this.b.after && this.b.after.length > 0) {
      const step = this.b.after[Math.min(this.#reads++, this.b.after.length - 1)]!;
      if (typeof step === 'string') this.tab = { ...this.tab, url: step, status: 'complete' };
      else this.tab = { ...this.tab, url: step.url, status: step.status };
    }
    return { ...this.tab };
  }
  async sendMessage(_tabId: number, message: unknown) {
    this.sent.push(message);
    const m = message as { type: string; query: string; how: string; budgetMs: number };
    if (m.type === CONTENT_STATUS) return { loggedIn: this.b.loggedIn ?? true, visibility: 'visible' };
    if (m.type === NET_LIST) {
      const id = this.gestured && this.b.pageAfter !== undefined ? this.b.pageAfter : PAGE_A;
      if (id === null) throw new Error('Receiving end does not exist.');
      return { pageId: id, nextSeq: 3, entries: [] };
    }
    if (m.type === SEARCH_OPEN_GO) {
      if (this.b.dropOnOpen) throw new Error('Receiving end does not exist.');
      if (this.b.delayMs) await new Promise((r) => setTimeout(r, this.b.delayMs));
      const out = this.b.answer ? this.b.answer(m) : { method: m.how === 'inspect' ? 'none' : m.how === 'auto' ? 'link' : m.how, diag: DIAG };
      const isGesture = typeof out === 'object' && out !== null && 'method' in out && (out as { method: unknown }).method !== 'none';
      if (isGesture) this.gestured = true;
      return typeof out === 'object' && out !== null && !('error' in out) ? { ...out, pageId: PAGE_A } : out;
    }
    throw new Error('mensagem inesperada');
  }
  async injectContentScript() {
    throw new Error('não injeta');
  }
  scheduleReload() {}
  log(m: string) {
    this.logs.push(m);
  }
}

const opens = (b: FakeTab) => b.sent.filter((m) => (m as { type: string }).type === SEARCH_OPEN_GO);

/** Relógio falso: sleep só anda o relógio. */
function clock(start = Date.UTC(2026, 0, 15, 12)) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), rng: () => 0.5, advance: (ms: number) => void (t += ms) };
}

function storage(): GuardStorage {
  const data: Record<string, unknown> = {};
  return { get: async (k) => data[k], set: async (k, v) => void (data[k] = JSON.parse(JSON.stringify(v))) };
}

/** Guarda que só registra as classes pedidas. */
function recordingGuard() {
  const calls: string[] = [];
  const guard = { acquire: async (c: string) => (calls.push(c), { ok: true }) } as unknown as LocalGuard;
  return { guard, calls };
}

const run = (b: FakeTab, params: unknown, extra: SearchOpenTabOptions = {}) => searchOpenTab(b, params, { ...clock(), ...extra });

describe('search_open no service worker: o gesto e a chegada', () => {
  it('link: conta um page_view, pede o gesto com o texto, how e o prazo menos a folga; espera a URL dos resultados; log sem texto nem URL', async () => {
    const b = new FakeTab({ after: [EXPLORE, EXPLORE, RESULTS] });
    const g = recordingGuard();
    const out = await run(b, { query: ' ' + Q + ' ', how: 'link', timeoutMs: 20_000 }, { guard: g.guard });
    expect(out).toEqual({ ok: true, result: { pageId: PAGE_A, method: 'link', arrived: true, at: 'results', ms: expect.any(Number), totalMs: expect.any(Number), diag: DIAG } });
    if (out.ok) {
      expect(out.result.ms).toBe(200);
      expect(out.result.totalMs).toBeGreaterThanOrEqual(out.result.ms);
    }
    expect(g.calls).toEqual(['page_view']);
    expect(opens(b)).toEqual([{ type: SEARCH_OPEN_GO, query: Q, how: 'link', budgetMs: expect.any(Number) }]);
    const budget = (opens(b)[0] as { budgetMs: number }).budgetMs;
    expect(budget).toBeLessThanOrEqual(20_000 - SEARCH_OPEN_REPLY_MARGIN_MS);
    expect(budget).toBeGreaterThan(18_000);
    expect(b.logs).toEqual(['search_open link: resultados em 200 ms; 6 links (1 resultados, 1 hashtag, 0 ver todos)']);
    expect(b.logs.join()).not.toMatch(/tag_falsa|instagram|explore|keyword/);
  });

  it('o clique na hashtag passa pela página da tag e a SPA redireciona: espera e chega', async () => {
    const b = new FakeTab({ after: [EXPLORE, TAGS, TAGS, TAGS, RESULTS] });
    expect(await run(b, { query: Q, how: 'link' })).toMatchObject({ ok: true, result: { arrived: true, at: 'results', method: 'link' } });
  });

  it('enter e auto chegam do mesmo jeito; carga nova (status loading, outro pageId) também', async () => {
    expect(await run(new FakeTab({ after: [RESULTS] }), { query: Q, how: 'enter' })).toMatchObject({ ok: true, result: { method: 'enter', arrived: true } });
    const auto = new FakeTab({ after: [RESULTS], answer: () => ({ method: 'enter', diag: { ...DIAG, target: null } }) });
    expect(await run(auto, { query: Q, how: 'auto' })).toMatchObject({ ok: true, result: { method: 'enter', diag: { target: null } } });
    const full = new FakeTab({ after: [{ url: RESULTS, status: 'loading' }, { url: RESULTS, status: 'loading' }, RESULTS], pageAfter: PAGE_B });
    expect(await run(full, { query: Q, how: 'enter' })).toMatchObject({ ok: true, result: { pageId: PAGE_B, arrived: true } });
  });

  it('a URL fica em /explore/: SEARCH_NOT_OPENED depois de SEARCH_OPEN_ARRIVE_MS, sem outro gesto nem location', async () => {
    const b = new FakeTab({ after: [EXPLORE] });
    const c = clock();
    const t0 = c.now();
    const out = await searchOpenTab(b, { query: Q, how: 'enter' }, c);
    expect(out).toMatchObject({ ok: false, error: { code: 'SEARCH_NOT_OPENED' } });
    expect(c.now() - t0).toBeGreaterThanOrEqual(SEARCH_OPEN_ARRIVE_MS);
    expect(opens(b)).toHaveLength(1);
    expect(b.logs.join()).not.toMatch(/tag_falsa|instagram/);
  });

  it('a aba para na página da hashtag sem redirecionar: SEARCH_NOT_OPENED', async () => {
    expect(await run(new FakeTab({ after: [TAGS] }), { query: Q, how: 'link' })).toMatchObject({ ok: false, error: { code: 'SEARCH_NOT_OPENED' } });
  });

  it('a aba vai para outra página (perfil, post, resultados de outro texto): WRONG_PAGE', async () => {
    for (const url of [IG + '/conta_inventada/', IG + '/p/AbC123xyz/', IG + '/explore/search/keyword/?q=outra', IG + '/explore/locations/1/']) {
      expect(await run(new FakeTab({ after: [url] }), { query: Q, how: 'link' }), url).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
    }
  });

  it('o prazo total acaba antes da janela de chegada: TIMEOUT', async () => {
    expect(await run(new FakeTab({ after: [EXPLORE] }), { query: Q, how: 'enter', timeoutMs: 3_000 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('a URL chega mas o content script não responde: CONTENT_SCRIPT_UNAVAILABLE', async () => {
    expect(await run(new FakeTab({ after: [RESULTS], pageAfter: null }), { query: Q, how: 'enter' })).toMatchObject({
      ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' },
    });
  });

  it('a aba sai do Instagram ou é fechada: NO_IG_TAB', async () => {
    expect(await run(new FakeTab({ after: ['https://example.com/'] }), { query: Q, how: 'link' })).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
    const b = new FakeTab({ answer: () => { b.closed = true; return { method: 'link', diag: DIAG }; } });
    expect(await run(b, { query: Q, how: 'link' })).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
  });
});

describe('search_open: inspect', () => {
  it('não conta na guarda local, não espera nada; at é a classe da URL da aba', async () => {
    const b = new FakeTab();
    const g = recordingGuard();
    const out = await run(b, { query: Q, how: 'inspect' }, { guard: g.guard });
    expect(out).toEqual({ ok: true, result: { pageId: PAGE_A, method: 'none', arrived: false, at: 'explore', ms: 0, totalMs: expect.any(Number), diag: DIAG } });
    expect(g.calls).toEqual([]);
    expect(b.logs).toEqual(['search_open inspect: 6 links (1 resultados, 1 hashtag, 0 ver todos), em explore']);
    const onTags = new FakeTab();
    onTags.tab.url = TAGS;
    expect(await run(onTags, { query: Q, how: 'inspect' })).toMatchObject({ ok: true, result: { at: 'tags' } });
    const onProfile = new FakeTab();
    onProfile.tab.url = IG + '/conta_inventada/';
    expect(await run(onProfile, { query: Q, how: 'inspect' })).toMatchObject({ ok: true, result: { at: 'other' } });
  });

  it('passado o teto absoluto de page_view, inspect ainda responde (não conta); link recusa com LOCAL_CAP sem pedir o gesto', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const guard = new LocalGuard({ storage: storage(), now: () => now });
    for (let i = 0; i < LOCAL_HARD_CAPS.page_view.perHour; i++) {
      now += 1_000;
      expect((await guard.acquire('page_view')).ok).toBe(true);
    }
    const b = new FakeTab();
    expect(await searchOpenTab(b, { query: Q, how: 'inspect' }, { guard, now: () => now })).toMatchObject({ ok: true });
    const before = opens(b).length;
    expect(await searchOpenTab(b, { query: Q, how: 'link' }, { guard, now: () => now })).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP' } });
    expect(opens(b)).toHaveLength(before);
  });
});

describe('search_open: recusas e formato', () => {
  it('params inválidos: BAD_REQUEST sem tocar nas abas', async () => {
    for (const params of [undefined, {}, { query: Q }, { query: Q, how: 'click' }, { query: Q, how: 'row' }, { query: '', how: 'link' }, { query: Q, how: 'link', timeoutMs: 40_001 }, { query: Q, how: 'link', x: 1 }]) {
      const b = new FakeTab();
      expect(await run(b, params), JSON.stringify(params)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
      expect(b.sent).toEqual([]);
    }
  });

  it('aba deslogada: NOT_LOGGED_IN sem pedir nada', async () => {
    const b = new FakeTab({ loggedIn: false });
    expect(await run(b, { query: Q, how: 'link' })).toMatchObject({ ok: false, error: { code: 'NOT_LOGGED_IN' } });
    expect(opens(b)).toEqual([]);
  });

  it('recusas do content script: NO_SEARCH_BOX, NO_RESULTS_LINK, TIMEOUT e BUSY', async () => {
    for (const code of ['NO_SEARCH_BOX', 'NO_RESULTS_LINK', 'TIMEOUT', 'BUSY']) {
      const b = new FakeTab({ answer: () => ({ error: code }) });
      expect(await run(b, { query: Q, how: 'link' }), code).toMatchObject({ ok: false, error: { code } });
      expect(b.gestured).toBe(false);
    }
  });

  it('resposta fora do formato ou com um método que não combina com o pedido: INVALID_RESPONSE', async () => {
    const cases: [string, unknown][] = [
      ['link', { method: 'enter', diag: DIAG }], ['enter', { method: 'link', diag: DIAG }], ['inspect', { method: 'link', diag: DIAG }],
      ['auto', { method: 'none', diag: DIAG }], ['auto', { method: 'row', diag: DIAG }], ['link', { method: 'row', diag: DIAG }],
      ['link', { method: 'link', diag: { ...DIAG, queryRow: { ...ROW, tag: 'section' } } }], ['link', { method: 'link', diag: { ...DIAG, willSubmit: undefined } }],
      ['link', { method: 'link', diag: { ...DIAG, nearClickables: 1_001 } }], ['link', { method: 'link' }], ['link', { method: 'link', diag: { ...DIAG, links: -1 } }],
      ['link', { method: 'link', diag: { ...DIAG, seeAllLinkClass: 'perfil' } }], ['link', { method: 'link', diag: { ...DIAG, target: { ...DIAG.target, nearInput: 99 } } }],
      ['link', null], ['link', 'x'],
    ];
    for (const [how, ans] of cases) {
      const b = new FakeTab({ answer: () => ans, after: [RESULTS] });
      expect(await run(b, { query: Q, how }), how + JSON.stringify(ans)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
    }
  });

  it('content script some na hora: CONTENT_SCRIPT_UNAVAILABLE; prazo sem a folga da resposta: TIMEOUT sem pedir', async () => {
    expect(await run(new FakeTab({ dropOnOpen: true }), { query: Q, how: 'link' })).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    const b = new FakeTab();
    expect(await run(b, { query: Q, how: 'link', timeoutMs: 900 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(opens(b)).toEqual([]);
  });

  it('dois pedidos ao mesmo tempo na mesma aba: o segundo responde BUSY sem pedir', async () => {
    const b = new FakeTab({ delayMs: 60 });
    const [one, two] = await Promise.all([searchOpenTab(b, { query: Q, how: 'inspect' }), searchOpenTab(b, { query: Q, how: 'inspect' })]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    expect(one.ok ? two : one).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect(opens(b)).toHaveLength(1);
  });

  it('pelo handleRequest (o que o daemon chama)', async () => {
    const res = await handleRequest({ type: 'request', id: 'r', method: 'search_open', params: { query: Q, how: 'inspect' } }, new FakeTab());
    expect(res).toMatchObject({ type: 'response', id: 'r', ok: true, result: { method: 'none', at: 'explore' } });
  });
});

describe('search_open: desafio de segurança', () => {
  it('a aba já está em /challenge/: BLOCKED e o sinal antes de pedir (nem conta page_view)', async () => {
    const b = new FakeTab();
    b.tab.url = IG + '/challenge/1/abc/';
    const g = recordingGuard();
    const seen: string[] = [];
    expect(await run(b, { query: Q, how: 'link' }, { guard: g.guard, onSignal: (c, s) => seen.push(c + '/' + s) })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
    expect(opens(b)).toEqual([]);
    expect(g.calls).toEqual([]);
  });

  it('a aba cai em /challenge/ depois do gesto: BLOCKED e o sinal', async () => {
    const seen: string[] = [];
    const out = await run(new FakeTab({ after: [EXPLORE, IG + '/challenge/1/abc/'] }), { query: Q, how: 'link' }, { onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
  });

  it('bloqueio local ligado: BLOCKED sem pedir o gesto', async () => {
    const guard = new LocalGuard({ storage: storage() });
    await guard.block('FEEDBACK_REQUIRED', 'network');
    const b = new FakeTab();
    expect(await run(b, { query: Q, how: 'enter' }, { guard })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(opens(b)).toEqual([]);
  });
});

describe('parseSearchOpenAnswer e parseSearchOpenDiag', () => {
  it('só os campos conhecidos e no formato (um campo a mais com texto é descartado)', () => {
    expect(parseSearchOpenAnswer({ pageId: PAGE_A, method: 'link', diag: { ...DIAG, texto: 'conteúdo' }, href: 'x' })).toEqual({ pageId: PAGE_A, method: 'link', diag: DIAG });
    expect(parseSearchOpenDiag({ ...DIAG, target: null })).toEqual({ ...DIAG, target: null });
    expect(parseSearchOpenDiag({ ...DIAG, target: { ...DIAG.target, extra: 'x' } })).toEqual(DIAG);
    expect(parseSearchOpenDiag({ ...DIAG, target: undefined })).toBeNull();
    expect(parseSearchOpenDiag({ ...DIAG, focusCalled: 1 })).toBeNull();
    expect(parseSearchOpenDiag({ ...DIAG, queryRow: { ...ROW, texto: 'x' } })).toEqual({ ...DIAG, queryRow: ROW });
    expect(parseSearchOpenDiag({ ...DIAG, queryRow: { ...ROW, hrefClass: 'perfil' } })).toBeNull();
    expect(parseSearchOpenDiag({ ...DIAG, queryRow: { ...ROW, siblingRows: -1 } })).toBeNull();
    expect(parseSearchOpenDiag({ ...DIAG, queryRow: undefined })).toBeNull();
    expect(parseSearchOpenAnswer({ pageId: 'x', method: 'link', diag: DIAG })).toBeNull();
  });
});

// scroll no service worker: navegador simulado com uma aba do Instagram cujo content script responde o estado e rola.
import { describe, expect, it } from 'vitest';
import { LOCAL_HARD_CAPS, SCROLL_TARGETS } from '@insta/shared';
import type { ScrollTarget } from '@insta/shared';
import { handleRequest } from '../src/logic';
import { CONNECTIONS_GO, CONTENT_STATUS, LIKES_GO, REPLIES_GO, SCROLL_GO } from '../src/messages';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { SCROLL_REPLY_MARGIN_MS, connectionsTab, likesTab, onScrollTarget, parseRepliesAnswer, parseScrollAnswer, repliesTab, scrollTab } from '../src/scroll';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const PAGE_A = 'a'.repeat(32);

interface Behavior {
  /** Resposta do content script a SCROLL_GO (padrão: rolou os passos pedidos, 850 px cada). */
  answer?: (m: { steps: number; budgetMs: number }) => unknown;
  /** Resposta do content script a REPLIES_GO, LIKES_GO e CONNECTIONS_GO (padrão: clicou). */
  replies?: () => unknown;
  /** O content script some na hora de rolar. */
  dropOnScroll?: boolean;
  /** Demora para responder (ms). */
  delayMs?: number;
  loggedIn?: boolean;
  visibility?: 'visible' | 'hidden';
  /** A aba vai para esta URL durante a rolagem. */
  urlAfter?: string;
}

class FakeTab implements BrowserApi {
  tab: TabInfo & { id: number } = { id: 7, windowId: 1, url: IG + '/conta_exemplo/', active: true, status: 'complete' };
  sent: unknown[] = [];
  logs: string[] = [];
  constructor(private readonly b: Behavior = {}) {}
  async queryTabs() {
    return [this.tab];
  }
  async getWindow() {
    return { state: 'normal', type: 'normal', focused: true };
  }
  async getTab(id: number) {
    return id === this.tab.id ? { ...this.tab } : undefined;
  }
  async sendMessage(_tabId: number, message: unknown) {
    this.sent.push(message);
    const m = message as { type: string; steps: number; budgetMs: number };
    if (m.type === CONTENT_STATUS) return { loggedIn: this.b.loggedIn ?? true, visibility: this.b.visibility ?? 'visible' };
    if (m.type === SCROLL_GO) {
      if (this.b.dropOnScroll) throw new Error('Receiving end does not exist.');
      if (this.b.delayMs) await new Promise((r) => setTimeout(r, this.b.delayMs));
      if (this.b.urlAfter) this.tab.url = this.b.urlAfter;
      if (this.b.answer) return this.b.answer(m);
      return { pageId: PAGE_A, moved: 850 * m.steps, atBottom: false, visible: (this.b.visibility ?? 'visible') === 'visible', steps: m.steps };
    }
    if (m.type === REPLIES_GO || m.type === LIKES_GO || m.type === CONNECTIONS_GO) {
      if (this.b.delayMs) await new Promise((r) => setTimeout(r, this.b.delayMs));
      if (this.b.urlAfter) this.tab.url = this.b.urlAfter;
      if (this.b.replies) return this.b.replies();
      return { pageId: PAGE_A, visible: (this.b.visibility ?? 'visible') === 'visible' };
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

const scrolls = (b: FakeTab) => b.sent.filter((m) => (m as { type: string }).type === SCROLL_GO);

function storage(): GuardStorage {
  const data: Record<string, unknown> = {};
  return { get: async (k) => data[k], set: async (k, v) => void (data[k] = JSON.parse(JSON.stringify(v))) };
}

describe('scroll no service worker', () => {
  it('pede os passos ao content script com o prazo restante menos a folga; resultado com pageId, pixels e tempo; log sem URL', async () => {
    const b = new FakeTab();
    const out = await scrollTab(b, { target: 'profile_grid', steps: 2, timeoutMs: 10_000 });
    expect(out).toMatchObject({ ok: true, result: { pageId: PAGE_A, moved: 1_700, atBottom: false, visible: true, steps: 2 } });
    if (out.ok) expect(out.result.ms).toBeGreaterThanOrEqual(0);
    expect(scrolls(b)).toEqual([{ type: SCROLL_GO, steps: 2, budgetMs: expect.any(Number) }]);
    const budget = (scrolls(b)[0] as { budgetMs: number }).budgetMs;
    expect(budget).toBeLessThanOrEqual(10_000 - SCROLL_REPLY_MARGIN_MS);
    expect(budget).toBeGreaterThan(8_000);
    expect(b.logs).toEqual(['scroll: 2 passos, 1700 px']);
    expect(b.logs.join()).not.toMatch(/conta_exemplo|instagram/);
  });

  it('padrão: um passo; o alvo (tipo de lista) não vai ao content script', async () => {
    const b = new FakeTab();
    b.tab.url = IG + '/conta_exemplo/reels/';
    expect((await scrollTab(b, { target: 'profile_reels' })).ok).toBe(true);
    expect(scrolls(b)).toEqual([{ type: SCROLL_GO, steps: 1, budgetMs: expect.any(Number) }]);
  });

  it('aba escondida ou em segundo plano: visible false', async () => {
    const hidden = new FakeTab({ visibility: 'hidden' });
    expect(await scrollTab(hidden, { target: 'profile_grid' })).toMatchObject({ ok: true, result: { visible: false } });
    const background = new FakeTab();
    background.tab.active = false;
    expect(await scrollTab(background, { target: 'profile_grid' })).toMatchObject({ ok: true, result: { visible: false } });
  });

  it('fim do documento e nada rolado chegam como vieram', async () => {
    const b = new FakeTab({ answer: () => ({ pageId: PAGE_A, moved: 0, atBottom: true, visible: true, steps: 1 }) });
    expect(await scrollTab(b, { target: 'profile_grid' })).toMatchObject({ ok: true, result: { moved: 0, atBottom: true } });
    expect(b.logs).toEqual(['scroll: 1 passos, 0 px, fim da lista']);
  });

  it('params inválidos: BAD_REQUEST sem tocar nas abas', async () => {
    for (const params of [undefined, {}, { target: 'feed' }, { target: IG + '/conta_exemplo/' }, { target: 'profile_grid', steps: 4 }, { target: 'profile_grid', timeoutMs: 30_001 }]) {
      const b = new FakeTab();
      expect(await scrollTab(b, params)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
      expect(b.sent).toEqual([]);
    }
  });

  it('aba deslogada: NOT_LOGGED_IN sem rolar', async () => {
    const b = new FakeTab({ loggedIn: false });
    expect(await scrollTab(b, { target: 'profile_grid' })).toMatchObject({ ok: false, error: { code: 'NOT_LOGGED_IN' } });
    expect(scrolls(b)).toEqual([]);
  });

  it('duas rolagens ao mesmo tempo na mesma aba: a segunda responde BUSY sem rolar', async () => {
    const b = new FakeTab({ delayMs: 80 });
    const [one, two] = await Promise.all([scrollTab(b, { target: 'profile_grid' }), scrollTab(b, { target: 'profile_grid' })]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    expect(one.ok ? two : one).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect(scrolls(b)).toHaveLength(1);
    expect((await scrollTab(b, { target: 'profile_grid' })).ok).toBe(true);
  });

  it('recusas do content script: TIMEOUT, BUSY e resposta fora do formato', async () => {
    expect(await scrollTab(new FakeTab({ answer: () => ({ error: 'TIMEOUT' }) }), { target: 'profile_grid' })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(await scrollTab(new FakeTab({ answer: () => ({ error: 'BUSY' }) }), { target: 'profile_grid' })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    for (const bad of [null, { error: 'BAD_REQUEST' }, { pageId: 'x', moved: 1, atBottom: false, visible: true, steps: 1 }, { pageId: PAGE_A, moved: 1.5, atBottom: false, visible: true, steps: 1 }]) {
      expect(await scrollTab(new FakeTab({ answer: () => bad }), { target: 'profile_grid' })).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
    }
  });

  it('content script some na hora de rolar: CONTENT_SCRIPT_UNAVAILABLE; não responde no prazo: TIMEOUT', async () => {
    expect(await scrollTab(new FakeTab({ dropOnScroll: true }), { target: 'profile_grid' })).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    expect(await scrollTab(new FakeTab({ delayMs: 1_500 }), { target: 'profile_grid', timeoutMs: 1_200 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('prazo que não cabe nem a folga da resposta: TIMEOUT sem pedir a rolagem', async () => {
    const b = new FakeTab();
    expect(await scrollTab(b, { target: 'profile_grid', timeoutMs: 900 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(scrolls(b)).toEqual([]);
  });

  it('pelo handleRequest (o que o daemon chama)', async () => {
    const b = new FakeTab();
    const res = await handleRequest({ type: 'request', id: 'r', method: 'scroll', params: { target: 'profile_grid' } }, b);
    expect(res).toMatchObject({ type: 'response', id: 'r', ok: true, result: { pageId: PAGE_A, moved: 850, steps: 1 } });
  });
});

describe('scroll com a guarda local e o desafio de segurança', () => {
  it('bloqueio local ligado por um sinal: BLOCKED sem rolar', async () => {
    const guard = new LocalGuard({ storage: storage() });
    await guard.block('FEEDBACK_REQUIRED', 'network');
    const b = new FakeTab();
    expect(await scrollTab(b, { target: 'profile_grid' }, { guard })).toMatchObject({ ok: false, error: { code: 'BLOCKED', retryAt: expect.any(Number) } });
    expect(scrolls(b)).toEqual([]);
  });

  it('passado o teto absoluto de list_scroll, LOCAL_CAP sem rolar; cada rolagem conta um list_scroll (não page_view)', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const guard = new LocalGuard({ storage: storage(), now: () => now });
    const b = new FakeTab();
    for (let i = 0; i < LOCAL_HARD_CAPS.list_scroll.perHour; i++) {
      now += 1_000;
      expect((await scrollTab(b, { target: 'profile_grid' }, { guard, now: () => now })).ok).toBe(true);
    }
    const before = scrolls(b).length;
    expect(await scrollTab(b, { target: 'profile_grid' }, { guard, now: () => now })).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP' } });
    expect(scrolls(b)).toHaveLength(before);
    expect(await guard.check('page_view')).toEqual({ ok: true });
  });

  it('a aba já está em /challenge/: BLOCKED e o sinal CHALLENGE_URL antes de rolar (nem conta list_scroll)', async () => {
    const b = new FakeTab();
    b.tab.url = IG + '/challenge/1/abc/';
    const guard = new LocalGuard({ storage: storage() });
    const seen: string[] = [];
    const out = await scrollTab(b, { target: 'profile_grid' }, { guard, onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
    expect(scrolls(b)).toEqual([]);
    // Nada contado na guarda: o teto de list_scroll segue inteiro.
    expect(await guard.check('list_scroll')).toEqual({ ok: true });
  });

  it('a aba cai em /challenge/ durante a rolagem: BLOCKED e o sinal CHALLENGE_URL', async () => {
    const b = new FakeTab({ urlAfter: IG + '/challenge/1/abc/' });
    const seen: string[] = [];
    const out = await scrollTab(b, { target: 'profile_grid' }, { onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
  });
});

describe('scroll na página errada', () => {
  it('a aba fora da lista pedida: WRONG_PAGE sem rolar nem contar na guarda local', async () => {
    const cases: [string, 'profile_grid' | 'profile_reels' | 'search_results' | 'profile_tagged'][] = [
      ['/conta_exemplo/reels/', 'profile_grid'], ['/conta_exemplo/', 'profile_reels'], ['/conta_exemplo/tagged/', 'profile_grid'],
      ['/p/EXEMPLO01/', 'profile_grid'], ['/conta_exemplo/p/EXEMPLO01/', 'profile_reels'], ['/', 'profile_grid'], ['/explore/', 'profile_reels'],
      ['/reels/EXEMPLO01/', 'profile_reels'],
      ['/explore/', 'search_results'], ['/explore/search/', 'search_results'], ['/explore/tags/exemplo/', 'search_results'],
      ['/conta_exemplo/', 'profile_tagged'], ['/conta_exemplo/reels/', 'profile_tagged'], ['/conta_exemplo/tagged/', 'profile_reels'],
      ['/explore/tags/tagged/', 'profile_tagged'], ['/conta_exemplo/', 'search_results'], ['/explore/search/keyword/?q=bolo', 'profile_grid'],
    ];
    for (const [path, target] of cases) {
      const b = new FakeTab();
      b.tab.url = IG + path;
      let acquired = 0;
      const guard = { acquire: async () => { acquired++; return { ok: true }; } } as unknown as LocalGuard;
      const out = await scrollTab(b, { target }, { guard });
      expect(out, path + ' ' + target).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
      if (!out.ok) expect(out.error.message).not.toContain('conta_exemplo');
      expect(scrolls(b)).toEqual([]);
      expect(acquired).toBe(0);
    }
  });

  it('onScrollTarget: /<handle>/ para a grade e /<handle>/reels/ para a aba Reels, com ou sem barra e query', () => {
    expect(onScrollTarget(IG + '/conta_exemplo/', 'profile_grid')).toBe(true);
    expect(onScrollTarget(IG + '/conta_exemplo?igsh=x', 'profile_grid')).toBe(true);
    expect(onScrollTarget(IG + '/Conta_Exemplo/Reels/', 'profile_reels')).toBe(true);
    expect(onScrollTarget(IG + '/conta_exemplo/reels', 'profile_reels')).toBe(true);
    expect(onScrollTarget(IG + '/conta_exemplo/reels/', 'profile_grid')).toBe(false);
    // A aba de marcados (sessão 4.4).
    expect(onScrollTarget(IG + '/Conta_Exemplo/Tagged/', 'profile_tagged')).toBe(true);
    expect(onScrollTarget(IG + '/conta_exemplo/tagged', 'profile_tagged')).toBe(true);
    expect(onScrollTarget(IG + '/conta_exemplo/', 'profile_tagged')).toBe(false);
    expect(onScrollTarget(undefined, 'profile_grid')).toBe(false);
    expect(onScrollTarget(undefined, 'search_results')).toBe(false);
    expect(onScrollTarget('isto não é url', 'profile_grid')).toBe(false);
  });
});

describe('scroll na página de resultados da busca (sessão 2.4)', () => {
  it('onScrollTarget: search_results só em /explore/search/keyword/, com qualquer query', () => {
    expect(onScrollTarget(IG + '/explore/search/keyword/?q=bolo%20de%20exemplo', 'search_results')).toBe(true);
    expect(onScrollTarget(IG + '/explore/search/keyword/?q=%23palavra', 'search_results')).toBe(true);
    expect(onScrollTarget(IG + '/explore/search/keyword', 'search_results')).toBe(true);
    expect(onScrollTarget(IG + '/Explore/Search/Keyword/', 'search_results')).toBe(true);
    expect(onScrollTarget(IG + '/explore/search/keyword/extra/', 'search_results')).toBe(false);
    expect(onScrollTarget(IG + '/explore/search/', 'search_results')).toBe(false);
    expect(onScrollTarget(IG + '/explore/', 'search_results')).toBe(false);
    expect(onScrollTarget(IG + '/explore/tags/palavra/', 'search_results')).toBe(false);
    expect(onScrollTarget(IG + '/explore/search/keyword/?q=x', 'profile_grid')).toBe(false);
  });

  it('rola a página de resultados (um list_scroll, como as outras listas)', async () => {
    const b = new FakeTab();
    b.tab.url = IG + '/explore/search/keyword/?q=bolo';
    expect(await scrollTab(b, { target: 'search_results', steps: 2 })).toMatchObject({ ok: true, result: { steps: 2 } });
    expect(scrolls(b)).toHaveLength(1);
  });

  it('a mensagem de params inválidos lista os três alvos', async () => {
    const out = await scrollTab(new FakeTab(), { target: 'feed' });
    expect(out).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    if (!out.ok) expect(out.error.message).toContain('search_results');
  });
});

describe('parseScrollAnswer', () => {
  it('só os campos conhecidos e no formato', () => {
    const ok = { pageId: PAGE_A, moved: -40, atBottom: true, visible: false, steps: 0 };
    expect(parseScrollAnswer({ ...ok, extra: 'conteúdo' })).toEqual(ok);
    for (const bad of [null, 1, { ...ok, steps: 4 }, { ...ok, atBottom: 1 }, { ...ok, pageId: 'A'.repeat(32) }, { ...ok, moved: '1' }]) {
      expect(parseScrollAnswer(bad)).toBeNull();
    }
  });
});

const POST = IG + '/p/EXEMPLO01/';

function onPost(b: Behavior = {}): FakeTab {
  const t = new FakeTab(b);
  t.tab.url = POST;
  return t;
}

function countingGuard() {
  const acquired: string[] = [];
  const guard = { acquire: async (c: string) => { acquired.push(c); return { ok: true }; } } as unknown as LocalGuard;
  return { guard, acquired };
}

describe('scroll na lista de comentários de um post (sessão 4.1)', () => {
  it('onScrollTarget: post_comments só em /p/<shortcode>/', () => {
    expect(onScrollTarget(POST, 'post_comments')).toBe(true);
    expect(onScrollTarget(IG + '/p/EXEMPLO01?img_index=2', 'post_comments')).toBe(true);
    for (const path of [
      '/', '/conta_exemplo/', '/reel/EXEMPLO01/', '/reels/EXEMPLO01/', '/conta_exemplo/p/EXEMPLO01/', '/p/EXEMPLO01/c/7000000101/', '/explore/',
    ]) {
      expect(onScrollTarget(IG + path, 'post_comments'), path).toBe(false);
    }
    expect(onScrollTarget(POST, 'profile_grid')).toBe(false);
    expect(onScrollTarget(undefined, 'post_comments')).toBe(false);
  });

  it('só os alvos do post aberto mandam list ao content script', async () => {
    const b = onPost();
    expect(await scrollTab(b, { target: 'post_comments', steps: 2 })).toMatchObject({ ok: true, result: { steps: 2 } });
    expect(scrolls(b)).toEqual([{ type: SCROLL_GO, steps: 2, budgetMs: expect.any(Number), list: 'comments' }]);
    const likers = onPost();
    await scrollTab(likers, { target: 'post_likers', steps: 3 });
    expect(scrolls(likers)).toEqual([{ type: SCROLL_GO, steps: 3, budgetMs: expect.any(Number), list: 'likers' }]);
    expect(onScrollTarget(IG + '/conta_exemplo/', 'post_likers')).toBe(false);
    const grid = new FakeTab();
    await scrollTab(grid, { target: 'profile_grid' });
    expect(scrolls(grid)[0]).not.toHaveProperty('list');
  });

  it('NO_LIST do content script vira WRONG_PAGE', async () => {
    const b = onPost({ answer: () => ({ error: 'NO_LIST' }) });
    expect(await scrollTab(b, { target: 'post_comments' })).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
  });
});

describe('replies_open no service worker (sessão 4.1)', () => {
  const params = { shortcode: 'EXEMPLO01', commentId: '7000000101' };
  const asked = (b: FakeTab) => b.sent.filter((m) => (m as { type: string }).type === REPLIES_GO);
  const call = (b: FakeTab, p: unknown, ctx: Parameters<typeof handleRequest>[2] = {}) =>
    handleRequest({ type: 'request', id: 'r', method: 'replies_open', params: p as Record<string, unknown> }, b, ctx);

  it('pede o clique ao content script com o prazo restante, conta um list_scroll e responde pageId, visible e ms; log sem ids', async () => {
    const b = onPost();
    const g = countingGuard();
    const res = await call(b, params, { guard: g.guard });
    expect(res).toMatchObject({ type: 'response', id: 'r', ok: true, result: { pageId: PAGE_A, visible: true, ms: expect.any(Number) } });
    expect(asked(b)).toEqual([{ type: REPLIES_GO, ...params, budgetMs: expect.any(Number) }]);
    expect((asked(b)[0] as { budgetMs: number }).budgetMs).toBeLessThanOrEqual(15_000 - SCROLL_REPLY_MARGIN_MS);
    expect(g.acquired).toEqual(['list_scroll']);
    expect(b.logs).toEqual(['replies_open: respostas abertas']);
  });

  it('a aba noutro post ou noutra página: WRONG_PAGE sem consultar a guarda nem o content script', async () => {
    for (const path of ['/p/EXEMPLO02/', '/p/exemplo01/', '/conta_exemplo/', '/reel/EXEMPLO01/']) {
      const b = onPost();
      b.tab.url = IG + path;
      const g = countingGuard();
      expect(await call(b, params, { guard: g.guard }), path).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
      expect(g.acquired).toEqual([]);
      expect(asked(b)).toEqual([]);
    }
  });

  it('parâmetros inválidos: BAD_REQUEST sem tocar na aba', async () => {
    const b = onPost();
    expect(await call(b, { shortcode: 'EXEMPLO01', commentId: 'abc' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(b.sent).toEqual([]);
  });

  it('recusas do content script: NO_REPLIES, WRONG_PAGE, TIMEOUT e BUSY', async () => {
    for (const code of ['NO_REPLIES', 'WRONG_PAGE', 'TIMEOUT', 'BUSY']) {
      expect(await repliesTab(onPost({ replies: () => ({ error: code }) }), params)).toMatchObject({ ok: false, error: { code } });
    }
  });

  it('resposta fora do formato: INVALID_RESPONSE; parseRepliesAnswer só passa os campos conhecidos', async () => {
    for (const bad of [null, {}, { error: 'BAD_REQUEST' }, { pageId: 'x', visible: true }, { pageId: PAGE_A, visible: 'sim' }]) {
      expect(await repliesTab(onPost({ replies: () => bad }), params), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
      expect(parseRepliesAnswer(bad)).toBeNull();
    }
    expect(parseRepliesAnswer({ pageId: PAGE_A, visible: false, extra: 'conteúdo' })).toEqual({ pageId: PAGE_A, visible: false });
  });

  it('sem resposta no prazo: TIMEOUT; prazo que não cabe a folga: TIMEOUT sem pedir o clique', async () => {
    expect(await repliesTab(onPost({ delayMs: 1_500 }), { ...params, timeoutMs: 1_200 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    const b = onPost();
    expect(await repliesTab(b, { ...params, timeoutMs: 900 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(asked(b)).toEqual([]);
  });

  it('um gesto por vez por aba: com uma rolagem em andamento, BUSY sem clicar', async () => {
    const b = onPost({ delayMs: 50 });
    const [first, second] = await Promise.all([scrollTab(b, { target: 'post_comments' }), repliesTab(b, params)]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect(asked(b)).toEqual([]);
  });

  it('a aba cai num desafio depois do clique: BLOCKED e o sinal CHALLENGE_URL', async () => {
    const seen: string[] = [];
    const res = await call(onPost({ urlAfter: IG + '/challenge/1/abc/' }), params, { onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(res).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
  });

  it('bloqueio local ligado: BLOCKED sem clicar', async () => {
    const guard = new LocalGuard({ storage: storage() });
    await guard.block('FEEDBACK_REQUIRED', 'network');
    const b = onPost();
    expect(await repliesTab(b, params, { guard })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(asked(b)).toEqual([]);
  });
});

describe('likes_open no service worker (sessão 4.2)', () => {
  const params = { shortcode: 'EXEMPLO01' };
  const asked = (b: FakeTab) => b.sent.filter((m) => (m as { type: string }).type === LIKES_GO);
  const call = (b: FakeTab, p: unknown, ctx: Parameters<typeof handleRequest>[2] = {}) =>
    handleRequest({ type: 'request', id: 'r', method: 'likes_open', params: p as Record<string, unknown> }, b, ctx);

  it('pede o clique com o prazo restante e conta um list_scroll, nunca um like; log sem ids', async () => {
    const b = onPost();
    const g = countingGuard();
    expect(await call(b, params, { guard: g.guard })).toMatchObject({ ok: true, result: { pageId: PAGE_A, visible: true, ms: expect.any(Number) } });
    expect(asked(b)).toEqual([{ type: LIKES_GO, ...params, budgetMs: expect.any(Number) }]);
    expect(g.acquired).toEqual(['list_scroll']);
    expect(b.logs).toEqual(['likes_open: lista aberta']);
  });

  it('noutro post ou noutra página, ou com parâmetros inválidos: nada é pedido ao content script', async () => {
    for (const path of ['/p/EXEMPLO02/', '/conta_exemplo/', '/reel/EXEMPLO01/', '/p/EXEMPLO01/liked_by/']) {
      const b = onPost();
      b.tab.url = IG + path;
      const g = countingGuard();
      expect(await call(b, params, { guard: g.guard }), path).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
      expect([g.acquired, asked(b)]).toEqual([[], []]);
    }
    expect(await call(onPost(), { shortcode: 'a/b' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
  });

  it('recusas do content script passam com o código delas; resposta fora do formato = INVALID_RESPONSE', async () => {
    for (const code of ['NO_LIKES', 'LIKE_CHANGED', 'WRONG_PAGE', 'TIMEOUT', 'BUSY']) {
      expect(await likesTab(onPost({ replies: () => ({ error: code }) }), params)).toMatchObject({ ok: false, error: { code } });
    }
    for (const bad of [null, {}, { error: 'BAD_REQUEST' }, { pageId: 'x', visible: true }]) {
      expect(await likesTab(onPost({ replies: () => bad }), params), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
    }
  });
});

describe('seguidores e seguindo no service worker (sessão 4.3)', () => {
  const params = { handle: 'conta_exemplo', list: 'followers', count: 31_305 };
  const asked = (b: FakeTab) => b.sent.filter((m) => (m as { type: string }).type === CONNECTIONS_GO);
  const call = (b: FakeTab, p: unknown, ctx: Parameters<typeof handleRequest>[2] = {}) =>
    handleRequest({ type: 'request', id: 'r', method: 'connections_open', params: p as Record<string, unknown> }, b, ctx);
  const PATHS: Record<ScrollTarget, string> = {
    profile_grid: '/conta_exemplo/', profile_reels: '/conta_exemplo/reels/', search_results: '/explore/search/keyword/?q=bolo',
    profile_tagged: '/conta_exemplo/tagged/', post_comments: '/p/EXEMPLO01/', post_likers: '/p/EXEMPLO01/',
    profile_followers: '/conta_exemplo/', profile_following: '/conta_exemplo/',
  };

  it('cada rolagem conta uma vez: connections_scroll só nas duas listas, list_scroll em todo o resto', async () => {
    for (const target of SCROLL_TARGETS) {
      const b = new FakeTab();
      b.tab.url = IG + PATHS[target];
      const g = countingGuard();
      expect((await scrollTab(b, { target }, { guard: g.guard })).ok, target).toBe(true);
      expect(g.acquired, target).toEqual([target === 'profile_followers' || target === 'profile_following' ? 'connections_scroll' : 'list_scroll']);
    }
  });

  it('o scroll das listas manda list followers ou following ao content script', async () => {
    for (const list of ['followers', 'following'] as const) {
      const b = new FakeTab();
      await scrollTab(b, { target: ('profile_' + list) as ScrollTarget, steps: 2 });
      expect(scrolls(b)).toEqual([{ type: SCROLL_GO, steps: 2, budgetMs: expect.any(Number), list }]);
    }
  });

  it('onScrollTarget: as listas só em /<handle>/', () => {
    for (const target of ['profile_followers', 'profile_following'] as const) {
      expect(onScrollTarget(IG + '/conta_exemplo/', target)).toBe(true);
      expect(onScrollTarget(IG + '/Conta_Exemplo', target)).toBe(true);
      for (const path of ['/', '/explore/', '/p/EXEMPLO01/', '/conta_exemplo/followers/', '/conta_exemplo/following/', '/conta_exemplo/reels/', '/conta_exemplo/tagged/', '/direct/inbox/']) {
        expect(onScrollTarget(IG + path, target), path).toBe(false);
      }
    }
  });

  it('NO_LIST do content script numa rolagem vira WRONG_PAGE', async () => {
    const b = new FakeTab({ answer: () => ({ error: 'NO_LIST' }) });
    expect(await scrollTab(b, { target: 'profile_followers' })).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
  });

  it('connections_open: pede o clique com o prazo restante, conta um connections_scroll e responde pageId, visible e ms; log sem handle', async () => {
    for (const list of ['followers', 'following'] as const) {
      const b = new FakeTab();
      const g = countingGuard();
      const res = await call(b, { ...params, handle: 'Conta_Exemplo', list }, { guard: g.guard });
      expect(res).toMatchObject({ type: 'response', id: 'r', ok: true, result: { pageId: PAGE_A, visible: true, ms: expect.any(Number) } });
      expect(asked(b)).toEqual([{ type: CONNECTIONS_GO, ...params, list, budgetMs: expect.any(Number) }]);
      expect((asked(b)[0] as { budgetMs: number }).budgetMs).toBeLessThanOrEqual(15_000 - SCROLL_REPLY_MARGIN_MS);
      expect(g.acquired).toEqual(['connections_scroll']);
      expect(b.logs).toEqual(['connections_open: lista aberta']);
    }
  });

  it('noutro perfil ou noutra página: WRONG_PAGE sem contar na guarda nem pedir o clique', async () => {
    for (const path of ['/outra_conta/', '/conta_exemplo_2/', '/conta_exemplo/reels/', '/conta_exemplo/followers/', '/p/EXEMPLO01/', '/', '/explore/']) {
      const b = new FakeTab();
      b.tab.url = IG + path;
      const g = countingGuard();
      const res = await connectionsTab(b, params, { guard: g.guard });
      expect(res, path).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
      if (!res.ok) expect(res.error.message).not.toContain('conta_exemplo');
      expect([g.acquired, asked(b)]).toEqual([[], []]);
    }
  });

  it('parâmetros inválidos: BAD_REQUEST sem tocar na aba', async () => {
    for (const bad of [undefined, {}, { ...params, list: 'likers' }, { ...params, handle: 'a/b' }, { ...params, count: -1 }, { ...params, extra: 1 }]) {
      const b = new FakeTab();
      expect(await connectionsTab(b, bad), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
      expect(b.sent).toEqual([]);
    }
  });

  it('recusas do content script passam com o código delas; resposta fora do formato = INVALID_RESPONSE', async () => {
    for (const code of ['NO_LIST', 'FOLLOW_CHANGED', 'UNEXPECTED_DIALOG', 'WRONG_PAGE', 'TIMEOUT', 'BUSY']) {
      expect(await connectionsTab(new FakeTab({ replies: () => ({ error: code }) }), params), code).toMatchObject({ ok: false, error: { code } });
    }
    for (const bad of [null, {}, { error: 'BAD_REQUEST' }, { pageId: 'x', visible: true }]) {
      expect(await connectionsTab(new FakeTab({ replies: () => bad }), params), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
    }
  });

  it('passado o teto absoluto de connections_scroll (abrir e rolar somam), LOCAL_CAP sem agir; list_scroll segue livre', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const guard = new LocalGuard({ storage: storage(), now: () => now });
    const b = new FakeTab();
    const opts = { guard, now: () => now };
    for (let i = 0; i < LOCAL_HARD_CAPS.connections_scroll.perHour; i++) {
      now += 1_000;
      const out = i % 2 === 0 ? await connectionsTab(b, params, opts) : await scrollTab(b, { target: 'profile_followers' }, opts);
      expect(out.ok).toBe(true);
    }
    const before = b.sent.filter((m) => (m as { type: string }).type !== CONTENT_STATUS).length;
    expect(await connectionsTab(b, params, opts)).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP', retryAt: expect.any(Number) } });
    expect(await scrollTab(b, { target: 'profile_following' }, opts)).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP' } });
    expect(b.sent.filter((m) => (m as { type: string }).type !== CONTENT_STATUS)).toHaveLength(before);
    expect((await scrollTab(b, { target: 'profile_grid' }, opts)).ok).toBe(true);
  });

  it('bloqueio local, aba deslogada ou em desafio: nada é clicado', async () => {
    const guard = new LocalGuard({ storage: storage() });
    await guard.block('FEEDBACK_REQUIRED', 'network');
    const blocked = new FakeTab();
    expect(await connectionsTab(blocked, params, { guard })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    const out = new FakeTab({ loggedIn: false });
    expect(await connectionsTab(out, params)).toMatchObject({ ok: false, error: { code: 'NOT_LOGGED_IN' } });
    const challenge = new FakeTab();
    challenge.tab.url = IG + '/challenge/1/abc/';
    expect(await connectionsTab(challenge, params)).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect([...asked(blocked), ...asked(out), ...asked(challenge)]).toEqual([]);
  });

  it('um gesto por vez por aba, e desafio depois do clique: BUSY e BLOCKED', async () => {
    const busy = new FakeTab({ delayMs: 50 });
    const [first, second] = await Promise.all([connectionsTab(busy, params), scrollTab(busy, { target: 'profile_followers' })]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    const seen: string[] = [];
    const res = await call(new FakeTab({ urlAfter: IG + '/challenge/1/abc/' }), params, { onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(res).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
  });
});

// scroll no service worker: navegador simulado com uma aba do Instagram cujo content script responde o estado e rola.
import { describe, expect, it } from 'vitest';
import { LOCAL_HARD_CAPS } from '@insta/shared';
import { handleRequest } from '../src/logic';
import { CONTENT_STATUS, SCROLL_GO } from '../src/messages';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { SCROLL_REPLY_MARGIN_MS, onScrollTarget, parseScrollAnswer, scrollTab } from '../src/scroll';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const PAGE_A = 'a'.repeat(32);

interface Behavior {
  /** Resposta do content script a SCROLL_GO (padrão: rolou os passos pedidos, 850 px cada). */
  answer?: (m: { steps: number; budgetMs: number }) => unknown;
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
    expect(b.logs).toEqual(['scroll: 1 passos, 0 px, fim do documento']);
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

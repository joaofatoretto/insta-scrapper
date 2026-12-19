// search_type no service worker: navegador simulado com uma aba do Instagram cujo content script responde o estado e digita.
import { describe, expect, it } from 'vitest';
import { LOCAL_HARD_CAPS } from '@insta/shared';
import { handleRequest } from '../src/logic';
import { CONTENT_STATUS, SEARCH_TYPE_GO } from '../src/messages';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { SEARCH_TYPE_REPLY_MARGIN_MS, parseSearchTypeAnswer, parseSearchTypeDiag, searchTypeTab } from '../src/search-type';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const PAGE_A = 'a'.repeat(32);
const DIAG = {
  candidates: 1, visibleCandidates: 1, pointHit: true, clickedCover: true, pointForeign: false, focusedByClick: true, focusCalled: false,
  activeMatched: true, inputSwapped: false,
};

interface Behavior {
  answer?: (m: { query: string; budgetMs: number }) => unknown;
  dropOnType?: boolean;
  delayMs?: number;
  loggedIn?: boolean;
  visibility?: 'visible' | 'hidden';
  urlAfter?: string;
}

class FakeTab implements BrowserApi {
  tab: TabInfo & { id: number } = { id: 7, windowId: 1, url: IG + '/explore/', active: true, status: 'complete' };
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
    const m = message as { type: string; query: string; budgetMs: number };
    if (m.type === CONTENT_STATUS) return { loggedIn: this.b.loggedIn ?? true, visibility: this.b.visibility ?? 'visible' };
    if (m.type === SEARCH_TYPE_GO) {
      if (this.b.dropOnType) throw new Error('Receiving end does not exist.');
      if (this.b.delayMs) await new Promise((r) => setTimeout(r, this.b.delayMs));
      if (this.b.urlAfter) this.tab.url = this.b.urlAfter;
      if (this.b.answer) return this.b.answer(m);
      return {
        pageId: PAGE_A, typed: Array.from(m.query).length, lastKeyAt: 1_700_000_000_000, focused: true,
        visible: (this.b.visibility ?? 'visible') === 'visible', cleared: false, diag: DIAG,
      };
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

const typings = (b: FakeTab) => b.sent.filter((m) => (m as { type: string }).type === SEARCH_TYPE_GO);

function storage(): GuardStorage {
  const data: Record<string, unknown> = {};
  return { get: async (k) => data[k], set: async (k, v) => void (data[k] = JSON.parse(JSON.stringify(v))) };
}

describe('search_type no service worker', () => {
  it('pede a digitação com o texto (sem as pontas) e o prazo restante menos a folga; resultado com pageId, diag e tempo; log sem o texto', async () => {
    const b = new FakeTab();
    const out = await searchTypeTab(b, { query: '  palavra_exemplo  ', timeoutMs: 20_000 });
    expect(out).toMatchObject({
      ok: true,
      result: { pageId: PAGE_A, typed: 15, lastKeyAt: 1_700_000_000_000, focused: true, visible: true, cleared: false, diag: DIAG },
    });
    if (out.ok) expect(out.result.ms).toBeGreaterThanOrEqual(0);
    expect(typings(b)).toEqual([{ type: SEARCH_TYPE_GO, query: 'palavra_exemplo', budgetMs: expect.any(Number) }]);
    const budget = (typings(b)[0] as { budgetMs: number }).budgetMs;
    expect(budget).toBeLessThanOrEqual(20_000 - SEARCH_TYPE_REPLY_MARGIN_MS);
    expect(budget).toBeGreaterThan(18_000);
    expect(b.logs).toEqual(['search_type: 15 teclas']);
    expect(b.logs.join()).not.toMatch(/palavra|instagram|explore/);
  });

  it('sem diag (opcional) e com texto apagado ou sem foco no fim: chega como veio; o log diz só isso', async () => {
    const b = new FakeTab({ answer: () => ({ pageId: PAGE_A, typed: 3, lastKeyAt: 5, focused: false, visible: true, cleared: true }) });
    const out = await searchTypeTab(b, { query: 'abc' });
    expect(out).toEqual({ ok: true, result: { pageId: PAGE_A, typed: 3, lastKeyAt: 5, focused: false, visible: true, cleared: true, ms: expect.any(Number) } });
    expect(b.logs).toEqual(['search_type: 3 teclas, texto anterior apagado, sem foco no fim']);
  });

  it('aba escondida ou em segundo plano: visible false', async () => {
    expect(await searchTypeTab(new FakeTab({ visibility: 'hidden' }), { query: 'a' })).toMatchObject({ ok: true, result: { visible: false } });
    const background = new FakeTab();
    background.tab.active = false;
    expect(await searchTypeTab(background, { query: 'a' })).toMatchObject({ ok: true, result: { visible: false } });
  });

  it('params inválidos: BAD_REQUEST sem tocar nas abas', async () => {
    for (const params of [undefined, {}, { query: '' }, { query: '  ' }, { query: 'a'.repeat(61) }, { query: 'a' + String.fromCharCode(10) + 'b' }, { query: 'a', timeoutMs: 60_001 }, { query: 'a', x: 1 }]) {
      const b = new FakeTab();
      expect(await searchTypeTab(b, params)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
      expect(b.sent).toEqual([]);
    }
  });

  it('aba deslogada: NOT_LOGGED_IN sem digitar', async () => {
    const b = new FakeTab({ loggedIn: false });
    expect(await searchTypeTab(b, { query: 'a' })).toMatchObject({ ok: false, error: { code: 'NOT_LOGGED_IN' } });
    expect(typings(b)).toEqual([]);
  });

  it('duas digitações ao mesmo tempo na mesma aba: a segunda responde BUSY sem digitar', async () => {
    const b = new FakeTab({ delayMs: 80 });
    const [one, two] = await Promise.all([searchTypeTab(b, { query: 'a' }), searchTypeTab(b, { query: 'b' })]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    expect(one.ok ? two : one).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect(typings(b)).toHaveLength(1);
    expect((await searchTypeTab(b, { query: 'c' })).ok).toBe(true);
  });

  it('recusas do content script: TIMEOUT, BUSY e NO_SEARCH_BOX', async () => {
    expect(await searchTypeTab(new FakeTab({ answer: () => ({ error: 'TIMEOUT' }) }), { query: 'a' })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(await searchTypeTab(new FakeTab({ answer: () => ({ error: 'BUSY' }) }), { query: 'a' })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    const none = await searchTypeTab(new FakeTab({ answer: () => ({ error: 'NO_SEARCH_BOX' }) }), { query: 'a' });
    expect(none).toMatchObject({ ok: false, error: { code: 'NO_SEARCH_BOX' } });
    if (!none.ok) expect(none.error.message).toContain('/explore/');
  });

  it('resposta fora do formato: INVALID_RESPONSE', async () => {
    const ok = { pageId: PAGE_A, typed: 1, lastKeyAt: 5, focused: true, visible: true, cleared: false };
    for (const bad of [
      null, 'x', { error: 'BAD_REQUEST' }, { ...ok, pageId: 'x' }, { ...ok, typed: 2 }, { ...ok, typed: -1 }, { ...ok, typed: 0.5 },
      { ...ok, lastKeyAt: -1 }, { ...ok, focused: 'sim' }, { ...ok, cleared: undefined }, { ...ok, diag: { ...DIAG, candidates: 'um' } },
      { ...ok, diag: { candidates: 1 } }, { ...ok, diag: null },
    ]) {
      expect(await searchTypeTab(new FakeTab({ answer: () => bad }), { query: 'a' }), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
    }
  });

  it('content script some na hora de digitar: CONTENT_SCRIPT_UNAVAILABLE; não responde no prazo: TIMEOUT', async () => {
    expect(await searchTypeTab(new FakeTab({ dropOnType: true }), { query: 'a' })).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    expect(await searchTypeTab(new FakeTab({ delayMs: 1_500 }), { query: 'a', timeoutMs: 1_200 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('prazo que não cabe nem a folga da resposta: TIMEOUT sem pedir a digitação', async () => {
    const b = new FakeTab();
    expect(await searchTypeTab(b, { query: 'a', timeoutMs: 900 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(typings(b)).toEqual([]);
  });

  it('pelo handleRequest (o que o daemon chama)', async () => {
    const b = new FakeTab();
    const res = await handleRequest({ type: 'request', id: 'r', method: 'search_type', params: { query: 'abc' } }, b);
    expect(res).toMatchObject({ type: 'response', id: 'r', ok: true, result: { pageId: PAGE_A, typed: 3 } });
  });
});

describe('search_type com a guarda local e o desafio de segurança', () => {
  it('bloqueio local ligado por um sinal: BLOCKED sem digitar', async () => {
    const guard = new LocalGuard({ storage: storage() });
    await guard.block('FEEDBACK_REQUIRED', 'network');
    const b = new FakeTab();
    expect(await searchTypeTab(b, { query: 'a' }, { guard })).toMatchObject({ ok: false, error: { code: 'BLOCKED', retryAt: expect.any(Number) } });
    expect(typings(b)).toEqual([]);
  });

  it('passado o teto absoluto de page_view, LOCAL_CAP sem digitar; cada digitação conta um page_view', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const guard = new LocalGuard({ storage: storage(), now: () => now });
    const b = new FakeTab();
    for (let i = 0; i < LOCAL_HARD_CAPS.page_view.perHour; i++) {
      now += 1_000;
      expect((await searchTypeTab(b, { query: 'a' }, { guard, now: () => now })).ok).toBe(true);
    }
    const before = typings(b).length;
    expect(await searchTypeTab(b, { query: 'a' }, { guard, now: () => now })).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP' } });
    expect(typings(b)).toHaveLength(before);
    expect(await guard.check('list_scroll')).toEqual({ ok: true });
  });

  it('guarda local que falha: INTERNAL sem digitar', async () => {
    const guard = { acquire: async () => { throw new Error('storage'); } } as unknown as LocalGuard;
    const b = new FakeTab();
    expect(await searchTypeTab(b, { query: 'a' }, { guard })).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
    expect(typings(b)).toEqual([]);
  });

  it('a aba já está em /challenge/: BLOCKED e o sinal CHALLENGE_URL antes de digitar (nem conta page_view)', async () => {
    const b = new FakeTab();
    b.tab.url = IG + '/challenge/1/abc/';
    const guard = new LocalGuard({ storage: storage() });
    const seen: string[] = [];
    const out = await searchTypeTab(b, { query: 'a' }, { guard, onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
    expect(typings(b)).toEqual([]);
    expect(await guard.check('page_view')).toEqual({ ok: true });
  });

  it('a aba cai em /challenge/ durante a digitação: BLOCKED e o sinal CHALLENGE_URL', async () => {
    const b = new FakeTab({ urlAfter: IG + '/challenge/1/abc/' });
    const seen: string[] = [];
    const out = await searchTypeTab(b, { query: 'a' }, { onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
  });
});

describe('parseSearchTypeAnswer e parseSearchTypeDiag', () => {
  it('só os campos conhecidos e no formato; typed até o tamanho do texto', () => {
    const ok = { pageId: PAGE_A, typed: 3, lastKeyAt: 0, focused: false, visible: true, cleared: true };
    expect(parseSearchTypeAnswer({ ...ok, extra: 'conteúdo' }, 3)).toEqual(ok);
    expect(parseSearchTypeAnswer({ ...ok, diag: { ...DIAG, extra: 'x' } }, 3)).toEqual({ ...ok, diag: DIAG });
    expect(parseSearchTypeAnswer(ok, 2)).toBeNull();
    expect(parseSearchTypeDiag({ ...DIAG, visibleCandidates: 1_001 })).toBeNull();
    expect(parseSearchTypeDiag({ ...DIAG, inputSwapped: 'não' })).toBeNull();
  });
});

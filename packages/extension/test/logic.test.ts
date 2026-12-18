import { describe, expect, it } from 'vitest';
import { REQUEST_TIMEOUT_MS } from '@insta/shared';
import {
  CONTENT_TIMEOUT_MS, IG_STATUS_BUDGET_MS, backoffDelay, compareCandidates, ensureContentScripts, handleRequest, igStatus, isTrustedHello,
} from '../src/logic';
import type { BrowserApi, TabInfo, WindowInfo } from '../src/logic';
import { CONTENT_STATUS } from '../src/messages';

const IG = 'https://www.instagram.com/';
const req = (method: string, params?: unknown) => ({ type: 'request' as const, id: 'r1', method, ...(params === undefined ? {} : { params }) });

interface FakeBrowser extends BrowserApi {
  asked: number[];
  injected: number[];
  reloads: number;
  queried: string[];
}

/** Navegador simulado: abas, janelas e o que o content script de cada aba responde (undefined = sem content script). */
function browser(opts: {
  tabs?: TabInfo[];
  windows?: Record<number, WindowInfo>;
  answers?: Record<number, unknown>;
  /** Abas que passam a responder depois de injetar. */
  injectable?: Record<number, unknown>;
  hang?: number[];
  queryFails?: boolean;
} = {}): FakeBrowser {
  const answers: Record<number, unknown> = { ...(opts.answers ?? {}) };
  const api: FakeBrowser = {
    asked: [],
    injected: [],
    reloads: 0,
    queried: [],
    async queryTabs(pattern) {
      api.queried.push(pattern);
      if (opts.queryFails) throw new Error('tabs');
      return opts.tabs ?? [];
    },
    async getWindow(id) {
      const w = opts.windows?.[id];
      if (!w) throw new Error('sem janela');
      return w;
    },
    async getTab(id) {
      return opts.tabs?.find((t) => t.id === id);
    },
    sendMessage(tabId, message) {
      expect(message).toEqual({ type: CONTENT_STATUS });
      api.asked.push(tabId);
      if (opts.hang?.includes(tabId)) return new Promise(() => {});
      if (!(tabId in answers)) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
      return Promise.resolve(answers[tabId]);
    },
    async injectContentScript(tabId) {
      api.injected.push(tabId);
      if (!opts.injectable || !(tabId in opts.injectable)) throw new Error('não injeta');
      answers[tabId] = opts.injectable[tabId];
    },
    scheduleReload() {
      api.reloads++;
    },
  };
  return api;
}

const LOGGED = { loggedIn: true, visibility: 'visible' };
const NORMAL: WindowInfo = { state: 'normal', type: 'normal', focused: true };

describe('backoffDelay', () => {
  it('vai de 1 s a 25 s', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(backoffDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 25000, 25000, 25000]);
  });
});

describe('ig_status', () => {
  it('aba ativa, janela normal, logada e visível', async () => {
    const api = browser({ tabs: [{ id: 7, windowId: 1, url: IG + 'explore/', active: true }], windows: { 1: NORMAL }, answers: { 7: LOGGED } });
    const res = await handleRequest(req('ig_status', {}), api);
    expect(api.queried).toEqual(['https://www.instagram.com/*']);
    expect(res).toEqual({ type: 'response', id: 'r1', ok: true, result: { tabOpen: true, loggedIn: true, url: IG + 'explore/', visible: true } });
  });

  it('sem aba do Instagram: NO_IG_TAB', async () => {
    const res = await handleRequest(req('ig_status'), browser({ tabs: [] }));
    expect(res).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
    // Aba sem id ou de outro site (filtro duplo, além do padrão da query) também não conta.
    const other = await handleRequest(req('ig_status'), browser({ tabs: [{ url: IG }, { id: 2, url: 'https://instagram.com.evil.example/' }] }));
    expect(other).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
  });

  it('falha ao consultar as abas: INTERNAL', async () => {
    expect(await handleRequest(req('ig_status'), browser({ queryFails: true }))).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
  });

  it('tela de login: loggedIn false', async () => {
    const api = browser({ tabs: [{ id: 7, windowId: 1, url: IG + 'accounts/login/', active: true }], windows: { 1: NORMAL }, answers: { 7: { loggedIn: false, visibility: 'visible' } } });
    expect(await igStatus(api)).toEqual({ ok: true, result: { tabOpen: true, loggedIn: false, url: IG + 'accounts/login/', visible: true } });
  });

  it('visible: só se for a aba ativa, a janela não estiver minimizada e a página disser visible', async () => {
    const cases: [TabInfo, WindowInfo, unknown, boolean][] = [
      [{ active: true }, NORMAL, LOGGED, true],
      [{ active: false }, NORMAL, LOGGED, false],
      [{ active: true }, { ...NORMAL, state: 'minimized' }, LOGGED, false],
      [{ active: true }, NORMAL, { loggedIn: true, visibility: 'hidden' }, false],
      [{ active: true }, { ...NORMAL, state: 'maximized', focused: false }, LOGGED, true],
    ];
    for (const [tab, win, answer, visible] of cases) {
      const api = browser({ tabs: [{ id: 3, windowId: 9, url: IG, ...tab }], windows: { 9: win }, answers: { 3: answer } });
      const out = await igStatus(api);
      expect(out).toMatchObject({ ok: true, result: { visible } });
    }
  });

  it('content script ausente: reinjeta e pergunta de novo', async () => {
    const api = browser({ tabs: [{ id: 5, windowId: 1, url: IG, active: true }], windows: { 1: NORMAL }, injectable: { 5: LOGGED } });
    const out = await igStatus(api);
    expect(api.injected).toEqual([5]);
    expect(api.asked).toEqual([5, 5]);
    expect(out).toMatchObject({ ok: true, result: { loggedIn: true } });
  });

  it('nem depois de reinjetar: CONTENT_SCRIPT_UNAVAILABLE', async () => {
    const api = browser({ tabs: [{ id: 5, windowId: 1, url: IG, active: true }], windows: { 1: NORMAL } });
    expect(await igStatus(api)).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    expect(api.injected).toEqual([5]);
  });

  it('content script que não responde a tempo conta como ausente', async () => {
    const api = browser({ tabs: [{ id: 5, windowId: 1, url: IG, active: true }], windows: { 1: NORMAL }, hang: [5] });
    expect(await igStatus(api, { timeoutMs: 20 })).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
  });

  it('orçamento total: com várias abas mudas, para de tentar quando o tempo acaba (bem antes do prazo do daemon)', async () => {
    const tabs = [1, 2, 3, 4, 5].map((id) => ({ id, windowId: 1, url: IG, active: id === 1, lastAccessed: 10 - id }));
    const api = browser({ tabs, windows: { 1: NORMAL }, hang: [1, 2, 3, 4, 5], injectable: {} });
    const started = Date.now();
    const out = await igStatus(api, { timeoutMs: 40, budgetMs: 100 });
    const elapsed = Date.now() - started;
    expect(out).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    // Sem orçamento seriam 5 abas x (40 ms perguntando + reinjeção) = 200 ms ou mais; com ele, para perto dos 100 ms.
    expect(elapsed).toBeLessThan(180);
    expect(api.asked.length).toBeLessThan(5);
  });

  it('o orçamento padrão fica bem abaixo do prazo do daemon', () => {
    expect(IG_STATUS_BUDGET_MS).toBeLessThanOrEqual(REQUEST_TIMEOUT_MS - 5_000);
    expect(CONTENT_TIMEOUT_MS * 3).toBeLessThan(IG_STATUS_BUDGET_MS);
  });

  it('orçamento já esgotado (relógio simulado): não pergunta a nenhuma aba', async () => {
    let t = 0;
    const api = browser({ tabs: [{ id: 1, windowId: 1, url: IG, active: true }], windows: { 1: NORMAL }, answers: { 1: LOGGED } });
    const out = await igStatus(api, { budgetMs: 10, now: () => (t += 20) });
    expect(out).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    expect(api.asked).toEqual([]);
  });

  it('resposta do content script fora do formato conta como ausente; campos extras são descartados', async () => {
    const bad = browser({ tabs: [{ id: 5, windowId: 1, url: IG, active: true }], windows: { 1: NORMAL }, answers: { 5: { loggedIn: 'sim', visibility: 'visible' } } });
    expect(await igStatus(bad)).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    const extra = browser({ tabs: [{ id: 5, windowId: 1, url: IG, active: true }], windows: { 1: NORMAL }, answers: { 5: { ...LOGGED, bio: 'texto inventado' } } });
    const out = await igStatus(extra);
    expect(JSON.stringify(out)).not.toContain('texto inventado');
  });

  it('URL longa demais: só origem e caminho', async () => {
    const url = IG + 'explore/?q=' + 'x'.repeat(3000);
    const api = browser({ tabs: [{ id: 5, windowId: 1, url, active: true }], windows: { 1: NORMAL }, answers: { 5: LOGGED } });
    expect(await igStatus(api)).toMatchObject({ ok: true, result: { url: IG + 'explore/' } });
  });

  it('janela que some no meio não quebra (sem informação de janela)', async () => {
    const api = browser({ tabs: [{ id: 5, windowId: 99, url: IG, active: true }], answers: { 5: LOGGED } });
    expect(await igStatus(api)).toMatchObject({ ok: true, result: { visible: true } });
  });

  it('várias abas: escolhe a da janela normal, ativa e não minimizada, na janela com foco, usada por último', async () => {
    const api = browser({
      tabs: [
        { id: 1, windowId: 10, url: IG + 'a/', active: true, lastAccessed: 900 }, // popup
        { id: 2, windowId: 11, url: IG + 'b/', active: false, lastAccessed: 800 }, // em segundo plano
        { id: 3, windowId: 12, url: IG + 'c/', active: true, lastAccessed: 100 }, // janela minimizada
        { id: 4, windowId: 13, url: IG + 'd/', active: true, lastAccessed: 200 }, // normal, sem foco
        { id: 5, windowId: 14, url: IG + 'e/', active: true, lastAccessed: 150 }, // normal, com foco
        { id: 6, windowId: 15, url: IG + 'f/', active: true, discarded: true, lastAccessed: 999 },
      ],
      windows: {
        10: { state: 'normal', type: 'popup', focused: true },
        11: NORMAL,
        12: { state: 'minimized', type: 'normal', focused: false },
        13: { state: 'normal', type: 'normal', focused: false },
        14: NORMAL,
        15: NORMAL,
      },
      answers: { 1: LOGGED, 2: LOGGED, 3: LOGGED, 4: LOGGED, 5: LOGGED },
    });
    expect(await igStatus(api)).toMatchObject({ ok: true, result: { url: IG + 'e/', visible: true } });
    expect(api.asked).toEqual([5]);
  });

  it('empate: usada mais recentemente, depois o menor id', () => {
    const c = (id: number, lastAccessed?: number) => ({ tab: { id, url: IG, active: true, ...(lastAccessed ? { lastAccessed } : {}) }, win: NORMAL });
    expect([c(3, 5), c(1, 9), c(2, 9)].sort(compareCandidates).map((x) => x.tab.id)).toEqual([1, 2, 3]);
    expect([c(9), c(4)].sort(compareCandidates).map((x) => x.tab.id)).toEqual([4, 9]);
  });

  it('a escolhida não responde: cai para a próxima', async () => {
    const api = browser({
      tabs: [
        { id: 1, windowId: 1, url: IG + 'x/', active: true, lastAccessed: 9 },
        { id: 2, windowId: 1, url: IG + 'y/', active: false, lastAccessed: 5 },
      ],
      windows: { 1: NORMAL },
      answers: { 2: LOGGED },
    });
    expect(await igStatus(api)).toEqual({ ok: true, result: { tabOpen: true, loggedIn: true, url: IG + 'y/', visible: false } });
    expect(api.asked).toEqual([1, 2]);
    expect(api.injected).toEqual([1]);
  });
});

describe('outros métodos', () => {
  it('reload_extension responde e agenda o reload, sem tocar nas abas', async () => {
    const api = browser({ queryFails: true });
    const res = await handleRequest(req('reload_extension'), api);
    expect(res).toEqual({ type: 'response', id: 'r1', ok: true, result: { reloading: true } });
    expect(api.reloads).toBe(1);
    expect(api.queried).toEqual([]);
  });
  it('qualquer outro: UNKNOWN_METHOD sem tocar nas abas', async () => {
    for (const m of ['ping', 'send_dm', 'nao_existe']) {
      const api = browser({ queryFails: true });
      expect(await handleRequest(req(m), api)).toEqual({ type: 'response', id: 'r1', ok: false, error: { code: 'UNKNOWN_METHOD', message: expect.any(String) } });
      expect(api.queried).toEqual([]);
    }
  });
});

describe('ensureContentScripts', () => {
  it('injeta só nas abas do Instagram sem content script, pulando descartadas', async () => {
    const api = browser({
      tabs: [{ id: 1, url: IG }, { id: 2, url: IG }, { id: 3, url: IG, discarded: true }, { url: IG }, { id: 4, url: 'https://example.com/' }],
      answers: { 1: LOGGED },
      injectable: { 2: LOGGED },
    });
    expect(await ensureContentScripts(api)).toBe(1);
    expect(api.injected).toEqual([2]);
  });
  it('falha na injeção ou na consulta não quebra', async () => {
    expect(await ensureContentScripts(browser({ tabs: [{ id: 1, url: IG }] }))).toBe(0);
    expect(await ensureContentScripts(browser({ queryFails: true }))).toBe(0);
  });
});

describe('isTrustedHello', () => {
  const ig = { id: 'me', tab: { url: IG } };
  it('aceita só hello da própria extensão numa aba do Instagram', () => {
    expect(isTrustedHello({ type: 'insta:hello' }, ig, 'me')).toBe(true);
    expect(isTrustedHello({ type: 'insta:hello' }, { ...ig, id: 'other' }, 'me')).toBe(false);
    expect(isTrustedHello({ type: 'insta:hello' }, { id: 'me', tab: { url: 'https://evil.example/' } }, 'me')).toBe(false);
    expect(isTrustedHello({ type: 'insta:hello' }, { id: 'me', tab: { url: 'https://www.instagram.com.evil.example/' } }, 'me')).toBe(false);
    expect(isTrustedHello({ type: 'insta:hello' }, { id: 'me' }, 'me')).toBe(false);
    expect(isTrustedHello({ type: 'insta:other' }, ig, 'me')).toBe(false);
    expect(isTrustedHello(null, ig, 'me')).toBe(false);
  });
});

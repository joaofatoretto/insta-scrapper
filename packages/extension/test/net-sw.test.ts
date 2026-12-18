// Service worker: registro do hook, net_responses e net_wait/waitForResponse com o content script simulado (o buffer e as
// respostas reais do content script atrás de um navegador simulado).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CaptureBuffer } from '../src/capture-buffer';
import { answerNet } from '../src/content-net';
import { NET_HOOK_SCRIPT, createHookRegistrar, ensureNetHook } from '../src/hook-registration';
import type { NetHookScript, ScriptingApi } from '../src/hook-registration';
import { handleRequest } from '../src/logic';
import { CONTENT_STATUS } from '../src/messages';
import { waitForResponse } from '../src/net';
import type { BrowserApi, TabInfo } from '../src/tabs';
import type { CapturedResponse } from '../src/net-validate';

const IG = 'https://www.instagram.com/';
const PAGE_A = 'a'.repeat(32);
const PAGE_B = 'b'.repeat(32);

// Respostas inventadas.
let t = 0;
const resp = (path: string, extra: Partial<CapturedResponse> = {}): CapturedResponse => ({
  kind: 'fetch', method: 'GET', url: 'https://www.instagram.com' + path, status: 200, startedAt: ++t, endedAt: t, body: '{"x":' + t + '}', ...extra,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('registro do hook (chrome.scripting simulado)', () => {
  function scripting(opts: { registered?: string[]; failRegister?: number; failGet?: boolean; failUpdate?: boolean } = {}) {
    const ids = new Set(opts.registered ?? []);
    let failRegister = opts.failRegister ?? 0;
    const calls: string[] = [];
    const api: ScriptingApi & { calls: string[]; scripts: NetHookScript[][] } = {
      calls,
      scripts: [],
      async getRegistered(want) {
        calls.push('get');
        if (opts.failGet) throw new Error('get');
        return [...ids].filter((id) => want.includes(id)).map((id) => ({ id }));
      },
      async register(s) {
        calls.push('register');
        api.scripts.push(s);
        // Simula outra chamada registrando no meio tempo, ou o "Duplicate script ID" do Chrome.
        if (failRegister-- > 0 || s.some((x) => ids.has(x.id))) {
          for (const x of s) ids.add(x.id);
          throw new Error('Duplicate script ID');
        }
        for (const x of s) ids.add(x.id);
      },
      async update(s) {
        calls.push('update');
        api.scripts.push(s);
        if (opts.failUpdate) throw new Error('update');
      },
    };
    return api;
  }

  it('a definição: main world, document_start, só o frame principal, persistente, só no Instagram', () => {
    expect(NET_HOOK_SCRIPT).toEqual({
      id: 'insta-net-hook',
      js: ['hook.js'],
      matches: ['https://www.instagram.com/*'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: false,
      persistAcrossSessions: true,
    });
  });

  it('registra se não existe; atualiza se já existe (idempotente)', async () => {
    const api = scripting();
    expect(await ensureNetHook(api)).toBe('registered');
    expect(await ensureNetHook(api)).toBe('updated');
    expect(api.calls).toEqual(['get', 'register', 'get', 'update']);
    expect(api.scripts.every((s) => s.length === 1 && s[0] === NET_HOOK_SCRIPT)).toBe(true);
  });

  it('corrida (registrado entre a consulta e o registro): cai para update', async () => {
    const api = scripting({ failRegister: 1 });
    expect(await ensureNetHook(api)).toBe('updated');
    expect(api.calls).toEqual(['get', 'register', 'update']);
  });

  it('falha não lança (não derruba o worker)', async () => {
    expect(await ensureNetHook(scripting({ failGet: true }))).toBe('failed');
    expect(await ensureNetHook(scripting({ registered: ['insta-net-hook'], failUpdate: true }))).toBe('failed');
  });

  it('chamadas simultâneas (partida do worker, onInstalled, onStartup) são serializadas', async () => {
    const api = scripting();
    const ensure = createHookRegistrar(api);
    const out = await Promise.all([ensure(), ensure(), ensure()]);
    expect(out).toEqual(['registered', 'updated', 'updated']);
    expect(api.calls).toEqual(['get', 'register', 'get', 'update', 'get', 'update']);
  });
});

/** Navegador com uma aba do Instagram cujo content script tem um buffer real; navigate() troca a página. */
class FakeTabBrowser implements BrowserApi {
  tabs: TabInfo[] = [{ id: 7, windowId: 1, url: IG + 'explore/', active: true }];
  buffer: CaptureBuffer | null = new CaptureBuffer({ pageId: PAGE_A });
  pending: { reject: (e: Error) => void }[] = [];
  sent: unknown[] = [];
  async queryTabs() {
    return this.tabs;
  }
  async getWindow() {
    return { state: 'normal', type: 'normal', focused: true };
  }
  async getTab(id: number) {
    return this.tabs.find((x) => x.id === id);
  }
  sendMessage(tabId: number, message: unknown): Promise<unknown> {
    this.sent.push(message);
    const buffer = this.buffer;
    if (!this.tabs.some((x) => x.id === tabId) || !buffer) return Promise.reject(new Error('Receiving end does not exist.'));
    if ((message as { type?: unknown }).type === CONTENT_STATUS) return Promise.resolve({ loggedIn: true, visibility: 'visible' });
    const out = answerNet(buffer, message);
    if (out === undefined) return Promise.reject(new Error('mensagem inesperada'));
    // Como o Chrome: navegação completa ou aba fechada fecham a porta da mensagem pendente.
    return new Promise((resolve, reject) => {
      this.pending.push({ reject });
      void Promise.resolve(out).then(resolve);
    });
  }
  async injectContentScript() {
    throw new Error('não injeta');
  }
  scheduleReload() {}
  /** Navegação completa: o content script antigo morre; o novo chega depois de gapMs (null = nunca). */
  navigate(pageId: string, gapMs: number | null) {
    this.buffer = null;
    for (const p of this.pending.splice(0)) p.reject(new Error('The message port closed before a response was received.'));
    if (gapMs !== null) setTimeout(() => (this.buffer = new CaptureBuffer({ pageId })), gapMs);
  }
  close() {
    this.tabs = [];
    this.buffer = null;
    for (const p of this.pending.splice(0)) p.reject(new Error('The message port closed before a response was received.'));
  }
}

const req = (method: string, params?: unknown) => ({ type: 'request' as const, id: 'r1', method, ...(params === undefined ? {} : { params }) });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('net_responses', () => {
  it('pergunta à aba escolhida e devolve o lote validado', async () => {
    const b = new FakeTabBrowser();
    b.buffer!.push(resp('/api/v1/a/'));
    b.buffer!.push(resp('/graphql/query', { docId: '1' }));
    const res = await handleRequest(req('net_responses', { afterSeq: 1, limit: 10 }), b);
    expect(res).toMatchObject({ ok: true, result: { pageId: PAGE_A, entries: [{ seq: 2, docId: '1' }], nextSeq: 2, truncated: false } });
    expect(b.sent.at(-1)).toEqual({ type: 'insta:netList', afterSeq: 1, limit: 10, maxBytes: 3 * 1024 * 1024 });
  });

  it('params inválidos: BAD_REQUEST sem tocar nas abas; sem aba: NO_IG_TAB; resposta fora do formato: INVALID_RESPONSE', async () => {
    const b = new FakeTabBrowser();
    expect(await handleRequest(req('net_responses', { limit: 0 }), b)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await handleRequest(req('net_responses', { extra: 1 }), b)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(b.sent).toEqual([]);
    b.tabs = [];
    expect(await handleRequest(req('net_responses'), b)).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
    const bad = new FakeTabBrowser();
    bad.sendMessage = async (_id, m) => ((m as { type: string }).type === CONTENT_STATUS ? { loggedIn: true, visibility: 'visible' } : { pageId: 'x' });
    expect(await handleRequest(req('net_responses'), bad)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
  });
});

describe('waitForResponse no service worker', () => {
  it('resolve quando a resposta certa chega', async () => {
    const b = new FakeTabBrowser();
    const p = waitForResponse(b, 7, { path: '/api/v1/alvo/' }, { timeoutMs: 2_000 });
    await tick();
    b.buffer!.push(resp('/api/v1/outra/'));
    b.buffer!.push(resp('/api/v1/alvo/'));
    expect(await p).toMatchObject({ ok: true, result: { pageId: PAGE_A, entry: { seq: 2 } } });
  });

  it('predicado: repergunta com afterSeq avançando até casar', async () => {
    const b = new FakeTabBrowser();
    const p = waitForResponse(b, 7, { path: '/api/v1/x/' }, { timeoutMs: 2_000, predicate: (e) => e.body.includes('"certo"') });
    await tick();
    b.buffer!.push(resp('/api/v1/x/', { body: '{"errado":1}' }));
    await tick();
    b.buffer!.push(resp('/api/v1/x/', { body: '{"errado":2}' }));
    await tick();
    b.buffer!.push(resp('/api/v1/x/', { body: '{"certo":1}' }));
    expect(await p).toMatchObject({ ok: true, result: { entry: { seq: 3 } } });
    const waits = b.sent.filter((m) => (m as { type: string }).type === 'insta:netWait') as { afterSeq?: number; pageId?: string }[];
    expect(waits.map((m) => m.afterSeq)).toEqual([undefined, 1, 2]);
    expect(waits.slice(1).every((m) => m.pageId === PAGE_A)).toBe(true);
  });

  it('afterSeq e pageId: cursor de outra página zera (olha tudo desta)', async () => {
    const b = new FakeTabBrowser();
    b.buffer!.push(resp('/api/v1/x/'));
    expect(await waitForResponse(b, 7, { path: '/api/v1/x/' }, { timeoutMs: 500, afterSeq: 5, pageId: PAGE_B })).toMatchObject({ ok: true, result: { entry: { seq: 1 } } });
    expect(await waitForResponse(b, 7, { path: '/api/v1/x/' }, { timeoutMs: 100, afterSeq: 1, pageId: PAGE_A })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('TIMEOUT no prazo (timers falsos), sem esperas penduradas no content script', async () => {
    vi.useFakeTimers();
    const b = new FakeTabBrowser();
    const p = waitForResponse(b, 7, { docId: '9' }, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(b.buffer!.pendingWaits).toBe(0);
  });

  it('navegação completa no meio: continua na página nova (cursor zerado) e acha a resposta dela', async () => {
    const b = new FakeTabBrowser();
    const p = waitForResponse(b, 7, { path: '/api/v1/users/' }, { timeoutMs: 3_000 });
    await tick();
    b.navigate(PAGE_B, 50);
    await tick(80);
    b.buffer!.push(resp('/api/v1/users/web_profile_info/'));
    expect(await p).toMatchObject({ ok: true, result: { pageId: PAGE_B, entry: { seq: 1 } } });
  });

  it('a página nova não traz content script a tempo: CONTENT_SCRIPT_UNAVAILABLE', async () => {
    const b = new FakeTabBrowser();
    const p = waitForResponse(b, 7, {}, { timeoutMs: 3_000, reloadGraceMs: 200 });
    await tick();
    b.navigate(PAGE_B, null);
    expect(await p).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
  });

  it('aba fechada no meio: NO_IG_TAB; aba que saiu do Instagram: NO_IG_TAB', async () => {
    const b = new FakeTabBrowser();
    const p = waitForResponse(b, 7, {}, { timeoutMs: 3_000 });
    await tick();
    b.close();
    expect(await p).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB', message: expect.stringContaining('fechada') } });
    const c = new FakeTabBrowser();
    const q = waitForResponse(c, 7, {}, { timeoutMs: 3_000 });
    await tick();
    c.tabs[0]!.url = 'https://example.com/';
    c.navigate(PAGE_B, null);
    expect(await q).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB', message: expect.stringContaining('saiu') } });
  });

  it('content script travado (nunca responde): TIMEOUT logo depois do prazo', async () => {
    vi.useFakeTimers();
    const b = new FakeTabBrowser();
    b.sendMessage = () => new Promise(() => {});
    const p = waitForResponse(b, 7, {}, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(await p).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('net_wait pelo handleRequest: escolhe a aba como o ig_status e respeita o prazo total', async () => {
    const b = new FakeTabBrowser();
    const p = handleRequest(req('net_wait', { filter: { friendlyName: 'AlvoQuery', method: 'post' }, timeoutMs: 2_000 }), b);
    await tick(20);
    b.buffer!.push(resp('/graphql/query', { method: 'POST', friendlyName: 'AlvoQuery' }));
    expect(await p).toMatchObject({ ok: true, result: { pageId: PAGE_A, entry: { seq: 1, friendlyName: 'AlvoQuery' } } });
    expect(await handleRequest(req('net_wait', { filter: {}, timeoutMs: 60_001 }), b)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await handleRequest(req('net_wait', { filter: { docId: 'x' }, timeoutMs: 50 }), b)).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });
});

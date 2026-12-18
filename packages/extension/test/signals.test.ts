// Service worker: sinais de bloqueio do content script, repasse ao daemon (fila sem conexão) e o reset da guarda local.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignalMessage } from '@insta/shared';
import { Connection } from '../src/connection';
import type { SocketLike } from '../src/connection';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { handleRequest, igStatus } from '../src/logic';
import { BLOCK_SIGNAL, CONTENT_STATUS } from '../src/messages';
import { MAX_PENDING_SIGNALS, PENDING_SIGNALS_KEY, SignalForwarder, trustedSignal } from '../src/signals';
import type { BrowserApi } from '../src/tabs';

const EXT = 'kkekjinibhggehkenfabpplmfnimogon';
const IG_TAB = { url: 'https://www.instagram.com/explore/' };

function memoryStorage(): GuardStorage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(k) {
      return data[k] === undefined ? undefined : JSON.parse(JSON.stringify(data[k]));
    },
    async set(k, v) {
      data[k] = JSON.parse(JSON.stringify(v));
    },
  };
}

describe('trustedSignal', () => {
  it('só do content script da própria extensão numa aba do Instagram, com código conhecido', () => {
    const msg = { type: BLOCK_SIGNAL, code: 'FEEDBACK_REQUIRED', source: 'network' };
    expect(trustedSignal(msg, { id: EXT, tab: IG_TAB }, EXT)).toEqual({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    expect(trustedSignal(msg, { id: 'outra', tab: IG_TAB }, EXT)).toBeNull();
    expect(trustedSignal(msg, { id: EXT, tab: { url: 'https://evil.example/' } }, EXT)).toBeNull();
    expect(trustedSignal(msg, { id: EXT }, EXT)).toBeNull();
    expect(trustedSignal({ ...msg, code: 'INVENTADO' }, { id: EXT, tab: IG_TAB }, EXT)).toBeNull();
    expect(trustedSignal({ ...msg, source: 'dom' }, { id: EXT, tab: IG_TAB }, EXT)).toBeNull();
  });
});

describe('SignalForwarder', () => {
  function rig(connected: boolean) {
    const storage = memoryStorage();
    const guard = new LocalGuard({ storage, now: () => 1_000 });
    const sent: SignalMessage[] = [];
    let online = connected;
    const fwd = new SignalForwarder({ storage, guard, now: () => 1_000, send: (m) => (online ? (sent.push(m), true) : false) });
    return { storage, guard, sent, fwd, setOnline: (v: boolean) => (online = v) };
  }

  it('conectado: liga o bloqueio local e repassa ao daemon { type: signal, code, source, at }', async () => {
    const r = rig(true);
    await r.fwd.accept('FEEDBACK_REQUIRED', 'network');
    expect(r.sent).toEqual([{ type: 'signal', code: 'FEEDBACK_REQUIRED', source: 'network', at: 1_000 }]);
    expect(await r.guard.current()).toMatchObject({ code: 'FEEDBACK_REQUIRED' });
    expect(await r.fwd.pending()).toEqual([]);
  });

  it('sem conexão: guarda na fila (sem repetir código e origem, limitada) e manda depois da auth', async () => {
    const r = rig(false);
    await r.fwd.accept('SCREEN_TRY_AGAIN_LATER', 'screen');
    await r.fwd.accept('SCREEN_TRY_AGAIN_LATER', 'screen');
    await r.fwd.accept('HTTP_429', 'network');
    expect((await r.fwd.pending()).map((m) => m.code)).toEqual(['SCREEN_TRY_AGAIN_LATER', 'HTTP_429']);
    expect(await r.guard.current()).not.toBeNull();
    expect(await r.fwd.flush()).toBe(0);
    r.setOnline(true);
    expect(await r.fwd.flush()).toBe(2);
    expect(r.sent.map((m) => [m.code, m.queued])).toEqual([['SCREEN_TRY_AGAIN_LATER', true], ['HTTP_429', true]]);
    expect(r.storage.data[PENDING_SIGNALS_KEY]).toEqual([]);
    expect(MAX_PENDING_SIGNALS).toBeGreaterThanOrEqual(16);
  });
});

describe('Connection: sinais na fila saem depois da auth', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('onConnected manda a fila pelo socket autenticado; send() sem conexão devolve false', async () => {
    const storage = memoryStorage();
    const guard = new LocalGuard({ storage, now: () => 5 });
    const sockets: (SocketLike & { sent: unknown[] })[] = [];
    let conn: Connection;
    const fwd = new SignalForwarder({ storage, guard, now: () => 5, send: (m) => conn.send(m) });
    conn = new Connection({
      getConfig: async () => ({ token: 'tok', port: 4000 }),
      createSocket: () => {
        const s = { sent: [] as unknown[], send(d: string) { this.sent.push(JSON.parse(d)); }, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null } as SocketLike & { sent: unknown[] };
        sockets.push(s);
        return s;
      },
      handleRequest: async (r) => ({ type: 'response', id: r.id, ok: true }),
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as never),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h as never),
      onConnected: () => void fwd.flush(),
    });
    await fwd.accept('CHALLENGE_URL', 'url');
    expect(conn.send({ type: 'keepalive' })).toBe(false);
    conn.restart();
    await vi.advanceTimersByTimeAsync(0);
    const s = sockets[0]!;
    s.onopen!();
    s.onmessage!({ data: JSON.stringify({ type: 'auth_ok', version: '2' }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.sent).toEqual([
      { type: 'auth', token: 'tok', version: '2' },
      // Saiu da fila: queued, para o daemon ignorar se for de antes do último reset.
      { type: 'signal', code: 'CHALLENGE_URL', source: 'url', at: 5, queued: true },
    ]);
    conn.stop();
  });
});

describe('service worker: ig_status e local_guard_reset', () => {
  function api(status: unknown, url = 'https://www.instagram.com/explore/'): BrowserApi {
    return {
      queryTabs: async () => [{ id: 1, windowId: 1, url, active: true }],
      getWindow: async () => ({ state: 'normal', type: 'normal', focused: true }),
      getTab: async () => undefined,
      sendMessage: async (_id, m) => {
        expect(m).toEqual({ type: CONTENT_STATUS });
        return status;
      },
      injectContentScript: async () => {},
      scheduleReload: () => {},
    };
  }

  it('ig_status repassa o sinal da página (e confere a URL da aba) ao onSignal', async () => {
    const seen: string[] = [];
    const onSignal = (code: string, source: string) => seen.push(code + '/' + source);
    const r = await igStatus(api({ loggedIn: true, visibility: 'visible', block: { code: 'SCREEN_RESTRICTED', source: 'screen' } }), { onSignal });
    expect(r).toMatchObject({ ok: true, result: { block: { code: 'SCREEN_RESTRICTED', source: 'screen' } } });
    await igStatus(api({ loggedIn: true, visibility: 'visible' }, 'https://www.instagram.com/challenge/1/'), { onSignal });
    const clean = await igStatus(api({ loggedIn: true, visibility: 'visible' }), { onSignal });
    expect(clean.ok && clean.result.block).toBeFalsy();
    expect(seen).toEqual(['SCREEN_RESTRICTED/screen', 'CHALLENGE_URL/url']);
  });

  it('local_guard_reset limpa o bloqueio local', async () => {
    const guard = new LocalGuard({ storage: memoryStorage(), now: () => 1 });
    await guard.block('SPAM', 'network');
    const res = await handleRequest({ type: 'request', id: 'x', method: 'local_guard_reset' }, api({}), { guard });
    expect(res).toEqual({ type: 'response', id: 'x', ok: true, result: { cleared: true, wasBlocked: true } });
    expect(await guard.current()).toBeNull();
  });
});

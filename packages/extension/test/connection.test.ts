import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection } from '../src/connection';
import { backoffDelay } from '../src/logic';
import type { SocketLike } from '../src/connection';

class FakeSocket implements SocketLike {
  sent: any[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {}
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
  }
}

function setup(token: string | null = 'tok', extra: Record<string, unknown> = {}) {
  const sockets: FakeSocket[] = [];
  const conn = new Connection({
    getConfig: async () => {
      if (extra.failConfig) throw new Error('storage');
      return { ...(token ? { token } : {}), port: 4000 };
    },
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    handleRequest: async (r) => ({ type: 'response', id: r.id, ok: true, result: 1 }),
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as any),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as any),
    ...extra,
  });
  return { conn, sockets };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const authOk = JSON.stringify({ type: 'auth_ok', version: '2' });

async function connected(conn: Connection, sockets: FakeSocket[], i = 0) {
  conn.restart();
  await flush();
  sockets[i]!.onopen!();
  sockets[i]!.onmessage!({ data: authOk });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Connection', () => {
  it('sem token não conecta', async () => {
    const { conn, sockets } = setup(null);
    conn.restart();
    await flush();
    expect(conn.getStatus().state).toBe('no_token');
    expect(sockets).toHaveLength(0);
  });

  it('autentica com token e versão, fica conectada, manda keepalive a cada 20 s e responde requests', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    const s = sockets[0]!;
    expect(s.url).toBe('ws://127.0.0.1:4000/ext');
    s.onopen!();
    expect(conn.getStatus().state).toBe('authenticating');
    // Protocolo 2 (sessão 1.4: mensagem signal da extensão).
    expect(s.sent[0]).toEqual({ type: 'auth', token: 'tok', version: '2' });
    s.onmessage!({ data: authOk });
    expect(conn.getStatus().state).toBe('connected');
    await vi.advanceTimersByTimeAsync(19_999);
    expect(s.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.sent.at(-1)).toEqual({ type: 'keepalive' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.sent.filter((m) => m.type === 'keepalive')).toHaveLength(2);
    s.onmessage!({ data: JSON.stringify({ type: 'request', id: 'a', method: 'ig_status', params: {} }) });
    await flush();
    expect(s.sent.at(-1)).toEqual({ type: 'response', id: 'a', ok: true, result: 1 });
  });

  it('ignora request antes do auth_ok e mensagens inválidas', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    const s = sockets[0]!;
    s.onopen!();
    s.onmessage!({ data: JSON.stringify({ type: 'request', id: 'a', method: 'ig_status' }) });
    s.onmessage!({ data: '{nope' });
    s.onmessage!({ data: 42 });
    await flush();
    expect(s.sent).toHaveLength(1);
    expect(conn.getStatus().state).toBe('authenticating');
  });

  it('handler que lança vira resposta INTERNAL', async () => {
    const { conn, sockets } = setup('tok', { handleRequest: async () => { throw new Error('boom'); } });
    await connected(conn, sockets);
    sockets[0]!.onmessage!({ data: JSON.stringify({ type: 'request', id: 'x', method: 'ig_status' }) });
    await flush();
    expect(sockets[0]!.sent.at(-1)).toEqual({ type: 'response', id: 'x', ok: false, error: { code: 'INTERNAL', message: expect.any(String) } });
  });

  it('reconecta com backoff 1 s, 2 s, ... e zera após auth_ok', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    sockets[0]!.onclose!({ code: 1006 });
    expect(conn.getStatus()).toEqual({ state: 'disconnected', attempt: 1 });
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);
    sockets[2]!.onopen!();
    sockets[2]!.onmessage!({ data: authOk });
    expect(conn.getStatus()).toEqual({ state: 'connected', attempt: 0 });
  });

  it('o backoff tem teto de 25 s', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    for (let i = 0; i < 8; i++) {
      sockets.at(-1)!.onclose!({ code: 1006 });
      await vi.advanceTimersByTimeAsync(backoffDelay(i));
    }
    expect(sockets).toHaveLength(9);
    sockets.at(-1)!.onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(sockets).toHaveLength(9);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(10);
  });

  it('keepalive para depois de cair', async () => {
    const { conn, sockets } = setup();
    await connected(conn, sockets);
    sockets[0]!.onclose!({ code: 1006 });
    const before = sockets[0]!.sent.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets[0]!.sent).toHaveLength(before);
  });

  it('close 4003 vira version_mismatch e tenta de novo com backoff', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    sockets[0]!.onclose!({ code: 4003 });
    expect(conn.getStatus()).toEqual({ state: 'version_mismatch', attempt: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
  });

  it('close 4001 vira auth_failed e não insiste: nem o backoff, nem o alarme, nem o HELLO; só restart (opções salvas)', async () => {
    let saved: boolean | undefined;
    const { conn, sockets } = setup('tok', { saveAuthFailed: (f: boolean) => (saved = f) });
    await connected(conn, sockets);
    sockets[0]!.onclose!({ code: 4001 });
    expect(conn.getStatus()).toEqual({ state: 'auth_failed', attempt: 0 });
    expect(saved).toBe(true);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await conn.ensureConnected();
    }
    expect(sockets).toHaveLength(1);
    conn.restart();
    await flush();
    expect(saved).toBe(false);
    expect(sockets).toHaveLength(2);
  });

  it('auth_failed sobrevive à morte do service worker (worker novo acordado pelo alarme não tenta)', async () => {
    const fresh = setup('tok', { loadAuthFailed: async () => true });
    await fresh.conn.ensureConnected();
    await flush();
    expect(fresh.sockets).toHaveLength(0);
    expect(fresh.conn.getStatus().state).toBe('auth_failed');
    const ok = setup('tok', { loadAuthFailed: async () => false });
    await ok.conn.ensureConnected();
    await flush();
    expect(ok.sockets).toHaveLength(1);
  });

  it('sem auth_ok em 10 s (socket que não abre ou daemon mudo): derruba e tenta de novo com backoff', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(conn.getStatus().state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets[0]!.onclose).toBeNull();
    expect(conn.getStatus()).toEqual({ state: 'disconnected', attempt: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    // Abre, manda auth e o daemon nunca responde: o mesmo prazo vale.
    sockets[1]!.onopen!();
    expect(conn.getStatus().state).toBe('authenticating');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets[1]!.closed).toBe(true);
    expect(conn.getStatus()).toEqual({ state: 'disconnected', attempt: 2 });
  });

  it('o prazo de conexão não derruba uma conexão já autenticada', async () => {
    const { conn, sockets } = setup();
    await connected(conn, sockets);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets[0]!.closed).toBe(false);
    expect(conn.getStatus().state).toBe('connected');
  });

  it('restart descarta o socket antigo', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    conn.restart();
    await flush();
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it('stop fecha e não reconecta', async () => {
    const { conn, sockets } = setup();
    await connected(conn, sockets);
    conn.stop();
    expect(sockets[0]!.closed).toBe(true);
    expect(conn.getStatus().state).toBe('idle');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it('ensureConnected é no-op quando conectada ou conectando', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await conn.ensureConnected();
    await flush();
    expect(sockets).toHaveLength(1);
    sockets[0]!.onopen!();
    sockets[0]!.onmessage!({ data: authOk });
    await conn.ensureConnected();
    await flush();
    expect(sockets).toHaveLength(1);
    expect(conn.getStatus().state).toBe('connected');
  });

  it('ensureConnected conecta quando ociosa', async () => {
    const { conn, sockets } = setup();
    await conn.ensureConnected();
    await flush();
    expect(sockets).toHaveLength(1);
  });

  it('ensureConnected (alarme a cada 30 s, HELLO) não fura nem zera o backoff de uma tentativa agendada', async () => {
    const { conn, sockets } = setup();
    conn.restart();
    await flush();
    for (let i = 0; i < 5; i++) {
      sockets.at(-1)!.onclose!({ code: 1006 });
      for (let k = 0; k < 3; k++) await conn.ensureConnected();
      await flush();
      expect(sockets).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(backoffDelay(i));
      expect(sockets).toHaveLength(i + 2);
    }
    expect(conn.getStatus().attempt).toBe(5);
  });

  it('close 4002 vira replaced e não reconecta sozinha por 5 minutos', async () => {
    const { conn, sockets } = setup();
    await connected(conn, sockets);
    sockets[0]!.onclose!({ code: 4002 });
    expect(conn.getStatus().state).toBe('replaced');
    await vi.advanceTimersByTimeAsync(60_000);
    await conn.ensureConnected();
    await flush();
    expect(sockets).toHaveLength(1);
    expect(conn.getStatus().state).toBe('replaced');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await conn.ensureConnected();
    await flush();
    expect(sockets).toHaveLength(2);
    expect(conn.getStatus().state).toBe('connecting');
  });

  it('a quarentena sobrevive à morte do service worker (estado persistido)', async () => {
    let saved: number | undefined;
    const { conn, sockets } = setup('tok', { saveReplacedAt: (a: number | undefined) => (saved = a) });
    await connected(conn, sockets);
    sockets[0]!.onclose!({ code: 4002 });
    expect(saved).toBe(Date.now());
    const fresh = setup('tok', { loadReplacedAt: async () => saved });
    await fresh.conn.ensureConnected();
    await flush();
    expect(fresh.sockets).toHaveLength(0);
    expect(fresh.conn.getStatus().state).toBe('replaced');
  });

  it('restart explícito (token novo) ignora a quarentena', async () => {
    const { conn, sockets } = setup();
    await connected(conn, sockets);
    sockets[0]!.onclose!({ code: 4002 });
    conn.restart();
    await flush();
    expect(sockets).toHaveLength(2);
  });

  it('falha ao ler a configuração agenda nova tentativa', async () => {
    const { conn, sockets } = setup('tok', { failConfig: true });
    conn.restart();
    await flush();
    expect(conn.getStatus()).toEqual({ state: 'disconnected', attempt: 1 });
    expect(sockets).toHaveLength(0);
  });
});

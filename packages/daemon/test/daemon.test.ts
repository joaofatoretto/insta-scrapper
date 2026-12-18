import http from 'node:http';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, PROTOCOL_VERSION } from '@insta/shared';
import { createDaemon, httpStatusFor } from '../src/index';
import {
  FakeExtensionError, TEST_ORIGIN, connectExtensionSocket, connectFakeExtension, httpRequest, rpcCall, startTestDaemon,
} from '../src/testing';
import type { TestDaemon } from '../src/testing';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TAB = { tabOpen: true, loggedIn: true, url: 'https://www.instagram.com/direct/inbox/', visible: true };

let td: TestDaemon | undefined;
async function start(opts: Parameters<typeof startTestDaemon>[0] = {}): Promise<TestDaemon> {
  td = await startTestDaemon(opts);
  return td;
}
afterEach(async () => {
  await td?.close();
  td = undefined;
});

describe('ambiente de teste', () => {
  it('usa porta aleatória e pasta temporária, nunca a 47822 nem ~/.config/insta', async () => {
    const s = await start();
    expect(s.port).not.toBe(47822);
    expect(s.port).toBeGreaterThan(0);
    expect(s.configDir.startsWith(join(homedir(), '.config'))).toBe(false);
    expect(existsSync(join(s.configDir, 'token'))).toBe(true);
    expect(s.token).toMatch(/^[0-9a-f]{64}$/);
  });
  it('reaproveita o token da mesma pasta', async () => {
    const s = await start();
    const again = createDaemon({ port: 0, configDir: s.configDir, extensionId: 'a'.repeat(32) });
    expect(again.token).toBe(s.token);
    await again.close();
  });
});

describe('GET /health', () => {
  it('sem token, só ok e extensionConnected', async () => {
    const s = await start();
    const h = await httpRequest(s.port, { method: 'GET', path: '/health' });
    expect(h.status).toBe(200);
    expect(h.json).toEqual({ ok: true, extensionConnected: false });
    await connectFakeExtension(s.port, { token: s.token });
    const h2 = await httpRequest(s.port, { method: 'GET', path: '/health' });
    expect(h2.json).toEqual({ ok: true, extensionConnected: true });
    expect(h2.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('POST em /health: 405', async () => {
    const s = await start();
    expect((await httpRequest(s.port, { method: 'POST', path: '/health' })).status).toBe(405);
  });
});

describe('POST /rpc: segurança', () => {
  it('sem token, token errado ou sem "Bearer": 401', async () => {
    const s = await start();
    const a = await rpcCall(s.port, null, Method.ping);
    expect(a.status).toBe(401);
    expect(a.json).toEqual({ ok: false, error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
    expect((await rpcCall(s.port, 'errado', Method.ping)).status).toBe(401);
    expect((await rpcCall(s.port, s.token.slice(0, -1), Method.ping)).status).toBe(401);
    expect((await rpcCall(s.port, null, Method.ping, undefined, { headers: { Authorization: s.token } })).status).toBe(401);
    expect((await rpcCall(s.port, s.token + ' x', Method.ping)).status).toBe(401);
  });
  it('com header Origin: 403 mesmo com token correto', async () => {
    const s = await start();
    for (const origin of ['https://www.instagram.com', TEST_ORIGIN, 'null']) {
      const r = await rpcCall(s.port, s.token, Method.ping, undefined, { headers: { Origin: origin } });
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe('FORBIDDEN');
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
  it('Host errado: 403 no /rpc e no /health; localhost e 127.0.0.1 com a porta passam', async () => {
    const s = await start();
    for (const host of ['evil.example.com', 'evil.example.com:' + s.port, '127.0.0.1', '127.0.0.1:1', '[::1]:' + s.port]) {
      expect((await rpcCall(s.port, s.token, Method.ping, undefined, { headers: { Host: host } })).status).toBe(403);
      expect((await httpRequest(s.port, { method: 'GET', path: '/health', headers: { Host: host } })).status).toBe(403);
    }
    expect((await rpcCall(s.port, s.token, Method.ping, undefined, { headers: { Host: 'localhost:' + s.port } })).status).toBe(200);
    expect((await rpcCall(s.port, s.token, Method.ping)).status).toBe(200);
  });
  it('corpo grande demais: 413 de verdade (não ECONNRESET)', async () => {
    const s = await start();
    const big = JSON.stringify({ method: 'ping', params: { x: 'x'.repeat(200_000) } });
    const r = await rpcCall(s.port, s.token, Method.ping, undefined, { body: big });
    expect(r.status).toBe(413);
    expect(r.json.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
  it('Content-Length acima do limite é recusado antes de ler o corpo', async () => {
    const s = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: s.port, method: 'POST', path: '/rpc', headers: { Authorization: 'Bearer ' + s.token, 'Content-Length': '50000000' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.write('{"method":"ping"');
    });
    expect(status).toBe(413);
  });
  it('JSON inválido ou corpo fora do formato: 400; GET /rpc: 405; rota desconhecida: 404', async () => {
    const s = await start();
    expect((await rpcCall(s.port, s.token, 'x', undefined, { body: '{nope' })).json.error.code).toBe('BAD_REQUEST');
    expect((await rpcCall(s.port, s.token, 'x', undefined, { body: JSON.stringify({ x: 1 }) })).status).toBe(400);
    expect((await rpcCall(s.port, s.token, 'x', undefined, { body: JSON.stringify({ method: 'Com Espaço' }) })).status).toBe(400);
    expect((await httpRequest(s.port, { method: 'GET', path: '/rpc' })).status).toBe(405);
    expect((await httpRequest(s.port, { method: 'GET', path: '/x' })).status).toBe(404);
  });
});

describe('métodos', () => {
  it('ping é resolvido pelo próprio daemon', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.ping);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: { pong: true, protocolVersion: PROTOCOL_VERSION, extensionConnected: false } });
  });
  it('método fora do registro: 400 UNKNOWN_METHOD, sem chegar à extensão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token });
    const r = await rpcCall(s.port, s.token, 'nao_existe');
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('UNKNOWN_METHOD');
    expect(ext.requests).toHaveLength(0);
  });
  it('params inválidos: 400 BAD_REQUEST', async () => {
    const s = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => TAB } });
    const r = await rpcCall(s.port, s.token, Method.ig_status, { x: 1 });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('BAD_REQUEST');
  });
  it('ig_status: encaminha à extensão e devolve o estado da aba', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => ({ ...TAB, title: 'descartado' }) } });
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: { extensionConnected: true, ...TAB } });
    expect(ext.requests).toEqual([{ type: 'request', id: expect.any(String), method: 'ig_status', params: {} }]);
  });
  it('ig_status sem extensão: estado com extensionConnected false', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.status).toBe(200);
    expect(r.json.result).toEqual({ extensionConnected: false, tabOpen: false, loggedIn: false, url: null, visible: false });
  });
  it('ig_status: erro da extensão (NO_IG_TAB) chega ao chamador com 200', async () => {
    const s = await start();
    await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { ig_status: () => { throw new FakeExtensionError(ErrorCode.NO_IG_TAB, 'Nenhuma aba do Instagram aberta.'); } },
    });
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: false, error: { code: 'NO_IG_TAB', message: 'Nenhuma aba do Instagram aberta.' } });
  });
  it('ig_status: resposta fora do formato (URL de outro site) vira 502 INVALID_RESPONSE', async () => {
    const s = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => ({ ...TAB, url: 'https://evil.example/' }) } });
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe('INVALID_RESPONSE');
  });
  it('reload_extension: encaminha e valida', async () => {
    const s = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { reload_extension: () => ({ reloading: true }) } });
    const r = await rpcCall(s.port, s.token, Method.reload_extension);
    expect(r.json).toEqual({ ok: true, result: { reloading: true } });
  });
  it('sem extensão conectada: 503 EXTENSION_NOT_CONNECTED', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.reload_extension);
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('EXTENSION_NOT_CONNECTED');
  });
  it('método registrado por sessão futura, local ou encaminhado', async () => {
    const s = await start();
    s.daemon.methods.register('local_x', () => ({ ok: true, result: 42 }));
    s.daemon.methods.register('boom', () => { throw new Error('conteúdo secreto'); });
    expect(() => s.daemon.methods.register('ping', () => ({ ok: true, result: 1 }))).toThrow();
    expect((await rpcCall(s.port, s.token, 'local_x')).json).toEqual({ ok: true, result: 42 });
    const b = await rpcCall(s.port, s.token, 'boom');
    expect(b.status).toBe(500);
    expect(b.json.error.code).toBe('INTERNAL');
    expect(JSON.stringify(b.json) + s.logs.join('\n')).not.toContain('conteúdo secreto');
  });
  it('httpStatusFor: erros do Instagram vão com 200', () => {
    expect(httpStatusFor({ ok: false, error: { code: 'BLOCKED', message: '' } })).toBe(200);
    expect(httpStatusFor({ ok: false, error: { code: 'TIMEOUT', message: '' } })).toBe(504);
    expect(httpStatusFor({ ok: true, result: null })).toBe(200);
  });
});

describe('WebSocket', () => {
  it('Origin errada ou ausente: recusado no upgrade', async () => {
    const s = await start();
    await expect(connectExtensionSocket(s.port, { origin: null })).rejects.toThrow('HTTP 403');
    await expect(connectExtensionSocket(s.port, { origin: 'chrome-extension://' + 'b'.repeat(32) })).rejects.toThrow('HTTP 403');
    await expect(connectExtensionSocket(s.port, { origin: 'https://www.instagram.com' })).rejects.toThrow('HTTP 403');
  });
  it('Host errado: recusado no upgrade', async () => {
    const s = await start();
    await expect(connectExtensionSocket(s.port, { host: 'evil.example.com' })).rejects.toThrow('HTTP 403');
    await expect(connectExtensionSocket(s.port, { host: 'evil.example.com:' + s.port })).rejects.toThrow('HTTP 403');
    const ok = await connectExtensionSocket(s.port, { host: 'localhost:' + s.port });
    ok.ws.close();
  });
  it('caminho diferente de /ext: 404', async () => {
    const s = await start();
    await expect(connectExtensionSocket(s.port, { path: '/outro' })).rejects.toThrow('HTTP 404');
  });
  it('token errado fecha com 4001', async () => {
    const s = await start();
    const c = await connectExtensionSocket(s.port);
    c.send({ type: 'auth', token: 'errado', version: PROTOCOL_VERSION });
    expect(await c.closed).toBe(4001);
  });
  it('mensagem que não é auth antes da auth fecha com 4001', async () => {
    const s = await start();
    const c = await connectExtensionSocket(s.port);
    c.send({ type: 'keepalive' });
    expect(await c.closed).toBe(4001);
  });
  it('versão do protocolo diferente fecha com 4003', async () => {
    const s = await start();
    const c = await connectExtensionSocket(s.port);
    c.send({ type: 'auth', token: s.token, version: '999' });
    expect(await c.closed).toBe(4003);
  });
  it('auth fora do prazo fecha com 4001', async () => {
    const s = await start({ authTimeoutMs: 100 });
    const c = await connectExtensionSocket(s.port);
    expect(await c.closed).toBe(4001);
  });
  it('auth_ok traz a versão do protocolo', async () => {
    const s = await start();
    const c = await connectExtensionSocket(s.port);
    c.send({ type: 'auth', token: s.token, version: PROTOCOL_VERSION });
    expect(await c.next()).toEqual({ type: 'auth_ok', version: PROTOCOL_VERSION });
  });
  it('mensagem inválida depois da auth fecha com 1008', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token });
    ext.ws.send('{nope');
    expect(await ext.closed).toBe(1008);
  });
  it('mensagem acima do limite derruba a conexão (1009)', async () => {
    const s = await start({ maxWsPayloadBytes: 1024 });
    const ext = await connectFakeExtension(s.port, { token: s.token });
    ext.send({ type: 'response', id: 'x', ok: true, result: 'x'.repeat(2048) });
    expect(await ext.closed).toBe(1009);
  });
  it('uma conexão por vez: a nova substitui a antiga (4002) e passa a responder', async () => {
    const s = await start();
    const first = await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => ({ ...TAB, visible: false }) } });
    const second = await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => TAB } });
    expect(await first.closed).toBe(4002);
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.json.result.visible).toBe(true);
    expect(second.ws.readyState).toBe(1);
    expect(first.requests).toHaveLength(0);
  });
});

describe('requests pendentes', () => {
  it('extensão muda: 504 TIMEOUT', async () => {
    const s = await start({ requestTimeoutMs: 100 });
    await connectFakeExtension(s.port, { token: s.token, silent: true });
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.status).toBe(504);
    expect(r.json.error.code).toBe('TIMEOUT');
  });
  it('extensão desconecta com request em andamento: 503 EXTENSION_DISCONNECTED', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, silent: true });
    const inflight = rpcCall(s.port, s.token, Method.ig_status);
    while (ext.requests.length === 0) await sleep(10);
    ext.ws.close();
    const r = await inflight;
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('EXTENSION_DISCONNECTED');
  });
  it('conexão substituída com request em andamento: 503 EXTENSION_DISCONNECTED', async () => {
    const s = await start();
    const old = await connectFakeExtension(s.port, { token: s.token, silent: true });
    const inflight = rpcCall(s.port, s.token, Method.ig_status);
    while (old.requests.length === 0) await sleep(10);
    await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => TAB } });
    const r = await inflight;
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('EXTENSION_DISCONNECTED');
  });
  it('resposta tardia do socket substituído é ignorada', async () => {
    const s = await start();
    const old = await connectFakeExtension(s.port, { token: s.token, silent: true });
    // Impede o cliente antigo de processar o close, para ele ainda conseguir enviar.
    (old.ws as any)._socket.pause();
    const fresh = await connectFakeExtension(s.port, { token: s.token, silent: true });
    const inflight = rpcCall(s.port, s.token, Method.ig_status);
    while (fresh.requests.length === 0) await sleep(10);
    const id = fresh.requests[0]!.id;
    old.send({ type: 'response', id, ok: true, result: { ...TAB, loggedIn: false } });
    const early = await Promise.race([inflight.then(() => 'resolved'), sleep(400).then(() => 'pending')]);
    expect(early).toBe('pending');
    fresh.send({ type: 'response', id, ok: true, result: TAB });
    const r = await inflight;
    expect(r.json.result.loggedIn).toBe(true);
  });
  it('conexão sem mensagens é derrubada pelo daemon (idle) e falha os pendentes', async () => {
    const s = await start({ idleTimeoutMs: 200 });
    const ext = await connectFakeExtension(s.port, { token: s.token, silent: true });
    const inflight = rpcCall(s.port, s.token, Method.ig_status);
    await ext.closed;
    const r = await inflight;
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe('EXTENSION_DISCONNECTED');
    expect((await httpRequest(s.port, { method: 'GET', path: '/health' })).json.extensionConnected).toBe(false);
  });
  it('keepalive mantém a conexão viva', async () => {
    // Keepalive a cada 150 ms com o limite de ociosidade em 1 s (margem de mais de 6x), por 1,5 s (mais que o limite).
    const s = await start({ idleTimeoutMs: 1_000 });
    const ext = await connectFakeExtension(s.port, { token: s.token });
    for (let i = 0; i < 10; i++) {
      await sleep(150);
      ext.send({ type: 'keepalive' });
    }
    expect((await httpRequest(s.port, { method: 'GET', path: '/health' })).json.extensionConnected).toBe(true);
    expect(ext.ws.readyState).toBe(1);
  });
  it('encerrar o daemon falha os pendentes', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, silent: true });
    const inflight = rpcCall(s.port, s.token, Method.ig_status).catch(() => null);
    while (ext.requests.length === 0) await sleep(10);
    await s.close();
    td = undefined;
    const r = await inflight;
    if (r) expect(r.json.error.code).toBe('EXTENSION_DISCONNECTED');
    await ext.closed;
  });
});

describe('logs', () => {
  it('nunca levam o token, URLs do Instagram nem conteúdo', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { ig_status: () => ({ ...TAB, url: 'https://www.instagram.com/perfil_inventado/' }) },
    });
    await rpcCall(s.port, s.token, Method.ig_status);
    await rpcCall(s.port, 'token-errado-xyz', Method.ig_status);
    await rpcCall(s.port, s.token, 'x', undefined, { body: JSON.stringify({ method: 'ig_status', params: { segredo: 'mensagem privada' } }) });
    ext.send({ type: 'response', id: 'inexistente', ok: false, error: { code: 'CODIGO COM CONTEUDO', message: 'mensagem privada' } });
    const bad = await connectExtensionSocket(s.port);
    bad.send({ type: 'auth', token: 'outro-token-xyz', version: PROTOCOL_VERSION });
    await bad.closed;
    await connectExtensionSocket(s.port, { origin: 'https://www.instagram.com' }).catch(() => null);
    await sleep(20);
    const all = s.logs.join('\n');
    expect(s.logs.length).toBeGreaterThan(0);
    for (const secret of [s.token, 'token-errado-xyz', 'outro-token-xyz', 'instagram.com', 'perfil_inventado', 'mensagem privada', 'segredo', 'CONTEUDO']) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('captura de rede (net_responses, net_wait)', () => {
  const PAGE = '0123456789abcdef0123456789abcdef';
  // Entrada inventada (nenhum dado real do Instagram).
  const ENTRY = {
    seq: 1,
    kind: 'fetch',
    method: 'POST',
    url: 'https://www.instagram.com/graphql/query',
    status: 200,
    docId: '123',
    friendlyName: 'InventadaQuery',
    startedAt: 10,
    endedAt: 20,
    body: '{"data":{"user":{"username":"perfil_inventado"}}}',
  };
  const STATS = { count: 1, bytes: 200, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
  const BATCH = { pageId: PAGE, entries: [ENTRY], nextSeq: 1, truncated: false, missed: 0, stats: STATS };

  it('net_responses: encaminha os params validados e valida o lote', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { net_responses: () => BATCH } });
    const r = await rpcCall(s.port, s.token, Method.net_responses, { afterSeq: 0, pageId: PAGE, limit: 10, maxBytes: 1000 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: BATCH });
    expect(ext.requests[0]).toMatchObject({ method: 'net_responses', params: { afterSeq: 0, pageId: PAGE, limit: 10, maxBytes: 1000 } });
  });

  it('net_responses: params inválidos (400) sem chegar à extensão; lote fora do formato (502)', async () => {
    const s = await start();
    const bad = { ...BATCH, entries: [{ ...ENTRY, url: 'https://evil.example/graphql/query' }] };
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { net_responses: () => bad } });
    for (const params of [{ limit: 0 }, { limit: 201 }, { maxBytes: 10 ** 8 }, { pageId: 'x' }, { afterSeq: -1 }, { outro: 1 }]) {
      const r = await rpcCall(s.port, s.token, Method.net_responses, params);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('BAD_REQUEST');
    }
    expect(ext.requests).toHaveLength(0);
    const r = await rpcCall(s.port, s.token, Method.net_responses);
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe('INVALID_RESPONSE');
    for (const e of [{ ...ENTRY, body: 1 }, { ...ENTRY, endedAt: 1 }, { ...ENTRY, docId: 'a b' }, { ...ENTRY, kind: 'ws' }]) {
      ext.ws.close();
      await ext.closed;
      await connectFakeExtension(s.port, { token: s.token, handlers: { net_responses: () => ({ ...BATCH, entries: [e] }) } });
      expect((await rpcCall(s.port, s.token, Method.net_responses)).json.error.code).toBe('INVALID_RESPONSE');
    }
  });

  it('net_wait: o daemon espera timeoutMs + margem (não o prazo padrão) e devolve a entrada', async () => {
    const s = await start({ requestTimeoutMs: 100 });
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { net_wait: async () => { await sleep(300); return { pageId: PAGE, entry: ENTRY }; } },
    });
    const r = await rpcCall(s.port, s.token, Method.net_wait, { filter: { friendlyName: 'InventadaQuery', method: 'post' }, timeoutMs: 500 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: { pageId: PAGE, entry: ENTRY } });
    // O filtro segue normalizado (method em maiúsculas).
    expect(ext.requests[0]).toMatchObject({ method: 'net_wait', params: { filter: { friendlyName: 'InventadaQuery', method: 'POST' }, timeoutMs: 500 } });
  });

  it('net_wait: TIMEOUT da extensão chega ao chamador; params inválidos: 400', async () => {
    const s = await start();
    await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { net_wait: () => { throw new FakeExtensionError(ErrorCode.TIMEOUT, 'Nenhuma resposta capturada casou com o filtro no prazo.'); } },
    });
    const r = await rpcCall(s.port, s.token, Method.net_wait, { filter: {}, timeoutMs: 100 });
    expect(r.status).toBe(504);
    expect(r.json.error.code).toBe('TIMEOUT');
    for (const params of [{}, { filter: {}, timeoutMs: 60_001 }, { filter: { pathRegex: '(' } }, { filter: { path: 'sem-barra' } }, { filter: {}, extra: 1 }]) {
      expect((await rpcCall(s.port, s.token, Method.net_wait, params)).status).toBe(400);
    }
  });

  it('logs nunca levam URL, filtro nem corpo', async () => {
    const s = await start();
    await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { net_responses: () => BATCH, net_wait: () => ({ pageId: PAGE, entry: ENTRY }) },
    });
    await rpcCall(s.port, s.token, Method.net_responses, { pageId: PAGE });
    await rpcCall(s.port, s.token, Method.net_wait, { filter: { path: '/api/v1/segredo/', friendlyName: 'FiltroSecreto' } });
    const all = s.logs.join('\n');
    expect(all).toContain('rpc net_responses -> ok');
    expect(all).toContain('rpc net_wait -> ok');
    for (const secret of ['instagram.com', 'graphql', 'perfil_inventado', 'InventadaQuery', 'FiltroSecreto', 'segredo', PAGE]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('navigate', () => {
  const PAGE = 'abcdef0123456789abcdef0123456789';
  const RESULT = { method: 'click', ms: 420, totalMs: 2_100, pageId: PAGE };

  it('encaminha a URL validada com prazo acima do da navegação e valida o resultado', async () => {
    const s = await start({ requestTimeoutMs: 100 });
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { navigate: async () => { await sleep(300); return RESULT; } },
    });
    const r = await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/perfil_inventado/', timeoutMs: 500 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: RESULT });
    expect(ext.requests[0]).toMatchObject({ method: 'navigate', params: { url: 'https://www.instagram.com/perfil_inventado/', timeoutMs: 500 } });
    expect(s.logs.join('\n')).not.toContain('perfil_inventado');
  });

  it('URL fora do Instagram, caminho bloqueado ou params extras: 400 sem chegar à extensão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => RESULT } });
    for (const params of [
      {},
      { url: 'https://evil.example/' },
      { url: 'http://www.instagram.com/' },
      { url: 'https://www.instagram.com/accounts/logout/' },
      { url: 'https://www.instagram.com/x/', timeoutMs: 60_001 },
      { url: 'https://www.instagram.com/x/', extra: 1 },
    ]) {
      const r = await rpcCall(s.port, s.token, Method.navigate, params);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('BAD_REQUEST');
    }
    expect(ext.requests).toHaveLength(0);
  });

  it('resultado fora do formato: 502; TIMEOUT da extensão chega ao chamador', async () => {
    const s = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => ({ ...RESULT, method: 'teleporte' }) } });
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/' })).status).toBe(502);
    const s2 = await startTestDaemon();
    try {
      await connectFakeExtension(s2.port, {
        token: s2.token,
        handlers: { navigate: () => { throw new FakeExtensionError(ErrorCode.TIMEOUT, 'A aba não chegou ao destino no prazo.'); } },
      });
      const r = await rpcCall(s2.port, s2.token, Method.navigate, { url: 'https://www.instagram.com/' });
      expect(r.status).toBe(504);
      expect(r.json.error.code).toBe('TIMEOUT');
    } finally {
      await s2.close();
    }
  });
});

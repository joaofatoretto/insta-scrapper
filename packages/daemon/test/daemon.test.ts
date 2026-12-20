import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BREAKER_RESET_CONFIRM, EXTENSION_RELOAD_PENDING_FILE, ErrorCode, Method, PROTOCOL_VERSION } from '@insta/shared';
import { createDaemon, governorStatePath, httpStatusFor, resolveGovernorConfig, stateDir } from '../src/index';
import {
  FakeExtensionError, TEST_ORIGIN, connectExtensionSocket, connectFakeExtension, httpRequest, rpcCall, startTestDaemon, testGovernorConfig, TEST_EPOCH, FakeClock,
} from '../src/testing';
import type { TestDaemon } from '../src/testing';
import { JOB_RPC_METHODS } from '../src/jobs';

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
    expect(s.dataDir.startsWith(join(homedir(), '.local'))).toBe(false);
    expect(existsSync(join(s.configDir, 'token'))).toBe(true);
    expect(s.token).toMatch(/^[0-9a-f]{64}$/);
  });
  it('reaproveita o token da mesma pasta', async () => {
    const s = await start();
    const again = createDaemon({ port: 0, configDir: s.configDir, dataDir: s.dataDir, extensionId: 'a'.repeat(32) });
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
    expect(r.json).toEqual({ ok: true, result: { extensionConnected: true, ...TAB, breaker: { open: false } } });
    expect(ext.requests).toEqual([{ type: 'request', id: expect.any(String), method: 'ig_status', params: {} }]);
  });
  it('ig_status sem extensão: estado com extensionConnected false', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.status).toBe(200);
    expect(r.json.result).toEqual({ extensionConnected: false, tabOpen: false, loggedIn: false, url: null, visible: false, breaker: { open: false } });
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
  it('extensão de protocolo mais velho: auth_ok, um pedido de recarga e 4003; não vira a conexão; a 2ª dentro de 10 min só fecha', async () => {
    const s = await start();
    const c = await connectExtensionSocket(s.port);
    c.send({ type: 'auth', token: s.token, version: '1' });
    expect(await c.next()).toEqual({ type: 'auth_ok', version: PROTOCOL_VERSION });
    expect(await c.next()).toMatchObject({ type: 'request', method: 'reload_extension' });
    // Sinal de bloqueio ainda vale no modo restrito (segurança da conta).
    c.send({ type: 'signal', code: 'HTTP_429', source: 'network', at: TEST_EPOCH });
    await waitUntil(() => s.daemon.breaker.snapshot().open);
    // Nenhum outro request chega a ela: o /rpc vê a extensão como desconectada.
    expect((await rpcCall(s.port, s.token, Method.reload_extension)).json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    expect(await c.closed).toBe(4003);
    expect(s.logs).toContain('extensão desatualizada (protocolo mais velho): recarga pedida');
    const again = await connectExtensionSocket(s.port);
    again.send({ type: 'auth', token: s.token, version: '1' });
    expect(await again.closed).toBe(4003);
    expect(s.logs.filter((l) => l.includes('recarga pedida'))).toHaveLength(1);
    // Um deploy novo (marcador) vale mesmo dentro do intervalo: a pasta copiada mudou.
    mkdirSync(stateDir(s.dataDir), { recursive: true });
    writeFileSync(join(stateDir(s.dataDir), EXTENSION_RELOAD_PENDING_FILE), 'x');
    const third = await connectExtensionSocket(s.port);
    third.send({ type: 'auth', token: s.token, version: '1' });
    expect(await third.next()).toEqual({ type: 'auth_ok', version: PROTOCOL_VERSION });
    expect(await third.next()).toMatchObject({ type: 'request', method: 'reload_extension' });
    expect(existsSync(join(stateDir(s.dataDir), EXTENSION_RELOAD_PENDING_FILE))).toBe(false);
  });
  it('recarga pendente de um deploy: a extensão que conectar é recarregada uma vez e o marcador some', async () => {
    const s = await start();
    const dir = stateDir(s.dataDir);
    mkdirSync(dir, { recursive: true });
    const marker = join(dir, EXTENSION_RELOAD_PENDING_FILE);
    writeFileSync(marker, 'x');
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { reload_extension: () => ({ reloading: true }) } });
    await waitUntil(() => ext.requests.some((r) => r.method === 'reload_extension'));
    expect(existsSync(marker)).toBe(false);
    expect(s.logs).toContain('recarga da extensão pendente de um deploy: pedida');
    ext.ws.close();
    const ext2 = await connectFakeExtension(s.port, { token: s.token, handlers: { reload_extension: () => ({ reloading: true }) } });
    await new Promise((r) => setTimeout(r, 50));
    expect(ext2.requests).toHaveLength(0);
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

  it('navigate é recusado com BUDGET_EXHAUSTED depois de gasto o orçamento de page_view; a extensão nunca recebe o navigate recusado', async () => {
    const s = await start({ governorConfig: resolveGovernorConfig({ classes: { page_view: { perHour: 2, perDay: 2 } } }, testGovernorConfig()) });
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => RESULT } });
    const url = 'https://www.instagram.com/perfil_inventado/';
    for (let i = 0; i < 2; i++) expect((await rpcCall(s.port, s.token, Method.navigate, { url })).json).toEqual({ ok: true, result: RESULT });
    const r = await rpcCall(s.port, s.token, Method.navigate, { url });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    // Relógio dos testes: offsetClock a partir de TEST_EPOCH; o teto do dia libera 24 h depois da primeira licença.
    expect(r.json.error.retryAt).toBeGreaterThanOrEqual(TEST_EPOCH + 86_400_000);
    expect(r.json.error.retryAt).toBeLessThan(TEST_EPOCH + 86_400_000 + 60_000);
    expect(r.json.error.message).toContain(new Date(r.json.error.retryAt).toISOString());
    expect(ext.requests).toHaveLength(2);
    expect(s.daemon.governor.limits().classes.page_view.hour).toEqual({ used: 2, limit: 2, remaining: 0 });
    expect(s.logs.join('\n')).toContain('rpc navigate -> BUDGET_EXHAUSTED');
    expect(s.logs.join('\n')).not.toContain('perfil_inventado');
    // O estado do governador fica na pasta de dados (temporária) e não guarda a URL.
    expect(readFileSync(governorStatePath(s.dataDir), 'utf8')).not.toContain('perfil_inventado');
  });

  it('navigate sem extensão conectada: EXTENSION_NOT_CONNECTED sem gastar orçamento de page_view', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/' });
    expect(r.json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    expect(s.daemon.governor.limits().classes.page_view.day.used).toBe(0);
  });

  it('navigate fora do horário ativo: OUTSIDE_ACTIVE_HOURS com retryAt, sem chegar à extensão', async () => {
    // offsetClock dos testes começa ao meio-dia UTC: uma janela 02:00–03:00 UTC está fechada.
    const s = await start({ governorConfig: resolveGovernorConfig({ activeHours: { window: { start: '02:00', end: '03:00' }, timeZone: 'UTC' } }, testGovernorConfig()) });
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => RESULT } });
    const r = await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/' });
    expect(r.json.error).toMatchObject({ code: ErrorCode.OUTSIDE_ACTIVE_HOURS, retryAt: Date.UTC(2026, 0, 16, 2) });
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

describe('scroll (sessão 2.2)', () => {
  const PAGE = 'abcdef0123456789abcdef0123456789';
  const RESULT = { pageId: PAGE, moved: 850, atBottom: false, visible: true, steps: 1, ms: 1_400 };
  const auditRows = (s: TestDaemon) =>
    s.daemon.db.sql.prepare('SELECT event, class, target, result, code FROM audit ORDER BY id').all() as Record<string, unknown>[];

  it('conta um list_scroll, encaminha com prazo acima do da rolagem e valida o resultado; auditoria com a classe e o tipo de lista', async () => {
    const s = await start({ requestTimeoutMs: 100 });
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { scroll: async () => { await sleep(300); return RESULT; } },
    });
    const r = await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_reels', steps: 2, timeoutMs: 500 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: RESULT });
    expect(ext.requests).toEqual([expect.objectContaining({ method: 'scroll', params: { target: 'profile_reels', steps: 2, timeoutMs: 500 } })]);
    expect(s.daemon.governor.limits().classes.list_scroll.hour.used).toBe(1);
    expect(s.daemon.governor.limits().classes.page_view.hour.used).toBe(0);
    expect(auditRows(s)).toEqual([
      { event: 'action_granted', class: 'list_scroll', target: 'profile_reels', result: null, code: null },
      { event: 'action_completed', class: 'list_scroll', target: 'profile_reels', result: 'ok', code: null },
    ]);
  });

  it('params inválidos (sem alvo, alvo desconhecido, URL, passos ou prazo fora do intervalo, extras): 400 sem chegar à extensão nem gastar orçamento', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { scroll: () => RESULT } });
    for (const params of [
      {},
      { target: 'feed' },
      { target: 'https://www.instagram.com/perfil_inventado/' },
      { target: 'profile_grid', steps: 0 },
      { target: 'profile_grid', steps: 4 },
      { target: 'profile_grid', steps: 1.5 },
      { target: 'profile_grid', timeoutMs: 30_001 },
      { target: 'profile_grid', url: 'https://www.instagram.com/' },
    ]) {
      const r = await rpcCall(s.port, s.token, Method.scroll, params);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('BAD_REQUEST');
    }
    expect(ext.requests).toHaveLength(0);
    expect(s.daemon.governor.limits().classes.list_scroll.day.used).toBe(0);
  });

  it('sem extensão conectada: EXTENSION_NOT_CONNECTED sem gastar orçamento de list_scroll', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' });
    expect(r.json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    expect(s.daemon.governor.limits().classes.list_scroll.day.used).toBe(0);
    expect(auditRows(s)).toEqual([]);
  });

  it('recusa do governador (orçamento de list_scroll gasto) volta com retryAt e nunca chega à extensão; auditada com o alvo', async () => {
    const s = await start({ governorConfig: resolveGovernorConfig({ classes: { list_scroll: { perHour: 2, perDay: 2 } } }, testGovernorConfig()) });
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { scroll: () => RESULT } });
    for (let i = 0; i < 2; i++) expect((await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' })).json.ok).toBe(true);
    const r = await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' });
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(r.json.error.retryAt).toBeGreaterThanOrEqual(TEST_EPOCH + 86_400_000);
    expect(ext.requests).toHaveLength(2);
    expect(auditRows(s).at(-1)).toEqual({ event: 'action_denied', class: 'list_scroll', target: 'profile_grid', result: null, code: 'BUDGET_EXHAUSTED' });
  });

  it('disjuntor aberto: BLOCKED sem chegar à extensão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { scroll: () => RESULT } });
    s.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    const r = await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' });
    expect(r.json.error.code).toBe(ErrorCode.BLOCKED);
    expect(ext.requests).toHaveLength(0);
  });

  it('resultado fora do formato: 502; erro da extensão (BUSY, TIMEOUT) chega ao chamador e a licença é completada com o código', async () => {
    const s = await start();
    let answer: () => unknown = () => ({ ...RESULT, moved: 'muito' });
    await connectFakeExtension(s.port, { token: s.token, handlers: { scroll: () => answer() } });
    expect((await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' })).status).toBe(502);
    answer = () => ({ ...RESULT, steps: 4 });
    expect((await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' })).status).toBe(502);
    answer = () => { throw new FakeExtensionError(ErrorCode.TIMEOUT, 'A rolagem não coube no prazo.'); };
    const r = await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' });
    expect(r.status).toBe(504);
    expect(r.json.error.code).toBe('TIMEOUT');
    const completed = auditRows(s).filter((a) => a.event === 'action_completed');
    expect(completed.map((a) => a.code)).toEqual(['INVALID_RESPONSE', 'INVALID_RESPONSE', 'TIMEOUT']);
  });

  it('extensão anterior à 2.2 (não conhece scroll): UNKNOWN_METHOD claro, sem derrubar a conexão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => TAB } });
    const r = await rpcCall(s.port, s.token, Method.scroll, { target: 'profile_grid' });
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe('UNKNOWN_METHOD');
    expect(ext.requests.map((q) => q.method)).toEqual(['scroll']);
    // A conexão segue de pé.
    expect((await rpcCall(s.port, s.token, Method.ig_status)).json.result.extensionConnected).toBe(true);
    expect(auditRows(s).at(-1)).toMatchObject({ event: 'action_completed', class: 'list_scroll', code: 'UNKNOWN_METHOD' });
  });
});

describe('search_type (sessão 2.4)', () => {
  const PAGE = 'abcdef0123456789abcdef0123456789';
  const RESULT = { pageId: PAGE, typed: 4, lastKeyAt: TEST_EPOCH + 5_000, focused: true, visible: true, cleared: false, ms: 2_400 };
  const auditRows = (s: TestDaemon) =>
    s.daemon.db.sql.prepare('SELECT event, class, target, result, code FROM audit ORDER BY id').all() as Record<string, unknown>[];

  it('conta um page_view com o alvo search_box, encaminha o texto sem as pontas com prazo acima do da digitação e valida o resultado; o texto nunca vai para log nem auditoria', async () => {
    const s = await start({ requestTimeoutMs: 100 });
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { search_type: async () => { await sleep(300); return RESULT; } },
    });
    const r = await rpcCall(s.port, s.token, Method.search_type, { query: '  bolo_inventado ', timeoutMs: 500 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: RESULT });
    expect(ext.requests).toEqual([expect.objectContaining({ method: 'search_type', params: { query: 'bolo_inventado', timeoutMs: 500 } })]);
    expect(s.daemon.governor.limits().classes.page_view.hour.used).toBe(1);
    expect(s.daemon.governor.limits().classes.list_scroll.hour.used).toBe(0);
    expect(auditRows(s)).toEqual([
      { event: 'action_granted', class: 'page_view', target: 'search_box', result: null, code: null },
      { event: 'action_completed', class: 'page_view', target: 'search_box', result: 'ok', code: null },
    ]);
    expect(s.logs.join('\n')).not.toContain('bolo_inventado');
  });

  it('o diagnóstico (contagens e sim/não) passa adiante', async () => {
    const s = await start();
    const diag = {
      candidates: 2, visibleCandidates: 1, pointHit: true, clickedCover: true, pointForeign: false, focusedByClick: false, focusCalled: true,
      activeMatched: true, inputSwapped: false,
    };
    await connectFakeExtension(s.port, { token: s.token, handlers: { search_type: () => ({ ...RESULT, diag }) } });
    expect((await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' })).json).toEqual({ ok: true, result: { ...RESULT, diag } });
  });

  it('params inválidos (sem texto, vazio, longo, quebra de linha, prazo fora do intervalo, extras): 400 sem chegar à extensão nem gastar orçamento', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { search_type: () => RESULT } });
    for (const params of [
      {}, { query: '' }, { query: '   ' }, { query: 'a'.repeat(61) }, { query: 'abc' + String.fromCharCode(10) }, { query: 'a' + String.fromCharCode(9) + 'b' },
      { query: 'abc', timeoutMs: 0 }, { query: 'abc', timeoutMs: 60_001 }, { query: 'abc', url: 'https://www.instagram.com/' },
    ]) {
      const r = await rpcCall(s.port, s.token, Method.search_type, params);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('BAD_REQUEST');
    }
    expect(ext.requests).toHaveLength(0);
    expect(s.daemon.governor.limits().classes.page_view.day.used).toBe(0);
  });

  it('sem extensão conectada: EXTENSION_NOT_CONNECTED sem gastar orçamento de page_view', async () => {
    const s = await start();
    const r = await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' });
    expect(r.json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    expect(s.daemon.governor.limits().classes.page_view.day.used).toBe(0);
    expect(auditRows(s)).toEqual([]);
  });

  it('recusa do governador (orçamento de page_view gasto) volta com retryAt e nunca chega à extensão; auditada com search_box', async () => {
    const s = await start({ governorConfig: resolveGovernorConfig({ classes: { page_view: { perHour: 2, perDay: 2 } } }, testGovernorConfig()) });
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { search_type: () => RESULT } });
    for (let i = 0; i < 2; i++) expect((await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' })).json.ok).toBe(true);
    const r = await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' });
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(r.json.error.retryAt).toBeGreaterThanOrEqual(TEST_EPOCH + 86_400_000);
    expect(ext.requests).toHaveLength(2);
    expect(auditRows(s).at(-1)).toEqual({ event: 'action_denied', class: 'page_view', target: 'search_box', result: null, code: 'BUDGET_EXHAUSTED' });
  });

  it('disjuntor aberto: BLOCKED sem chegar à extensão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { search_type: () => RESULT } });
    s.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    const r = await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' });
    expect(r.json.error.code).toBe(ErrorCode.BLOCKED);
    expect(ext.requests).toHaveLength(0);
  });

  it('resultado fora do formato: 502; erros da extensão (NO_SEARCH_BOX, TIMEOUT) chegam ao chamador e a licença é completada com o código', async () => {
    const s = await start();
    let answer: () => unknown = () => ({ ...RESULT, typed: 'quatro' });
    await connectFakeExtension(s.port, { token: s.token, handlers: { search_type: () => answer() } });
    expect((await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' })).status).toBe(502);
    answer = () => ({ ...RESULT, diag: { candidates: 1 } });
    expect((await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' })).status).toBe(502);
    answer = () => { throw new FakeExtensionError(ErrorCode.NO_SEARCH_BOX, 'Nenhuma caixa de busca visível.'); };
    const none = await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' });
    expect(none.json.error.code).toBe('NO_SEARCH_BOX');
    answer = () => { throw new FakeExtensionError(ErrorCode.TIMEOUT, 'A digitação não coube no prazo.'); };
    const r = await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' });
    expect(r.status).toBe(504);
    expect(r.json.error.code).toBe('TIMEOUT');
    const completed = auditRows(s).filter((a) => a.event === 'action_completed');
    expect(completed.map((a) => a.code)).toEqual(['INVALID_RESPONSE', 'INVALID_RESPONSE', 'NO_SEARCH_BOX', 'TIMEOUT']);
  });

  it('extensão anterior à 2.4 (não conhece search_type): UNKNOWN_METHOD claro, sem derrubar a conexão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => TAB } });
    const r = await rpcCall(s.port, s.token, Method.search_type, { query: 'abc' });
    expect(r.json.ok).toBe(false);
    expect(r.json.error.code).toBe('UNKNOWN_METHOD');
    expect(ext.requests.map((q) => q.method)).toEqual(['search_type']);
    expect((await rpcCall(s.port, s.token, Method.ig_status)).json.result.extensionConnected).toBe(true);
    expect(auditRows(s).at(-1)).toMatchObject({ event: 'action_completed', class: 'page_view', target: 'search_box', code: 'UNKNOWN_METHOD' });
  });
});

describe('search_open (sessão 2.7)', () => {
  const PAGE = 'abcdef0123456789abcdef0123456789';
  const DIAG = {
    inputs: 1, visibleInputs: 1, valueMatches: true, inputFocused: true, links: 5, resultsExact: 1, resultsOther: 0, tagExact: 1, tagOther: 0,
    profile: 2, post: 1, location: 0, other: 0, seeAll: 0, seeAllLinks: 0, seeAllLinkClass: 'none',
    target: { kind: 'results', tag: 'a', role: 'none', containerRole: 'listbox', inDialog: false, nearInput: 8 }, focusCalled: false,
    queryTextExact: 0, queryTextContains: 0, queryRow: null, nearClickables: 4, nearNoHref: 0, inputInForm: false, formHasSubmit: false, willSubmit: false,
  };
  const OPENED = { pageId: PAGE, method: 'link', arrived: true, at: 'results', ms: 700, totalMs: 2_900, diag: DIAG };
  const INSPECTED = { pageId: PAGE, method: 'none', arrived: false, at: 'explore', ms: 0, totalMs: 40, diag: DIAG };
  const auditRows = (s: TestDaemon) =>
    s.daemon.db.sql.prepare('SELECT event, class, target, result, code FROM audit ORDER BY id').all() as Record<string, unknown>[];

  it('inspect não passa pelo governador: nenhum page_view, nenhuma linha de auditoria; o resultado passa validado', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { search_open: () => INSPECTED } });
    const r = await rpcCall(s.port, s.token, Method.search_open, { query: ' #tag_inventada ', how: 'inspect' });
    expect(r.json).toEqual({ ok: true, result: INSPECTED });
    expect(ext.requests).toEqual([expect.objectContaining({ method: 'search_open', params: { query: '#tag_inventada', how: 'inspect' } })]);
    expect(s.daemon.governor.limits().classes.page_view.day.used).toBe(0);
    expect(auditRows(s)).toEqual([]);
    // Nem o disjuntor aberto impede só contar o que a tela mostra (nada toca no Instagram).
    s.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    expect((await rpcCall(s.port, s.token, Method.search_open, { query: 'a', how: 'inspect' })).json.ok).toBe(true);
  });

  it('link, enter e auto contam um page_view com o alvo search_results e encaminham com prazo acima do da abertura; o texto nunca vai para log nem auditoria', async () => {
    const s = await start({ requestTimeoutMs: 100 });
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { search_open: async (p) => { await sleep(300); return { ...OPENED, method: (p as { how: string }).how === 'enter' ? 'enter' : 'link' }; } },
    });
    for (const how of ['link', 'enter', 'auto']) {
      const r = await rpcCall(s.port, s.token, Method.search_open, { query: 'palavra_inventada', how, timeoutMs: 500 });
      expect(r.status, how).toBe(200);
      expect(r.json.ok, how).toBe(true);
    }
    expect(ext.requests.map((q) => q.params)).toEqual([
      { query: 'palavra_inventada', how: 'link', timeoutMs: 500 }, { query: 'palavra_inventada', how: 'enter', timeoutMs: 500 },
      { query: 'palavra_inventada', how: 'auto', timeoutMs: 500 },
    ]);
    expect(s.daemon.governor.limits().classes.page_view.hour.used).toBe(3);
    expect(auditRows(s).slice(0, 2)).toEqual([
      { event: 'action_granted', class: 'page_view', target: 'search_results', result: null, code: null },
      { event: 'action_completed', class: 'page_view', target: 'search_results', result: 'ok', code: null },
    ]);
    expect(JSON.stringify(auditRows(s))).not.toContain('palavra_inventada');
    expect(s.logs.join('\n')).not.toContain('palavra_inventada');
  });

  it('params inválidos: 400 sem chegar à extensão nem gastar orçamento; sem extensão: EXTENSION_NOT_CONNECTED', async () => {
    const s = await start();
    expect((await rpcCall(s.port, s.token, Method.search_open, { query: 'abc', how: 'link' })).json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    expect((await rpcCall(s.port, s.token, Method.search_open, { query: 'abc', how: 'inspect' })).json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { search_open: () => OPENED } });
    for (const params of [{}, { query: 'abc' }, { query: 'abc', how: 'click' }, { query: 'abc', how: 'row' }, { query: '', how: 'link' }, { query: 'abc', how: 'link', timeoutMs: 40_001 }, { query: 'abc', how: 'link', url: 'x' }]) {
      const r = await rpcCall(s.port, s.token, Method.search_open, params);
      expect(r.status, JSON.stringify(params)).toBe(400);
    }
    expect(ext.requests).toHaveLength(0);
    expect(s.daemon.governor.limits().classes.page_view.day.used).toBe(0);
    expect(auditRows(s)).toEqual([]);
  });

  it('disjuntor aberto: link recusado com BLOCKED sem chegar à extensão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { search_open: () => OPENED } });
    s.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    expect((await rpcCall(s.port, s.token, Method.search_open, { query: 'abc', how: 'link' })).json.error.code).toBe(ErrorCode.BLOCKED);
    expect(ext.requests).toHaveLength(0);
  });

  it('erros da extensão (NO_RESULTS_LINK, SEARCH_NOT_OPENED, WRONG_PAGE) chegam ao chamador e a licença é completada com o código; fora do formato: 502', async () => {
    const s = await start();
    let answer: () => unknown = () => ({ ...OPENED, diag: { ...DIAG, links: 'cinco' } });
    await connectFakeExtension(s.port, { token: s.token, handlers: { search_open: () => answer() } });
    expect((await rpcCall(s.port, s.token, Method.search_open, { query: 'abc', how: 'link' })).status).toBe(502);
    for (const code of [ErrorCode.NO_RESULTS_LINK, ErrorCode.SEARCH_NOT_OPENED, ErrorCode.WRONG_PAGE]) {
      answer = () => { throw new FakeExtensionError(code, 'recusa'); };
      expect((await rpcCall(s.port, s.token, Method.search_open, { query: 'abc', how: 'link' })).json.error.code).toBe(code);
    }
    const completed = auditRows(s).filter((a) => a.event === 'action_completed');
    expect(completed.map((a) => a.code)).toEqual(['INVALID_RESPONSE', 'NO_RESULTS_LINK', 'SEARCH_NOT_OPENED', 'WRONG_PAGE']);
  });

  it('extensão anterior à 2.7 (não conhece search_open): UNKNOWN_METHOD claro, sem derrubar a conexão', async () => {
    const s = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { ig_status: () => TAB } });
    const r = await rpcCall(s.port, s.token, Method.search_open, { query: 'abc', how: 'enter' });
    expect(r.json.error.code).toBe('UNKNOWN_METHOD');
    expect((await rpcCall(s.port, s.token, Method.ig_status)).json.result.extensionConnected).toBe(true);
    expect(auditRows(s).at(-1)).toMatchObject({ event: 'action_completed', class: 'page_view', target: 'search_results', code: 'UNKNOWN_METHOD' });
  });

  it('um job pode chamar search_open', () => {
    expect(JOB_RPC_METHODS).toContain('search_open');
  });
});

describe('disjuntor (sessão 1.4)', () => {
  const PAGE = '0123456789abcdef0123456789abcdef';
  const NAV_RESULT = { method: 'click', ms: 420, totalMs: 2_100, pageId: PAGE };
  // Resposta simulada de bloqueio (inventada): o formato que a arquitetura documenta.
  const BLOCKED_ENTRY = {
    seq: 7,
    kind: 'fetch',
    method: 'POST',
    url: 'https://www.instagram.com/api/v1/web/likes/123/like/',
    status: 400,
    startedAt: 10,
    endedAt: 20,
    body: '{"message":"feedback_required","spam":true,"status":"fail"}',
  };
  const STATS = { count: 1, bytes: 200, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
  const URL_OK = 'https://www.instagram.com/perfil_inventado/';

  it('feedback_required simulado abre o disjuntor e a próxima ação devolve BLOCKED (via net_wait)', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: {
        net_wait: () => ({ pageId: PAGE, entry: BLOCKED_ENTRY }),
        navigate: () => NAV_RESULT,
        ig_status: () => TAB,
      },
    });
    // O resultado de net_wait sai como veio: o daemon só olha.
    const w = await rpcCall(s.port, s.token, Method.net_wait, { filter: { path: '/api/v1/' } });
    expect(w.json).toEqual({ ok: true, result: { pageId: PAGE, entry: BLOCKED_ENTRY } });
    const r = await rpcCall(s.port, s.token, Method.navigate, { url: URL_OK });
    expect(r.status).toBe(200);
    expect(r.json.error.code).toBe(ErrorCode.BLOCKED);
    expect(r.json.error.message).toContain('FEEDBACK_REQUIRED');
    expect(r.json.error.retryAt).toBe(s.daemon.breaker.snapshot().closesAt);
    expect(ext.requests.map((q) => q.method)).toEqual(['net_wait']);
    const st = await rpcCall(s.port, s.token, Method.ig_status);
    expect(st.json.result.breaker).toMatchObject({ open: true, code: 'FEEDBACK_REQUIRED', source: 'network' });
    expect(st.json.result.breaker.closesAt - st.json.result.breaker.openedAt).toBe(24 * 3_600_000);
    expect(s.logs.join('\n')).toMatch(/disjuntor aberto: FEEDBACK_REQUIRED \(network\) até /);
    expect(s.logs.join('\n')).not.toContain('perfil_inventado');
  });

  it('feedback_required simulado numa entrada de net_responses também abre o disjuntor', async () => {
    const s = await start();
    const normal = { ...BLOCKED_ENTRY, seq: 6, status: 200, body: '{"status":"ok","comments":[{"text":"feedback_required"}]}' };
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { net_responses: () => ({ pageId: PAGE, entries: [normal], nextSeq: 6, truncated: false, missed: 0, stats: STATS }), navigate: () => NAV_RESULT },
    });
    await rpcCall(s.port, s.token, Method.net_responses);
    // Comentário com a palavra, aninhado: não dispara.
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    await ext.ws.close();
    await ext.closed;
    const ext2 = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { net_responses: () => ({ pageId: PAGE, entries: [normal, BLOCKED_ENTRY], nextSeq: 7, truncated: false, missed: 0, stats: STATS }), navigate: () => NAV_RESULT },
    });
    const r = await rpcCall(s.port, s.token, Method.net_responses);
    expect(r.json.result.entries).toHaveLength(2);
    expect(s.daemon.breaker.snapshot()).toMatchObject({ open: true, code: 'FEEDBACK_REQUIRED' });
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: URL_OK })).json.error.code).toBe(ErrorCode.BLOCKED);
    expect(ext2.requests.map((q) => q.method)).toEqual(['net_responses']);
  });

  it('mensagem signal da extensão (protocolo 2) abre o disjuntor; navigate recusado sem chegar à extensão', async () => {
    const s = await start();
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => NAV_RESULT } });
    ext.send({ type: 'signal', code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen', at: TEST_EPOCH });
    await waitUntil(() => s.daemon.breaker.snapshot().open);
    expect(s.daemon.breaker.snapshot()).toMatchObject({ open: true, code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen' });
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: URL_OK })).json.error.code).toBe(ErrorCode.BLOCKED);
    expect(ext.requests).toHaveLength(0);
    expect(s.logs).toContain('sinal de bloqueio da extensão: SCREEN_TRY_AGAIN_LATER (screen)');
  });

  it('signal inválido (código desconhecido, campo faltando) fecha o socket como outra mensagem inválida', async () => {
    const s = await start();
    for (const bad of [
      { type: 'signal', code: 'INVENTADO', source: 'screen', at: 1 },
      { type: 'signal', code: 'HTTP_429', source: 'dom', at: 1 },
      { type: 'signal', code: 'HTTP_429', source: 'network' },
    ]) {
      const ext = await connectFakeExtension(s.port, { token: s.token });
      ext.send(bad);
      expect(await ext.closed).toBe(1008);
    }
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
  });

  it('versão antiga do protocolo (1) é recusada com 4003', async () => {
    const s = await start();
    expect(PROTOCOL_VERSION).toBe('2');
    const c = await connectExtensionSocket(s.port);
    c.send({ type: 'auth', token: s.token, version: '1' });
    expect(await c.closed).toBe(4003);
  });

  it('ig_status: aviso na tela (block) ou URL /challenge/ abrem o disjuntor; o resultado mostra o disjuntor e não leva o block', async () => {
    const s = await start();
    await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { ig_status: () => ({ ...TAB, block: { code: 'SCREEN_RESTRICTED', source: 'screen' } }) },
    });
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.json.result).toEqual({ extensionConnected: true, ...TAB, breaker: expect.objectContaining({ open: true, code: 'SCREEN_RESTRICTED' }) });
    expect(r.json.result.block).toBeUndefined();

    const s2 = await startTestDaemon();
    try {
      await connectFakeExtension(s2.port, { token: s2.token, handlers: { ig_status: () => ({ ...TAB, url: 'https://www.instagram.com/challenge/1/x/' }) } });
      const r2 = await rpcCall(s2.port, s2.token, Method.ig_status);
      expect(r2.json.result.breaker).toMatchObject({ open: true, code: 'CHALLENGE_URL', source: 'url' });
    } finally {
      await s2.close();
    }
  });

  it('ig_status sem extensão também mostra o disjuntor aberto', async () => {
    const s = await start();
    s.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    const r = await rpcCall(s.port, s.token, Method.ig_status);
    expect(r.json.result).toMatchObject({ extensionConnected: false, breaker: { open: true, code: 'HTTP_429', source: 'network' } });
  });

  it('breaker_reset: exige a confirmação; fecha o disjuntor e pede à extensão o local_guard_reset', async () => {
    const s = await start();
    s.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: { local_guard_reset: () => ({ cleared: true, wasBlocked: true }), navigate: () => NAV_RESULT },
    });
    for (const params of [undefined, {}, { confirm: 'sim' }, { confirm: BREAKER_RESET_CONFIRM, extra: 1 }]) {
      expect((await rpcCall(s.port, s.token, Method.breaker_reset, params)).json.error.code).toBe('BAD_REQUEST');
    }
    expect(s.daemon.breaker.snapshot().open).toBe(true);
    const st = await rpcCall(s.port, s.token, Method.breaker_status);
    expect(st.json.result).toEqual({ breaker: expect.objectContaining({ open: true, code: 'HTTP_429' }), recentOpens: 1 });
    const r = await rpcCall(s.port, s.token, Method.breaker_reset, { confirm: BREAKER_RESET_CONFIRM });
    expect(r.json).toEqual({ ok: true, result: { wasOpen: true, localGuardCleared: true } });
    expect(ext.requests.map((q) => q.method)).toEqual(['local_guard_reset']);
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: URL_OK })).json.ok).toBe(true);
  });

  it('breaker_reset sem extensão: fecha e avisa que o bloqueio local não foi limpo', async () => {
    const s = await start();
    s.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    const r = await rpcCall(s.port, s.token, Method.breaker_reset, { confirm: BREAKER_RESET_CONFIRM });
    expect(r.json.result).toEqual({ wasOpen: true, localGuardCleared: false });
  });

  it('daemon.breaker.onOpen: o gancho dos jobs é chamado quando um sinal chega pela rede', async () => {
    const s = await start();
    const seen: string[] = [];
    s.daemon.breaker.onOpen((cause) => seen.push(cause.code + '/' + cause.source));
    const ext = await connectFakeExtension(s.port, { token: s.token });
    ext.send({ type: 'signal', code: 'HTTP_429', source: 'network', at: TEST_EPOCH });
    await waitUntil(() => seen.length > 0);
    expect(seen).toEqual(['HTTP_429/network']);
  });

  it('resposta de bloqueio antiga no buffer não reabre o disjuntor depois do reset nem do fechamento pelo prazo (cada pageId/seq uma vez)', async () => {
    const clock = new FakeClock();
    const s = await start({ clock });
    const batch = { pageId: PAGE, entries: [{ ...BLOCKED_ENTRY, endedAt: clock.now() - 1_000, startedAt: clock.now() - 2_000 }], nextSeq: 7, truncated: false, missed: 0, stats: STATS };
    await connectFakeExtension(s.port, { token: s.token, handlers: { net_responses: () => batch } });
    await rpcCall(s.port, s.token, Method.net_responses);
    expect(s.daemon.breaker.snapshot().open).toBe(true);
    await rpcCall(s.port, s.token, Method.breaker_reset, { confirm: BREAKER_RESET_CONFIRM });
    await rpcCall(s.port, s.token, Method.net_responses);
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    // Abre de novo por uma resposta nova (seq 8) e fecha pelo prazo; o buffer inteiro de novo não reabre.
    const fresh = { ...batch, entries: [...batch.entries, { ...BLOCKED_ENTRY, seq: 8, startedAt: clock.now(), endedAt: clock.now() }], nextSeq: 8 };
    batch.entries = fresh.entries;
    await rpcCall(s.port, s.token, Method.net_responses);
    const { closesAt, open } = s.daemon.breaker.snapshot();
    expect(open).toBe(true);
    expect(closesAt! - clock.now()).toBe(36 * 3_600_000);
    clock.setNow(closesAt!);
    await rpcCall(s.port, s.token, Method.net_responses);
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    expect(s.daemon.breaker.recentOpens()).toBe(2);
  });

  it('depois de reiniciar o daemon (memória das vistas perdida), uma resposta de antes do reset continua sem reabrir', async () => {
    const clock = new FakeClock();
    const a = await startTestDaemon({ clock });
    const dataDir = a.dataDir;
    try {
      a.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
      clock.setNow(clock.now() + 3_600_000);
      a.daemon.breaker.reset();
    } finally {
      await a.daemon.close();
    }
    const s = await start({ clock, dataDir });
    const old = { ...BLOCKED_ENTRY, startedAt: clock.now() - 3_000_000, endedAt: clock.now() - 2_900_000 };
    await connectFakeExtension(s.port, { token: s.token, handlers: { net_wait: () => ({ pageId: PAGE, entry: old }) } });
    await rpcCall(s.port, s.token, Method.net_wait, { filter: {} });
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    await s.close();
    td = undefined;
    for (const d of [dataDir, a.configDir]) rmSync(d, { recursive: true, force: true });
  });

  it('sinal que saiu da fila da extensão (queued) e é de antes do reset é ignorado; sinal ao vivo com hora antiga abre (relógio do Windows atrás)', async () => {
    const clock = new FakeClock();
    const s = await start({ clock });
    s.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    clock.setNow(clock.now() + 3_600_000);
    s.daemon.breaker.reset();
    const ext = await connectFakeExtension(s.port, { token: s.token });
    ext.send({ type: 'signal', code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen', at: clock.now() - 600_000, queued: true });
    await rpcCall(s.port, s.token, Method.ping);
    await waitUntil(() => s.logs.some((l) => l.startsWith('sinal antigo ignorado')));
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    ext.send({ type: 'signal', code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen', at: clock.now() - 600_000 });
    await waitUntil(() => s.daemon.breaker.snapshot().open);
  });

  it('falha ao gravar o estado do disjuntor num sinal da extensão: o daemon segue no ar e o disjuntor abre em memória', async () => {
    const s = await start();
    mkdirSync(join(s.dataDir, 'state', 'breaker.json'), { recursive: true });
    const ext = await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => ({ method: 'click', ms: 1, totalMs: 1, pageId: PAGE }) } });
    ext.send({ type: 'signal', code: 'HTTP_429', source: 'network', at: TEST_EPOCH });
    await waitUntil(() => s.daemon.breaker.snapshot().open);
    expect((await rpcCall(s.port, s.token, Method.ping)).json.ok).toBe(true);
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: URL_OK })).json.error.code).toBe(ErrorCode.BLOCKED);
    expect(s.logs).toContain('disjuntor: falha ao gravar o estado (EISDIR)');
  });

  it('o estado do disjuntor fica na pasta de dados (temporária nos testes)', async () => {
    const s = await start();
    s.daemon.breaker.trip({ code: 'SPAM', source: 'network' });
    expect(existsSync(join(s.dataDir, 'state', 'breaker.json'))).toBe(true);
  });
});

async function waitUntil(cond: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('condição não atingida a tempo');
    await sleep(10);
  }
}

// Ponta a ponta sem o Chrome: daemon real (porta aleatória, token em pasta temporária) + o código real da extensão
// (Connection, handleRequest/igStatus e a checagem do content script) sobre um WebSocket de verdade, com Origin
// chrome-extension://<EXTENSION_ID>, e abas simuladas + a tool ig_status chamada por um cliente MCP de verdade.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DEFAULT_PORT, EXTENSION_ID, ErrorCode } from '@insta/shared';
import { resolveGovernorConfig } from '@insta/daemon';
import {
  TEST_ACCOUNT, connectFakeExtension, fakeTabStatus, rpcCall, startTestDaemon, testGovernorConfig,
} from '@insta/daemon/testing';
import type { TestDaemon } from '@insta/daemon/testing';
import { Connection } from '@insta/extension/connection';
import type { SocketLike } from '@insta/extension/connection';
import { handleRequest } from '@insta/extension/logic';
import type { BrowserApi, TabInfo, WindowInfo } from '@insta/extension/logic';
import { CaptureBuffer } from '@insta/extension/capture-buffer';
import { answerNet } from '@insta/extension/content-net';
import { CONTENT_STATUS } from '@insta/extension/messages';
import { answerStatus } from '@insta/extension/page';
import type { PageLike } from '@insta/extension/page';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { DaemonClient } from '../src/client';
import { createMcpServer } from '../src/server';
import { ACCOUNT_FIELD_MISSING_HINT, ACCOUNT_REASON_HINTS } from '../src/tools';

const ORIGIN = 'chrome-extension://' + EXTENSION_ID;
const IG_URL = 'https://www.instagram.com/explore/';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Navegador simulado: abas, janelas e páginas (o content script real responde a partir delas, com o buffer real). */
class FakeChrome implements BrowserApi {
  tabs: TabInfo[] = [];
  windows: Record<number, WindowInfo> = {};
  pages: Record<number, PageLike> = {};
  buffers: Record<number, CaptureBuffer> = {};
  reloads = 0;
  async queryTabs(pattern: string) {
    expect(pattern).toBe('https://www.instagram.com/*');
    return this.tabs;
  }
  async getWindow(id: number) {
    const w = this.windows[id];
    if (!w) throw new Error('sem janela');
    return w;
  }
  async getTab(id: number) {
    return this.tabs.find((t) => t.id === id);
  }
  async sendMessage(tabId: number, message: unknown) {
    const page = this.pages[tabId];
    if (!page) throw new Error('Receiving end does not exist.');
    if ((message as { type?: unknown }).type === CONTENT_STATUS) return answerStatus(page);
    const buffer = this.buffers[tabId];
    const net = buffer ? answerNet(buffer, message) : undefined;
    if (net === undefined) throw new Error('mensagem inesperada');
    return net;
  }
  async injectContentScript() {
    throw new Error('não injeta');
  }
  scheduleReload() {
    this.reloads++;
  }
}

/** Página inventada: cookie de sessão presente ou tela de login. */
function fakePage(loggedIn: boolean, visibility = 'visible'): PageLike {
  return {
    querySelector: (sel: string) => (!loggedIn && (sel.includes('username') || sel.includes('password')) ? {} : null),
    cookie: loggedIn ? 'ds_user_id=1234' : 'csrftoken=abc',
    visibilityState: visibility,
  };
}

interface Rig {
  td: TestDaemon;
  chrome: FakeChrome;
  conn: Connection;
  mcp: Client;
  call(): Promise<{ isError?: boolean; text: string }>;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function startExtension(port: () => number, token: string, chrome: FakeChrome): Connection {
  const conn = new Connection({
    getConfig: async () => ({ token, port: port() }),
    createSocket: (url) => {
      const ws = new WebSocket(url, { headers: { Origin: ORIGIN } });
      // O ws (Node) emite 'error' ao fechar um socket ainda conectando; o do navegador não. Ouvinte fixo para não estourar.
      ws.on('error', () => {});
      return ws as unknown as SocketLike;
    },
    handleRequest: (req) => handleRequest(req, chrome),
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
  });
  cleanups.push(() => conn.stop());
  return conn;
}

async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('condição não atingida a tempo');
    await sleep(10);
  }
}

async function connectMcp(client: DaemonClient): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(client);
  await server.connect(serverSide);
  const mcp = new Client({ name: 'e2e', version: '0.0.0' });
  await mcp.connect(clientSide);
  cleanups.push(async () => {
    await mcp.close();
    await server.close();
  });
  return mcp;
}

async function callIgStatus(mcp: Client): Promise<{ isError?: boolean; text: string }> {
  const r = (await mcp.callTool({ name: 'ig_status', arguments: {} })) as { isError?: boolean; content: { type: string; text: string }[] };
  return { ...(r.isError ? { isError: true } : {}), text: r.content[0]?.text ?? '' };
}

async function rig(opts: { connectExtension?: boolean } = {}): Promise<Rig> {
  const td = await startTestDaemon({ extensionId: EXTENSION_ID });
  cleanups.push(() => td.close());
  expect(td.port).not.toBe(DEFAULT_PORT);
  const chrome = new FakeChrome();
  const conn = startExtension(() => td.port, td.token, chrome);
  if (opts.connectExtension !== false) {
    conn.restart();
    await waitFor(() => conn.getStatus().state === 'connected');
    await waitFor(() => td.daemon.extensionConnected);
  }
  const mcp = await connectMcp(new DaemonClient({ port: td.port, configDir: td.configDir }));
  return { td, chrome, conn, mcp, call: () => callIgStatus(mcp) };
}

function openTab(chrome: FakeChrome, opts: { loggedIn?: boolean; url?: string; active?: boolean; minimized?: boolean; visibility?: string } = {}) {
  chrome.tabs = [{ id: 11, windowId: 3, url: opts.url ?? IG_URL, active: opts.active ?? true, lastAccessed: 1 }];
  chrome.windows = { 3: { state: opts.minimized ? 'minimized' : 'normal', type: 'normal', focused: true } };
  chrome.pages = { 11: fakePage(opts.loggedIn ?? true, opts.visibility) };
}

describe('ig_status de ponta a ponta (MCP -> daemon -> WebSocket -> extensão)', () => {
  it('o servidor MCP expõe as tools ig_status, ig_limits e as de job', async () => {
    const r = await rig({ connectExtension: false });
    const { tools } = await r.mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual(['ig_status', 'ig_limits', 'get_job', 'list_jobs', 'cancel_job', 'resume_job', 'get_profile', 'list_posts', 'get_post', 'ig_search', 'similar_accounts', 'get_tagged', 'get_comments', 'engaged_audience', 'get_likers', 'get_followers', 'get_following', 'enrich_users', 'filter_users', 'save_leads', 'list_leads', 'lead', 'tag_lead', 'note_lead', 'set_status', 'export_leads', 'draft_dm', 'send_approved', 'engage', 'create_campaign', 'create_follow_up', 'write_messages', 'campaign_status', 'approve_messages', 'pause_campaign', 'resume_campaign', 'campaign_report', 'check_inbox', 'read_thread', 'suppress', 'download_media', 'export_to_video_script']);
  });

  it('aba aberta, logada e visível: conectado + logado + URL + visível', async () => {
    const r = await rig();
    openTab(r.chrome);
    const out = await r.call();
    expect(out.isError).toBeUndefined();
    // A página inventada tem o cookie ds_user_id e não tem o link Perfil: a conta vem só com o id, e a dica diz por quê.
    expect(JSON.parse(out.text)).toEqual({
      extensionConnected: true, tabOpen: true, loggedIn: true, url: IG_URL, visible: true, breaker: { open: false },
      account: { id: '1234', handle: null, viewerChecked: false }, accountReason: 'no_profile_link', hints: [ACCOUNT_REASON_HINTS.no_profile_link],
    });
    // O daemon nunca loga a URL, o token ou o resultado.
    const logs = r.td.logs.join('\n');
    expect(logs).toContain('rpc ig_status -> ok');
    for (const secret of [r.td.token, 'instagram.com', 'explore']) expect(logs).not.toContain(secret);
  });

  it('tela de login e aba em segundo plano: estado com dicas', async () => {
    const r = await rig();
    openTab(r.chrome, { loggedIn: false, url: 'https://www.instagram.com/accounts/login/', minimized: true });
    const body = JSON.parse((await r.call()).text);
    expect(body).toMatchObject({ extensionConnected: true, tabOpen: true, loggedIn: false, visible: false });
    expect(body.hints.join(' ')).toContain('faça login');
    expect(body.hints.join(' ')).toContain('não minimizada');
    openTab(r.chrome, { visibility: 'hidden' });
    expect(JSON.parse((await r.call()).text)).toMatchObject({ loggedIn: true, visible: false });
  });

  it('disjuntor aberto: ig_status mostra o disjuntor e a dica de parar até o prazo, sem sugerir contorno', async () => {
    const r = await rig();
    openTab(r.chrome);
    const { closesAt } = r.td.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    const body = JSON.parse((await r.call()).text);
    expect(body.breaker).toMatchObject({ open: true, code: 'FEEDBACK_REQUIRED', source: 'network', closesAt });
    const hint = body.hints.join(' ');
    expect(hint).toContain('Disjuntor ABERTO (FEEDBACK_REQUIRED)');
    expect(hint).toContain(new Date(closesAt).toISOString());
    expect(hint).toContain('Não tente contornar');
    expect(hint).not.toContain('pnpm breaker');
    expect(hint).not.toContain('breaker_reset');
  });

  it('o MCP não expõe o reset do disjuntor: nenhuma tool de reset e nenhum uso de breaker_reset no código', async () => {
    const r = await rig({ connectExtension: false });
    expect((await r.mcp.listTools()).tools.map((t) => t.name)).toEqual(['ig_status', 'ig_limits', 'get_job', 'list_jobs', 'cancel_job', 'resume_job', 'get_profile', 'list_posts', 'get_post', 'ig_search', 'similar_accounts', 'get_tagged', 'get_comments', 'engaged_audience', 'get_likers', 'get_followers', 'get_following', 'enrich_users', 'filter_users', 'save_leads', 'list_leads', 'lead', 'tag_lead', 'note_lead', 'set_status', 'export_leads', 'draft_dm', 'send_approved', 'engage', 'create_campaign', 'create_follow_up', 'write_messages', 'campaign_status', 'approve_messages', 'pause_campaign', 'resume_campaign', 'campaign_report', 'check_inbox', 'read_thread', 'suppress', 'download_media', 'export_to_video_script']);
    const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    for (const f of readdirSync(src)) expect(readFileSync(join(src, f), 'utf8')).not.toMatch(/breaker_reset|local_guard_reset|BREAKER_RESET/);
  });

  it('ig_limits com o disjuntor aberto: mostra o disjuntor e a mesma dica de parar, sem comando de reset', async () => {
    const r = await rig({ connectExtension: false });
    const { closesAt } = r.td.daemon.breaker.trip({ code: 'SCREEN_RESTRICTED', source: 'screen' });
    const out = (await r.mcp.callTool({ name: 'ig_limits', arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(out.isError).toBeFalsy();
    const t = out.content[0]!.text;
    expect(t).toContain('Disjuntor: ABERTO (SCREEN_RESTRICTED, screen) até ' + new Date(closesAt).toISOString());
    expect(t).toContain('Não tente contornar');
    expect(t).not.toMatch(/pnpm breaker|breaker_reset/);
    expect(t.split('\n').filter((l) => /^[a-z_]+: hora /.test(l))).toHaveLength(9);
    // Sessão 4.3: a classe das listas de seguidores e seguindo e o teto de pessoas delas.
    expect(t).toMatch(/^connections_scroll: hora 0\//m);
    expect(t).toContain('pessoas de seguidores e seguindo: dia 0/500 (resta 500)');
  });

  it('ig_limits mostra o horário ativo: dia inteiro por padrão; com janela na config, a janela, dentro ou fora e a próxima troca', async () => {
    const r = await rig({ connectExtension: false });
    const out = (await r.mcp.callTool({ name: 'ig_limits', arguments: {} })) as { content: { text: string }[] };
    expect(out.content[0]!.text).toContain('Horário ativo: dia inteiro (sem janela; fuso UTC)');
    // Relógio dos testes ao meio-dia UTC: a janela 22:00–06:00 está fechada e abre às 22:00.
    const governorConfig = resolveGovernorConfig({ activeHours: { window: { start: '22:00', end: '06:00' } } }, testGovernorConfig());
    const td = await startTestDaemon({ extensionId: EXTENSION_ID, governorConfig });
    cleanups.push(() => td.close());
    const mcp = await connectMcp(new DaemonClient({ port: td.port, configDir: td.configDir }));
    const t = ((await mcp.callTool({ name: 'ig_limits', arguments: {} })) as { content: { text: string }[] }).content[0]!.text;
    expect(t).toContain('Horário ativo: 22:00–06:00 (UTC), fora, começa em ' + new Date(Date.UTC(2026, 0, 15, 22)).toISOString());
  });

  it('sem aba do Instagram: NO_IG_TAB com a instrução de abrir o site', async () => {
    const r = await rig();
    r.chrome.tabs = [];
    const out = await r.call();
    expect(out.isError).toBe(true);
    expect(out.text.startsWith(ErrorCode.NO_IG_TAB + ':')).toBe(true);
    expect(out.text).toContain('Abra https://www.instagram.com no perfil dedicado');
  });

  it('aba que não responde: CONTENT_SCRIPT_UNAVAILABLE com a dica de recarregar', async () => {
    const r = await rig();
    openTab(r.chrome);
    r.chrome.pages = {};
    const out = await r.call();
    expect(out.isError).toBe(true);
    expect(out.text).toContain('CONTENT_SCRIPT_UNAVAILABLE');
    expect(out.text).toContain('Recarregue a aba');
  });

  it('sem extensão conectada: extensionConnected false com o que fazer', async () => {
    const r = await rig({ connectExtension: false });
    const out = await r.call();
    expect(out.isError).toBeUndefined();
    const body = JSON.parse(out.text);
    expect(body).toMatchObject({ extensionConnected: false, tabOpen: false, loggedIn: false, url: null, visible: false });
    expect(body.hints[0]).toContain('não está conectada');
    expect(body.hints[0]).toContain('chrome://extensions');
    expect(body.hints[0]).toContain('token');
  });

  it('a extensão real responde UNKNOWN_METHOD a método que não conhece e se recarrega com reload_extension', async () => {
    const r = await rig();
    const unknown = await r.td.daemon.extension.request('nao_existe', {});
    expect(unknown).toMatchObject({ ok: false, error: { code: ErrorCode.UNKNOWN_METHOD } });
    const reload = await rpcCall(r.td.port, r.td.token, 'reload_extension');
    expect(reload.json).toEqual({ ok: true, result: { reloading: true } });
    expect(r.chrome.reloads).toBe(1);
  });

  it('daemon fora do ar: DAEMON_DOWN mandando rodar pnpm daemon', async () => {
    const r = await rig();
    r.conn.stop();
    // Só o daemon cai; a pasta do token fica (com td.close() ela some e o erro seria NO_TOKEN).
    await r.td.daemon.close();
    const out = await r.call();
    expect(out.isError).toBe(true);
    expect(out.text.startsWith('DAEMON_DOWN:')).toBe(true);
    expect(out.text).toContain('pnpm build e depois pnpm daemon');
  });

  it('sem arquivo de token: NO_TOKEN com instruções', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'insta-mcp-empty-'));
    cleanups.push(() => rmSync(empty, { recursive: true, force: true }));
    const mcp = await connectMcp(new DaemonClient({ port: 1, configDir: empty }));
    const out = await callIgStatus(mcp);
    expect(out.isError).toBe(true);
    expect(out.text.startsWith('NO_TOKEN:')).toBe(true);
    expect(out.text).toContain('pnpm daemon');
  });

  it('a extensão real reconecta sozinha (backoff) quando o daemon volta na mesma porta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'insta-mcp-restart-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const first = await startTestDaemon({ extensionId: EXTENSION_ID, configDir: dir });
    const port = first.port;
    const chrome = new FakeChrome();
    openTab(chrome);
    const conn = startExtension(() => port, first.token, chrome);
    conn.restart();
    await waitFor(() => conn.getStatus().state === 'connected');
    await first.close();
    await waitFor(() => conn.getStatus().state === 'disconnected');
    const second = await startTestDaemon({ extensionId: EXTENSION_ID, configDir: dir, port });
    cleanups.push(() => second.close());
    expect(second.token).toBe(first.token);
    await waitFor(() => second.daemon.extensionConnected, 8_000);
    const mcp = await connectMcp(new DaemonClient({ port, configDir: dir }));
    expect(JSON.parse((await callIgStatus(mcp)).text)).toMatchObject({ extensionConnected: true, loggedIn: true, visible: true });
  }, 15_000);
});

// Captura de rede: o daemon real encaminha net_responses e net_wait à extensão real (logic.ts/net.ts), que pergunta ao
// content script simulado com o buffer e as respostas reais do content script (capture-buffer.ts, content-net.ts).
describe('captura de rede de ponta a ponta (daemon -> WebSocket -> extensão -> content script)', () => {
  const PAGE = '0123456789abcdef0123456789abcdef';
  // Resposta inventada (nenhum dado real do Instagram).
  const resp = (path: string, extra: Record<string, unknown> = {}) => ({
    kind: 'fetch' as const,
    method: 'POST',
    url: 'https://www.instagram.com' + path,
    status: 200,
    startedAt: 1_000,
    endedAt: 1_050,
    body: '{"data":{"user":{"username":"perfil_inventado","bio":"texto secreto inventado"}}}',
    ...extra,
  });

  async function netRig() {
    const r = await rig();
    openTab(r.chrome);
    const buffer = new CaptureBuffer({ pageId: PAGE });
    r.chrome.buffers = { 11: buffer };
    return { ...r, buffer };
  }

  it('net_responses devolve o lote com cursor; o daemon não loga URL nem corpo', async () => {
    const r = await netRig();
    r.buffer.push(resp('/graphql/query', { docId: '111', friendlyName: 'InventadaQuery' }));
    r.buffer.push(resp('/api/v1/users/web_profile_info/'));
    const first = await rpcCall(r.td.port, r.td.token, 'net_responses', { limit: 1 });
    expect(first.status).toBe(200);
    expect(first.json.result).toMatchObject({ pageId: PAGE, nextSeq: 1, truncated: true, missed: 0, stats: { count: 2 } });
    expect(first.json.result.entries).toEqual([{ seq: 1, ...resp('/graphql/query', { docId: '111', friendlyName: 'InventadaQuery' }) }]);
    const rest = await rpcCall(r.td.port, r.td.token, 'net_responses', { afterSeq: 1, pageId: PAGE });
    expect(rest.json.result.entries.map((e: { seq: number }) => e.seq)).toEqual([2]);
    expect(rest.json.result.truncated).toBe(false);
    const logs = r.td.logs.join('\n');
    expect(logs).toContain('rpc net_responses -> ok');
    for (const secret of ['instagram.com', 'graphql', 'perfil_inventado', 'texto secreto', 'InventadaQuery', '111']) expect(logs).not.toContain(secret);
  });

  it('net_wait espera a resposta certa chegar; sem resposta no prazo, TIMEOUT', async () => {
    const r = await netRig();
    r.buffer.push(resp('/graphql/query', { friendlyName: 'AlvoQuery' })); // antes da espera: não conta
    const pending = rpcCall(r.td.port, r.td.token, 'net_wait', { filter: { friendlyName: 'AlvoQuery' }, timeoutMs: 5_000 });
    await waitFor(() => r.buffer.pendingWaits === 1);
    r.buffer.push(resp('/api/v1/outra/'));
    r.buffer.push(resp('/graphql/query', { friendlyName: 'AlvoQuery', docId: '222' }));
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.json.result).toEqual({ pageId: PAGE, entry: { seq: 3, ...resp('/graphql/query', { friendlyName: 'AlvoQuery', docId: '222' }) } });
    const t = await rpcCall(r.td.port, r.td.token, 'net_wait', { filter: { path: '/api/v1/nunca/' }, timeoutMs: 200 });
    expect(t.status).toBe(504);
    expect(t.json.error.code).toBe(ErrorCode.TIMEOUT);
    expect(r.buffer.pendingWaits).toBe(0);
  });

  it('params inválidos: BAD_REQUEST no daemon, sem chegar à extensão', async () => {
    const r = await netRig();
    for (const params of [{ filter: {}, timeoutMs: 600_000 }, { filter: { pathRegex: '(' } }, { filter: { x: 1 } }, {}]) {
      const res = await rpcCall(r.td.port, r.td.token, 'net_wait', params);
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
    expect((await rpcCall(r.td.port, r.td.token, 'net_responses', { limit: 0 })).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    expect(r.buffer.pendingWaits).toBe(0);
  });
});

describe('ig_status: conta ativa (sessão 1.6)', () => {
  it('ig_status mostra a conta ativa (handle e id) e, sem conta legível, uma dica pelo motivo', async () => {
    const td = await startTestDaemon({ extensionId: EXTENSION_ID });
    cleanups.push(() => td.close());
    let tab: Record<string, unknown> = fakeTabStatus();
    await connectFakeExtension(td.port, { token: td.token, origin: ORIGIN, handlers: { ig_status: () => tab } });
    const mcp = await connectMcp(new DaemonClient({ port: td.port, configDir: td.configDir }));
    const body = async () => JSON.parse((await callIgStatus(mcp)).text);
    // Conta legível: id e handle, sem dica.
    const ok = await body();
    expect(ok.account).toEqual({ id: TEST_ACCOUNT.id, handle: TEST_ACCOUNT.handle, viewerChecked: true });
    expect(ok).not.toHaveProperty('hints');
    // Conta ilegível (logada, sem ds_user_id): account null e a dica do motivo.
    tab = fakeTabStatus(null);
    const unknown = await body();
    expect(unknown).toMatchObject({ account: null, accountReason: 'no_id', hints: [ACCOUNT_REASON_HINTS.no_id] });
    tab = { ...fakeTabStatus(null), accountReason: 'viewer_mismatch' };
    expect((await body()).hints).toEqual([ACCOUNT_REASON_HINTS.viewer_mismatch]);
    // Só o id (sem o link Perfil).
    tab = { ...fakeTabStatus({ ...TEST_ACCOUNT, handle: null }), accountReason: 'no_profile_link' };
    expect(await body()).toMatchObject({ account: { id: TEST_ACCOUNT.id, handle: null }, hints: [ACCOUNT_REASON_HINTS.no_profile_link] });
    // Extensão anterior à 1.6 (sem o campo): dica de atualizar com o deploy:win.
    tab = fakeTabStatus('absent');
    const old = await body();
    expect(old).not.toHaveProperty('account');
    expect(old.hints).toEqual([ACCOUNT_FIELD_MISSING_HINT]);
    expect(old.hints[0]).toContain('deploy:win');
    // Deslogada: só a dica de login (nada da conta).
    tab = { ...fakeTabStatus(null), loggedIn: false, accountReason: 'not_logged_in' };
    expect((await body()).hints.join(' ')).not.toContain('conta ativa');
    // O daemon nunca loga a conta.
    for (const secret of [TEST_ACCOUNT.id, TEST_ACCOUNT.handle!]) expect(td.logs.join('\n')).not.toContain(secret);
  });
});

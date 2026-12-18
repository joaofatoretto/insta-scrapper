// Ajudantes de teste (daemon e e2e do MCP). Não entram no bundle do cli.
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION, WS_PATH } from '@insta/shared';
import type { DaemonMessage, RequestMessage } from '@insta/shared';
import WebSocket from 'ws';
import { createDaemon } from './daemon';
import type { Daemon, DaemonOptions } from './daemon';

/** Id de extensão só de teste (formato válido, diferente do real). */
export const TEST_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
export const TEST_ORIGIN = 'chrome-extension://' + TEST_EXTENSION_ID;

export interface TestDaemon {
  daemon: Daemon;
  port: number;
  token: string;
  /** Pasta temporária do token (mkdtemp em os.tmpdir()). */
  configDir: string;
  /** Linhas que o daemon logou (para conferir que nada sensível vaza). */
  logs: string[];
  close(): Promise<void>;
}

/** Sobe um daemon em porta livre aleatória, com token numa pasta temporária. Nunca usa ~/.config/insta nem a 47822. */
export async function startTestDaemon(opts: Partial<DaemonOptions> = {}): Promise<TestDaemon> {
  const configDir = opts.configDir ?? mkdtempSync(join(tmpdir(), 'insta-test-'));
  const ownDir = opts.configDir === undefined;
  const logs: string[] = [];
  const daemon = createDaemon({ port: 0, extensionId: TEST_EXTENSION_ID, logger: (m) => logs.push(m), ...opts, configDir });
  const port = await daemon.listen();
  return {
    daemon,
    port,
    token: daemon.token,
    configDir,
    logs,
    async close() {
      await daemon.close();
      if (ownDir) rmSync(configDir, { recursive: true, force: true });
    },
  };
}

export interface ExtSocket {
  ws: WebSocket;
  /** Próxima mensagem do daemon (já em JSON). */
  next(): Promise<any>;
  /** Resolve com o close code. */
  closed: Promise<number>;
  send(msg: unknown): void;
}

export interface ConnectOptions {
  /** Padrão: TEST_ORIGIN. null = sem header Origin. */
  origin?: string | null;
  /** Sobrescreve o Host. */
  host?: string;
  path?: string;
}

/** Abre o WebSocket como a extensão abriria (Origin chrome-extension://), sem autenticar. Rejeita com "HTTP <status>" se o upgrade for recusado. */
export function connectExtensionSocket(port: number, opts: ConnectOptions = {}): Promise<ExtSocket> {
  const headers: Record<string, string> = {};
  const origin = opts.origin === undefined ? TEST_ORIGIN : opts.origin;
  if (origin !== null) headers.Origin = origin;
  if (opts.host) headers.Host = opts.host;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + (opts.path ?? WS_PATH), { headers });
    const queue: any[] = [];
    const waiters: ((m: any) => void)[] = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      const w = waiters.shift();
      if (w) w(m);
      else queue.push(m);
    });
    const closed = new Promise<number>((res) => ws.on('close', (code) => res(code)));
    ws.on('open', () =>
      resolve({
        ws,
        closed,
        next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))),
        send: (msg) => ws.send(JSON.stringify(msg)),
      }),
    );
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error('HTTP ' + res.statusCode));
    });
    ws.on('error', reject);
  });
}

/** Erro que um handler da extensão simulada lança para responder { ok: false, error }. */
export class FakeExtensionError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
  }
}

export type FakeHandler = (params: unknown) => unknown;

export interface FakeExtensionOptions extends ConnectOptions {
  token: string;
  /** Respostas por método; método sem handler responde UNKNOWN_METHOD. */
  handlers?: Record<string, FakeHandler>;
  /** Nunca responde (para testar TIMEOUT e desconexão com pendentes). */
  silent?: boolean;
  version?: string;
}

export interface FakeExtension extends ExtSocket {
  /** Requests recebidos, em ordem. */
  requests: RequestMessage[];
}

/** Extensão simulada: conecta com a origem certa, autentica e responde requests pelos handlers. */
export async function connectFakeExtension(port: number, opts: FakeExtensionOptions): Promise<FakeExtension> {
  const c = await connectExtensionSocket(port, opts);
  const requests: RequestMessage[] = [];
  c.send({ type: 'auth', token: opts.token, version: opts.version ?? PROTOCOL_VERSION });
  const ok = (await c.next()) as DaemonMessage;
  if (ok.type !== 'auth_ok') throw new Error('sem auth_ok');
  c.ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as DaemonMessage;
    if (m.type !== 'request') return;
    requests.push(m);
    if (opts.silent) return;
    const handler = opts.handlers?.[m.method];
    void (async () => {
      if (!handler) {
        c.send({ type: 'response', id: m.id, ok: false, error: { code: 'UNKNOWN_METHOD', message: 'método desconhecido' } });
        return;
      }
      try {
        const result = await handler(m.params);
        c.send({ type: 'response', id: m.id, ok: true, result });
      } catch (err) {
        const code = err instanceof FakeExtensionError ? err.code : 'INTERNAL';
        c.send({ type: 'response', id: m.id, ok: false, error: { code, message: (err as Error).message } });
      }
    })();
  });
  return { ...c, requests };
}

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: any;
}

/** Requisição HTTP crua ao daemon (permite headers como Host e Origin, que o fetch não deixa controlar). */
export function httpRequest(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const method = opts.method ?? 'POST';
    const req = http.request({ host: '127.0.0.1', port, method, path: opts.path ?? '/rpc', headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    if (method === 'GET') req.end();
    else req.end(opts.body ?? '');
  });
}

/** POST /rpc com Bearer. body padrão: { method, params }. */
export function rpcCall(
  port: number,
  token: string | null,
  method: string,
  params?: unknown,
  extra: { headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extra.headers };
  if (token !== null) headers.Authorization = 'Bearer ' + token;
  const body = extra.body ?? JSON.stringify(params === undefined ? { method } : { method, params });
  return httpRequest(port, { headers, body });
}

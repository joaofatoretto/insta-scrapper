// Ajudantes de teste (daemon e e2e do MCP). Não entram no bundle do cli.
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTIONS_PER_DAY, ENRICH_PER_DAY, LOCAL_HARD_CAPS, PROTOCOL_VERSION, WS_PATH } from '@insta/shared';
import type { ActiveAccount, DaemonMessage, IgStatusResult, IgTabStatus, RequestMessage } from '@insta/shared';
import WebSocket from 'ws';
import { createDaemon } from './daemon';
import type { Daemon, DaemonOptions } from './daemon';
import { systemClock } from './governor/clock';
import type { Clock } from './governor/clock';
import type { GovernorConfig } from './governor/config';
import { MediaToolError } from './media/ffmpeg';
import type { MediaTools, MediaToolsStatus, ProbeResult } from './media/ffmpeg';

/** Meio-dia UTC de um dia qualquer: o relógio padrão dos testes (dentro de qualquer horário ativo diurno). */
export const TEST_EPOCH = Date.UTC(2026, 0, 15, 12, 0, 0);

const flush = () => new Promise<void>((r) => setImmediate(r));

/**
 * Relógio falso: now() só anda com advance()/setNow(); sleep() só termina quando advance() passa do prazo (ou o signal
 * aborta). advance(ms) acorda as esperas vencidas em ordem (prazo, depois ordem de chegada), deixando o código acordado
 * rodar entre uma e outra.
 */
export class FakeClock implements Clock {
  #now: number;
  #seq = 0;
  #sleepers: { at: number; seq: number; wake: () => void }[] = [];

  constructor(start: number = TEST_EPOCH) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  /** Muda a hora sem acordar ninguém. */
  setNow(t: number): void {
    this.#now = t;
  }

  /** Esperas pendentes. */
  get sleeping(): number {
    return this.#sleepers.length;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted || ms <= 0) return resolve();
      const s = {
        at: this.#now + ms,
        seq: ++this.#seq,
        wake: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        this.#sleepers = this.#sleepers.filter((x) => x !== s);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#sleepers.push(s);
    });
  }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      await flush();
      const due = this.#sleepers.filter((s) => s.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.#sleepers = this.#sleepers.filter((s) => s !== due);
      this.#now = Math.max(this.#now, due.at);
      due.wake();
    }
    this.#now = target;
    await flush();
  }

  /** Espera (no laço de eventos real) até haver n esperas pendentes. */
  async untilSleeping(n = 1): Promise<void> {
    for (let i = 0; i < 1_000 && this.#sleepers.length < n; i++) await flush();
    if (this.#sleepers.length < n) throw new Error('FakeClock: esperas pendentes ' + this.#sleepers.length + ', esperado ' + n);
  }
}

/** Relógio que anda em tempo real a partir de start (esperas reais): os testes com daemon de verdade não dependem da hora do dia. */
export function offsetClock(start: number = TEST_EPOCH): Clock {
  const t0 = Date.now();
  return { now: () => start + (Date.now() - t0), sleep: systemClock.sleep };
}

/** Gerador com semente (mulberry32) em [0, 1). */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const zero = { medianMs: 0, sigma: 0, minMs: 0, maxMs: 0 };

/**
 * Governador permissivo dos testes com daemon: tetos absolutos, sem pausas, sem rampa, um bloco de uso de um dia e
 * sem janela de horário ativo (o dia inteiro), fuso UTC.
 */
export function testGovernorConfig(): GovernorConfig {
  const classes = Object.fromEntries(
    Object.entries(LOCAL_HARD_CAPS).map(([cls, cap]) => [cls, { perHour: cap.perHour, perDay: cap.perDay, pause: { ...zero } }]),
  ) as GovernorConfig['classes'];
  return {
    classes,
    enrichPerDay: ENRICH_PER_DAY,
    connectionsPerDay: CONNECTIONS_PER_DAY,
    longPause: { probability: 0, spec: { ...zero } },
    usageBlocks: { block: { medianMs: 86_400_000, sigma: 0, minMs: 86_400_000, maxMs: 86_400_000 }, break: { ...zero } },
    activeHours: { window: null, timeZone: 'UTC' },
    breaker: { baseHours: 24, stepHours: 12, maxHours: 48, repeatWindowDays: 30 },
  };
}

/** Contas do Instagram inventadas dos testes (sessão 1.6): a conta A e uma outra para a troca de conta. */
export const TEST_ACCOUNT: ActiveAccount = { id: '9000000001', handle: 'conta_teste_a', viewerChecked: true };
export const TEST_ACCOUNT_B: ActiveAccount = { id: '9000000002', handle: 'conta_teste_b', viewerChecked: true };

/**
 * Resposta da extensão simulada a ig_status: aba aberta, logada e visível, com a conta. account null = conta ilegível
 * (accountReason no_id); 'absent' = extensão anterior à 1.6 (sem o campo). A fila pergunta isto antes e depois de cada passo.
 */
export function fakeTabStatus(account: ActiveAccount | null | 'absent' = TEST_ACCOUNT): IgTabStatus {
  return {
    tabOpen: true, loggedIn: true, url: 'https://www.instagram.com/', visible: true,
    ...(account !== 'absent' ? { account } : {}),
    ...(account === null ? { accountReason: 'no_id' as const } : {}),
  };
}

/** Resultado de ig_status no /rpc (para o dispatch simulado da fila): fakeTabStatus com a extensão conectada e o disjuntor fechado. */
export function fakeIgStatusResult(account: ActiveAccount | null | 'absent' = TEST_ACCOUNT): IgStatusResult {
  return { extensionConnected: true, ...fakeTabStatus(account), breaker: { open: false } };
}

/** Id de extensão só de teste (formato válido, diferente do real). */
export const TEST_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
export const TEST_ORIGIN = 'chrome-extension://' + TEST_EXTENSION_ID;

export interface TestDaemon {
  daemon: Daemon;
  port: number;
  token: string;
  /** Pasta temporária do token (mkdtemp em os.tmpdir()). */
  configDir: string;
  /** Pasta temporária de dados (estado do governador). */
  dataDir: string;
  /** Linhas que o daemon logou (para conferir que nada sensível vaza). */
  logs: string[];
  close(): Promise<void>;
}

/**
 * Sobe um daemon em porta livre aleatória, com token e dados em pastas temporárias. Nunca usa ~/.config/insta,
 * ~/.local/share/insta nem a 47822. Governador padrão: testGovernorConfig() com offsetClock() (não depende da hora do dia).
 */
export async function startTestDaemon(opts: Partial<DaemonOptions> = {}): Promise<TestDaemon> {
  const configDir = opts.configDir ?? mkdtempSync(join(tmpdir(), 'insta-test-'));
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'insta-test-data-'));
  const ownDirs = [opts.configDir === undefined ? configDir : null, opts.dataDir === undefined ? dataDir : null];
  const logs: string[] = [];
  const daemon = createDaemon({
    port: 0,
    extensionId: TEST_EXTENSION_ID,
    logger: (m) => logs.push(m),
    governorConfig: testGovernorConfig(),
    clock: offsetClock(),
    // Nunca a pasta do video-script do ambiente (INSTA_VIDEO_SCRIPT_DIR): só a que o teste passar.
    videoScript: { dir: null, convert: null },
    ...opts,
    configDir,
    dataDir,
  });
  const port = await daemon.listen();
  return {
    daemon,
    port,
    token: daemon.token,
    configDir,
    dataDir,
    logs,
    async close() {
      await daemon.close();
      for (const d of ownDirs) if (d) rmSync(d, { recursive: true, force: true });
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

// Download de mídia (sessão 3.1) ----------------------------------------------------------------------------------------

/** Lista branca dos testes: só http://127.0.0.1 (o CDN falso). */
export const allowTestCdnUrl = (u: URL): boolean => u.protocol === 'http:' && u.hostname === '127.0.0.1';

/** Como o CDN falso responde a um caminho. */
export interface FakeCdnFile {
  body: Uint8Array;
  contentType?: string;
  /** Status fixo (403, 410, 500...): responde só isso, sem corpo. */
  status?: number;
  /** Aceita Range (206). Padrão true. */
  ranges?: boolean;
  /** Corta o corpo depois destes bytes nos primeiros cutTimes pedidos (simula queda de rede). */
  cutAfter?: number;
  cutTimes?: number;
  /** Content-Length mentiroso (diferente do corpo). */
  lieLength?: number;
  /** Redireciona para esta URL (absoluta). */
  redirect?: string;
  /** Espera antes de responder (ms). */
  delayMs?: number;
}

export interface FakeCdnRequest {
  path: string;
  headers: http.IncomingHttpHeaders;
}

export interface FakeCdn {
  /** http://127.0.0.1:<porta> */
  origin: string;
  url(path: string): string;
  files: Map<string, FakeCdnFile>;
  requests: FakeCdnRequest[];
  /** Respostas em andamento agora, e o máximo visto ao mesmo tempo. */
  inFlight: number;
  maxInFlight: number;
  close(): Promise<void>;
}

/** CDN falso num servidor http local (127.0.0.1, porta livre) para os testes do downloader e do job de download. */
export async function startFakeCdn(): Promise<FakeCdn> {
  const files = new Map<string, FakeCdnFile>();
  const requests: FakeCdnRequest[] = [];
  const cuts = new Map<string, number>();
  const state = { inFlight: 0, maxInFlight: 0 };
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    requests.push({ path, headers: req.headers });
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        state.inFlight--;
      }
    };
    res.on('close', finish);
    const f = files.get(path);
    const respond = () => {
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      if (f.redirect !== undefined) {
        res.writeHead(302, { Location: f.redirect }).end();
        return;
      }
      if (f.status !== undefined) {
        res.writeHead(f.status).end();
        return;
      }
      const total = f.body.byteLength;
      const range = /^bytes=([0-9]+)-$/.exec(String(req.headers['range'] ?? ''));
      let start = 0;
      let status = 200;
      const headers: Record<string, string | number> = { 'Content-Type': f.contentType ?? 'application/octet-stream' };
      if (range && f.ranges !== false) {
        start = Number(range[1]);
        if (start >= total) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + total }).end();
          return;
        }
        status = 206;
        headers['Content-Range'] = 'bytes ' + start + '-' + (total - 1) + '/' + total;
      }
      const slice = f.body.subarray(start);
      headers['Content-Length'] = f.lieLength ?? slice.byteLength;
      const used = cuts.get(path) ?? 0;
      if (f.cutAfter !== undefined && used < (f.cutTimes ?? 1)) {
        cuts.set(path, used + 1);
        res.writeHead(status, headers);
        res.write(slice.subarray(0, f.cutAfter));
        // Derruba a conexão no meio do corpo.
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      res.writeHead(status, headers);
      res.end(slice);
    };
    if (f?.delayMs) setTimeout(respond, f.delayMs);
    else respond();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const origin = 'http://127.0.0.1:' + port;
  return {
    origin,
    url: (p) => origin + p,
    files,
    requests,
    get inFlight() {
      return state.inFlight;
    },
    get maxInFlight() {
      return state.maxInFlight;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * ffmpeg/ffprobe falsos: probe pelo mapa probes (caminho → resultado; padrão: vídeo com áudio), mux grava o vídeo seguido
 * do áudio em out (e marca out com vídeo e áudio), extractAudio copia (e marca só áudio). missing = as ferramentas não
 * existem (MediaToolError MISSING). calls registra as operações.
 */
export class FakeMediaTools implements MediaTools {
  readonly probes = new Map<string, ProbeResult>();
  readonly calls: { op: 'probe' | 'mux' | 'extractAudio' | 'maxVolume'; paths: string[] }[] = [];
  /** max_volume (dB) por caminho; padrão -20 (com som). */
  readonly volumes = new Map<string, number>();
  missing = false;
  /** Operações que falham (MediaToolError FAILED). */
  failing = new Set<'probe' | 'mux' | 'extractAudio' | 'maxVolume'>();

  /** Quantas vezes check foi chamado com fresh (o job confere de novo no começo). */
  freshChecks = 0;

  async check(fresh = false): Promise<MediaToolsStatus> {
    if (fresh) this.freshChecks++;
    return { ffmpeg: !this.missing, ffprobe: !this.missing };
  }

  #guard(op: 'probe' | 'mux' | 'extractAudio' | 'maxVolume', signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.missing) throw new MediaToolError('MISSING', 'ffmpeg falso: ausente');
    if (this.failing.has(op)) throw new MediaToolError('FAILED', 'ffmpeg falso: ' + op + ' falhou');
  }

  async probe(path: string, signal?: AbortSignal): Promise<ProbeResult> {
    this.calls.push({ op: 'probe', paths: [path] });
    this.#guard('probe', signal);
    return this.probes.get(path) ?? { hasVideo: true, hasAudio: true, durationS: 1, width: 720, height: 1280 };
  }

  async mux(videoPath: string, audioPath: string, out: string, signal?: AbortSignal): Promise<void> {
    this.calls.push({ op: 'mux', paths: [videoPath, audioPath, out] });
    this.#guard('mux', signal);
    writeFileSync(out, Buffer.concat([readFileSync(videoPath), readFileSync(audioPath)]), { mode: 0o600 });
    this.probes.set(out, { hasVideo: true, hasAudio: true, durationS: 1, width: 720, height: 1280 });
  }

  async maxVolume(path: string, signal?: AbortSignal): Promise<number> {
    this.calls.push({ op: 'maxVolume', paths: [path] });
    this.#guard('maxVolume', signal);
    return this.volumes.get(path) ?? -20;
  }

  async extractAudio(input: string, out: string, signal?: AbortSignal): Promise<void> {
    this.calls.push({ op: 'extractAudio', paths: [input, out] });
    this.#guard('extractAudio', signal);
    writeFileSync(out, readFileSync(input), { mode: 0o600 });
    this.probes.set(out, { hasVideo: false, hasAudio: true, durationS: 1, width: null, height: null });
  }
}

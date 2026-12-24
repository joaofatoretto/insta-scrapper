import http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  AUTH_TIMEOUT_MS, DAEMON_HOST, ErrorCode, IDLE_TIMEOUT_MS, MAX_RPC_BODY_BYTES, MAX_WS_PAYLOAD_BYTES, REQUEST_TIMEOUT_MS, WS_PATH,
  isErrorCode, rpcErr, rpcRequestSchema,
} from '@insta/shared';
import type { HealthResponse, RpcResponse } from '@insta/shared';
import { ensureToken } from '@insta/shared/node';
import { WebSocketServer } from 'ws';
import { createExtensionLink } from './extension-link';
import type { Clock } from './governor/clock';
import { loadGovernorConfig } from './governor/config';
import type { GovernorConfig } from './governor/config';
import { Governor } from './governor/governor';
import { Breaker } from './governor/breaker';
import { EntryScanner } from './scan';
import { AuditLog, auditBreakerEvent, auditCompletion, auditDecision } from './audit';
import type { ExtensionLink } from './extension-link';
import { MethodRegistry, registerBuiltinMethods } from './methods';
import type { MethodContext } from './methods';
import { bearerToken, hostAllowed, tokensEqual } from './security';
import { systemClock } from './governor/clock';
import { openDatabase, Store } from './db/index';
import type { Db } from './db/index';
import { JobQueue, builtinJobRegistry } from './jobs/index';
import { registerJobMethods } from './jobs/methods';
import { registerReadMethods } from './read-methods';
import { loadAudienceWeights } from './people/audience-weights';
import { loadCustomerProfile } from './people/customer-profile';
import { registerPeopleMethods } from './people/methods';
import { loadLeadRetentionDays } from './leads/config';
import { registerLeadMethods } from './leads/methods';
import { loadTyping } from './outbound/config';
import { registerOutboundMethods } from './outbound/methods';
import { registerCampaignMethods } from './campaigns/methods';
import { CampaignScheduler } from './campaigns/scheduler';
import { InboxMemory } from './inbox/memory';
import { registerInboxMethods } from './inbox/methods';
import { ReviewPage } from './review/server';
import { Outbox } from './outbound/outbox';
import type { DownloadJobOptions, JobType } from './jobs/index';
import { resolveLibraryDir } from './media/library';
import { createImageConverter } from './media/ffmpeg';
import type { ImageConverter } from './media/ffmpeg';
import { resolveVideoScriptDir } from './video-script/config';
import { registerVideoScriptMethods } from './video-script/method';
import { join } from 'node:path';
import { existsSync, unlinkSync } from 'node:fs';
import { EXTENSION_RELOAD_PENDING_FILE, Method, REVIEW_PATH } from '@insta/shared';
import { stateDir } from './state-file';

export interface DaemonOptions {
  /** 0 = porta livre aleatória (testes). */
  port: number;
  /** Pasta do token (criado se não existir) e do config.json opcional. */
  configDir: string;
  /** Pasta de dados de execução: estado do governador em <dataDir>/state (nunca dentro do repositório). */
  dataDir: string;
  /** Config do governador já validada. Padrão: <configDir>/config.json sobre os padrões (inválida = createDaemon lança). */
  governorConfig?: GovernorConfig;
  /** Relógio e sorteios do governador (testes). */
  clock?: Clock;
  rng?: () => number;
  /** Id da extensão aceita no WebSocket (Origin chrome-extension://<id>). */
  extensionId: string;
  requestTimeoutMs?: number;
  authTimeoutMs?: number;
  /** Conexão autenticada sem nenhuma mensagem por este tempo é derrubada. */
  idleTimeoutMs?: number;
  maxBodyBytes?: number;
  maxWsPayloadBytes?: number;
  /** Recebe só eventos: nunca conteúdo de mensagens, URLs do Instagram ou o token. */
  logger?: (msg: string) => void;
  /** Tipos de job além dos embutidos (testes; sessões futuras registram em daemon.jobs.registry). */
  jobTypes?: JobType<any>[];
  /**
   * Job 'download' (sessão 3.1): a pasta da biblioteca (padrão resolveLibraryDir: INSTA_LIBRARY_DIR, config.json library.dir ou
   * <dataDir>/library; inválida = createDaemon lança LibraryConfigError), o ffmpeg/ffprobe e, nos testes, a lista branca e o fetch.
   */
  download?: Partial<DownloadJobOptions>;
  /**
   * Exportação para o video-script (sessão 3.2): a pasta dele (padrão resolveVideoScriptDir: INSTA_VIDEO_SCRIPT_DIR ou config.json
   * videoScript.dir; nenhuma = null, não configurada; inválida = createDaemon lança VideoScriptConfigError) e o conversor de
   * imagens para jpg (padrão: o ffmpeg; null = sem conversão).
   */
  videoScript?: { dir?: string | null; convert?: ImageConverter | null };
  /** A pasta dos arquivos da página de revisão (sessão 6.4), feita pelo build; ausente = a página responde que falta o build. */
  reviewDir?: string;
}

export interface Daemon {
  readonly token: string;
  /** Porta efetiva (depois do listen). */
  readonly port: number;
  readonly extensionConnected: boolean;
  /** Registro de métodos do /rpc; sessões futuras registram os seus aqui. */
  readonly methods: MethodRegistry;
  readonly extension: ExtensionLink;
  /** Governador de ritmo: toda ação na conta pede licença aqui. */
  readonly governor: Governor;
  /**
   * Disjuntor. breaker.onOpen(listener) é o gancho para cancelar ou pausar trabalho em andamento quando um bloqueio
   * aparece (os jobs da sessão 1.5 assinam aqui).
   */
  readonly breaker: Breaker;
  /** Log de auditoria (<dataDir>/audit/AAAA-MM-DD.jsonl): licenças, recusas, resultados e o disjuntor. */
  readonly audit: AuditLog;
  /** Banco local (<dataDir>/insta.db, sessão 1.5). */
  readonly db: Db;
  readonly store: Store;
  /** Fila de jobs (um por vez; pausa com o disjuntor; retoma do cursor). */
  readonly jobs: JobQueue;
  /** Agendador das campanhas (sessão 6.2). */
  readonly campaigns: CampaignScheduler;
  /** Pasta da biblioteca do job 'download' (sessão 3.1). */
  readonly libraryDir: string;
  /** Pasta do video-script da exportação (sessão 3.2); null = não configurada. */
  readonly videoScriptDir: string | null;
  listen(): Promise<number>;
  close(): Promise<void>;
}

/** Status HTTP de uma resposta do /rpc. Erros do Instagram (NO_IG_TAB, BLOCKED...) vão com 200: o corpo diz o que houve. */
export function httpStatusFor(res: RpcResponse): number {
  if (res.ok) return 200;
  switch (res.error.code) {
    case ErrorCode.BAD_REQUEST:
    case ErrorCode.UNKNOWN_METHOD:
      return 400;
    case ErrorCode.UNAUTHORIZED:
      return 401;
    case ErrorCode.FORBIDDEN:
      return 403;
    case ErrorCode.NOT_FOUND:
      return 404;
    case ErrorCode.METHOD_NOT_ALLOWED:
      return 405;
    case ErrorCode.PAYLOAD_TOO_LARGE:
      return 413;
    case ErrorCode.INTERNAL:
      return 500;
    case ErrorCode.INVALID_RESPONSE:
      return 502;
    case ErrorCode.EXTENSION_NOT_CONNECTED:
    case ErrorCode.EXTENSION_DISCONNECTED:
      return 503;
    case ErrorCode.TIMEOUT:
      return 504;
    default:
      return 200;
  }
}

export function createDaemon(options: DaemonOptions): Daemon {
  const log = options.logger ?? (() => {});
  const maxBody = options.maxBodyBytes ?? MAX_RPC_BODY_BYTES;
  const token = ensureToken(options.configDir);
  const expectedOrigin = 'chrome-extension://' + options.extensionId;
  let boundPort = options.port;

  const governorConfig = options.governorConfig ?? loadGovernorConfig(options.configDir);
  const audienceWeights = loadAudienceWeights(options.configDir);
  // O arquivo do dia segue a data local do horário ativo.
  const audit = new AuditLog({
    dataDir: options.dataDir,
    timeZone: governorConfig.activeHours.timeZone,
    ...(options.clock ? { clock: options.clock } : {}),
    log,
  });
  const breaker = new Breaker({
    dataDir: options.dataDir,
    config: governorConfig.breaker,
    ...(options.clock ? { clock: options.clock } : {}),
    log,
    onEvent: (e) => auditBreakerEvent(audit, e),
  });
  const governor = new Governor({
    dataDir: options.dataDir,
    config: governorConfig,
    breaker,
    onDecision: (r, target) => auditDecision(audit, r, target),
    onComplete: (g, outcome) => auditCompletion(audit, g, outcome),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.rng ? { rng: options.rng } : {}),
  });
  /** Consome o marcador de recarga pendente do deploy:win (true se havia). */
  const takePendingReload = (): boolean => {
    const marker = join(stateDir(options.dataDir), EXTENSION_RELOAD_PENDING_FILE);
    if (!existsSync(marker)) return false;
    try {
      unlinkSync(marker);
      return true;
    } catch {
      return false;
    }
  };
  const extension = createExtensionLink({
    token,
    authTimeoutMs: options.authTimeoutMs ?? AUTH_TIMEOUT_MS,
    idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
    requestTimeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    log,
    onSignal: (s) => breaker.trip({ code: s.code, source: s.source, at: s.at, replay: s.queued === true }),
    // Recarga pendente (sessão 1.7): o deploy:win copiou a extensão com o daemon parado ou a extensão desconectada e deixou o
    // marcador; a primeira extensão que conectar é recarregada (o marcador é apagado antes: nunca vira laço).
    takePendingReload,
    onConnected: () => {
      if (!takePendingReload()) return;
      log('recarga da extensão pendente de um deploy: pedida');
      // Um instante depois do auth_ok: a extensão termina de entrar no estado conectado antes do primeiro request.
      setTimeout(() => void extension.request('reload_extension'), 200).unref();
    },
  });
  // Jobs (sessão 1.5): job_start, job_get, job_list, job_cancel, job_resume. Leitura do banco (sessões 2.1 a 2.4): profile_get, posts_list, post_get, search_get e search_list;
  // sessão 3.1: download_list.
  // Sessão 3.2: video_script_export.
  // Sessão 4.5: people_enrich, people_filter e people_list.
  // Sessão 5.1: leads_retention; sessão 5.2: leads_save, leads_list, leads_get, leads_update e leads_export.
  // Sessão 6.1: outbound_* (mensagens a enviar), thread_open, follow_set e like_set.
  // Sessão 6.2: campaign_*.
  // Sessão 6.3: inbox_get, thread_start, thread_get e suppression_*.
  const methods = registerInboxMethods(registerCampaignMethods(registerOutboundMethods(registerLeadMethods(registerPeopleMethods(registerVideoScriptMethods(registerReadMethods(registerJobMethods(registerBuiltinMethods(new MethodRegistry())))))))));
  // Banco depois do estado do governador e do disjuntor (que também podem impedir o daemon de subir). Ilegível ou de
  // versão futura = DatabaseError, e o daemon não sobe.
  const clock = options.clock ?? systemClock;
  const db = openDatabase(options.dataDir);
  const store = new Store(db, clock);
  audit.setSink((rec) => {
    if (db.open) store.insertAudit(rec);
  });
  const libraryDir = options.download?.libraryDir ?? resolveLibraryDir(options.configDir, options.dataDir);
  const videoScriptDir = options.videoScript?.dir !== undefined ? options.videoScript.dir : resolveVideoScriptDir(options.configDir);
  const registry = builtinJobRegistry({ download: { ...options.download, libraryDir } });
  for (const t of options.jobTypes ?? []) registry.register(t);
  // O job age só pelos métodos do registro (navigate pede licença ao governador); JobQueue limita a JOB_RPC_METHODS.
  const jobs = new JobQueue({
    store,
    registry,
    dispatch: (method, params, job) => methods.dispatch(method, params, { ...ctx, signal: job.signal, jobId: job.jobId }),
    breaker,
    resultsDir: join(options.dataDir, 'jobs'),
    clock,
    log,
    audit,
  });
  const ctx: MethodContext = {
    extension, governor, breaker, scanner: new EntryScanner(breaker), store, jobs,
    likesHalt: { on: false }, connectionsHalt: { code: null }, connectionsUnread: { on: false }, audienceWeights,
    audit: (input) => void audit.write(input),
    inbox: new InboxMemory(clock),
    typing: () => loadTyping(options.configDir),
    customerProfile: () => loadCustomerProfile(options.configDir),
    leadRetentionDays: () => loadLeadRetentionDays(options.configDir),
    videoScript: {
      dir: videoScriptDir, library: libraryDir,
      convert: options.videoScript?.convert !== undefined ? options.videoScript.convert : createImageConverter(),
    },
  };

  // As campanhas enviam por jobs 'outbound' desta fila, na hora que o agendador escolhe.
  const campaigns = new CampaignScheduler({
    store, jobs, governor, breaker, clock, log, igStatus: () => methods.dispatch('ig_status', {}, ctx), ...(options.rng ? { rng: options.rng } : {}),
  });
  ctx.campaigns = campaigns;

  // Página de revisão (sessão 6.4), neste mesmo servidor. Só usa os métodos do registro.
  const review = new ReviewPage({ dir: options.reviewDir ?? null, store, log, dispatch: (method, params) => methods.dispatch(method, params, ctx), extensionConnected: () => extension.connected });
  methods.register(Method.review_hold, (params) => review.hold(params));

  function sendJson(res: http.ServerResponse, status: number, body: unknown, closeAfter = false): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(closeAfter ? { Connection: 'close' } : {}),
    });
    // Fecha o socket só depois de a resposta sair, senão o cliente vê ECONNRESET em vez do 413.
    if (closeAfter) res.end(data, () => res.socket?.destroy());
    else res.end(data);
  }

  const reply = (res: http.ServerResponse, body: RpcResponse, closeAfter = false) =>
    sendJson(res, httpStatusFor(body), body, closeAfter);

  /** Corpo do POST: texto, 'too_large' (passou do limite) ou 'error' (o stream falhou). */
  function readBody(req: http.IncomingMessage): Promise<{ text: string } | 'too_large' | 'error'> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      req.on('data', (c: Buffer) => {
        if (over) return;
        size += c.length;
        if (size > maxBody) {
          over = true;
          chunks.length = 0;
          req.pause();
          resolve('too_large');
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8') }));
      req.on('error', () => resolve('error'));
    });
  }

  async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') return reply(res, rpcErr(ErrorCode.METHOD_NOT_ALLOWED, 'Use POST.'));
    // Navegadores sempre mandam Origin em requisições cross-origin; o MCP não manda.
    if (req.headers.origin !== undefined) {
      return reply(res, rpcErr(ErrorCode.FORBIDDEN, 'Requisições com Origin são recusadas.'));
    }
    const given = bearerToken(req.headers.authorization);
    if (given === null || !tokensEqual(given, token)) {
      return reply(res, rpcErr(ErrorCode.UNAUTHORIZED, 'Token ausente ou inválido.'));
    }
    const tooLarge = () => reply(res, rpcErr(ErrorCode.PAYLOAD_TOO_LARGE, 'Corpo grande demais.'), true);
    if (Number(req.headers['content-length'] ?? 0) > maxBody) return tooLarge();
    const body = await readBody(req);
    if (body === 'too_large') return tooLarge();
    if (body === 'error') return reply(res, rpcErr(ErrorCode.BAD_REQUEST, 'Falha ao ler o corpo.'), true);
    let json: unknown;
    try {
      json = JSON.parse(body.text);
    } catch {
      return reply(res, rpcErr(ErrorCode.BAD_REQUEST, 'JSON inválido.'));
    }
    const parsed = rpcRequestSchema.safeParse(json);
    if (!parsed.success) return reply(res, rpcErr(ErrorCode.BAD_REQUEST, 'Corpo inválido: esperado { method, params? }.'));
    const { method, params } = parsed.data;
    const started = Date.now();
    let out: RpcResponse;
    try {
      out = await methods.dispatch(method, params, ctx);
    } catch (err) {
      log('erro interno em ' + method + ': ' + (err instanceof Error ? err.name : 'desconhecido'));
      out = rpcErr(ErrorCode.INTERNAL, 'Erro interno do daemon.');
    }
    // O nome do método passou pela regex do schema; nunca loga params nem resultado.
    const name = methods.has(method) ? method : '(desconhecido)';
    const outcome = out.ok ? 'ok' : isErrorCode(out.error.code) ? out.error.code : '(erro desconhecido)';
    // Quem mantém a página de revisão aberta avisa a cada poucos segundos: só interessa quando não dá certo.
    if (method !== Method.review_hold || !out.ok) log('rpc ' + name + ' -> ' + outcome + ' em ' + (Date.now() - started) + ' ms');
    return reply(res, out);
  }

  async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    if (!hostAllowed(req.headers.host, boundPort)) {
      return reply(res, rpcErr(ErrorCode.FORBIDDEN, 'Host não permitido.'));
    }
    if (path === '/health') {
      if (req.method !== 'GET') return reply(res, rpcErr(ErrorCode.METHOD_NOT_ALLOWED, 'Use GET.'));
      const body: HealthResponse = { ok: true, extensionConnected: extension.connected };
      return sendJson(res, 200, body);
    }
    if (path === '/rpc') return handleRpc(req, res);
    if (path === REVIEW_PATH || path?.startsWith(REVIEW_PATH + '/')) return review.handle(req, res, path, () => readBody(req));
    return reply(res, rpcErr(ErrorCode.NOT_FOUND, 'Rota inexistente.'));
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      if (!res.headersSent) reply(res, rpcErr(ErrorCode.INTERNAL, 'Erro interno do daemon.'));
      else res.end();
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: options.maxWsPayloadBytes ?? MAX_WS_PAYLOAD_BYTES });

  function rejectUpgrade(socket: Duplex, status: number, text: string): void {
    socket.write('HTTP/1.1 ' + status + ' ' + text + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
  }

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {});
    const path = (req.url ?? '/').split('?')[0];
    if (!hostAllowed(req.headers.host, boundPort)) {
      log('upgrade recusado: host inválido');
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    if (path !== WS_PATH) return rejectUpgrade(socket, 404, 'Not Found');
    if (req.headers.origin !== expectedOrigin) {
      log('upgrade recusado: origem inválida');
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    wss.handleUpgrade(req, socket, head, (ws) => extension.accept(ws));
  });

  return {
    token,
    get port() {
      return boundPort;
    },
    get extensionConnected() {
      return extension.connected;
    },
    methods,
    extension,
    governor,
    breaker,
    audit,
    db,
    store,
    jobs,
    campaigns,
    libraryDir,
    videoScriptDir,
    listen() {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, DAEMON_HOST, () => {
          server.off('error', reject);
          const addr = server.address();
          if (addr && typeof addr === 'object') boundPort = addr.port;
          // Um envio que a execução anterior não viu terminar pode ter ido: fica uncertain, e ninguém o repete. Como os jobs, só depois do listen.
          const unsure = new Outbox(store).recover();
          if (unsure > 0) log(unsure + ' mensagens com o envio sem resposta certa: o usuário confere cada uma (pnpm -s insta resolve)');
          jobs.startRunner();
          campaigns.start();
          resolve(boundPort);
        });
      });
    },
    async close() {
      await campaigns.stop();
      // O job rodando vira paused ('restart'), com o cursor salvo.
      await jobs.stop();
      ctx.inbox.close();
      extension.shutdown();
      wss.close();
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      audit.setSink(undefined);
      db.close();
    },
  };
}

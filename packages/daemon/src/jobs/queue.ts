// Fila de jobs (sessão 1.5): um job por vez (a aba é uma só), FIFO por criação entre 'queued' e 'waiting' vencidos. Cada
// passo (step) é curto; depois dele, numa transação, vão ao banco os dados (users/posts/edges/job_items), o cursor e o
// progresso. Retomar = chamar o passo com o último cursor salvo.
//
// Estados: queued -> running -> done | failed | cancelled | paused | waiting.
// - Recusa do governador com prazo (OUTSIDE_ACTIVE_HOURS, BUDGET_EXHAUSTED, RESTING, PACING): waiting até retry_at; o
//   runner volta nele sozinho.
// - Disjuntor aberto (onOpen) ou BLOCKED: o passo em andamento é abortado e, numa transação, o job rodando e TODOS os
//   'queued' e 'waiting' vão a paused ('breaker', com o código). Nada começa sozinho depois de um bloqueio: quando o
//   disjuntor fecha, cada job volta só por resume(id). Com ele aberto, start e resume recusam com BLOCKED.
// - Extensão, aba ou login faltando: paused com o código (precisa do usuário).
// - Conta ativa (sessão 1.6): antes de cada passo e de novo depois dele (antes do commit), o runner pergunta ig_status.
//   O job grava a conta da primeira checagem (jobs.account_id) e os dados levam read_by; conta diferente = paused
//   ACCOUNT_CHANGED (depois do passo, o resultado dele é descartado); logada com a conta ilegível = paused ACCOUNT_UNKNOWN;
//   extensão anterior à 1.6 (sem o campo account) = segue sem conta (account_id e read_by null). Retomar confere de novo.
//   Passo que não usa a aba (JobType.usesTab false, sessão 3.1: o download do CDN) não confere a conta (read_by null); o
//   disjuntor vale do mesmo jeito.
// - Daemon reiniciado: todo 'running' vira paused ('restart'), com o cursor salvo. Isso só acontece em startRunner (o
//   daemon chama depois de o listen dar certo): um segundo daemon que falha com a porta ocupada nunca mexe nos jobs do
//   primeiro.
// - Pausado nunca retoma sozinho: só resume(id). cancel(id) para na hora; o que já foi gravado fica.
// - Erro inesperado num passo: failed com INTERNAL (nunca a mensagem crua no banco ou no log).
// Toda ação de um job passa pelo registro de métodos do daemon (navigate pede licença ao governador). Logs e auditoria só
// com ids, tipos, códigos e contagens.
import { appendFileSync, chmodSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ErrorCode, Method, igStatusResultSchema, isErrorCode } from '@insta/shared';
import type { ErrorCodeValue, RpcResponse } from '@insta/shared';
import type { AuditInput, AuditLog } from '../audit';
import type { Store } from '../db/store';
import { systemClock } from '../governor/clock';
import type { Clock } from '../governor/clock';
import { ensurePrivateDir } from '../state-file';
import type { JobRegistry } from './registry';
import { FINAL_STATUSES, JOB_RPC_METHODS, JobInterrupt } from './types';
import type { JobItem, JobRecord, JobStatus, JobType, StepContext, StepResult } from './types';

/** O que a fila precisa do disjuntor. */
export interface JobBreaker {
  status(now: number): { open: false } | { open: true; code: string; closesAt: number };
  onOpen(listener: (cause: { code: string }) => void): () => void;
}

export interface JobQueueOptions {
  store: Store;
  registry: JobRegistry;
  /**
   * Um método do /rpc pelo registro do daemon (MethodRegistry.dispatch com o MethodContext). job.signal = o do job: o
   * navigate o passa ao governor.acquire, então cancelar ou pausar solta a espera da pausa humana sem chegar à extensão.
   * job.jobId vai à auditoria das ações (action_granted/denied/completed com o job).
   */
  dispatch: (method: string, params: unknown, job: { signal: AbortSignal; jobId: string }) => Promise<RpcResponse>;
  breaker: JobBreaker;
  /** Pasta dos arquivos de resultado (<dataDir>/jobs). */
  resultsDir: string;
  clock?: Clock;
  /** Só ids, tipos e códigos. */
  log?: (msg: string) => void;
  audit?: AuditLog;
  /** Quanto esperar (tempo real) um passo abortado terminar antes de seguir para o próximo job. Padrão 90 s. */
  settleTimeoutMs?: number;
}

export type JobOpResult =
  | { ok: true; job: JobRecord }
  | { ok: false; code: ErrorCodeValue; message: string; retryAt?: number };

/** Recusas do governador que têm prazo: o job espera (waiting) e volta sozinho. */
export const WAIT_CODES: readonly string[] = [
  ErrorCode.OUTSIDE_ACTIVE_HOURS, ErrorCode.BUDGET_EXHAUSTED, ErrorCode.RESTING, ErrorCode.PACING,
];
/** Precisam do usuário: o job pausa com o código como motivo. */
export const PAUSE_CODES: readonly string[] = [
  ErrorCode.EXTENSION_NOT_CONNECTED, ErrorCode.EXTENSION_DISCONNECTED, ErrorCode.NO_IG_TAB, ErrorCode.NOT_LOGGED_IN,
  ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, ErrorCode.LOCAL_CAP, ErrorCode.BUSY, ErrorCode.ACCOUNT_CHANGED, ErrorCode.ACCOUNT_UNKNOWN,
  ErrorCode.TAB_HIDDEN, ErrorCode.CONNECTIONS_DAY_LIMIT,
];

/**
 * Métodos que um passo sem a aba (usesTab false) pode chamar: só os que não tocam nela nem na conta. O resto (navigate, scroll,
 * net_*, search_*, direct_call, ig_status) é recusado com FORBIDDEN: o passo sem a conferência da conta nunca age na aba.
 */
export const TAB_FREE_RPC_METHODS: readonly string[] = ['limits', 'ping'];

/** Código interno de um passo abortado (nunca gravado: o motivo do aborto é que decide o estado). */
const ABORTED = 'ABORTED';
/** Espera mínima de um job em waiting (um retryAt no passado não vira laço apertado). */
export const MIN_WAIT_MS = 1_000;
/** Teto de uma espera ociosa do runner (acorda e confere de novo). */
const MAX_IDLE_MS = 3_600_000;
/** Com o disjuntor aberto, confere de novo a cada minuto (o reset manual não avisa a fila). */
const BREAKER_POLL_MS = 60_000;

type AbortReason = { kind: 'cancel' } | { kind: 'breaker'; code: string } | { kind: 'stop' };

interface Running {
  id: string;
  ac: AbortController;
  reason: AbortReason | null;
}

type Raced<T> = { kind: 'value'; v: T } | { kind: 'error'; err: unknown } | { kind: 'aborted' };

/** Corre p contra o aborto do job (cancelar, disjuntor, parar): abortado volta na hora, sem esperar p. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<Raced<T>> {
  return Promise.race([
    p.then(
      (v): Raced<T> => ({ kind: 'value', v }),
      (err: unknown): Raced<T> => ({ kind: 'error', err }),
    ),
    new Promise<Raced<T>>((resolve) => {
      if (signal.aborted) return resolve({ kind: 'aborted' });
      const onAbort = () => resolve({ kind: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      // Sem acumular ouvintes no signal do job (três corridas por passo): sai quando p termina.
      void p.then(
        () => signal.removeEventListener('abort', onAbort),
        () => signal.removeEventListener('abort', onAbort),
      );
    }),
  ]);
}

const realDelay = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

export class JobQueue {
  readonly #store: Store;
  readonly #registry: JobRegistry;
  readonly #dispatch: JobQueueOptions['dispatch'];
  readonly #breaker: JobBreaker;
  readonly #resultsDir: string;
  readonly #clock: Clock;
  readonly #log: (msg: string) => void;
  readonly #audit: AuditLog | undefined;
  readonly #settleMs: number;
  readonly #listeners = new Set<(job: JobRecord) => void>();
  #offBreaker: (() => void) | null = null;
  #current: Running | null = null;
  #loop: Promise<void> | null = null;
  #stopping = false;
  #stopped: () => void = () => {};
  readonly #stopSignal: Promise<void>;
  #wake: AbortController | null = null;
  #kicked = false;

  constructor(opts: JobQueueOptions) {
    this.#store = opts.store;
    this.#registry = opts.registry;
    this.#dispatch = opts.dispatch;
    this.#breaker = opts.breaker;
    this.#resultsDir = opts.resultsDir;
    this.#clock = opts.clock ?? systemClock;
    this.#log = opts.log ?? (() => {});
    this.#audit = opts.audit;
    this.#settleMs = opts.settleTimeoutMs ?? 90_000;
    this.#stopSignal = new Promise<void>((r) => (this.#stopped = r));
    this.#offBreaker = this.#breaker.onOpen((cause) => this.#onBreakerOpen(cause.code));
  }

  get registry(): JobRegistry {
    return this.#registry;
  }

  /** Id do job rodando agora, ou null. */
  get runningId(): string | null {
    return this.#current?.id ?? null;
  }

  // API (usada pelos métodos job_* do /rpc) ------------------------------------------------------------------------------

  /**
   * Cria um job 'queued'. Tipo desconhecido ou params inválidos = BAD_REQUEST; disjuntor aberto = BLOCKED. accountId (sessão 6.2): só roda com esta conta
   * ativa; ausente = a que estiver ativa no primeiro passo.
   */
  start(type: string, params: unknown, accountId: string | null = null): JobOpResult {
    const t = this.#registry.get(type);
    if (!t) return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'Tipo de job desconhecido.' };
    const p = t.paramsSchema.safeParse(params ?? {});
    if (!p.success) return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'Parâmetros do job inválidos.' };
    const blocked = this.#blocked();
    if (blocked) return blocked;
    const job = this.#store.insertJob(randomUUID(), type, p.data, accountId);
    this.#auditJob('job_created', job.id);
    this.#log('job ' + job.id + ' (' + type + ') criado');
    this.#emit(job);
    this.#kick();
    return { ok: true, job };
  }

  get(id: string): JobRecord | null {
    return this.#store.getJob(id);
  }

  list(opts: { status?: JobStatus | readonly JobStatus[]; limit?: number } = {}): JobRecord[] {
    return this.#store.listJobs(opts);
  }

  /** Contagem dos itens do resultado (distintos). */
  itemCounts(id: string): { users: number; posts: number; edges: number } {
    return this.#store.jobItemCounts(id);
  }

  /** Amostra dos itens do resultado (ids), em ordem. */
  items(id: string, opts: { kind?: 'user' | 'post' | 'edge'; limit?: number; afterSeq?: number } = {}) {
    return this.#store.jobItems(id, opts);
  }

  /** queued/waiting/paused: cancelled na hora; running: aborta o passo e fica cancelled. O já gravado fica. */
  cancel(id: string): JobOpResult {
    const job = this.#store.getJob(id);
    if (!job) return { ok: false, code: ErrorCode.NOT_FOUND, message: 'Job não encontrado.' };
    if (FINAL_STATUSES.includes(job.status)) return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'O job já terminou (' + job.status + ').' };
    const now = this.#clock.now();
    const updated = this.#store.updateJob(id, { status: 'cancelled', finishedAt: now, retryAt: null }, ['queued', 'waiting', 'paused', 'running']);
    if (!updated) return this.cancel(id);
    const cur = this.#current;
    if (cur && cur.id === id && !cur.reason) {
      cur.reason = { kind: 'cancel' };
      cur.ac.abort();
    }
    this.#auditJob('job_cancelled', id);
    this.#log('job ' + id + ' cancelado');
    this.#emit(updated);
    this.#kick();
    return { ok: true, job: updated };
  }

  /** paused -> queued (continua do cursor). Disjuntor aberto = BLOCKED; outro status = BAD_REQUEST. */
  resume(id: string): JobOpResult {
    const job = this.#store.getJob(id);
    if (!job) return { ok: false, code: ErrorCode.NOT_FOUND, message: 'Job não encontrado.' };
    if (job.status !== 'paused') return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'Só um job pausado retoma (status: ' + job.status + ').' };
    const blocked = this.#blocked();
    if (blocked) return blocked;
    const updated = this.#store.updateJob(id, { status: 'queued', pauseReason: null, errorCode: null, retryAt: null }, ['paused']);
    if (!updated) return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'O job mudou de status.' };
    this.#auditJob('job_resumed', id);
    this.#log('job ' + id + ' retomado');
    this.#emit(updated);
    this.#kick();
    return { ok: true, job: updated };
  }

  /** Avisa a cada mudança de um job (status, progresso). Devolve a função que cancela a inscrição. */
  onChange(listener: (job: JobRecord) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Espera o job mudar (rev diferente de sinceRev) ou o prazo (relógio da fila), ou o signal. Devolve o job como está
   * (null se não existe). rev diferente já na chamada = volta na hora (sem corrida entre ler e esperar).
   */
  async waitForChange(id: string, sinceRev: number, timeoutMs: number, signal?: AbortSignal): Promise<JobRecord | null> {
    const now = this.#store.getJob(id);
    if (!now || now.rev !== sinceRev || timeoutMs <= 0 || signal?.aborted) return now;
    const ac = new AbortController();
    const off = this.onChange((j) => {
      if (j.id === id && j.rev !== sinceRev) ac.abort();
    });
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.#clock.sleep(timeoutMs, ac.signal);
    } finally {
      off();
      signal?.removeEventListener('abort', onAbort);
    }
    return this.#store.getJob(id);
  }

  // Runner ----------------------------------------------------------------------------------------------------------------

  /** Liga o runner (idempotente). O daemon chama no listen. */
  /**
   * Liga o runner (idempotente). Antes, o que ficou 'running' de uma execução anterior vira paused ('restart'). O daemon
   * chama só depois de o listen dar certo: a porta é a trava de instância única (o estado do governador e do disjuntor
   * também é por pasta de dados), e um segundo daemon que falha com EADDRINUSE não toca nos jobs do primeiro.
   */
  startRunner(): void {
    if (this.#loop || this.#stopping) return;
    this.#recover();
    this.#loop = this.#runLoop();
  }

  /** Para o runner: o job rodando vira paused ('restart') com o cursor salvo. Espera o laço até um teto curto. */
  async stop(timeoutMs = 2_000): Promise<void> {
    if (this.#stopping) {
      if (this.#loop) await Promise.race([this.#loop, realDelay(timeoutMs)]);
      return;
    }
    this.#stopping = true;
    this.#offBreaker?.();
    this.#offBreaker = null;
    const cur = this.#current;
    if (cur && !cur.reason) {
      cur.reason = { kind: 'stop' };
      this.#pauseRunning(cur.id, 'restart', null);
      cur.ac.abort();
    }
    this.#stopped();
    this.#wake?.abort();
    if (this.#loop) await Promise.race([this.#loop, realDelay(timeoutMs)]);
  }

  async #runLoop(): Promise<void> {
    while (!this.#stopping) {
      this.#kicked = false;
      let idleMs = MAX_IDLE_MS;
      try {
        const now = this.#clock.now();
        const b = this.#breaker.status(now);
        // Disjuntor aberto (inclusive de antes deste processo): o que está na fila ou esperando também pausa.
        if (b.open) this.#pauseAllForBreaker(b.code);
        const job = b.open ? null : this.#store.nextRunnable(now);
        if (job) {
          await this.#runJob(job);
          continue;
        }
        const wakeAt = b.open ? Math.min(b.closesAt, now + BREAKER_POLL_MS) : this.#store.nextRetryAt();
        if (wakeAt !== null) idleMs = Math.max(0, Math.min(MAX_IDLE_MS, wakeAt - now));
      } catch (err) {
        // Banco fechado ou falha inesperada: uma linha sem conteúdo, e tenta de novo depois.
        if (this.#stopping) break;
        this.#log('fila: erro no runner (' + ((err as Error)?.name ?? 'erro') + ')');
        idleMs = 5_000;
      }
      if (this.#stopping || this.#kicked) continue;
      this.#wake = new AbortController();
      if (idleMs > 0) await this.#clock.sleep(idleMs, this.#wake.signal);
      this.#wake = null;
    }
  }

  #kick(): void {
    this.#kicked = true;
    this.#wake?.abort();
  }

  async #runJob(job: JobRecord): Promise<void> {
    const type = this.#registry.get(job.type);
    const params = type?.paramsSchema.safeParse(job.params);
    if (!type || !params?.success) {
      this.#finishFailed(job.id, ErrorCode.BAD_REQUEST, ['queued', 'waiting']);
      return;
    }
    const now = this.#clock.now();
    let cur = this.#store.updateJob(
      job.id,
      { status: 'running', startedAt: job.startedAt ?? now, retryAt: null, pauseReason: null, errorCode: null },
      ['queued', 'waiting'],
    );
    if (!cur) return;
    const run: Running = { id: job.id, ac: new AbortController(), reason: null };
    this.#current = run;
    this.#auditJob('job_started', job.id);
    this.#log('job ' + job.id + ' (' + job.type + ') rodando');
    this.#emit(cur);
    let pending: Promise<unknown> | null = null;
    const track = (p: Promise<unknown>) => {
      pending = p;
    };
    try {
      for (;;) {
        if (run.reason) break;
        const b = this.#breaker.status(this.#clock.now());
        if (b.open) {
          run.reason = { kind: 'breaker', code: b.code };
          this.#pauseAllForBreaker(b.code);
          break;
        }
        // Conta ativa antes do passo (grava a do job na primeira vez). Passo que não usa a aba (usesTab false, sessão 3.1: só
        // o CDN) não confere a conta e grava com read_by null; o disjuntor, acima, vale do mesmo jeito.
        const tab = usesTab(type, cur.cursor);
        const before = tab ? await this.#checkAccount(cur, run, track) : { job: cur, accountId: null };
        if (!before) break;
        pending = null;
        cur = before.job;
        const step = cur;
        const stepPromise = Promise.resolve().then(() =>
          type.step(this.#context(job.id, run.ac.signal, tab), { id: job.id, params: params.data, cursor: step.cursor }),
        );
        pending = stepPromise;
        const outcome = await raceAbort(stepPromise, run.ac.signal);
        if (run.reason || outcome.kind === 'aborted') break;
        pending = null;
        if (outcome.kind === 'error') {
          this.#interrupt(job.id, outcome.err);
          break;
        }
        // De novo depois do passo: trocou de conta no meio (ou parou por outro motivo) = o resultado é descartado.
        const after = tab ? await this.#checkAccount(cur, run, track) : { accountId: null };
        if (!after) break;
        pending = null;
        const next = this.#commit(job.id, outcome.v, after.accountId);
        if (!next || next.status !== 'running') break;
        cur = next;
      }
    } catch (err) {
      // Falha do próprio runner (banco): o job falha com INTERNAL, sem a mensagem.
      this.#log('job ' + job.id + ': erro interno (' + ((err as Error)?.name ?? 'erro') + ')');
      try {
        this.#finishFailed(job.id, ErrorCode.INTERNAL, ['running']);
      } catch {
        // banco indisponível: no próximo start o job vira paused ('restart').
      }
    } finally {
      this.#current = null;
      // Um passo abortado pode ainda ter uma chamada em voo na aba: espera ele terminar (com teto) antes do próximo job.
      if (pending) await Promise.race([pending.catch(() => {}), realDelay(this.#settleMs), this.#stopSignal]);
    }
  }

  /** tab false (usesTab, sessão 3.1): o passo não pode tocar na aba; só TAB_FREE_RPC_METHODS passam. */
  #context(jobId: string, signal: AbortSignal, tab = true): StepContext {
    const rpc = async (method: string, params?: unknown): Promise<RpcResponse> => {
      if (signal.aborted) throw new JobInterrupt(ABORTED);
      if (!JOB_RPC_METHODS.includes(method)) throw new JobInterrupt(ErrorCode.FORBIDDEN);
      if (!tab && !TAB_FREE_RPC_METHODS.includes(method)) throw new JobInterrupt(ErrorCode.FORBIDDEN);
      return this.#dispatch(method, params ?? {}, { signal, jobId });
    };
    const s = this.#store;
    // Só leitura: os dados de um passo vão ao banco pelo resultado (StepResult), na transação do commit.
    const read: StepContext['read'] = {
      getUser: (id) => s.getUser(id),
      getPost: (id) => s.getPost(id),
      getMedia: (id) => s.getMedia(id),
      usersByUsername: (u) => s.usersByUsername(u),
      profileLookups: (hs) => s.profileLookups(hs),
      edges: (k, d) => s.edges(k, d),
      postsByIds: (ids) => s.postsByIds(ids),
      postsByShortcodes: (scs) => s.postsByShortcodes(scs),
      jobPosts: (id, o) => s.jobPosts(id, o),
      postsOfOwner: (id, n) => s.postsOfOwner(id, n),
      postByPk: (pk) => s.postByPk(pk),
    };
    return {
      jobId,
      signal,
      rpc,
      async call(method, params) {
        const res = await rpc(method, params);
        if (!res.ok) throw new JobInterrupt(res.error.code, res.error.retryAt ?? null);
        return res.result;
      },
      read: Object.freeze(read),
      now: () => this.#clock.now(),
    };
  }

  /**
   * Conta ativa na aba (sessão 1.6): ig_status pelo dispatch, com o signal e o id do job. Devolve o job (com a conta já
   * gravada) e a conta que lê agora, ou null quando o job parou (pausa, falha ou aborto). Depois do passo, null = o
   * resultado dele é descartado (nada gravado; retomar refaz o passo do mesmo cursor, e confere a conta de novo).
   * - erro do ig_status: tratado como o erro de um passo (#interrupt: pausa, espera ou falha pelo código);
   * - extensão desconectada, sem aba ou sem login: paused com EXTENSION_NOT_CONNECTED, NO_IG_TAB ou NOT_LOGGED_IN;
   * - sem o campo account (extensão anterior à 1.6): segue sem conta (account_id e read_by ficam null; um job que já tinha
   *   conta não é conferido enquanto a extensão não informar);
   * - account null (logada, conta ilegível): paused ACCOUNT_UNKNOWN;
   * - job sem conta: grava a atual; conta diferente da do job: paused ACCOUNT_CHANGED.
   * Id e handle vão só ao banco (accounts, jobs.account_id, read_by): nunca ao log nem à auditoria (job_paused leva o código).
   */
  async #checkAccount(
    job: JobRecord,
    run: Running,
    track: (p: Promise<unknown>) => void,
  ): Promise<{ job: JobRecord; accountId: string | null } | null> {
    const call = Promise.resolve().then(() => this.#dispatch(Method.ig_status, {}, { signal: run.ac.signal, jobId: job.id }));
    track(call);
    const out = await raceAbort(call, run.ac.signal);
    if (run.reason || out.kind === 'aborted') return null;
    const pause = (code: string): null => {
      this.#pauseRunning(job.id, code, code);
      return null;
    };
    // A checagem é contabilidade, não o passo: uma falha dela (TIMEOUT, resposta fora do formato, erro interno) pausa o job
    // com o código, retomável do cursor salvo, em vez de falhar o job. Só BLOCKED e as recusas com prazo seguem o caminho
    // de um passo (disjuntor; waiting).
    if (out.kind === 'error') {
      if (out.err instanceof JobInterrupt && (out.err.code === ErrorCode.BLOCKED || WAIT_CODES.includes(out.err.code))) {
        this.#interrupt(job.id, out.err);
        return null;
      }
      return pause(out.err instanceof JobInterrupt && isErrorCode(out.err.code) ? out.err.code : ErrorCode.INTERNAL);
    }
    const res = out.v;
    if (!res.ok) {
      const code = res.error.code;
      if (code === ErrorCode.BLOCKED || (WAIT_CODES.includes(code) && res.error.retryAt !== undefined)) {
        this.#interrupt(job.id, new JobInterrupt(code, res.error.retryAt ?? null));
        return null;
      }
      return pause(isErrorCode(code) ? code : ErrorCode.INTERNAL);
    }
    const parsed = igStatusResultSchema.safeParse(res.result);
    if (!parsed.success) return pause(ErrorCode.INVALID_RESPONSE);
    const s = parsed.data;
    if (!s.extensionConnected) return pause(ErrorCode.EXTENSION_NOT_CONNECTED);
    if (!s.tabOpen) return pause(ErrorCode.NO_IG_TAB);
    if (!s.loggedIn) return pause(ErrorCode.NOT_LOGGED_IN);
    if (s.account === undefined) return { job, accountId: null };
    if (s.account === null) return pause(ErrorCode.ACCOUNT_UNKNOWN);
    const id = this.#store.upsertAccount(s.account.id, s.account.handle);
    if (id === null) return pause(ErrorCode.ACCOUNT_UNKNOWN);
    if (job.accountId === null) {
      const updated = this.#store.updateJob(job.id, { accountId: id }, ['running']);
      if (!updated) return null;
      this.#emit(updated);
      return { job: updated, accountId: id };
    }
    if (job.accountId !== id) return pause(ErrorCode.ACCOUNT_CHANGED);
    return { job, accountId: id };
  }

  /**
   * Grava o resultado de um passo numa transação (só se o job ainda está running). readBy = a conta que leu (null =
   * desconhecida). Devolve o job atualizado.
   */
  #commit(id: string, r: StepResult, readBy: string | null): JobRecord | null {
    if (!validStep(r)) {
      this.#log('job ' + id + ': passo devolveu um resultado fora do formato');
      this.#finishFailed(id, ErrorCode.INTERNAL, ['running']);
      return null;
    }
    const lines: string[] = [];
    const path = join(this.#resultsDir, id + '.jsonl');
    const updated = this.#store.transaction(() => {
      const j = this.#store.getJob(id);
      if (!j || j.status !== 'running') return null;
      const refs: { kind: 'user' | 'post' | 'edge'; refId: string }[] = [];
      for (const item of r.items ?? []) {
        const saved = this.#saveItem(item, id, readBy);
        if (saved) {
          refs.push(saved.ref);
          lines.push(JSON.stringify(saved.line));
        }
      }
      this.#store.addJobItems(id, refs);
      for (const l of r.lookups ?? []) {
        // Usuário que não foi gravado (id fora do formato) não vira referência: a consulta fica sem ele.
        const userId = l.userId !== null && this.#store.getUser(l.userId) !== null ? l.userId : null;
        this.#store.recordProfileLookup({ handle: l.handle, userId, code: l.code, jobId: id, readBy });
      }
      // Post avulso (sessão 2.3): comentários e consultas de post, só de posts que foram gravados (vêm nos itens).
      const comments = (r.comments ?? []).flatMap((c) => (this.#store.getPost(c.postId) !== null ? (this.#store.upsertComment(c.postId, c.comment, readBy) ?? []) : []));
      this.#store.addJobComments(id, comments);
      for (const l of r.postLookups ?? []) {
        const postId = l.postId !== null && this.#store.getPost(l.postId) !== null ? l.postId : null;
        this.#store.recordPostLookup({ shortcode: l.shortcode, postId, code: l.code, commentsRead: l.commentsRead, jobId: id, readBy });
      }
      // Busca (sessão 2.4): a linha e os resultados novos, depois dos itens (usuários e posts referenciados já gravados).
      if (r.search) this.#store.recordSearch({ ...r.search, id, readBy });
      const patch: Parameters<Store['updateJob']>[1] = { cursor: r.cursor ?? null, progress: r.progress };
      // O arquivo é gravado aqui, antes do COMMIT: result_path só vai ao banco quando a escrita deu certo.
      if (lines.length > 0 && this.#appendResult(id, path, lines) && j.resultPath === null) patch.resultPath = path;
      if (r.done) {
        patch.status = 'done';
        // Contagens distintas (o mesmo post visto na grade e nos reels conta uma vez), coerentes com counts e sampleOf.
        const items = this.#store.jobItemCounts(id);
        patch.summary = { ...r.done, items, ...(items.posts > 0 ? { media: this.#store.jobMediaCount(id) } : {}) };
        patch.finishedAt = this.#clock.now();
      }
      return this.#store.updateJob(id, patch, ['running']);
    });
    if (!updated) return null;
    if (updated.status === 'done') {
      this.#auditJob('job_done', id);
      this.#log('job ' + id + ' terminou');
    }
    this.#emit(updated);
    return updated;
  }

  /** Acrescenta as linhas ao arquivo de resultado (600). Falha = uma linha de log sem conteúdo e false. */
  #appendResult(id: string, path: string, lines: string[]): boolean {
    try {
      ensurePrivateDir(this.#resultsDir);
      appendFileSync(path, lines.join('\n') + '\n', { mode: 0o600 });
      chmodSync(path, 0o600);
      return true;
    } catch (err) {
      this.#log('job ' + id + ': falha ao gravar o arquivo de resultado (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + ')');
      return false;
    }
  }

  #saveItem(item: JobItem, jobId: string, readBy: string | null): { ref: { kind: 'user' | 'post' | 'edge'; refId: string }; line: Record<string, unknown> } | null {
    if (item.kind === 'user') {
      const id = this.#store.upsertUser(item.user, readBy);
      if (id === null) return null;
      const u = item.user;
      return {
        ref: { kind: 'user', refId: id },
        line: {
          kind: 'user', id, username: u.username, fullName: u.fullName, isPrivate: u.isPrivate, isVerified: u.isVerified,
          followerCount: u.followerCount, followingCount: u.followingCount, mediaCount: u.mediaCount,
        },
      };
    }
    if (item.kind === 'post') {
      const id = this.#store.upsertPost(item.post, readBy);
      if (id === null) return null;
      const p = item.post;
      return {
        ref: { kind: 'post', refId: id },
        line: {
          kind: 'post', id, shortcode: p.shortcode, ownerId: p.owner?.id ?? null, mediaType: p.media.kind, productType: p.productType,
          takenAt: p.takenAt, likeCount: p.likeCount, commentCount: p.commentCount, playCount: p.playCount, viewCount: p.viewCount,
          media: p.media.children.length > 0 ? p.media.children.length : 1,
        },
      };
    }
    const e = item.edge;
    if (!this.#store.addEdge(e.kind, e.srcId, e.dstId, jobId, readBy, e.position ?? null)) return null;
    return {
      ref: { kind: 'edge', refId: e.kind + ':' + e.srcId + ':' + e.dstId },
      line: { kind: 'edge', edge: e.kind, srcId: e.srcId, dstId: e.dstId, ...(e.position !== undefined ? { position: e.position } : {}) },
    };
  }

  /** Um passo lançou: decide pelo código (espera, pausa ou falha). */
  #interrupt(id: string, err: unknown): void {
    if (!(err instanceof JobInterrupt)) {
      this.#log('job ' + id + ': erro inesperado no passo (' + ((err as Error)?.name ?? 'erro') + ')');
      this.#finishFailed(id, ErrorCode.INTERNAL, ['running']);
      return;
    }
    const { code } = err;
    if (WAIT_CODES.includes(code) && err.retryAt !== null) {
      // Prazo no passado (relógios diferentes, recusa velha): espera pelo menos MIN_WAIT_MS.
      const retryAt = Math.max(err.retryAt, this.#clock.now() + MIN_WAIT_MS);
      const updated = this.#store.updateJob(id, { status: 'waiting', retryAt, errorCode: code }, ['running']);
      if (!updated) return;
      this.#auditJob('job_waiting', id, { code, retryAt });
      this.#log('job ' + id + ' esperando (' + code + ')');
      this.#emit(updated);
      return;
    }
    if (code === ErrorCode.BLOCKED) {
      const b = this.#breaker.status(this.#clock.now());
      this.#pauseAllForBreaker(b.open ? b.code : ErrorCode.BLOCKED);
      return;
    }
    if (PAUSE_CODES.includes(code) || WAIT_CODES.includes(code)) {
      this.#pauseRunning(id, code, code, err.retryAt);
      return;
    }
    this.#finishFailed(id, isErrorCode(code) ? code : ErrorCode.INTERNAL, ['running']);
  }

  /** retryAt: quando dá para retomar, se a recusa disse (um pausado nunca volta sozinho). */
  #pauseRunning(id: string, reason: string, code: string | null, retryAt: number | null = null): void {
    const updated = this.#store.updateJob(id, { status: 'paused', pauseReason: reason, errorCode: code, retryAt }, ['running']);
    if (!updated) return;
    this.#auditJob('job_paused', id, code !== null ? { code } : {});
    this.#log('job ' + id + ' pausado (' + reason + ')');
    this.#emit(updated);
  }

  #finishFailed(id: string, code: string, expect: readonly JobStatus[]): void {
    const updated = this.#store.updateJob(id, { status: 'failed', errorCode: code, finishedAt: this.#clock.now(), retryAt: null }, expect);
    if (!updated) return;
    this.#auditJob('job_failed', id, { code });
    this.#log('job ' + id + ' falhou (' + code + ')');
    this.#emit(updated);
  }

  #onBreakerOpen(code: string): void {
    const cur = this.#current;
    if (cur && !cur.reason) cur.reason = { kind: 'breaker', code };
    try {
      this.#pauseAllForBreaker(code);
    } catch {
      // Banco indisponível: o aborto abaixo ainda para o passo, e o runner não começa nada com o disjuntor aberto.
      this.#log('fila: falha ao pausar os jobs pelo disjuntor');
    }
    cur?.ac.abort();
  }

  /** Numa transação: o job rodando e todos os 'queued' e 'waiting' vão a paused ('breaker', com o código). */
  #pauseAllForBreaker(code: string): void {
    const ids = this.#store.listJobs({ status: ['running', 'queued', 'waiting'], limit: 1_000 }).map((j) => j.id);
    if (ids.length === 0) return;
    const paused = this.#store.transaction(() =>
      ids
        .map((id) => this.#store.updateJob(id, { status: 'paused', pauseReason: 'breaker', errorCode: code, retryAt: null }, ['running', 'queued', 'waiting']))
        .filter((j): j is JobRecord => j !== null),
    );
    for (const j of paused) {
      this.#auditJob('job_paused', j.id, { code });
      this.#log('job ' + j.id + ' pausado (breaker)');
      this.#emit(j);
    }
  }

  /** Ao abrir: o que estava 'running' (o daemon caiu ou foi reiniciado no meio) vira paused ('restart'). */
  #recover(): void {
    for (const job of this.#store.listJobs({ status: 'running', limit: 1_000 })) this.#pauseRunning(job.id, 'restart', null);
  }

  #blocked(): JobOpResult | null {
    const b = this.#breaker.status(this.#clock.now());
    if (!b.open) return null;
    return {
      ok: false, code: ErrorCode.BLOCKED,
      message: 'Disjuntor aberto (' + b.code + ') até ' + new Date(b.closesAt).toISOString() + ': nenhum job começa ou retoma até lá.',
      retryAt: b.closesAt,
    };
  }

  #auditJob(event: AuditInput['event'], id: string, extra: Pick<AuditInput, 'code' | 'retryAt'> = {}): void {
    this.#audit?.write({ event, job: id, ...extra });
  }

  #emit(job: JobRecord): void {
    for (const l of [...this.#listeners]) {
      try {
        l(job);
      } catch {
        // Um ouvinte com erro não impede os outros.
      }
    }
  }
}

/** O passo deste cursor usa a aba (JobType.usesTab; ausente, ou o gancho lançou = sim). */
function usesTab(type: JobType<unknown>, cursor: unknown): boolean {
  if (!type.usesTab) return true;
  try {
    return type.usesTab(cursor) !== false;
  } catch {
    return true;
  }
}

function validStep(r: unknown): r is StepResult {
  if (typeof r !== 'object' || r === null) return false;
  const s = r as StepResult;
  const p = s.progress as unknown as Record<string, unknown> | undefined;
  if (!p || typeof p.done !== 'number' || !(p.total === null || typeof p.total === 'number') || typeof p.unit !== 'string') return false;
  if (s.items !== undefined && !Array.isArray(s.items)) return false;
  if (s.lookups !== undefined && (!Array.isArray(s.lookups) || !s.lookups.every(validLookup))) return false;
  if (s.postLookups !== undefined && (!Array.isArray(s.postLookups) || !s.postLookups.every(validPostLookup))) return false;
  if (s.comments !== undefined && (!Array.isArray(s.comments) || !s.comments.every(validComment))) return false;
  if (s.search !== undefined && !validSearch(s.search)) return false;
  if (s.done !== undefined && (typeof s.done !== 'object' || s.done === null)) return false;
  try {
    JSON.stringify(s.cursor ?? null);
    if (s.done) JSON.stringify(s.done);
  } catch {
    return false;
  }
  return true;
}

function validLookup(l: unknown): boolean {
  if (typeof l !== 'object' || l === null) return false;
  const { handle, userId, code } = l as Record<string, unknown>;
  return typeof handle === 'string' && handle !== '' && (userId === null || typeof userId === 'string') && (code === null || typeof code === 'string');
}

function validPostLookup(l: unknown): boolean {
  if (typeof l !== 'object' || l === null) return false;
  const { shortcode, postId, code, commentsRead } = l as Record<string, unknown>;
  return typeof shortcode === 'string' && shortcode !== '' && (postId === null || typeof postId === 'string') &&
    (code === null || typeof code === 'string') && typeof commentsRead === 'boolean';
}

function validSearch(w: unknown): boolean {
  if (typeof w !== 'object' || w === null) return false;
  const { type, query, kind, limit, seen, resultCount, finished, results } = w as Record<string, unknown>;
  return ['accounts', 'hashtag', 'keyword'].includes(type as string) && typeof query === 'string' && (kind === null || kind === 'reels' || kind === 'posts') &&
    typeof limit === 'number' && typeof seen === 'number' && typeof resultCount === 'number' && typeof finished === 'boolean' && Array.isArray(results);
}

function validComment(c: unknown): boolean {
  if (typeof c !== 'object' || c === null) return false;
  const { postId, comment } = c as Record<string, unknown>;
  return typeof postId === 'string' && typeof comment === 'object' && comment !== null;
}

export type { JobType };

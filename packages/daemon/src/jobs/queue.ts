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
import { ErrorCode, isErrorCode } from '@insta/shared';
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
  ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, ErrorCode.LOCAL_CAP, ErrorCode.BUSY,
];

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

  /** Cria um job 'queued'. Tipo desconhecido ou params inválidos = BAD_REQUEST; disjuntor aberto = BLOCKED. */
  start(type: string, params: unknown): JobOpResult {
    const t = this.#registry.get(type);
    if (!t) return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'Tipo de job desconhecido.' };
    const p = t.paramsSchema.safeParse(params ?? {});
    if (!p.success) return { ok: false, code: ErrorCode.BAD_REQUEST, message: 'Parâmetros do job inválidos.' };
    const blocked = this.#blocked();
    if (blocked) return blocked;
    const job = this.#store.insertJob(randomUUID(), type, p.data);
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
    try {
      for (;;) {
        if (run.reason) break;
        const b = this.#breaker.status(this.#clock.now());
        if (b.open) {
          run.reason = { kind: 'breaker', code: b.code };
          this.#pauseAllForBreaker(b.code);
          break;
        }
        const stepPromise = Promise.resolve().then(() =>
          type.step(this.#context(job.id, run.ac.signal), { id: job.id, params: params.data, cursor: cur!.cursor }),
        );
        pending = stepPromise;
        const outcome = await Promise.race([
          stepPromise.then(
            (r) => ({ kind: 'result' as const, r }),
            (err: unknown) => ({ kind: 'error' as const, err }),
          ),
          new Promise<{ kind: 'aborted' }>((resolve) => {
            if (run.ac.signal.aborted) resolve({ kind: 'aborted' });
            run.ac.signal.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true });
          }),
        ]);
        if (run.reason || outcome.kind === 'aborted') break;
        pending = null;
        if (outcome.kind === 'error') {
          this.#interrupt(job.id, outcome.err);
          break;
        }
        const next = this.#commit(job.id, outcome.r);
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

  #context(jobId: string, signal: AbortSignal): StepContext {
    const rpc = async (method: string, params?: unknown): Promise<RpcResponse> => {
      if (signal.aborted) throw new JobInterrupt(ABORTED);
      if (!JOB_RPC_METHODS.includes(method)) throw new JobInterrupt(ErrorCode.FORBIDDEN);
      return this.#dispatch(method, params ?? {}, { signal, jobId });
    };
    const s = this.#store;
    // Só leitura: os dados de um passo vão ao banco pelo resultado (StepResult), na transação do commit.
    const read: StepContext['read'] = {
      getUser: (id) => s.getUser(id),
      getPost: (id) => s.getPost(id),
      getMedia: (id) => s.getMedia(id),
      usersByUsername: (u) => s.usersByUsername(u),
      edges: (k, d) => s.edges(k, d),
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

  /** Grava o resultado de um passo numa transação (só se o job ainda está running). Devolve o job atualizado. */
  #commit(id: string, r: StepResult): JobRecord | null {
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
        const saved = this.#saveItem(item, id);
        if (saved) {
          refs.push(saved.ref);
          lines.push(JSON.stringify(saved.line));
        }
      }
      this.#store.addJobItems(id, refs);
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

  #saveItem(item: JobItem, jobId: string): { ref: { kind: 'user' | 'post' | 'edge'; refId: string }; line: Record<string, unknown> } | null {
    if (item.kind === 'user') {
      const id = this.#store.upsertUser(item.user);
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
      const id = this.#store.upsertPost(item.post);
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
    if (!this.#store.addEdge(e.kind, e.srcId, e.dstId, jobId)) return null;
    return { ref: { kind: 'edge', refId: e.kind + ':' + e.srcId + ':' + e.dstId }, line: { kind: 'edge', edge: e.kind, srcId: e.srcId, dstId: e.dstId } };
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
      this.#pauseRunning(id, code, code);
      return;
    }
    this.#finishFailed(id, isErrorCode(code) ? code : ErrorCode.INTERNAL, ['running']);
  }

  #pauseRunning(id: string, reason: string, code: string | null): void {
    const updated = this.#store.updateJob(id, { status: 'paused', pauseReason: reason, errorCode: code, retryAt: null }, ['running']);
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

function validStep(r: unknown): r is StepResult {
  if (typeof r !== 'object' || r === null) return false;
  const s = r as StepResult;
  const p = s.progress as unknown as Record<string, unknown> | undefined;
  if (!p || typeof p.done !== 'number' || !(p.total === null || typeof p.total === 'number') || typeof p.unit !== 'string') return false;
  if (s.items !== undefined && !Array.isArray(s.items)) return false;
  if (s.done !== undefined && (typeof s.done !== 'object' || s.done === null)) return false;
  try {
    JSON.stringify(s.cursor ?? null);
    if (s.done) JSON.stringify(s.done);
  } catch {
    return false;
  }
  return true;
}

export type { JobType };

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { parseUserTimeline } from '@insta/shared/ig';
import type { User } from '@insta/shared/ig';
import { z } from 'zod';
import {
  AuditLog, Breaker, JobInterrupt, JobQueue, JobRegistry, MIN_WAIT_MS, Store, createDaemon, jobView, mediaTarget, openDatabase, profileBaseUrl,
  resolveGovernorConfig,
} from '../src/index';
import type { Db, JobRecord, JobStatus, JobType, StepContext } from '../src/index';
import {
  FakeClock, FakeExtensionError, TEST_ACCOUNT, TEST_ACCOUNT_B, TEST_EXTENSION_ID, connectFakeExtension, fakeIgStatusResult, fakeTabStatus, rpcCall,
  startTestDaemon, testGovernorConfig,
} from '../src/testing';
import type { TestDaemon } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
const fixtureText = (name: string): string => readFileSync(new URL(name + '.json', FIXTURES), 'utf8');
const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-jobs-test-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function user(id: string): User {
  return {
    id, username: null, fullName: null, isPrivate: null, isVerified: null, isBusiness: null, accountType: null, category: null,
    biography: null, externalUrl: null, bioLinks: null, followerCount: null, followingCount: null, mediaCount: null, clipsCount: null,
    mutualFollowersCount: null, profilePicUrl: null, hdProfilePicUrl: null, friendship: null,
  };
}

/** Portão que o teste abre; aborta junto com o job. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return {
    open: () => open(),
    /** Promessa crua (ignora o abort). */
    p,
    wait(signal: AbortSignal): Promise<void> {
      return Promise.race([
        p,
        new Promise<void>((_, reject) => {
          if (signal.aborted) reject(new JobInterrupt('ABORTED'));
          signal.addEventListener('abort', () => reject(new JobInterrupt('ABORTED')), { once: true });
        }),
      ]);
    },
  };
}

type Hook = (i: number, ctx: StepContext) => Promise<void> | void;

/** Job de teste: N passos; cada passo grava um usuário (id 1000+i). before(i) roda antes de cada passo. */
function counterType(calls: number[], before?: Hook, type = 'contador'): JobType<{ steps: number }> {
  return {
    type,
    paramsSchema: z.object({ steps: z.number().int().min(1).max(100) }).strict(),
    async step(ctx, job) {
      const i = (job.cursor as { i: number } | null)?.i ?? 0;
      calls.push(i);
      await before?.(i, ctx);
      const next = i + 1;
      return {
        cursor: { i: next },
        progress: { done: next, total: job.params.steps, unit: 'passos' },
        items: [{ kind: 'user', user: user(String(1000 + i)) }],
        ...(next >= job.params.steps ? { done: { passos: next } } : {}),
      };
    },
  };
}

interface Setup {
  q: JobQueue;
  store: Store;
  db: Db;
  clock: FakeClock;
  breaker: Breaker;
  dir: string;
  logs: string[];
  dispatched: string[];
}

/**
 * Fila com dispatch simulado. ig_status (a checagem de conta antes e depois de cada passo) vai a opts.status (padrão: logada
 * na conta A) e não entra em dispatched; os outros métodos vão a dispatch.
 */
function setup(
  types: JobType<any>[],
  dispatch?: (method: string, params: unknown) => Promise<RpcResponse> | RpcResponse,
  dir = tempDir(),
  opts: { status?: () => RpcResponse } = {},
): Setup {
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const registry = new JobRegistry();
  for (const t of types) registry.register(t);
  const dispatched: string[] = [];
  const q = new JobQueue({
    store, registry, breaker, clock, audit, resultsDir: join(dir, 'jobs'), log: (m) => logs.push(m), settleTimeoutMs: 50,
    dispatch: async (m, p) => {
      if (m === 'ig_status') return opts.status ? opts.status() : rpcOk(fakeIgStatusResult());
      dispatched.push(m);
      return dispatch ? dispatch(m, p) : rpcOk({});
    },
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  return { q, store, db, clock, breaker, dir, logs, dispatched };
}

/** Espera (no laço de eventos real) até a condição valer. */
async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;

function started(r: ReturnType<JobQueue['start']>): JobRecord {
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}

const events = (s: Setup, id: string) => s.store.auditOfJob(id).map((a) => a.event + (a.code ? ':' + a.code : ''));

describe('fila de jobs', () => {
  it('fila: criar — job queued com id, params validados; tipo ou params inválidos são recusados', () => {
    const s = setup([counterType([])]);
    const job = started(s.q.start('contador', { steps: 2 }));
    expect(job).toMatchObject({ type: 'contador', status: 'queued', params: { steps: 2 }, cursor: null, progress: null, rev: 0 });
    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.q.list().map((j) => j.id)).toEqual([job.id]);
    expect(s.q.list({ status: 'done' })).toEqual([]);
    expect(s.q.start('inexistente', {})).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(s.q.start('contador', { steps: 0 })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(s.q.start('contador', { steps: 1, extra: true })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(s.q.list()).toHaveLength(1);
    expect(events(s, job.id)).toEqual(['job_created']);
  });

  it('fila: progredir — passo a passo até done, com cursor, progresso, itens, arquivo de resultado e auditoria', async () => {
    const calls: number[] = [];
    const s = setup([counterType(calls)]);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 3 }));
    await until(statusIs(s.q, job.id, 'done'), 'done');
    const done = s.q.get(job.id)!;
    expect(calls).toEqual([0, 1, 2]);
    expect(done).toMatchObject({
      status: 'done', cursor: { i: 3 }, progress: { done: 3, total: 3, unit: 'passos' },
      summary: { passos: 3, items: { users: 3, posts: 0, edges: 0 } }, errorCode: null, pauseReason: null,
    });
    expect(done.startedAt).not.toBeNull();
    expect(done.finishedAt).not.toBeNull();
    expect(s.q.itemCounts(job.id)).toEqual({ users: 3, posts: 0, edges: 0 });
    expect(s.q.items(job.id, { limit: 2 }).map((i) => i.ref_id)).toEqual(['1000', '1001']);
    expect(s.store.getUser('1002')).not.toBeNull();
    expect(done.resultPath).toBe(join(s.dir, 'jobs', job.id + '.jsonl'));
    const lines = readFileSync(done.resultPath!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id)).toEqual(['1000', '1001', '1002']);
    expect(statSync(done.resultPath!).mode & 0o777).toBe(0o600);
    expect(events(s, job.id)).toEqual(['job_created', 'job_started', 'job_done']);
  });

  it('fila: progredir — waitForChange volta quando o job muda (ou no prazo do relógio)', async () => {
    const g = gate();
    const s = setup([counterType([], (i, ctx) => (i === 0 ? g.wait(ctx.signal) : undefined))]);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'running'));
    const running = s.q.get(job.id)!;
    // Prazo: sem mudança, volta quando o relógio passa do prazo.
    const timed = s.q.waitForChange(job.id, running.rev, 5_000);
    await s.clock.advance(5_000);
    expect((await timed)!.rev).toBe(running.rev);
    const changed = s.q.waitForChange(job.id, running.rev, 60_000);
    g.open();
    expect((await changed)!.status).toBe('done');
    // rev antigo: volta na hora.
    expect((await s.q.waitForChange(job.id, 0, 60_000))!.status).toBe('done');
    expect(await s.q.waitForChange('00000000-0000-4000-8000-000000000000', 0, 1_000)).toBeNull();
  });

  it('fila: pausar — extensão/aba/login faltando pausa com o código e nunca retoma sozinho', async () => {
    let code: string = ErrorCode.NO_IG_TAB;
    const s = setup([counterType([], async (_i, ctx) => { await ctx.call('net_responses', {}); })], () => rpcErr(code, 'sem aba'));
    s.q.startRunner();
    const a = started(s.q.start('contador', { steps: 2 }));
    await until(statusIs(s.q, a.id, 'paused'));
    expect(s.q.get(a.id)).toMatchObject({ pauseReason: ErrorCode.NO_IG_TAB, errorCode: ErrorCode.NO_IG_TAB, cursor: null });
    await s.clock.advance(48 * 3_600_000);
    await realSleep(20);
    expect(s.q.get(a.id)!.status).toBe('paused');
    code = ErrorCode.EXTENSION_NOT_CONNECTED;
    const b = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, b.id, 'paused'));
    expect(s.q.get(b.id)!.pauseReason).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    expect(events(s, a.id)).toEqual(['job_created', 'job_started', 'job_paused:NO_IG_TAB']);
  });

  it('fila: retomar — resume volta a queued e continua do cursor salvo, sem repetir o passo feito', async () => {
    const calls: number[] = [];
    let fail = true;
    const s = setup([counterType(calls, async (i, ctx) => { if (i === 1 && fail) await ctx.call('net_responses'); })], () => rpcErr(ErrorCode.NOT_LOGGED_IN, 'login'));
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 3 }));
    await until(statusIs(s.q, job.id, 'paused'));
    expect(s.q.get(job.id)).toMatchObject({ cursor: { i: 1 }, progress: { done: 1, total: 3 }, pauseReason: ErrorCode.NOT_LOGGED_IN });
    expect(s.q.resume('00000000-0000-4000-8000-000000000000')).toMatchObject({ ok: false, code: ErrorCode.NOT_FOUND });
    fail = false;
    const r = s.q.resume(job.id);
    expect(r).toMatchObject({ ok: true, job: { status: 'queued', pauseReason: null, errorCode: null } });
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls).toEqual([0, 1, 1, 2]);
    expect(s.q.itemCounts(job.id).users).toBe(3);
    expect(s.q.resume(job.id)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(events(s, job.id)).toEqual(['job_created', 'job_started', 'job_paused:NOT_LOGGED_IN', 'job_resumed', 'job_started', 'job_done']);
  });

  it('fila: cancelar — queued na hora; running aborta o passo e fica cancelled com o que já foi gravado', async () => {
    const calls: number[] = [];
    const g = gate();
    let aborted = false;
    const s = setup([counterType(calls, async (i, ctx) => {
      if (i === 1) {
        ctx.signal.addEventListener('abort', () => (aborted = true));
        await g.wait(ctx.signal);
      }
    })]);
    s.q.startRunner();
    const a = started(s.q.start('contador', { steps: 5 }));
    const b = started(s.q.start('contador', { steps: 1 }));
    await until(() => calls.length === 2, 'passo 1 de a');
    expect(s.q.get(b.id)!.status).toBe('queued');
    expect(s.q.cancel(b.id)).toMatchObject({ ok: true, job: { status: 'cancelled' } });
    const r = s.q.cancel(a.id);
    expect(r).toMatchObject({ ok: true, job: { status: 'cancelled' } });
    expect(aborted).toBe(true);
    await realSleep(20);
    const after = s.q.get(a.id)!;
    expect(after).toMatchObject({ status: 'cancelled', cursor: { i: 1 } });
    expect(after.finishedAt).not.toBeNull();
    expect(s.q.itemCounts(a.id).users).toBe(1);
    expect(s.store.getUser('1000')).not.toBeNull();
    expect(calls).toEqual([0, 1]);
    expect(s.q.cancel(a.id)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(s.q.cancel('00000000-0000-4000-8000-000000000000')).toMatchObject({ ok: false, code: ErrorCode.NOT_FOUND });
    // O runner segue para o próximo job.
    const c = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, c.id, 'done'));
    expect(events(s, a.id)).toEqual(['job_created', 'job_started', 'job_cancelled']);
  });

  it('fila: disjuntor abre no meio do passo — paused (breaker), o resultado atrasado é descartado e nada roda com ele aberto', async () => {
    const calls: number[] = [];
    const g = gate();
    // O passo 1 ignora o signal de propósito: o runner não espera por ele para pausar.
    const s = setup([counterType(calls, async (i) => { if (i === 1) await g.p; })]);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 3 }));
    await until(() => calls.length === 2, 'passo 1');
    const other = started(s.q.start('contador', { steps: 1 }));
    s.breaker.trip({ code: 'HTTP_429', source: 'network' });
    expect(s.q.get(job.id)).toMatchObject({ status: 'paused', pauseReason: 'breaker', errorCode: 'HTTP_429', cursor: { i: 1 } });
    g.open();
    await realSleep(20);
    // O passo terminou depois da pausa: nada dele foi gravado.
    expect(s.q.get(job.id)).toMatchObject({ status: 'paused', cursor: { i: 1 } });
    expect(s.q.itemCounts(job.id).users).toBe(1);
    // Com o disjuntor aberto: o da fila também pausou; resume e start recusam com BLOCKED.
    expect(s.q.get(other.id)).toMatchObject({ status: 'paused', pauseReason: 'breaker', errorCode: 'HTTP_429' });
    expect(s.q.resume(job.id)).toMatchObject({ ok: false, code: ErrorCode.BLOCKED });
    expect(s.q.start('contador', { steps: 1 })).toMatchObject({ ok: false, code: ErrorCode.BLOCKED });
    // Fechou pelo prazo: nada volta sozinho; cada job só por resume.
    const closesAt = s.breaker.snapshot().closesAt!;
    await s.clock.advance(closesAt - s.clock.now());
    await realSleep(20);
    expect(s.q.get(job.id)!.status).toBe('paused');
    expect(s.q.get(other.id)!.status).toBe('paused');
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls.filter((c) => c === 0)).toHaveLength(1);
    expect(s.q.get(job.id)!.summary).toMatchObject({ items: { users: 3 } });
    expect(events(s, job.id)).toContain('job_paused:HTTP_429');
  });

  it('fila: disjuntor aberto pausa também os jobs na fila e esperando, numa vez só; nada começa sozinho quando fecha', async () => {
    let denied = 0;
    const s = setup([counterType([], async (_i, ctx) => { await ctx.call('navigate', {}); })], () =>
      denied++ === 0 ? rpcErr(ErrorCode.OUTSIDE_ACTIVE_HOURS, 'fora', { retryAt: Date.UTC(2026, 0, 16) }) : rpcOk({}),
    );
    const waiting = started(s.q.start('contador', { steps: 1 }));
    s.q.startRunner();
    await until(statusIs(s.q, waiting.id, 'waiting'));
    const queued = started(s.q.start('contador', { steps: 1 }));
    // Sem runner livre para o segundo: o disjuntor abre antes de ele começar.
    s.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    for (const id of [waiting.id, queued.id]) {
      expect(s.q.get(id)).toMatchObject({ status: 'paused', pauseReason: 'breaker', errorCode: 'FEEDBACK_REQUIRED', retryAt: null });
      expect(events(s, id)).toContain('job_paused:FEEDBACK_REQUIRED');
    }
    await s.clock.advance(s.breaker.snapshot().closesAt! - s.clock.now() + 3_600_000);
    await realSleep(20);
    expect(s.q.list({ status: ['queued', 'running', 'waiting', 'done'] })).toEqual([]);
  });

  it('fila: disjuntor aberto desde antes (estado salvo) pausa a fila quando o runner liga', async () => {
    const dir = tempDir();
    const s1 = setup([counterType([])], undefined, dir);
    const job = started(s1.q.start('contador', { steps: 1 }));
    await s1.q.stop();
    // O disjuntor abre com a fila parada (ninguém ouvindo): o job fica queued no banco.
    s1.breaker.trip({ code: 'HTTP_429', source: 'network' });
    expect(s1.store.getJob(job.id)!.status).toBe('queued');
    const s2 = setup([counterType([])], undefined, dir);
    s2.q.startRunner();
    await until(statusIs(s2.q, job.id, 'paused'));
    expect(s2.q.get(job.id)).toMatchObject({ pauseReason: 'breaker', errorCode: 'HTTP_429' });
  });

  it('fila: BLOCKED do governador também pausa pelo disjuntor', async () => {
    const s = setup([counterType([], async (_i, ctx) => { await ctx.call('navigate', {}); })], () => rpcErr(ErrorCode.BLOCKED, 'aberto', { retryAt: 1 }));
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'paused'));
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: 'breaker', errorCode: ErrorCode.BLOCKED });
  });

  it('fila: waiting por OUTSIDE_ACTIVE_HOURS e volta sozinho no retry_at', async () => {
    const calls: number[] = [];
    let denied = 0;
    let retryAt = 0;
    const s = setup([counterType(calls, async (_i, ctx) => { await ctx.call('navigate', { url: 'x' }); })], () => {
      if (denied++ === 0) return rpcErr(ErrorCode.OUTSIDE_ACTIVE_HOURS, 'fora do horário', { retryAt });
      return rpcOk({});
    });
    retryAt = s.clock.now() + 3_600_000;
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 2 }));
    await until(statusIs(s.q, job.id, 'waiting'));
    expect(s.q.get(job.id)).toMatchObject({ retryAt, errorCode: ErrorCode.OUTSIDE_ACTIVE_HOURS, cursor: null });
    await s.clock.advance(3_600_000 - 1);
    await realSleep(10);
    expect(s.q.get(job.id)!.status).toBe('waiting');
    await s.clock.advance(1);
    await until(statusIs(s.q, job.id, 'done'), 'done depois do retry_at');
    expect(calls).toEqual([0, 0, 1]);
    expect(s.q.get(job.id)).toMatchObject({ retryAt: null, errorCode: null });
    const ev = s.store.auditOfJob(job.id).find((a) => a.event === 'job_waiting');
    expect(ev).toMatchObject({ code: ErrorCode.OUTSIDE_ACTIVE_HOURS, retryAt });
  });

  it('fila: um job por vez, na ordem de criação', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const gates = [gate(), gate()];
    const mk = (type: string, k: number): JobType<{ steps: number }> => counterType([], async (_i, ctx) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(type);
      try {
        await gates[k]!.wait(ctx.signal);
      } finally {
        active--;
      }
    }, type);
    const s = setup([mk('primeiro', 0), mk('segundo', 1)]);
    s.q.startRunner();
    const a = started(s.q.start('primeiro', { steps: 1 }));
    const b = started(s.q.start('segundo', { steps: 1 }));
    await until(() => order.length === 1);
    await realSleep(20);
    expect(s.q.get(b.id)!.status).toBe('queued');
    expect(s.q.runningId).toBe(a.id);
    gates[0]!.open();
    gates[1]!.open();
    await until(statusIs(s.q, b.id, 'done'));
    expect(order).toEqual(['primeiro', 'segundo']);
    expect(maxActive).toBe(1);
  });

  it('fila: erro inesperado no passo vira failed INTERNAL, sem a mensagem no banco nem no log', async () => {
    const s = setup([counterType([], () => { throw new Error('conteúdo secreto da bio'); })]);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'failed'));
    expect(s.q.get(job.id)).toMatchObject({ errorCode: ErrorCode.INTERNAL, summary: null });
    expect(s.logs.join('\n')).not.toContain('secreto');
    expect(JSON.stringify(s.db.sql.prepare('SELECT * FROM jobs').all())).not.toContain('secreto');
  });

  it('fila: um job só chama os métodos de leitura e navegação (breaker_reset é recusado sem chegar ao registro)', async () => {
    const s = setup([counterType([], async (_i, ctx) => { await ctx.call('breaker_reset', { confirm: 'x' }); })]);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'failed'));
    expect(s.q.get(job.id)!.errorCode).toBe(ErrorCode.FORBIDDEN);
    expect(s.dispatched).toEqual([]);
  });

  it('fila: reinício — running vira paused (restart) ao abrir de novo e retoma do cursor sem repetir o passo feito', async () => {
    const dir = tempDir();
    const calls1: number[] = [];
    const g = gate();
    const s1 = setup([counterType(calls1, (i, ctx) => (i === 1 ? g.wait(ctx.signal) : undefined))], undefined, dir);
    s1.q.startRunner();
    const job = started(s1.q.start('contador', { steps: 3 }));
    await until(() => calls1.length === 2);
    // "Queda": outro processo abre o mesmo banco com o job ainda running.
    const calls2: number[] = [];
    const s2 = setup([counterType(calls2)], undefined, dir);
    // Só abrir o banco não mexe no job (pode ser um segundo daemon que nem vai subir): o recover é no startRunner.
    expect(s2.q.get(job.id)!.status).toBe('running');
    s2.q.startRunner();
    expect(s2.q.get(job.id)).toMatchObject({ status: 'paused', pauseReason: 'restart', cursor: { i: 1 } });
    await s1.q.stop();
    expect(s2.q.resume(job.id).ok).toBe(true);
    await until(statusIs(s2.q, job.id, 'done'));
    expect(calls1).toEqual([0, 1]);
    expect(calls2).toEqual([1, 2]);
    expect(s2.q.itemCounts(job.id).users).toBe(3);
  });

  it('fila: segundo daemon na mesma pasta de dados com a porta ocupada não muda o job do primeiro', async () => {
    const dataDir = tempDir();
    const configDir = tempDir();
    const g = gate();
    const type = counterType([], (i, ctx) => (i === 0 ? g.wait(ctx.signal) : undefined));
    const d1 = await startTestDaemon({ dataDir, configDir, jobTypes: [type] });
    cleanups.push(() => d1.close());
    await connectFakeExtension(d1.port, { token: d1.token, handlers: { ig_status: () => fakeTabStatus() } });
    const job = started(d1.daemon.jobs.start('contador', { steps: 1 }));
    await until(statusIs(d1.daemon.jobs, job.id, 'running'));
    const d2 = createDaemon({ port: d1.port, configDir, dataDir, extensionId: TEST_EXTENSION_ID, governorConfig: testGovernorConfig(), jobTypes: [type] });
    await expect(d2.listen()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await d2.close();
    expect(d1.daemon.jobs.get(job.id)).toMatchObject({ status: 'running', pauseReason: null });
    g.open();
    await until(statusIs(d1.daemon.jobs, job.id, 'done'));
  });

  it('fila: cancelar solta o navigate que espera a pausa humana no governador, sem chegar à extensão', async () => {
    const clock = new FakeClock();
    const pause = { medianMs: 15_000, sigma: 0, minMs: 15_000, maxMs: 15_000 };
    const governorConfig = resolveGovernorConfig({ classes: { page_view: { pause } } }, testGovernorConfig());
    let settled = '';
    const navType: JobType<{ steps: number }> = {
      type: 'navega',
      paramsSchema: { safeParse: (v: unknown) => ({ success: true as const, data: v as { steps: number } }) } as never,
      async step(ctx) {
        try {
          await ctx.call('navigate', { url: 'https://www.instagram.com/explore/' });
          settled = 'ok';
        } catch (err) {
          settled = err instanceof JobInterrupt ? err.code : 'erro';
          throw err;
        }
        return { cursor: null, progress: { done: 1, total: 1, unit: 'x' }, done: {} };
      },
    };
    const td = await startTestDaemon({ clock, governorConfig, jobTypes: [navType] });
    cleanups.push(() => td.close());
    const ext = await connectFakeExtension(td.port, { token: td.token, handlers: { ig_status: () => fakeTabStatus(), navigate: () => ({ method: 'click', ms: 1, totalMs: 1, pageId: PAGE }) } });
    // Primeira navegação (pelo /rpc) marca a última ação: a próxima espera 15 s de pausa humana.
    expect((await rpcCall(td.port, td.token, 'navigate', { url: 'https://www.instagram.com/' })).json.ok).toBe(true);
    const job = started(td.daemon.jobs.start('navega', { steps: 1 }));
    // start() acorda o runner (a espera ociosa sai); a única espera agora é a pausa humana do governador.
    await clock.untilSleeping(1);
    expect(settled).toBe('');
    expect(td.daemon.jobs.cancel(job.id).ok).toBe(true);
    await until(() => settled !== '', 'o passo soltar');
    expect(settled).toBe(ErrorCode.TIMEOUT);
    expect(ext.requests.filter((r) => r.method === 'navigate')).toHaveLength(1);
    expect(td.daemon.governor.limits().classes.page_view.hour.used).toBe(1);
    expect(td.daemon.jobs.get(job.id)!.status).toBe('cancelled');
    const denied = td.daemon.store.auditOfJob(job.id).find((a) => a.event === 'action_denied');
    expect(denied).toMatchObject({ class: 'page_view', code: ErrorCode.TIMEOUT, job: job.id });
  });

  it('fila: um job rola pela aba (scroll): list_scroll licenciado com o id do job e o tipo de lista na auditoria', async () => {
    const scrollType: JobType<{ steps: number }> = {
      type: 'rola',
      paramsSchema: { safeParse: (v: unknown) => ({ success: true as const, data: v as { steps: number } }) } as never,
      async step(ctx) {
        const r = (await ctx.call('scroll', { target: 'profile_grid', steps: 2 })) as { moved: number };
        return { cursor: null, progress: { done: 1, total: 1, unit: 'rolagens' }, done: { moved: r.moved } };
      },
    };
    const td = await startTestDaemon({ jobTypes: [scrollType] });
    cleanups.push(() => td.close());
    const ext = await connectFakeExtension(td.port, {
      token: td.token,
      handlers: { ig_status: () => fakeTabStatus(), scroll: () => ({ pageId: PAGE, moved: 1_700, atBottom: false, visible: true, steps: 2, ms: 2_000 }) },
    });
    const job = started(td.daemon.jobs.start('rola', { steps: 1 }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'));
    expect(td.daemon.jobs.get(job.id)!.summary).toMatchObject({ moved: 1_700 });
    expect(ext.requests.filter((r) => r.method === 'scroll').map((r) => r.params)).toEqual([{ target: 'profile_grid', steps: 2 }]);
    const audit = td.daemon.store.auditOfJob(job.id).filter((a) => a.class !== undefined);
    expect(audit).toEqual([
      expect.objectContaining({ event: 'action_granted', class: 'list_scroll', target: 'profile_grid', job: job.id }),
      expect.objectContaining({ event: 'action_completed', class: 'list_scroll', target: 'profile_grid', result: 'ok', job: job.id }),
    ]);
  });

  it('fila: retryAt no passado espera pelo menos 1 s (sem laço apertado)', async () => {
    const calls: number[] = [];
    let n = 0;
    const s = setup([counterType(calls, async (_i, ctx) => { await ctx.call('navigate', {}); })], () =>
      n++ === 0 ? rpcErr(ErrorCode.PACING, 'pausa', { retryAt: 5 }) : rpcOk({}),
    );
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'waiting'));
    expect(s.q.get(job.id)!.retryAt).toBe(s.clock.now() + MIN_WAIT_MS);
    await realSleep(30);
    expect(calls).toEqual([0]);
    await s.clock.advance(MIN_WAIT_MS);
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls).toEqual([0, 0]);
  });

  it('fila: o passo só lê o banco (o contexto não tem gravação)', async () => {
    let seen: Record<string, unknown> | null = null;
    const s = setup([counterType([], (_i, ctx) => { seen = ctx as unknown as Record<string, unknown>; })]);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'done'));
    expect(seen).not.toBeNull();
    expect(seen!).not.toHaveProperty('store');
    const read = seen!.read as Record<string, unknown>;
    expect(Object.keys(read).sort()).toEqual(['edges', 'getMedia', 'getPost', 'getUser', 'jobPosts', 'postByPk', 'postsByIds', 'postsByShortcodes', 'postsOfOwner', 'profileLookups', 'usersByUsername']);
    expect(read).not.toHaveProperty('upsertUser');
    expect(Object.isFrozen(read)).toBe(true);
    expect((read.getUser as (id: string) => unknown)('1000')).toMatchObject({ id: '1000' });
  });

  it('fila: result_path só é gravado quando o arquivo de resultado foi escrito', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'jobs'), 'um arquivo onde devia ser a pasta');
    const s = setup([counterType([])], undefined, dir);
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 2 }));
    await until(statusIs(s.q, job.id, 'done'));
    expect(s.q.get(job.id)).toMatchObject({ resultPath: null, summary: { items: { users: 2 } } });
    expect(s.logs.some((l) => l.includes('falha ao gravar o arquivo de resultado'))).toBe(true);
  });

  it('fila: itens repetidos contam uma vez em counts, sampleOf e na amostra', async () => {
    const repeat: JobType<{ steps: number }> = {
      type: 'repete',
      paramsSchema: { safeParse: (v: unknown) => ({ success: true as const, data: v as { steps: number } }) } as never,
      async step(_ctx, job) {
        const i = (job.cursor as { i: number } | null)?.i ?? 0;
        return {
          cursor: { i: i + 1 }, progress: { done: i + 1, total: 2, unit: 'x' },
          items: [{ kind: 'user', user: user('7000') }, { kind: 'user', user: user('700' + (i + 1)) }],
          ...(i === 1 ? { done: {} } : {}),
        };
      },
    };
    const s = setup([repeat]);
    s.q.startRunner();
    const job = started(s.q.start('repete', { steps: 2 }));
    await until(statusIs(s.q, job.id, 'done'));
    expect(s.q.itemCounts(job.id)).toEqual({ users: 3, posts: 0, edges: 0 });
    expect(s.store.jobItemTotal(job.id)).toBe(3);
    expect(s.q.items(job.id, { limit: 10 }).map((i) => i.ref_id)).toEqual(['7000', '7001', '7002']);
    expect(s.q.get(job.id)!.summary).toEqual({ items: { users: 3, posts: 0, edges: 0 } });
  });

  it('fila: reinício do daemon — close pausa o job (restart) e o daemon novo retoma do cursor', async () => {
    const dataDir = tempDir();
    const configDir = tempDir();
    const calls: number[] = [];
    let block = true;
    const g = gate();
    const type = counterType(calls, (i, ctx) => (i === 1 && block ? g.wait(ctx.signal) : undefined));
    const d1 = await startTestDaemon({ dataDir, configDir, jobTypes: [type] });
    await connectFakeExtension(d1.port, { token: d1.token, handlers: { ig_status: () => fakeTabStatus() } });
    const job = started(d1.daemon.jobs.start('contador', { steps: 3 }));
    await until(() => calls.length === 2);
    await d1.close();
    block = false;
    const d2 = await startTestDaemon({ dataDir, configDir, jobTypes: [type] });
    cleanups.push(() => d2.close());
    await connectFakeExtension(d2.port, { token: d2.token, handlers: { ig_status: () => fakeTabStatus() } });
    expect(d2.daemon.jobs.get(job.id)).toMatchObject({ status: 'paused', pauseReason: 'restart', cursor: { i: 1 } });
    expect(d2.daemon.jobs.resume(job.id).ok).toBe(true);
    await until(statusIs(d2.daemon.jobs, job.id, 'done'));
    expect(calls).toEqual([0, 1, 1, 2]);
  });
});

// profile_probe ponta a ponta -------------------------------------------------------------------------------------------

const PAGE = 'abcdef0123456789abcdef0123456789';
const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
const BODIES: Record<string, string> = {
  PolarisProfilePageContentQuery: fixtureText('profile-page'),
  PolarisProfilePostsQuery: fixtureText('user-timeline'),
  PolarisProfileReelsTabContentQuery: fixtureText('user-clips'),
};

function entry(friendlyName: string, seq: number) {
  return {
    seq, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/graphql/query', status: 200, friendlyName,
    startedAt: Date.now() - 10, endedAt: Date.now(), body: BODIES[friendlyName]!,
  };
}

describe('fila: profile_probe', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('profileBaseUrl: só URL de perfil do instagram.com', () => {
    expect(profileBaseUrl('https://www.instagram.com/conta_exemplo/')).toBe('https://www.instagram.com/conta_exemplo/');
    expect(profileBaseUrl('https://www.instagram.com/conta_exemplo/reels/')).toBe('https://www.instagram.com/conta_exemplo/');
    expect(profileBaseUrl('https://www.instagram.com/conta_exemplo')).toBe('https://www.instagram.com/conta_exemplo/');
    for (const bad of [
      'https://www.instagram.com/p/EXEMPLO01/', 'https://www.instagram.com/', 'https://www.instagram.com/explore/',
      'https://evil.example/conta_exemplo/', 'https://www.instagram.com/accounts/logout/', 'https://www.instagram.com/conta_exemplo/p/X/',
    ]) expect(profileBaseUrl(bad)).toBeNull();
  });

  it('fila: profile_probe ponta a ponta com extensão simulada — perfil, grade e reels gravados, resumo só com contagens', async () => {
    td = await startTestDaemon();
    let seq = 5;
    const ext = await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        net_responses: () => ({ pageId: PAGE, entries: [], nextSeq: seq, truncated: false, missed: 0, stats: STATS }),
        navigate: () => ({ method: 'click', ms: 300, totalMs: 900, pageId: PAGE }),
        net_wait: (p) => {
          const name = (p as { filter: { friendlyName: string } }).filter.friendlyName;
          return { pageId: PAGE, entry: entry(name, ++seq) };
        },
      },
    });
    expect(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/p/EXEMPLO01/' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/', reelsTab: true }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'), 'profile_probe done');
    const done = td.daemon.jobs.get(job.id)!;
    expect(done.summary).toEqual({
      pages: 2, media: 6, warnings: 0, profile: true, timeline: true, reels: true, items: { users: 1, posts: 5, edges: 0 },
    });
    expect(done.progress).toEqual({ done: 2, total: 2, unit: 'páginas' });
    const navs = ext.requests.filter((r) => r.method === 'navigate').map((r) => (r.params as { url: string }).url);
    expect(navs).toEqual(['https://www.instagram.com/conta_exemplo/', 'https://www.instagram.com/conta_exemplo/reels/']);
    // net_wait sempre com o cursor "depois de" (nada de resposta velha do buffer).
    for (const r of ext.requests.filter((x) => x.method === 'net_wait')) expect(r.params).toMatchObject({ afterSeq: expect.any(Number), pageId: PAGE });
    expect(ext.requests.map((r) => r.method)).not.toContain('click');
    // Cada navegação pediu licença ao governador.
    expect(td.daemon.governor.limits().classes.page_view.hour.used).toBe(2);
    const store = td.daemon.store;
    expect(store.getUser('1000000001')).toMatchObject({ username: 'conta_exemplo', follower_count: 12345 });
    // O dono e o coautor de um reel da grade (colaboração, gravado desde a sessão 2.3).
    expect(store.counts()).toMatchObject({ users: 2, posts: 5 });
    // As ações do job saem na auditoria com o job (tabela e JSONL).
    const audit = store.auditOfJob(job.id).map((a) => a.event + (a.class ? ':' + a.class : ''));
    expect(audit).toEqual([
      'job_created', 'job_started', 'action_granted:page_view', 'action_completed:page_view', 'action_granted:page_view',
      'action_completed:page_view', 'job_done',
    ]);
    const granted = td.daemon.db.sql.prepare("SELECT target, job_id FROM audit WHERE event = 'action_granted'").all();
    expect(granted).toEqual([{ target: 'profile', job_id: job.id }, { target: 'profile', job_id: job.id }]);
    const jsonl = readdirSync(join(td.dataDir, 'audit')).flatMap((f) => readFileSync(join(td!.dataDir, 'audit', f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
    expect(jsonl.filter((l) => l.event.startsWith('action_')).every((l) => l.job === job.id)).toBe(true);
    expect(jsonl.filter((l) => l.event.startsWith('action_'))).toHaveLength(4);
    // Logs e auditoria sem handle, shortcode ou URL.
    const logs = td.logs.join('\n');
    const auditRows = JSON.stringify(td.daemon.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of ['conta_exemplo', 'EXEMPLO', 'instagram.com', 'Bio inventada']) {
      expect(logs).not.toContain(secret);
      expect(auditRows).not.toContain(secret);
      expect(JSON.stringify(done.summary)).not.toContain(secret);
    }
  });

  it('fila: profile_probe conta posts e mídias distintos quando a aba Reels repete posts da grade', async () => {
    td = await startTestDaemon();
    let seq = 5;
    // Reel 1 inventado = o post 2 da grade (mesmo id e shortcode).
    const clipsRepeating = BODIES.PolarisProfileReelsTabContentQuery!.replaceAll('3000000000000000101', '3000000000000000002').replaceAll('EXEMPLORL1', 'EXEMPLO02');
    await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        net_responses: () => ({ pageId: PAGE, entries: [], nextSeq: seq, truncated: false, missed: 0, stats: STATS }),
        navigate: () => ({ method: 'click', ms: 300, totalMs: 900, pageId: PAGE }),
        net_wait: (p) => {
          const name = (p as { filter: { friendlyName: string } }).filter.friendlyName;
          const e = entry(name, ++seq);
          return { pageId: PAGE, entry: name === 'PolarisProfileReelsTabContentQuery' ? { ...e, body: clipsRepeating } : e };
        },
      },
    });
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/', reelsTab: true }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'), 'done');
    const summary = td.daemon.jobs.get(job.id)!.summary!;
    expect(summary).toMatchObject({ items: { users: 1, posts: 4, edges: 0 }, media: 5, pages: 2 });
    expect(td.daemon.store.counts()).toMatchObject({ posts: 4, media: 5 });
    expect(td.daemon.store.jobItemTotal(job.id)).toBe(5);
  });

  it('fila: profile_probe grava posts de colaboração (outro dono) junto com os do perfil; timeline e reels true', async () => {
    td = await startTestDaemon();
    let seq = 5;
    const COAUTOR = { id: '1000000077', pk: '1000000077', username: 'coautor_inventado', full_name: 'Coautor Inventado' };
    const tl = JSON.parse(BODIES.PolarisProfilePostsQuery!);
    const tlNode = tl.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges[1].node;
    tlNode.user = { ...tlNode.user, ...COAUTOR };
    tlNode.owner_id = COAUTOR.id;
    const clips = JSON.parse(BODIES.PolarisProfileReelsTabContentQuery!);
    const clipMedia = clips.data.fetch__XDTUserDict.clips_connection.edges[0].node.media;
    clipMedia.user = { ...clipMedia.user, ...COAUTOR };
    const bodies: Record<string, string> = {
      PolarisProfilePageContentQuery: BODIES.PolarisProfilePageContentQuery!,
      PolarisProfilePostsQuery: JSON.stringify(tl),
      PolarisProfileReelsTabContentQuery: JSON.stringify(clips),
    };
    await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        net_responses: () => ({ pageId: PAGE, entries: [], nextSeq: seq, truncated: false, missed: 0, stats: STATS }),
        navigate: () => ({ method: 'click', ms: 300, totalMs: 900, pageId: PAGE }),
        net_wait: (p) => {
          const name = (p as { filter: { friendlyName: string } }).filter.friendlyName;
          return { pageId: PAGE, entry: { ...entry(name, ++seq), body: bodies[name]! } };
        },
      },
    });
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/', reelsTab: true }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'), 'done');
    expect(td.daemon.jobs.get(job.id)!.summary).toMatchObject({ timeline: true, reels: true, items: { users: 1, posts: 5 } });
    const store = td.daemon.store;
    expect(store.getPost('3000000000000000002_1000000001')!.owner_id).toBe('1000000077');
    expect(store.getPost('3000000000000000101_1000000001')!.owner_id).toBe('1000000077');
    expect(store.getUser('1000000077')).toMatchObject({ username: 'coautor_inventado' });
    expect(store.getPost('3000000000000000001_1000000001')!.owner_id).toBe('1000000001');
  });

  it('fila: profile_probe descarta a página sem nenhum post do perfil (resposta de outro perfil)', async () => {
    td = await startTestDaemon();
    let seq = 5;
    const tl = JSON.parse(BODIES.PolarisProfilePostsQuery!);
    for (const edge of tl.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges) {
      edge.node.user = { ...edge.node.user, id: '1000000088', pk: '1000000088', username: 'outro_perfil_inventado' };
    }
    await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        net_responses: () => ({ pageId: PAGE, entries: [], nextSeq: seq, truncated: false, missed: 0, stats: STATS }),
        navigate: () => ({ method: 'click', ms: 300, totalMs: 900, pageId: PAGE }),
        net_wait: (p) => {
          const name = (p as { filter: { friendlyName: string } }).filter.friendlyName;
          const e = entry(name, ++seq);
          return { pageId: PAGE, entry: name === 'PolarisProfilePostsQuery' ? { ...e, body: JSON.stringify(tl) } : e };
        },
      },
    });
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/' }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'), 'done');
    expect(td.daemon.jobs.get(job.id)!.summary).toMatchObject({ profile: true, timeline: false, items: { users: 1, posts: 0 } });
    expect(td.daemon.store.getUser('1000000088')).toBeNull();
  });

  it('fila: profile_probe com a consulta em cache do Relay acha a resposta no buffer da página', async () => {
    td = await startTestDaemon();
    const buffer = [entry('PolarisProfilePageContentQuery', 3), entry('PolarisProfilePostsQuery', 4)];
    await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        net_responses: (p) => {
          const after = (p as { afterSeq?: number }).afterSeq ?? 0;
          return { pageId: PAGE, entries: buffer.filter((e) => e.seq > after), nextSeq: 4, truncated: false, missed: 0, stats: STATS };
        },
        navigate: () => ({ method: 'already', ms: 0, totalMs: 10, pageId: PAGE }),
        net_wait: () => { throw new FakeExtensionError('TIMEOUT', 'nada novo'); },
      },
    });
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/' }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'), 'done pelo buffer');
    expect(td.daemon.jobs.get(job.id)!.summary).toMatchObject({ profile: true, timeline: true, items: { users: 1, posts: 3 } });
  });

  it('fila: profile_probe sem aba do Instagram pausa com NO_IG_TAB; sem extensão, com EXTENSION_NOT_CONNECTED', async () => {
    td = await startTestDaemon();
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/' }));
    await until(statusIs(td.daemon.jobs, job.id, 'paused'));
    expect(td.daemon.jobs.get(job.id)!.pauseReason).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    await connectFakeExtension(td.port, {
      token: td.token,
      handlers: { ig_status: () => fakeTabStatus(), net_responses: () => { throw new FakeExtensionError('NO_IG_TAB', 'sem aba'); } },
    });
    expect(td.daemon.jobs.resume(job.id).ok).toBe(true);
    await until(() => td!.daemon.jobs.get(job.id)!.pauseReason === ErrorCode.NO_IG_TAB);
    expect(td.daemon.jobs.get(job.id)).toMatchObject({ status: 'paused', errorCode: ErrorCode.NO_IG_TAB });
    expect(td.daemon.governor.limits().classes.page_view.hour.used).toBe(0);
  });

  it('fila: profile_probe pausa quando um sinal de bloqueio chega na resposta (disjuntor) e não navega de novo', async () => {
    td = await startTestDaemon();
    let seq = 5;
    const ext = await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        net_responses: () => ({ pageId: PAGE, entries: [], nextSeq: seq, truncated: false, missed: 0, stats: STATS }),
        navigate: () => ({ method: 'click', ms: 300, totalMs: 900, pageId: PAGE }),
        net_wait: () => ({ pageId: PAGE, entry: { ...entry('PolarisProfilePageContentQuery', ++seq), status: 429, body: '{"message":"Please wait a few minutes before you try again.","status":"fail"}' } }),
      },
    });
    const job = started(td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/', reelsTab: true }));
    await until(statusIs(td.daemon.jobs, job.id, 'paused'), 'pausa pelo disjuntor');
    expect(td.daemon.jobs.get(job.id)).toMatchObject({ pauseReason: 'breaker', cursor: null });
    expect(td.daemon.breaker.snapshot().open).toBe(true);
    expect(td.daemon.jobs.resume(job.id)).toMatchObject({ ok: false, code: ErrorCode.BLOCKED });
    await realSleep(30);
    expect(ext.requests.filter((r) => r.method === 'navigate')).toHaveLength(1);
  });
});

// Conta ativa (sessão 1.6) ---------------------------------------------------------------------------------------------

describe('fila: conta ativa', () => {
  /** Nada da conta (id ou handle) no log do daemon, na tabela audit, no JSONL da auditoria nem nos resumos. */
  function expectNoAccountLeak(st: Setup): void {
    const jsonl = readdirSync(join(st.dir, 'audit')).map((f) => readFileSync(join(st.dir, 'audit', f), 'utf8')).join('\n');
    const auditRows = JSON.stringify(st.db.sql.prepare('SELECT * FROM audit').all());
    const summaries = JSON.stringify(st.db.sql.prepare('SELECT summary FROM jobs').all());
    for (const secret of [TEST_ACCOUNT.id, TEST_ACCOUNT.handle!, TEST_ACCOUNT_B.id, TEST_ACCOUNT_B.handle!]) {
      expect(st.logs.join('\n')).not.toContain(secret);
      expect(auditRows).not.toContain(secret);
      expect(jsonl).not.toContain(secret);
      expect(summaries).not.toContain(secret);
    }
  }

  it('conta: job pausa com ACCOUNT_CHANGED quando a conta muda entre passos', async () => {
    let account = TEST_ACCOUNT;
    const calls: number[] = [];
    const s = setup([counterType(calls)], undefined, undefined, { status: () => rpcOk(fakeIgStatusResult(account)) });
    // O usuário troca de conta no Chrome logo depois de o passo 0 ser gravado.
    s.q.onChange((j) => {
      if ((j.cursor as { i?: number } | null)?.i === 1) account = TEST_ACCOUNT_B;
    });
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 3 }));
    await until(statusIs(s.q, job.id, 'paused'), 'pausa pela troca de conta');
    expect(s.q.get(job.id)).toMatchObject({
      pauseReason: ErrorCode.ACCOUNT_CHANGED, errorCode: ErrorCode.ACCOUNT_CHANGED, accountId: TEST_ACCOUNT.id, cursor: { i: 1 },
    });
    expect(calls).toEqual([0]);
    expect(s.q.itemCounts(job.id).users).toBe(1);
    // As duas contas ficam no banco local (a de agora também foi vista).
    expect(s.store.getAccount(TEST_ACCOUNT.id)).toMatchObject({ username: TEST_ACCOUNT.handle });
    expect(s.store.getAccount(TEST_ACCOUNT_B.id)).toMatchObject({ username: TEST_ACCOUNT_B.handle });
    expect(events(s, job.id)).toEqual(['job_created', 'job_started', 'job_paused:ACCOUNT_CHANGED']);
    // A pausa na auditoria leva só o código.
    const paused = s.store.auditOfJob(job.id).find((r) => r.event === 'job_paused')!;
    expect(Object.keys(paused).sort()).toEqual(['code', 'event', 'job', 'ts']);
    expectNoAccountLeak(s);
  });

  it('conta: troca de conta durante o passo descarta o passo e pausa', async () => {
    let account = TEST_ACCOUNT;
    const calls: number[] = [];
    const s = setup([counterType(calls, (i) => {
      if (i === 1) account = TEST_ACCOUNT_B;
    })], undefined, undefined, { status: () => rpcOk(fakeIgStatusResult(account)) });
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 3 }));
    await until(statusIs(s.q, job.id, 'paused'));
    expect(calls).toEqual([0, 1]);
    // O passo 1 terminou já com a outra conta: nada dele foi gravado (cursor, progresso, itens, arquivo).
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.ACCOUNT_CHANGED, cursor: { i: 1 }, progress: { done: 1 } });
    expect(s.store.getUser('1001')).toBeNull();
    expect(s.q.itemCounts(job.id).users).toBe(1);
    expect(readFileSync(s.q.get(job.id)!.resultPath!, 'utf8').trim().split('\n')).toHaveLength(1);
    expectNoAccountLeak(s);
  });

  it('conta: job grava a conta e os dados registram read_by', async () => {
    let account = TEST_ACCOUNT;
    const post = parseUserTimeline(JSON.parse(fixtureText('user-timeline'))).value!.items[0]!;
    const reads: JobType<{ steps: number }> = {
      type: 'le',
      paramsSchema: { safeParse: (v: unknown) => ({ success: true as const, data: v as { steps: number } }) } as never,
      async step() {
        return {
          cursor: { i: 1 }, progress: { done: 1, total: 1, unit: 'x' }, done: {},
          items: [{ kind: 'user', user: user('1000') }, { kind: 'post', post }, { kind: 'edge', edge: { kind: 'liked', srcId: '1000', dstId: post.id! } }],
        };
      },
    };
    const s = setup([reads], undefined, undefined, { status: () => rpcOk(fakeIgStatusResult(account)) });
    s.q.startRunner();
    const a = started(s.q.start('le', {}));
    expect(a.accountId).toBeNull();
    await until(statusIs(s.q, a.id, 'done'));
    expect(s.store.getJob(a.id)!.accountId).toBe(TEST_ACCOUNT.id);
    expect(s.store.getAccount(TEST_ACCOUNT.id)).toMatchObject({ id: TEST_ACCOUNT.id, username: TEST_ACCOUNT.handle });
    expect(s.store.getUser('1000')!.read_by).toBe(TEST_ACCOUNT.id);
    expect(s.store.getUser(post.owner!.id!)!.read_by).toBe(TEST_ACCOUNT.id);
    expect(s.store.getPost(post.id!)!.read_by).toBe(TEST_ACCOUNT.id);
    expect(s.store.edges('liked', post.id!)[0]!.read_by).toBe(TEST_ACCOUNT.id);
    // A conta do job sai na resposta (id e handle), com o status.
    expect(jobView(s.q.get(a.id)!, ['status'], s.store).account).toEqual({ id: TEST_ACCOUNT.id, handle: TEST_ACCOUNT.handle });
    expect(jobView(s.q.get(a.id)!, ['progress'], s.store)).not.toHaveProperty('account');
    // Outro job, com a outra conta: read_by passa a ser a conta que leu por último; o job anterior continua com a dele.
    account = TEST_ACCOUNT_B;
    const b = started(s.q.start('le', {}));
    await until(statusIs(s.q, b.id, 'done'));
    expect(s.store.getJob(b.id)!.accountId).toBe(TEST_ACCOUNT_B.id);
    expect(s.store.getJob(a.id)!.accountId).toBe(TEST_ACCOUNT.id);
    expect(s.store.getUser('1000')!.read_by).toBe(TEST_ACCOUNT_B.id);
    expect(s.store.getPost(post.id!)!.read_by).toBe(TEST_ACCOUNT_B.id);
    expect(s.store.edges('liked', post.id!)[0]!.read_by).toBe(TEST_ACCOUNT_B.id);
    expectNoAccountLeak(s);
  });

  it('conta: resume com a outra conta ainda ativa pausa de novo', async () => {
    let account = TEST_ACCOUNT;
    const calls: number[] = [];
    const s = setup([counterType(calls)], undefined, undefined, { status: () => rpcOk(fakeIgStatusResult(account)) });
    let switched = false;
    s.q.onChange((j) => {
      if (!switched && (j.cursor as { i?: number } | null)?.i === 1) {
        switched = true;
        account = TEST_ACCOUNT_B;
      }
    });
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 2 }));
    await until(statusIs(s.q, job.id, 'paused'));
    // Retomar confere a conta de novo: ainda a outra = pausa de novo, sem rodar o passo.
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(() => s.q.get(job.id)!.status === 'paused' && events(s, job.id).length === 6, 'segunda pausa');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.ACCOUNT_CHANGED, cursor: { i: 1 } });
    expect(calls).toEqual([0]);
    // De volta à conta do job: retoma e termina.
    account = TEST_ACCOUNT;
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls).toEqual([0, 1]);
    expect(s.store.getJob(job.id)!.accountId).toBe(TEST_ACCOUNT.id);
    expect(events(s, job.id)).toEqual([
      'job_created', 'job_started', 'job_paused:ACCOUNT_CHANGED', 'job_resumed', 'job_started', 'job_paused:ACCOUNT_CHANGED', 'job_resumed',
      'job_started', 'job_done',
    ]);
  });

  it('conta: conta ilegível pausa com ACCOUNT_UNKNOWN', async () => {
    let status = fakeIgStatusResult(null);
    const calls: number[] = [];
    const s = setup([counterType(calls)], undefined, undefined, { status: () => rpcOk(status) });
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'paused'));
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.ACCOUNT_UNKNOWN, errorCode: ErrorCode.ACCOUNT_UNKNOWN, accountId: null, cursor: null });
    expect(calls).toEqual([]);
    // Deslogada: NOT_LOGGED_IN; erro do ig_status (sem aba): como o erro de um passo.
    status = { ...fakeIgStatusResult(null), loggedIn: false, accountReason: 'not_logged_in' };
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(() => s.q.get(job.id)!.pauseReason === ErrorCode.NOT_LOGGED_IN);
    const other = setup([counterType([])], undefined, undefined, { status: () => rpcErr(ErrorCode.NO_IG_TAB, 'sem aba') });
    other.q.startRunner();
    const j2 = started(other.q.start('contador', { steps: 1 }));
    await until(statusIs(other.q, j2.id, 'paused'));
    expect(other.q.get(j2.id)!.pauseReason).toBe(ErrorCode.NO_IG_TAB);
    // Conta legível de novo: segue.
    status = fakeIgStatusResult(TEST_ACCOUNT);
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(statusIs(s.q, job.id, 'done'));
    expect(s.store.getJob(job.id)!.accountId).toBe(TEST_ACCOUNT.id);
  });

  it('conta: falha do ig_status na checagem (TIMEOUT, fora do formato) pausa o job, retomável, em vez de falhar', async () => {
    let status: () => RpcResponse = () => rpcErr(ErrorCode.TIMEOUT, 'a extensão não respondeu');
    const calls: number[] = [];
    const s = setup([counterType(calls)], undefined, undefined, { status: () => status() });
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'paused'));
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.TIMEOUT, errorCode: ErrorCode.TIMEOUT, cursor: null });
    expect(calls).toEqual([]);
    status = () => rpcOk({ nada: true });
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(() => s.q.get(job.id)!.pauseReason === ErrorCode.INVALID_RESPONSE);
    expect(s.q.get(job.id)!.status).toBe('paused');
    status = () => rpcOk(fakeIgStatusResult(TEST_ACCOUNT));
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(statusIs(s.q, job.id, 'done'));
  });

  it('conta: extensão sem o campo account segue sem conta', async () => {
    const calls: number[] = [];
    const s = setup([counterType(calls)], undefined, undefined, { status: () => rpcOk(fakeIgStatusResult('absent')) });
    s.q.startRunner();
    const job = started(s.q.start('contador', { steps: 2 }));
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls).toEqual([0, 1]);
    expect(s.store.getJob(job.id)!.accountId).toBeNull();
    expect(s.store.getUser('1000')!.read_by).toBeNull();
    expect(jobView(s.q.get(job.id)!, ['status'], s.store).account).toBeNull();
    expect(s.db.sql.prepare('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 0 });
  });
});

// media_probe (sessão 1.6) ------------------------------------------------------------------------------------------------

describe('fila: media_probe', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('mediaTarget: post e reel do instagram.com; reel normalizado para /reels/<sc>/', () => {
    expect(mediaTarget('https://www.instagram.com/p/EXEMPLO05/')).toEqual({ kind: 'post', shortcode: 'EXEMPLO05', url: 'https://www.instagram.com/p/EXEMPLO05/' });
    expect(mediaTarget('https://www.instagram.com/conta_exemplo/p/EXEMPLO05/?img_index=1')).toMatchObject({ kind: 'post', url: 'https://www.instagram.com/p/EXEMPLO05/' });
    expect(mediaTarget('https://www.instagram.com/reel/EXEMPLOCF1/')).toEqual({ kind: 'reel', shortcode: 'EXEMPLOCF1', url: 'https://www.instagram.com/reels/EXEMPLOCF1/' });
    expect(mediaTarget('https://www.instagram.com/reels/EXEMPLOCF1')).toMatchObject({ url: 'https://www.instagram.com/reels/EXEMPLOCF1/' });
    for (const bad of [
      'https://www.instagram.com/conta_exemplo/', 'https://www.instagram.com/reels/', 'https://www.instagram.com/p/', 'https://evil.example/p/EXEMPLO05/',
      'https://www.instagram.com/p/EXEMPLO05/comments/', 'https://www.instagram.com/explore/', 'https://www.instagram.com/accounts/logout/',
    ]) expect(mediaTarget(bad)).toBeNull();
  });

  it('embutido: media_probe lê post e reel pelo JSON embutido', async () => {
    td = await startTestDaemon();
    const embedded = (name: string, seq: number, url: string) => ({
      seq, kind: 'embedded', method: 'GET', url, status: 200, startedAt: Date.now(), endedAt: Date.now(),
      body: JSON.stringify({ data: JSON.parse(fixtureText(name)) }),
    });
    const hex = (c: string) => c.repeat(32);
    type Page = { pageId: string; entries: Record<string, unknown>[] };
    // Páginas inventadas: a carga do zero (location) cria uma página nova com o JSON embutido no buffer; o clique (SPA)
    // fica na mesma página e acrescenta a resposta de rede da consulta do post.
    let current: Page = { pageId: hex('0'), entries: [] };
    const loads: Record<string, Page> = {
      'https://www.instagram.com/p/EXEMPLO05/': { pageId: hex('1'), entries: [embedded('embedded-post', 1, 'https://www.instagram.com/p/EXEMPLO05/')] },
      'https://www.instagram.com/reels/EXEMPLOCF1/': { pageId: hex('2'), entries: [embedded('embedded-reels', 1, 'https://www.instagram.com/reels/EXEMPLOCF1/')] },
      'https://www.instagram.com/reels/EXEMPLO99/': { pageId: hex('3'), entries: [] },
    };
    const ext = await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        navigate: (p) => {
          const url = (p as { url: string }).url;
          const load = loads[url];
          if (load) {
            current = load;
            return { method: 'location', ms: 900, totalMs: 1_500, pageId: current.pageId };
          }
          const seq = current.entries.length + 1;
          current.entries.push({
            seq, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/graphql/query', status: 200,
            friendlyName: 'PolarisPostActionLoadPostQueryShortcodeQuery', startedAt: Date.now(), endedAt: Date.now(), body: fixtureText('media-info'),
          });
          return { method: 'click', ms: 300, totalMs: 900, pageId: current.pageId };
        },
        net_responses: (p) => {
          const after = (p as { afterSeq?: number }).afterSeq ?? 0;
          const entries = current.entries.filter((e) => (e.seq as number) > after);
          return { pageId: current.pageId, entries, nextSeq: current.entries.length, truncated: false, missed: 0, stats: STATS };
        },
        net_wait: () => { throw new FakeExtensionError('TIMEOUT', 'nada novo'); },
      },
    });
    const urls = [
      'https://www.instagram.com/p/EXEMPLO05/',
      'https://www.instagram.com/reel/EXEMPLOCF1/',
      'https://www.instagram.com/conta_exemplo/p/EXEMPLO04/',
      'https://www.instagram.com/reels/EXEMPLO99/',
    ];
    expect(td.daemon.jobs.start('media_probe', { urls: [] })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(td.daemon.jobs.start('media_probe', { urls: ['https://www.instagram.com/conta_exemplo/'] })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(td.daemon.jobs.start('media_probe', { urls: Array(11).fill(urls[0]) })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    const job = started(td.daemon.jobs.start('media_probe', { urls }));
    await until(statusIs(td.daemon.jobs, job.id, 'done'), 'media_probe done');
    const done = td.daemon.jobs.get(job.id)!;
    expect(done.summary).toEqual({
      urls: 4, read: 3, embedded: 2, network: 1, missing: 1, warnings: 0, items: { users: 2, posts: 3, edges: 0 }, media: 3,
    });
    expect(done.progress).toEqual({ done: 4, total: 4, unit: 'urls' });
    // Navegou pela URL normalizada (reel em /reels/<sc>/, post sem o handle), uma licença de page_view por URL.
    const navs = ext.requests.filter((r) => r.method === 'navigate').map((r) => (r.params as { url: string }).url);
    expect(navs).toEqual([
      'https://www.instagram.com/p/EXEMPLO05/', 'https://www.instagram.com/reels/EXEMPLOCF1/', 'https://www.instagram.com/p/EXEMPLO04/',
      'https://www.instagram.com/reels/EXEMPLO99/',
    ]);
    expect(td.daemon.governor.limits().classes.page_view.hour.used).toBe(4);
    // O post que não veio esperou no buffer da página dele (net_wait com o cursor e o pageId).
    const waits = ext.requests.filter((r) => r.method === 'net_wait').map((r) => r.params as { pageId: string; afterSeq: number });
    expect(waits.length).toBeGreaterThan(0);
    expect(waits.every((w) => w.pageId === hex('3') && w.afterSeq === 0)).toBe(true);
    const store = td.daemon.store;
    expect(store.getPost('3000000000000000005_1000000001')).toMatchObject({ shortcode: 'EXEMPLO05', read_by: TEST_ACCOUNT.id });
    expect(store.getPost('3000000000000000201_1000000002')).toMatchObject({ shortcode: 'EXEMPLOCF1', read_by: TEST_ACCOUNT.id });
    expect(store.getPost('3000000000000000004_1000000001')).toMatchObject({ shortcode: 'EXEMPLO04' });
    expect(store.getUser('1000000002')).toMatchObject({ username: 'conta_exemplo_2', read_by: TEST_ACCOUNT.id });
    expect(done.accountId).toBe(TEST_ACCOUNT.id);
    // Logs, auditoria e resumo sem shortcode, handle, URL ou a conta.
    const logs = td.logs.join('\n');
    const auditRows = JSON.stringify(td.daemon.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of ['EXEMPLO', 'conta_exemplo', 'instagram.com', TEST_ACCOUNT.id, TEST_ACCOUNT.handle!]) {
      expect(logs).not.toContain(secret);
      expect(auditRows).not.toContain(secret);
      expect(JSON.stringify(done.summary)).not.toContain(secret);
    }
    const granted = td.daemon.db.sql.prepare("SELECT target FROM audit WHERE event = 'action_granted'").all();
    expect(granted).toEqual([{ target: 'post' }, { target: 'reel' }, { target: 'post' }, { target: 'reel' }]);
  });

  it('embutido: media_probe pausa com ACCOUNT_CHANGED se a conta muda na navegação, sem gravar o passo', async () => {
    td = await startTestDaemon();
    let account = TEST_ACCOUNT;
    const pageId = 'c'.repeat(32);
    await connectFakeExtension(td.port, {
      token: td.token,
      handlers: {
        ig_status: () => fakeTabStatus(account),
        navigate: () => {
          account = TEST_ACCOUNT_B;
          return { method: 'location', ms: 900, totalMs: 1_500, pageId };
        },
        net_responses: () => ({ pageId, entries: [], nextSeq: 0, truncated: false, missed: 0, stats: STATS }),
        net_wait: () => { throw new FakeExtensionError('TIMEOUT', 'nada novo'); },
      },
    });
    const job = started(td.daemon.jobs.start('media_probe', { urls: ['https://www.instagram.com/p/EXEMPLO05/', 'https://www.instagram.com/p/EXEMPLO04/'] }));
    await until(statusIs(td.daemon.jobs, job.id, 'paused'), 'pausa');
    expect(td.daemon.jobs.get(job.id)).toMatchObject({ pauseReason: ErrorCode.ACCOUNT_CHANGED, cursor: null, accountId: TEST_ACCOUNT.id });
    expect(td.daemon.governor.limits().classes.page_view.hour.used).toBe(1);
    for (const secret of [TEST_ACCOUNT.id, TEST_ACCOUNT_B.id, TEST_ACCOUNT.handle!, TEST_ACCOUNT_B.handle!]) expect(td.logs.join('\n')).not.toContain(secret);
  });
});

// Passos sem a aba (sessão 3.1) ---------------------------------------------------------------------------------------

describe('fila: passos que não usam a aba (usesTab)', () => {
  /** counterType com usesTab: só os passos de tabSteps usam a aba. */
  function tabType(calls: number[], tabSteps: number[], before?: Hook): JobType<{ steps: number }> {
    return { ...counterType(calls, before, 'cdn'), usesTab: (cursor) => tabSteps.includes((cursor as { i: number } | null)?.i ?? 0) };
  }

  it('passo sem a aba não pergunta ig_status e grava read_by null; o com a aba confere a conta e grava read_by', async () => {
    let statusCalls = 0;
    const calls: number[] = [];
    const s = setup([tabType(calls, [1])], undefined, undefined, { status: () => (statusCalls++, rpcOk(fakeIgStatusResult())) });
    s.q.startRunner();
    const job = started(s.q.start('cdn', { steps: 3 }));
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls).toEqual([0, 1, 2]);
    // Antes e depois do passo 1, só.
    expect(statusCalls).toBe(2);
    expect(s.store.getUser('1000')!.read_by).toBeNull();
    expect(s.store.getUser('1001')!.read_by).toBe(TEST_ACCOUNT.id);
    expect(s.store.getUser('1002')!.read_by).toBeNull();
    expect(s.q.get(job.id)!.accountId).toBe(TEST_ACCOUNT.id);
  });

  it('sem extensão: os passos sem a aba andam; o primeiro com a aba pausa com o código e retoma dele', async () => {
    let connected = false;
    const calls: number[] = [];
    const s = setup([tabType(calls, [2])], undefined, undefined, {
      status: () => rpcOk({ ...fakeIgStatusResult(), extensionConnected: connected, ...(connected ? {} : { tabOpen: false, loggedIn: false }) }),
    });
    s.q.startRunner();
    const job = started(s.q.start('cdn', { steps: 4 }));
    await until(statusIs(s.q, job.id, 'paused'), 'pausa no passo com a aba');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.EXTENSION_NOT_CONNECTED, cursor: { i: 2 } });
    expect(calls).toEqual([0, 1]);
    connected = true;
    expect(s.q.resume(job.id).ok).toBe(true);
    await until(statusIs(s.q, job.id, 'done'));
    expect(calls).toEqual([0, 1, 2, 3]);
  });

  it('o disjuntor vale também nos passos sem a aba: aberto no meio, o job pausa (breaker) e não começa outro passo', async () => {
    const calls: number[] = [];
    let s!: Setup;
    const g = gate();
    s = setup([tabType(calls, [], async (i, ctx) => {
      if (i === 1) {
        s.breaker.trip({ code: 'HTTP_429', source: 'network' });
        await g.wait(ctx.signal);
      }
    })]);
    s.q.startRunner();
    const job = started(s.q.start('cdn', { steps: 3 }));
    await until(statusIs(s.q, job.id, 'paused'), 'pausa pelo disjuntor');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: 'breaker', cursor: { i: 1 } });
    expect(s.q.resume(job.id)).toMatchObject({ ok: false, code: ErrorCode.BLOCKED });
    await realSleep(20);
    expect(calls).toEqual([0, 1]);
    expect(s.dispatched).toEqual([]);
  });

  it('passo sem a aba não pode tocar nela: navigate, scroll, net_* e ig_status recusados com FORBIDDEN; limits e ping passam', async () => {
    const seen: string[] = [];
    const t: JobType<{ steps: number }> = {
      ...counterType([], async (_i, ctx) => {
        for (const m of ['limits', 'ping']) {
          await ctx.call(m, {});
          seen.push(m + ':ok');
        }
        for (const m of ['navigate', 'scroll', 'replies_open', 'likes_open', 'net_responses', 'net_wait', 'search_type', 'search_open', 'direct_call', 'ig_status']) {
          try {
            await ctx.call(m, {});
            seen.push(m + ':ok');
          } catch (err) {
            seen.push(m + ':' + (err as JobInterrupt).code);
          }
        }
        await ctx.call('navigate', { url: 'https://www.instagram.com/' });
      }, 'cdn'),
      usesTab: () => false,
    };
    const s = setup([t]);
    s.q.startRunner();
    const job = started(s.q.start('cdn', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'failed'));
    expect(s.q.get(job.id)!.errorCode).toBe(ErrorCode.FORBIDDEN);
    expect(seen).toEqual([
      'limits:ok', 'ping:ok', 'navigate:FORBIDDEN', 'scroll:FORBIDDEN', 'replies_open:FORBIDDEN', 'likes_open:FORBIDDEN', 'net_responses:FORBIDDEN', 'net_wait:FORBIDDEN', 'search_type:FORBIDDEN',
      'search_open:FORBIDDEN', 'direct_call:FORBIDDEN', 'ig_status:FORBIDDEN',
    ]);
    expect(s.dispatched).toEqual(['limits', 'ping']);
  });

  it('gancho que lança conta como passo com a aba (confere a conta)', async () => {
    let statusCalls = 0;
    const t: JobType<{ steps: number }> = { ...counterType([], undefined, 'cdn'), usesTab: () => { throw new Error('x'); } };
    const s = setup([t], undefined, undefined, { status: () => (statusCalls++, rpcOk(fakeIgStatusResult())) });
    s.q.startRunner();
    const job = started(s.q.start('cdn', { steps: 1 }));
    await until(statusIs(s.q, job.id, 'done'));
    expect(statusCalls).toBe(2);
  });
});

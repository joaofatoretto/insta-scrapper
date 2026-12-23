// Fila de verdade com a aba simulada (fake-comments-tab.ts) para os testes dos jobs 'comments' e 'audience' (sessão 4.1): banco, auditoria e
// arquivos numa pasta temporária. teardown() no afterEach de cada arquivo.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog, Breaker, JobQueue, JobRegistry, Store, audienceJob, commentsJob, likersJob, openDatabase, postJob } from '../src/index';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, testGovernorConfig } from '../src/testing';
import type { FakeCommentsTab } from './fake-comments-tab';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
export async function teardown(): Promise<void> {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'insta-comments-test-'));
  dirs.push(dir);
  return dir;
}

export function setup(tab: FakeCommentsTab) {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(commentsJob).register(audienceJob).register(likersJob).register(postJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'),
    log: (m) => logs.push(m), settleTimeoutMs: 50, dispatch: async (m, p) => tab.dispatch(m, p),
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  q.startRunner();
  return { q, store, db, clock, logs };
}
export type Setup = ReturnType<typeof setup>;

export async function until(cond: () => boolean, what: string | (() => string) = 'condição'): Promise<void> {
  for (let i = 0; i < 3_000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, i < 50 ? 0 : 2));
  }
  throw new Error('não aconteceu: ' + (typeof what === 'string' ? what : what()));
}
export function start(s: Setup, type: string, params: Record<string, unknown>): JobRecord {
  const r = s.q.start(type, params);
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
export async function reaches(s: Setup, job: JobRecord, status: JobStatus): Promise<JobRecord> {
  await until(() => s.q.get(job.id)?.status === status, () => status + ' (está ' + s.q.get(job.id)?.status + ', ' + s.q.get(job.id)?.errorCode + ')');
  return s.q.get(job.id)!;
}
export async function run(s: Setup, type: string, params: Record<string, unknown>): Promise<JobRecord> {
  return reaches(s, start(s, type, params), 'done');
}
export function resume(s: Setup, job: JobRecord): void {
  const r = s.q.resume(job.id);
  if (!r.ok) throw new Error('resume falhou: ' + r.code);
}
/** Ids do resultado do job, na ordem. */
export const resultIds = (s: Setup, job: JobRecord): string[] => s.store.jobComments(job.id, { limit: 1_000 }).map((c) => c.id);
/** Todo comentário gravado no banco: [id, post]. */
export const savedComments = (s: Setup): [string, string][] =>
  (s.db.sql.prepare('SELECT id, post_id FROM comments ORDER BY id').all() as { id: string; post_id: string }[]).map((r) => [r.id, r.post_id]);
/** Toda aresta 'commented' (ou de outro tipo): [pessoa, post]. */
export const commentedEdges = (s: Setup, kind = 'commented'): [string, string][] =>
  (s.db.sql.prepare('SELECT src_id, dst_id FROM edges WHERE kind = ? ORDER BY dst_id, src_id').all(kind) as { src_id: string; dst_id: string }[]).map((r) => [r.src_id, r.dst_id]);

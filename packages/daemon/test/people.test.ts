// Enriquecimento e filtros (sessão 4.5): people_enrich, people_filter e people_list com o daemon de verdade e a aba simulada
// (fake-people-tab.ts), o teto próprio, o reinício e a migração 11. Handles, ids e textos inventados.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ENRICH_MAX_AGE_MS, ENRICH_PER_DAY, ErrorCode, GOVERNOR_CLASS_DEFAULTS, Method } from '@insta/shared';
import type { PeopleEnrichResult, PeopleListResult } from '@insta/shared';
import type { User } from '@insta/shared/ig';
import { MIGRATIONS, SCHEMA_VERSION, Store, enrichCap, nextSlotAt, openDatabase, resolvePeople } from '../src/index';
import { TEST_EPOCH, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import { FakePeopleTab, handleN, uidOf } from './fake-people-tab';
import type { FakePerson } from './fake-people-tab';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-people-test-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Daemon com o relógio que o teste adianta (skew) e o teto pedido. dirs fixas: dá para reabrir com o mesmo banco. */
async function setup(opts: { perDay?: number; people?: (h: string) => FakePerson; skew?: { ms: number }; dirs?: { configDir: string; dataDir: string }; tab?: FakePeopleTab } = {}) {
  const skew = opts.skew ?? { ms: 0 };
  const t0 = Date.now();
  const dirs = opts.dirs ?? { configDir: tempDir(), dataDir: tempDir() };
  const governorConfig = { ...testGovernorConfig(), enrichPerDay: opts.perDay ?? ENRICH_PER_DAY };
  const td = await startTestDaemon({
    ...dirs, governorConfig,
    clock: {
      now: () => TEST_EPOCH + (Date.now() - t0) + skew.ms,
      sleep: (ms, signal) => new Promise((r) => {
        const t = setTimeout(r, Math.min(ms, 50));
        signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
      }),
    },
  });
  const close = async () => {
    const i = cleanups.indexOf(close);
    if (i >= 0) cleanups.splice(i, 1);
    await td.close();
  };
  cleanups.push(close);
  const tab = opts.tab ?? new FakePeopleTab(opts.people);
  const ext = await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  return { td, tab, ext, skew, dirs, close };
}
type S = Awaited<ReturnType<typeof setup>>;

async function rpc<T>(td: TestDaemon, method: string, params: unknown): Promise<T> {
  const r = await rpcCall(td.port, td.token, method, params);
  if (!r.json.ok) throw new Error(r.json.error.code + ': ' + r.json.error.message);
  return r.json.result as T;
}
const errorOf = async (td: TestDaemon, method: string, params: unknown) => (await rpcCall(td.port, td.token, method, params)).json.error;
const enrich = (s: S, source: unknown, limit: number, start = false) => rpc<PeopleEnrichResult>(s.td, Method.people_enrich, { source, limit, ...(start ? { start } : {}) });
const filter = (s: S, params: Record<string, unknown>) => rpc<PeopleListResult>(s.td, Method.people_filter, params);
const hs = (n: number, from = 1) => Array.from({ length: n }, (_, i) => handleN(from + i));

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 3_000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('não aconteceu: ' + what);
}
const idle = (s: S) => until(() => s.td.daemon.jobs.list({ status: ['queued', 'running'] }).length === 0, 'fila vazia');

const user = (n: number, over: Partial<User> = {}): User => ({
  id: uidOf(n), username: handleN(n), fullName: null, isPrivate: null, isVerified: null, isBusiness: null, accountType: null, category: null, biography: null, externalUrl: null,
  bioLinks: null, followerCount: null, followingCount: null, mediaCount: null, clipsCount: null, mutualFollowersCount: null, profilePicUrl: null, hdProfilePicUrl: null, friendship: null, ...over,
});
/** Pessoa já lida no banco. */
function saveRead(store: Store, n: number, over: Partial<User> = {}): void {
  store.upsertUser(user(n, { fullName: 'Pessoa ' + n, biography: '', category: '', externalUrl: '', isPrivate: false, isBusiness: false, accountType: 1, followerCount: 100, ...over }));
  store.recordProfileLookup({ handle: handleN(n), userId: uidOf(n), code: null, jobId: null, readBy: null });
}
/** Job 'similar' terminado com estas pessoas sugeridas (sem ler nenhuma). */
function similarJob(store: Store, ns: number[]): string {
  const id = '00000000-0000-4000-8000-' + String(ns.length).padStart(12, '0');
  store.insertJob(id, 'similar', { handle: 'raiz', depth: 1, limit: 100 });
  store.updateJob(id, { status: 'cancelled' });
  store.updateJob(id, { status: 'done' });
  for (const n of ns) store.upsertUser(user(n));
  store.addJobItems(id, ns.map((n) => ({ kind: 'edge' as const, refId: 'suggested:' + uidOf(999) + ':' + uidOf(n) })));
  return id;
}

describe('people_enrich', () => {
  it('lê o que falta em jobs profile de até 50, grava o tipo da conta, e repetir não lê ninguém de novo', async () => {
    const s = await setup({ people: () => ({ account_type: 3, is_business: false }) });
    const source = { jobId: similarJob(s.td.daemon.store, Array.from({ length: 60 }, (_, i) => i + 1)) };
    expect((await enrich(s, source, 55)).counts).toEqual({ total: 60, considered: 55, read: 0, reading: 0, missing: 55, unavailable: 0 });
    expect(s.td.daemon.jobs.list({ status: ['queued', 'running'] })).toEqual([]);
    const first = await enrich(s, source, 55, true);
    expect(first.started).toHaveLength(2);
    expect(first.counts).toMatchObject({ read: 0, reading: 55, missing: 0 });
    // Pedir de novo enquanto lê não começa outro job.
    expect((await enrich(s, source, 55, true)).started).toEqual([]);
    await idle(s);
    const jobs = s.td.daemon.jobs.list().filter((j) => j.type === 'profile');
    expect(jobs.map((j) => (j.params as { handles: string[]; enrich: boolean }).handles.length).sort()).toEqual([5, 50]);
    expect(jobs.every((j) => (j.params as { enrich: boolean }).enrich)).toBe(true);
    expect(s.tab.visits).toEqual(hs(55));
    const done = await enrich(s, source, 55, true);
    expect(done).toMatchObject({ started: [], jobs: [], counts: { read: 55, reading: 0, missing: 0 }, budget: { perDay: ENRICH_PER_DAY, used: 55, reserved: 0, remaining: ENRICH_PER_DAY - 55, nextAt: null } });
    expect(done.sample).toHaveLength(10);
    expect(done.sample[0]).toMatchObject({ username: handleN(1), accountType: 'creator', isPrivate: true, score: null });
    expect(s.tab.visits).toHaveLength(55);
    // Nada das pessoas no log, na auditoria ou no resumo dos jobs.
    const written = s.td.logs.join('\n') + JSON.stringify(s.td.daemon.db.sql.prepare('SELECT * FROM audit').all()) + JSON.stringify(jobs.map((j) => j.summary));
    for (const secret of ['pessoa_', uidOf(1), 'Conta Exemplo', 'Bio inventada']) expect(written).not.toContain(secret);
  }, 30_000);

  it('perfil de menos de 7 dias não é lido de novo; mais velho, sim', async () => {
    const s = await setup();
    saveRead(s.td.daemon.store, 1);
    const source = { handles: hs(2) };
    s.skew.ms = ENRICH_MAX_AGE_MS - HOUR;
    expect((await enrich(s, source, 10)).counts).toMatchObject({ read: 1, missing: 1 });
    await enrich(s, source, 10, true);
    await idle(s);
    expect(s.tab.visits).toEqual([handleN(2)]);
    s.skew.ms = ENRICH_MAX_AGE_MS + HOUR;
    expect((await enrich(s, source, 10)).counts).toMatchObject({ read: 1, missing: 1 });
  });

  it('conta que não existe, que não abre ou cujo handle mudou de dono: indisponível, sem insistir; a que não abriu volta em um dia', async () => {
    const people = (h: string): FakePerson => ({ [handleN(1)]: { gone: 'notice' as const }, [handleN(2)]: { gone: 'silent' as const }, [handleN(3)]: { id: uidOf(300) } })[h] ?? {};
    const s = await setup({ people });
    const source = { jobId: similarJob(s.td.daemon.store, [1, 2, 3, 4]) };
    await enrich(s, source, 10, true);
    await idle(s);
    expect((await enrich(s, source, 10, true)).counts).toEqual({ total: 4, considered: 4, read: 1, reading: 0, missing: 0, unavailable: 3 });
    expect(s.tab.visits).toHaveLength(4);
    s.skew.ms = DAY + HOUR;
    expect((await enrich(s, source, 10)).counts).toMatchObject({ missing: 1, unavailable: 2 });
  });

  it('uma página que não responde não segura as outras nem volta primeiro: um dia sem insistir; duas seguidas param o job', async () => {
    const people = (bad: number[]) => (h: string): FakePerson => (bad.some((n) => handleN(n) === h) ? { gone: 'timeout' } : {});
    const s = await setup({ people: people([2]) });
    await enrich(s, { handles: hs(4) }, 10, true);
    await idle(s);
    expect(s.tab.visits).toEqual(hs(4));
    expect(await enrich(s, { handles: hs(4) }, 10, true)).toMatchObject({ started: [], counts: { read: 3, missing: 0, unavailable: 1 } });
    const t = await setup({ people: people([2, 3]) });
    await enrich(t, { handles: hs(5) }, 10, true);
    await idle(t);
    expect(t.td.daemon.jobs.list()[0]).toMatchObject({ status: 'failed', errorCode: ErrorCode.TIMEOUT });
    expect(t.tab.visits).toEqual(hs(3));
    // Repetir anda: a que falhou por último é tentada mais uma vez, e as seguintes são lidas.
    await enrich(t, { handles: hs(5) }, 10, true);
    await idle(t);
    expect(t.tab.visits).toEqual([...hs(3), ...hs(3, 3)]);
    expect((await enrich(t, { handles: hs(5) }, 10)).counts).toMatchObject({ read: 3, missing: 0, unavailable: 2 });
  });

  it('pessoas de quem comentou: da mais engajada para a menos, sem quem publicou nem a conta do job audience', async () => {
    const s = await setup();
    const { store, db } = s.td.daemon;
    for (const n of [1, 2, 3, 9]) store.upsertUser(user(n));
    // Dois posts de 9 (um em coautoria, de 8): 2 comentou nos dois, 3 duas vezes num só, 1 uma vez; 9 respondeu nos dois.
    store.upsertUser(user(8));
    const comments: [number, number, number][] = [[1, 1, 1], [2, 1, 2], [3, 1, 3], [4, 1, 3], [5, 1, 9], [6, 2, 2], [7, 2, 9]];
    db.sql.exec(`INSERT INTO posts (id, owner_id, first_seen_at, updated_at) VALUES ('1', '${uidOf(9)}', 1, 1), ('2', '${uidOf(8)}', 1, 1)`);
    const job = (type: string, k: number) => {
      const id = '00000000-0000-4000-8000-00000000000' + k;
      store.insertJob(id, type, {});
      store.updateJob(id, { status: 'done', ...(type === 'audience' ? { cursor: AUDIENCE_CURSOR } : {}) });
      return id;
    };
    const AUDIENCE_CURSOR = { userId: uidOf(9), posts: [], picked: true, gridStop: null, pageId: null, afterSeq: 0, empty: 0, scrolls: 0, reopens: 0, i: 0, cur: null, done: [], warnings: 0 };
    const [a, b] = [job('comments', 1), job('audience', 2)];
    for (const [c, post, by] of comments) db.sql.prepare('INSERT INTO comments (id, post_id, user_id, first_seen_at, updated_at) VALUES (?, ?, ?, 1, 1)').run(String(c), String(post), uidOf(by));
    for (const id of [a, b]) store.addJobComments(id, comments.map(([c]) => String(c)));
    const people = (jobId: string) => {
      const r = resolvePeople(store, { jobId });
      return 'people' in r ? r.people.map((p) => p.handle) : [];
    };
    expect(people(b)).toEqual([2, 3, 1].map(handleN));
    // No job comments, 9 só é excluída do post que publicou.
    expect(people(a)).toEqual([2, 3, 1, 9].map(handleN));
    const top = await enrich(s, { jobId: b }, 2, true);
    expect(top.counts).toMatchObject({ total: 3, considered: 2 });
    await idle(s);
    expect(s.tab.visits).toEqual([2, 3].map(handleN));
  });

  it('o handle antigo e o novo da mesma conta são uma pessoa', async () => {
    const s = await setup();
    const { store } = s.td.daemon;
    saveRead(store, 1);
    store.recordProfileLookup({ handle: 'nome_antigo', userId: uidOf(1), code: null, jobId: null, readBy: null });
    const r = await filter(s, { source: { handles: ['nome_antigo', handleN(1)] }, filters: {} });
    expect(r).toMatchObject({ total: 1, counts: { total: 1, matched: 1 } });
  });

  it('quem já está num job de get_profile conta como lendo e não ganha outra visita', async () => {
    const s = await setup();
    s.tab.onVisit = (n) => (n === 1 ? new Promise((r) => setTimeout(r, 100)) : undefined);
    await rpc(s.td, Method.job_start, { type: 'profile', params: { handles: hs(2) } });
    const r = await enrich(s, { handles: hs(3) }, 10, true);
    expect(r.counts).toMatchObject({ reading: 3, missing: 0 });
    expect(r.started).toHaveLength(1);
    await idle(s);
    expect(s.tab.visits).toEqual(hs(3));
    // As visitas do get_profile não gastam o teto do enriquecimento.
    expect((await enrich(s, { handles: hs(3) }, 10)).budget.used).toBe(1);
  });

  it('origem errada: job que não existe, job de outro tipo, lista que não existe, handle inválido, duas origens', async () => {
    const s = await setup();
    const { store } = s.td.daemon;
    const other = '11111111-1111-4111-8111-111111111111';
    store.insertJob(other, 'posts', {});
    const none = '22222222-2222-4222-8222-222222222222';
    expect(await errorOf(s.td, Method.people_enrich, { source: { jobId: none }, limit: 1 })).toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(await errorOf(s.td, Method.people_enrich, { source: { listId: none }, limit: 1 })).toMatchObject({ code: ErrorCode.NOT_FOUND });
    const wrong = await errorOf(s.td, Method.people_enrich, { source: { jobId: other }, limit: 1 });
    expect(wrong.code).toBe(ErrorCode.BAD_REQUEST);
    expect(wrong.message).toContain('comments, audience, likers, followers, following, similar');
    for (const source of [{ handles: ['explore'] }, { handles: [] }, { jobId: none, handles: hs(1) }, {}]) {
      expect(await errorOf(s.td, Method.people_enrich, { source, limit: 1 }), JSON.stringify(source)).toMatchObject({ code: ErrorCode.BAD_REQUEST });
    }
  });
});

describe('teto diário do enriquecimento', () => {
  it('fica dentro do orçamento de page_view, por padrão e quando a config baixa o page_view', () => {
    expect(ENRICH_PER_DAY).toBeLessThan(GOVERNOR_CLASS_DEFAULTS.page_view.perDay);
    const c = testGovernorConfig();
    expect(enrichCap(c)).toBe(ENRICH_PER_DAY);
    c.classes.page_view.perDay = 40;
    expect(enrichCap(c)).toBe(40);
  });

  it('a primeira vaga: a licença que precisa sair da janela', () => {
    expect(nextSlotAt([10, 20, 30], 2, 3)).toBeNull();
    expect(nextSlotAt([10, 20, 30], 3, 3)).toBe(10 + DAY);
    expect(nextSlotAt([10, 20, 30], 5, 3)).toBe(30 + DAY);
    // As vagas estão com jobs em andamento: não há hora a dizer.
    expect(nextSlotAt([10], 5, 3)).toBeNull();
    expect(nextSlotAt([], 0, 0)).toBeNull();
  });

  it('para no teto com o estado claro, sobrevive a um reinício e continua quando a janela anda', async () => {
    const skew = { ms: 0 };
    const dirs = { configDir: tempDir(), dataDir: tempDir() };
    const source = { handles: hs(5) };
    const a = await setup({ perDay: 3, skew, dirs });
    const started = await enrich(a, source, 5, true);
    expect(started.counts).toMatchObject({ reading: 3, missing: 2 });
    expect(started.budget).toMatchObject({ perDay: 3, remaining: 0 });
    await idle(a);
    const full = await enrich(a, source, 5, true);
    expect(full).toMatchObject({ started: [], jobs: [], counts: { read: 3, reading: 0, missing: 2 }, budget: { perDay: 3, used: 3, reserved: 0, remaining: 0 } });
    const firstView = Date.parse((a.td.daemon.db.sql.prepare("SELECT MIN(ts) AS t FROM audit WHERE event = 'action_granted'").get() as { t: string }).t);
    expect(full.budget.nextAt).toBe(firstView + DAY);
    await a.close();

    const b = await setup({ perDay: 3, skew, dirs });
    expect(await enrich(b, source, 5, true)).toMatchObject({ started: [], counts: { read: 3, missing: 2 }, budget: { used: 3, remaining: 0, nextAt: firstView + DAY } });
    expect(b.tab.visits).toEqual([]);
    skew.ms = DAY + HOUR;
    await enrich(b, source, 5, true);
    await idle(b);
    expect(b.tab.visits).toEqual(hs(2, 4));
    expect((await enrich(b, source, 5)).counts).toMatchObject({ read: 5, missing: 0 });
  }, 20_000);

  it('um job que ainda tem gente a ler reserva as vagas dele, mesmo pausado', async () => {
    const s = await setup({ perDay: 5 });
    s.tab.onVisit = (n) => { if (n === 2) s.ext.ws.close(); };
    await enrich(s, { handles: hs(4) }, 10, true);
    await until(() => s.td.daemon.jobs.list({ status: 'paused' }).length === 1, 'pausa');
    const r = await enrich(s, { handles: hs(9) }, 10);
    // 2 visitas gastas; 3 pessoas ainda no job (a da visita que caiu será lida de novo).
    expect(r.budget).toEqual({ perDay: 5, used: 2, reserved: 3, remaining: 0, nextAt: expect.any(Number) });
    expect(r.counts).toMatchObject({ read: 1, reading: 3, missing: 5 });
    expect(r.jobs).toMatchObject([{ status: 'paused' }]);
    expect(r.holding).toEqual([]);
    // Outra lista, sem ninguém desse job: a resposta diz quem segura as vagas.
    const other = await enrich(s, { handles: hs(1, 50) }, 10);
    expect(other).toMatchObject({ jobs: [], holding: [{ id: r.jobs[0]!.id, status: 'paused' }], counts: { missing: 1 }, budget: { remaining: 0 } });
  });

  it('a página é recusada pelo teto mesmo num job já começado: espera a vaga (waiting) e volta sozinho; o resto não é afetado', async () => {
    const s = await setup({ perDay: 2 });
    // Um job maior que o teto, direto na fila: o limite não depende de quem o começou.
    const { job } = await rpc<{ job: { id: string } }>(s.td, Method.job_start, { type: 'profile', params: { handles: hs(3), enrich: true } });
    const get = () => s.td.daemon.jobs.get(job.id)!;
    await until(() => get().status === 'waiting', 'waiting');
    expect(s.tab.visits).toEqual(hs(2));
    expect(get()).toMatchObject({ errorCode: ErrorCode.BUDGET_EXHAUSTED, progress: { done: 2, total: 3 } });
    expect(get().retryAt).toBe(s.td.daemon.store.enrichViewsSince(0)[0]! + DAY);
    // get_profile (sem enrich) segue com o orçamento de page_view.
    await rpc(s.td, Method.job_start, { type: 'profile', params: { handles: hs(1, 9) } });
    await until(() => s.tab.visits.includes(handleN(9)), 'get_profile');
    s.skew.ms = DAY + HOUR;
    await until(() => get().status === 'done', 'done depois da vaga');
    expect(s.tab.visits.at(-1)).toBe(handleN(3));
  }, 20_000);

  it('quem foi lido por outro pedido enquanto o job esperava não é visitado de novo', async () => {
    const s = await setup({ perDay: 1 });
    const { job } = await rpc<{ job: { id: string } }>(s.td, Method.job_start, { type: 'profile', params: { handles: hs(3), enrich: true } });
    await until(() => s.td.daemon.jobs.get(job.id)!.status === 'waiting', 'waiting');
    await rpc(s.td, Method.job_start, { type: 'profile', params: { handles: hs(1, 2) } });
    await until(() => s.tab.visits.length === 2, 'get_profile');
    s.skew.ms = DAY + HOUR;
    await until(() => s.td.daemon.jobs.get(job.id)!.status === 'done', 'done');
    expect(s.tab.visits).toEqual(hs(3));
    expect(s.td.daemon.jobs.get(job.id)!.summary).toMatchObject({ handles: 3, read: 2, skipped: 1 });
  }, 20_000);

  it('disjuntor aberto: nada começa', async () => {
    const s = await setup();
    s.td.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    expect(await errorOf(s.td, Method.people_enrich, { source: { handles: hs(1) }, limit: 1, start: true })).toMatchObject({ code: ErrorCode.BLOCKED });
    expect(s.tab.visits).toEqual([]);
  });
});

describe('people_filter e people_list', () => {
  const PROFILE = { keywords: [{ terms: ['loja'], points: 30 }], followers: { min: 500, points: 10 }, languages: { any: ['pt'], points: 5 } };
  const withProfile = (s: S, customerProfile: unknown = PROFILE) => writeFileSync(join(s.dirs.configDir, 'config.json'), JSON.stringify({ customerProfile }));

  it('as três contagens somam a lista; falta de dado tem motivo e não é recusa', async () => {
    const s = await setup();
    const { store } = s.td.daemon;
    saveRead(store, 1, { biography: 'Ajudo você a vender mais com sua loja', followerCount: 900 });
    saveRead(store, 2, { biography: 'Ajudo você a vender mais com sua loja', followerCount: 10 });
    saveRead(store, 3, { biography: 'SP', followerCount: 900 });
    store.upsertUser(user(4));
    store.upsertUser(user(5, { isPrivate: true }));
    store.recordProfileLookup({ handle: handleN(6), userId: null, code: ErrorCode.NOT_FOUND, jobId: null, readBy: null });
    saveRead(store, 7, { biography: 'Ajudo você a vender mais com sua loja', followerCount: null });
    const r = await filter(s, { source: { handles: hs(7) }, filters: { languages: ['pt'], followers: { min: 500 }, isPrivate: false } });
    expect(r.counts).toEqual({
      total: 7, matched: 1, rejected: 2, unknown: 4, unknownBy: { notRead: 1, unavailable: 1, language: 1, otherField: 1 }, rejectedBy: { followers: 1, isPrivate: 1 }, matchedStale: 0, matchedNotRead: 0,
    });
    // O que a lista de origem já trazia pode bastar: passa, e a resposta conta quantas nunca foram lidas.
    store.upsertUser(user(8, { isPrivate: false }));
    expect((await filter(s, { source: { handles: hs(1, 8) }, filters: { isPrivate: false } })).counts).toMatchObject({ matched: 1, matchedNotRead: 1 });
    expect(r.people.map((p) => p.username)).toEqual([handleN(1)]);
    expect(r).toMatchObject({ scored: false, minScore: null, origin: { kind: 'handles' }, total: 1 });
    expect(r.people[0]).toMatchObject({ score: null, language: { code: 'pt' }, followers: 900 });
  });

  it('ninguém passa: nada é salvo; a que nunca foi vista não entra nem sem filtros', async () => {
    const s = await setup();
    const r = await filter(s, { source: { handles: hs(2) }, filters: {} });
    expect(r).toMatchObject({ listId: null, people: [], counts: { total: 2, matched: 0, unknown: 2, unknownBy: { notRead: 2 } } });
    expect(s.td.daemon.db.sql.prepare('SELECT COUNT(*) AS n FROM people_lists').get()).toEqual({ n: 0 });
  });

  it('nota da config, lida a cada chamada: ordena, explica, e a lista inteira fica salva com a nota daquela hora', async () => {
    const s = await setup();
    const { store } = s.td.daemon;
    saveRead(store, 1, { followerCount: 900 });
    saveRead(store, 2, { biography: 'Minha loja', followerCount: 900 });
    saveRead(store, 3, { followerCount: 900 });
    withProfile(s);
    const r = await filter(s, { source: { handles: hs(3) }, filters: {}, limit: 2 });
    expect(r).toMatchObject({ scored: true, total: 3 });
    expect(r.people.map((p) => [p.username, p.score?.score])).toEqual([[handleN(2), 40], [handleN(1), 10]]);
    expect(r.people[0]!.score!.points).toEqual([{ rule: 'keywords', points: 30, in: 'bio', term: 'loja' }, { rule: 'followers', points: 10, value: 900 }]);
    expect(r.people[0]!.score!.unknown).toEqual([{ rule: 'languages', points: 5 }]);
    withProfile(s, { hasLink: { points: 1 } });
    const page = await rpc<PeopleListResult>(s.td, Method.people_list, { listId: r.listId, offset: 1 });
    expect(page.people.map((p) => [p.username, p.score?.score])).toEqual([[handleN(1), 10], [handleN(3), 10]]);
    expect(page.counts).toEqual(r.counts);
    // Só ids e termos da config nas tabelas da lista: nenhum handle, nome ou bio.
    const saved = JSON.stringify([s.td.daemon.db.sql.prepare('SELECT * FROM people_lists').all(), s.td.daemon.db.sql.prepare('SELECT * FROM people_list_items').all()]);
    for (const secret of ['pessoa_', 'Pessoa 2', 'Minha loja']) expect(saved).not.toContain(secret);
    // A lista salva é origem de outro filtro e do enriquecimento.
    expect((await filter(s, { source: { listId: r.listId }, filters: { keywords: ['loja'] } })).counts).toMatchObject({ total: 3, matched: 1, rejected: 2 });
    expect((await enrich(s, { listId: r.listId }, 10)).counts).toMatchObject({ total: 3, read: 3 });
  });

  it('nota mínima: alcança, não alcança, ou depende do que falta', async () => {
    const s = await setup();
    const { store } = s.td.daemon;
    saveRead(store, 1, { biography: 'Minha loja', followerCount: 900 });
    saveRead(store, 2, { followerCount: 10 });
    store.upsertUser(user(3));
    withProfile(s);
    const r = await filter(s, { source: { handles: hs(3) }, filters: {}, minScore: 40 });
    expect(r.counts).toMatchObject({ matched: 1, rejected: 1, unknown: 1, rejectedBy: { minScore: 1 }, unknownBy: { notRead: 1 } });
    // Só o idioma incerto decide entre 40 e 45.
    expect((await filter(s, { source: { handles: hs(1) }, filters: {}, minScore: 45 })).counts).toMatchObject({ unknown: 1, unknownBy: { language: 1 } });
  });

  it('sem perfil de cliente, minScore é BAD_REQUEST; perfil inválido diz o campo, nunca o valor, e o daemon segue', async () => {
    const s = await setup();
    saveRead(s.td.daemon.store, 1);
    const ask = { source: { handles: hs(1) }, filters: {} };
    expect(await errorOf(s.td, Method.people_filter, { ...ask, minScore: 1 })).toMatchObject({ code: ErrorCode.BAD_REQUEST });
    withProfile(s, { keywords: [{ terms: ['termo particular'], points: 'muitos' }] });
    const e = await errorOf(s.td, Method.people_filter, ask);
    expect(e.code).toBe(ErrorCode.CUSTOMER_PROFILE_INVALID);
    expect(e.message).toContain('customerProfile.keywords.0.points');
    expect(e.message).not.toMatch(/particular|muitos/);
    withProfile(s);
    expect((await filter(s, ask)).scored).toBe(true);
  });

  it('dados com mais de 7 dias ainda valem, contados à parte', async () => {
    const s = await setup();
    saveRead(s.td.daemon.store, 1);
    s.skew.ms = ENRICH_MAX_AGE_MS + HOUR;
    expect((await filter(s, { source: { handles: hs(1) }, filters: { followers: { min: 1 } } })).counts).toMatchObject({ matched: 1, matchedStale: 1 });
  });
});

describe('migração 11', () => {
  it('um banco da versão 10 sobe com os usuários intactos e account_type desconhecido', () => {
    const dir = tempDir();
    const v10 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 10) });
    v10.sql.prepare('INSERT INTO users (id, username, first_seen_at, updated_at) VALUES (?, ?, 1, 1)').run(uidOf(1), handleN(1));
    v10.close();
    const db = openDatabase(dir);
    try {
      expect(db.version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(11);
      const store = new Store(db, { now: () => 5, sleep: async () => {} });
      expect(store.getUser(uidOf(1))).toMatchObject({ username: handleN(1), account_type: null });
      store.upsertUser(user(1, { accountType: 2 }));
      store.upsertUser(user(1));
      expect(store.getUser(uidOf(1))).toMatchObject({ account_type: 2 });
    } finally {
      db.close();
    }
  });
});

// Contas parecidas e marcações (sessão 4.4): os jobs 'similar' e 'tagged' com a aba simulada (fake-discover-tab.ts) e os métodos
// similar_list e posts_list. Handles, ids, nomes e números inventados.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, SIMILAR_MAX_ACCOUNTS, SIMILAR_MAX_PROFILES } from '@insta/shared';
import {
  AuditLog, Breaker, JobQueue, JobRegistry, Store, TAGGED_MAX_REOPENS, defaultTaggedScrolls, openDatabase, postsJob, similarJob, similarParamsSchema, taggedJob,
  taggedParamsSchema,
} from '../src/index';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, TEST_ACCOUNT, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import {
  FakeDiscoverTab, ROOT_HANDLE, ROOT_ID, suggestedBody, suggestedHandle, suggestedId, taggedBody, taggedCode, taggedId,
} from './fake-discover-tab';
import type { FakeProfile } from './fake-discover-tab';

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(tab: FakeDiscoverTab) {
  const dir = mkdtempSync(join(tmpdir(), 'insta-discover-test-'));
  dirs.push(dir);
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(similarJob).register(taggedJob).register(postsJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'),
    log: (m) => logs.push(m), settleTimeoutMs: 50, dispatch: async (m, p) => tab.dispatch(m, p),
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  q.startRunner();
  return { q, store, db, clock, logs };
}
type S = ReturnType<typeof setup>;

async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 3_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
function start(s: S, type: 'similar' | 'tagged', params: Record<string, unknown>): JobRecord {
  const r = s.q.start(type, { handle: ROOT_HANDLE, ...params });
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
async function reaches(s: S, job: JobRecord, status: JobStatus): Promise<JobRecord> {
  await until(() => s.q.get(job.id)?.status === status, status + ' (está ' + s.q.get(job.id)?.status + ')');
  return s.q.get(job.id)!;
}
const run = async (s: S, type: 'similar' | 'tagged', params: Record<string, unknown>) => reaches(s, start(s, type, params), 'done');
/** As sugestões do job: conta sugerida ← perfis de origem. */
const sourcesOf = (s: S, id: string) => s.store.jobSuggestions(id).map((x) => [x.srcId, x.dstId]);
const rootWith = (p: Partial<FakeProfile>): Record<string, FakeProfile> => ({ [ROOT_HANDLE]: { id: ROOT_ID, ...p } });
const person = (n: number, p: Partial<FakeProfile> = {}): Record<string, FakeProfile> => ({ [suggestedHandle(n)]: { id: suggestedId(n), ...p } });

describe('job similar', () => {
  it('profundidade 1: uma visita, sem rolar; usuários e arestas com origem, posição, job e conta; get_profile fica fresco', async () => {
    const tab = new FakeDiscoverTab(rootWith({ suggested: suggestedBody(range(1, 5), { privates: [2] }) }));
    const s = setup(tab);
    const done = await run(s, 'similar', { depth: 1, limit: 100 });
    expect(done.summary).toMatchObject({
      depth: 1, limit: 100, collected: 5, seen: 5, profiles: 1, missing: 0, withoutSuggestions: 0, posts: 3, warnings: 0, stop: 'end',
      items: { users: 6, posts: 3, edges: 5 },
    });
    expect(done.summary).not.toHaveProperty('maxProfiles');
    expect(done.progress).toEqual({ done: 5, total: 100, unit: 'contas' });
    expect(tab.paths()).toEqual(['/' + ROOT_HANDLE + '/']);
    expect(tab.count('scroll')).toBe(0);
    expect(sourcesOf(s, done.id)).toEqual(range(1, 5).map((n) => [ROOT_ID, suggestedId(n)]));
    expect(s.store.edges('suggested', suggestedId(4))).toEqual([
      expect.objectContaining({ src_id: ROOT_ID, position: 4, source_job_id: done.id, read_by: TEST_ACCOUNT.id }),
    ]);
    expect(s.store.getUser(suggestedId(2))).toMatchObject({ username: suggestedHandle(2), is_private: 1, follower_count: null });
    expect(s.store.profileLookups([ROOT_HANDLE])[0]).toMatchObject({ user_id: ROOT_ID, code: null, job_id: done.id });
    // A posição também vai no arquivo de resultado.
    expect(readFileSync(done.resultPath!, 'utf8')).toContain('"edge":"suggested","srcId":"' + ROOT_ID + '","dstId":"' + suggestedId(1) + '","position":1');
    // Nada do Instagram no resumo, no log ou na auditoria.
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [ROOT_HANDLE, ROOT_ID, suggestedHandle(1), suggestedId(1), 'Sugerida']) {
      for (const text of [JSON.stringify(done.summary), s.logs.join('\n'), audit]) expect(text).not.toContain(secret);
    }
  });

  it('limit corta a lista: stop limit, e o próprio perfil na lista não conta', async () => {
    const list = JSON.parse(suggestedBody(range(1, 6)));
    list.data.xdt_api__v1__discover__chaining.users[0].id = ROOT_ID;
    const s = setup(new FakeDiscoverTab(rootWith({ suggested: JSON.stringify(list) })));
    const done = await run(s, 'similar', { depth: 1, limit: 3 });
    expect(done.summary).toMatchObject({ collected: 3, stop: 'limit' });
    expect(sourcesOf(s, done.id).map((x) => x[1])).toEqual([2, 3, 4].map(suggestedId));
  });

  it('profundidade 2: abre as primeiras públicas (maxProfiles), junta sem repetir e guarda todas as origens', async () => {
    const tab = new FakeDiscoverTab({
      ...rootWith({ suggested: suggestedBody([1, 2, 3, 4], { privates: [1] }) }),
      ...person(2, { suggested: suggestedBody([3, 10, 11]) }), ...person(3, { suggested: suggestedBody([10, 2, 12]) }), ...person(4, { suggested: suggestedBody([20]) }),
    });
    const s = setup(tab);
    const done = await run(s, 'similar', { depth: 2, limit: 50, maxProfiles: 2 });
    // A 1 é privada: não é aberta. A 4 fica de fora por maxProfiles.
    expect(tab.paths()).toEqual(['/' + ROOT_HANDLE + '/', '/' + suggestedHandle(2) + '/', '/' + suggestedHandle(3) + '/']);
    expect(done.summary).toMatchObject({ depth: 2, maxProfiles: 2, collected: 7, seen: 10, profiles: 3, stop: 'profiles' });
    expect(sourcesOf(s, done.id)).toEqual([
      ...[1, 2, 3, 4].map((n) => [ROOT_ID, suggestedId(n)]),
      ...[3, 10, 11].map((n) => [suggestedId(2), suggestedId(n)]),
      ...[10, 2, 12].map((n) => [suggestedId(3), suggestedId(n)]),
    ]);
  });

  it('profundidade 2 para no teto total: nenhum perfil a mais é aberto, e a conta já coletada ainda ganha a origem', async () => {
    const tab = new FakeDiscoverTab({
      ...rootWith({ suggested: suggestedBody([1, 2, 3]) }), ...person(1, { suggested: suggestedBody([10, 11, 2]) }), ...person(2, { suggested: suggestedBody([12]) }),
    });
    const s = setup(tab);
    const done = await run(s, 'similar', { depth: 2, limit: 4 });
    expect(done.summary).toMatchObject({ collected: 4, profiles: 2, stop: 'limit' });
    expect(tab.count('navigate')).toBe(2);
    expect(sourcesOf(s, done.id).slice(3)).toEqual([[suggestedId(1), suggestedId(10)], [suggestedId(1), suggestedId(2)]]);
    // O 1º nível sozinho enche o teto: nada é aberto.
    const tab2 = new FakeDiscoverTab(rootWith({ suggested: suggestedBody([1, 2, 3]) }));
    const s2 = setup(tab2);
    expect((await run(s2, 'similar', { depth: 2, limit: 3 })).summary).toMatchObject({ collected: 3, profiles: 1, stop: 'limit' });
    expect(tab2.count('navigate')).toBe(1);
  });

  it('profundidade 2: sugerida que não abre ou sem lista só conta; o job segue até o fim', async () => {
    const tab = new FakeDiscoverTab({
      ...rootWith({ suggested: suggestedBody([1, 2, 3]) }), ...person(2), ...person(3, { suggested: suggestedBody([10]) }),
    });
    const s = setup(tab);
    const done = await run(s, 'similar', { depth: 2, limit: 50 });
    expect(done.summary).toMatchObject({ collected: 4, profiles: 4, missing: 1, withoutSuggestions: 1, stop: 'end' });
    expect(s.store.profileLookups([suggestedHandle(1)])[0]).toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('a resposta atrasada do perfil anterior nunca vira sugestão do seguinte', async () => {
    const tab = new FakeDiscoverTab({
      ...rootWith({ suggested: suggestedBody([1, 2]) }),
      ...person(1, { suggested: suggestedBody([80, 81]), suggestedLate: true }), ...person(2, { suggested: suggestedBody([10]) }),
    });
    const s = setup(tab);
    const done = await run(s, 'similar', { depth: 2, limit: 50 });
    // As de 1 chegam durante a visita a 2: não são de 2, e 1 fica sem lista.
    expect(done.summary).toMatchObject({ collected: 3, withoutSuggestions: 1 });
    expect(sourcesOf(s, done.id)).toEqual([[ROOT_ID, suggestedId(1)], [ROOT_ID, suggestedId(2)], [suggestedId(2), suggestedId(10)]]);
  });

  it('perfil já visto neste documento (cache do Relay): vale a lista da visita dele, não a de outro perfil; uma lista nova vale mais', async () => {
    const profiles = {
      ...rootWith({ suggested: suggestedBody([1, 2]) }), outra_conta: { id: '1000000099', suggested: suggestedBody([70, 71]) },
      sem_lista: { id: '1000000098' },
    };
    const tab = new FakeDiscoverTab(profiles);
    tab.visit('sem_lista');
    tab.visit(ROOT_HANDLE);
    tab.visit('outra_conta');
    const s = setup(tab);
    expect(sourcesOf(s, (await run(s, 'similar', { depth: 1, limit: 100 })).id)).toEqual([[ROOT_ID, suggestedId(1)], [ROOT_ID, suggestedId(2)]]);
    // O perfil em cache que nunca teve lista não fica com a do perfil visto depois dele.
    expect((await run(s, 'similar', { handle: 'sem_lista', depth: 1, limit: 100 })).summary).toMatchObject({ collected: 0, code: ErrorCode.SUGGESTIONS_UNAVAILABLE });
    const again = new FakeDiscoverTab({ ...profiles, ...rootWith({ suggested: suggestedBody([1, 2]), suggestedAgain: suggestedBody([3]) }) });
    again.visit(ROOT_HANDLE);
    again.visit('outra_conta');
    const s2 = setup(again);
    expect(sourcesOf(s2, (await run(s2, 'similar', { depth: 1, limit: 100 })).id)).toEqual([[ROOT_ID, suggestedId(3)]]);
  });

  it('sem lista: vazia = NO_SUGGESTIONS; não chegou = SUGGESTIONS_UNAVAILABLE; perfil inexistente = NOT_FOUND', async () => {
    const s = setup(new FakeDiscoverTab({
      ...rootWith({ suggested: suggestedBody([]) }), calada: { id: '1000000002' }, privada: { id: '1000000003', isPrivate: true, suggested: suggestedBody([1]) },
    }));
    expect((await run(s, 'similar', { depth: 1, limit: 10 })).summary).toMatchObject({ collected: 0, stop: 'end', code: ErrorCode.NO_SUGGESTIONS });
    expect((await run(s, 'similar', { handle: 'calada', depth: 1, limit: 10 })).summary).toMatchObject({ stop: 'stalled', code: ErrorCode.SUGGESTIONS_UNAVAILABLE });
    expect((await run(s, 'similar', { handle: 'conta_inexistente', depth: 1, limit: 10 })).summary).toMatchObject({ stop: 'not_found', code: ErrorCode.NOT_FOUND, profiles: 0 });
    // Perfil privado: as sugeridas valem mesmo sem ver os posts.
    expect((await run(s, 'similar', { handle: 'privada', depth: 1, limit: 10 })).summary).toMatchObject({ collected: 1, stop: 'end' });
  });

  it('orçamento do dia no meio da profundidade 2: termina com o que tem (budget); o da hora espera e continua', async () => {
    const profiles = { ...rootWith({ suggested: suggestedBody([1, 2]) }), ...person(1, { suggested: suggestedBody([10]) }), ...person(2, { suggested: suggestedBody([11]) }) };
    const tab = new FakeDiscoverTab(profiles);
    const s = setup(tab);
    tab.navigateError = { from: 3, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt: s.clock.now() + 5 * 3_600_000 };
    const done = await run(s, 'similar', { depth: 2, limit: 50 });
    expect(done.summary).toMatchObject({ collected: 3, profiles: 2, stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, retryAt: tab.navigateError.retryAt });
    const tab2 = new FakeDiscoverTab(profiles);
    const s2 = setup(tab2);
    tab2.navigateError = { from: 3, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt: s2.clock.now() + 60_000 };
    const job = start(s2, 'similar', { depth: 2, limit: 50 });
    await reaches(s2, job, 'waiting');
    tab2.navigateError = null;
    await s2.clock.advance(61_000);
    expect((await reaches(s2, job, 'done')).summary).toMatchObject({ collected: 4, profiles: 3, stop: 'end' });
    expect(tab2.paths().at(-1)).toBe('/' + suggestedHandle(2) + '/');
  });

  it('params: depth 1 ou 2, tetos, maxProfiles só com depth 2', () => {
    const ok = (p: unknown) => similarParamsSchema.safeParse(p).success;
    expect(similarParamsSchema.parse({ handle: 'Conta_Exemplo', depth: 1, limit: 5 })).toEqual({ handle: 'conta_exemplo', depth: 1, limit: 5 });
    expect(ok({ handle: 'a', depth: 2, limit: SIMILAR_MAX_ACCOUNTS, maxProfiles: SIMILAR_MAX_PROFILES })).toBe(true);
    for (const bad of [
      { handle: 'a', depth: 2 }, { handle: 'a', depth: 3, limit: 5 }, { handle: 'a', depth: 1, limit: 0 }, { handle: 'a', depth: 1, limit: SIMILAR_MAX_ACCOUNTS + 1 },
      { handle: 'a', depth: 1, limit: 5, maxProfiles: 2 }, { handle: 'a', depth: 2, limit: 5, maxProfiles: SIMILAR_MAX_PROFILES + 1 },
      { handle: 'explore', depth: 1, limit: 5 }, { handle: 'a', depth: 1, limit: 5, x: 1 },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('job tagged', () => {
  const pages = [taggedBody(range(1, 12), true), taggedBody(range(13, 24), true), taggedBody(range(25, 30), false)];

  it('uma página por rolagem até o limit; posts com o dono real, arestas tagged; sem profile_lookups', async () => {
    const tab = new FakeDiscoverTab(rootWith({ tagged: pages, suggested: suggestedBody([1]) }));
    const s = setup(tab);
    const done = await run(s, 'tagged', { limit: 15 });
    expect(done.summary).toMatchObject({
      limit: 15, collected: 15, images: 5, reels: 5, carousels: 5, owners: 5, pages: 2, scrolls: 1, maxScrolls: defaultTaggedScrolls(15), warnings: 0, stop: 'limit',
    });
    expect(done.progress).toEqual({ done: 15, total: 15, unit: 'posts' });
    expect(tab.paths()).toEqual(['/' + ROOT_HANDLE + '/tagged/']);
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params)).toEqual([{ target: 'profile_tagged', steps: 2 }]);
    expect(s.store.jobPosts(done.id).map((p) => p.id)).toEqual(range(1, 15).map(taggedId));
    expect(s.store.getPost(taggedId(4))).toMatchObject({ owner_id: taggedId(4).split('_')[1], taken_at: null });
    expect(s.store.edges('tagged', taggedId(1))).toEqual([expect.objectContaining({ src_id: ROOT_ID, source_job_id: done.id, position: null })]);
    // Esta página não traz a grade: get_profile não fica fresco por ela.
    expect(s.store.profileLookups([ROOT_HANDLE])).toEqual([]);
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [ROOT_HANDLE, ROOT_ID, taggedCode(1), 'Legenda']) {
      for (const text of [JSON.stringify(done.summary), s.logs.join('\n'), audit]) expect(text).not.toContain(secret);
    }
  });

  it('fim da lista (end), sem nenhuma marcação, e o teto de rolagens (budget)', async () => {
    const s = setup(new FakeDiscoverTab({ ...rootWith({ tagged: pages }), vazia: { id: '1000000002', tagged: [taggedBody([], false)] } }));
    expect((await run(s, 'tagged', { limit: 200 })).summary).toMatchObject({ collected: 30, scrolls: 2, stop: 'end' });
    expect((await run(s, 'tagged', { handle: 'vazia', limit: 200 })).summary).toMatchObject({ collected: 0, scrolls: 0, stop: 'end' });
    const s2 = setup(new FakeDiscoverTab(rootWith({ tagged: pages })));
    const capped = await run(s2, 'tagged', { limit: 200, maxScrolls: 1 });
    expect(capped.summary).toMatchObject({ collected: 24, scrolls: 1, stop: 'budget' });
    expect(capped.summary).not.toHaveProperty('code');
  });

  it('a aba já vista neste documento, com outra aberta depois: só as páginas dela', async () => {
    const tab = new FakeDiscoverTab({ ...rootWith({ tagged: pages }), outra_conta: { id: '1000000099', tagged: [taggedBody(range(101, 112), true), taggedBody(range(113, 120), false)] } });
    const s = setup(tab);
    tab.visit(ROOT_HANDLE, 'tagged/');
    expect((await run(s, 'tagged', { handle: 'outra_conta', limit: 200 })).summary).toMatchObject({ collected: 20, stop: 'end' });
    const done = await run(s, 'tagged', { limit: 200 });
    expect(done.summary).toMatchObject({ collected: 30, stop: 'end' });
    expect(s.store.jobPosts(done.id).map((p) => p.id)).toEqual(range(1, 30).map(taggedId));
  });

  it('visitas alternadas no mesmo documento, com o perfil e a lista no cache: cada pedido só com os posts da própria conta', async () => {
    const outra = [taggedBody(range(101, 112), true), taggedBody(range(113, 124), true), taggedBody(range(125, 130), false)];
    const tab = new FakeDiscoverTab({ ...rootWith({ tagged: pages }), outra_conta: { id: '1000000099', tagged: outra } });
    const s = setup(tab);
    // As duas páginas de perfil abertas antes de qualquer aba de marcados: depois só o cache.
    tab.visit(ROOT_HANDLE);
    tab.visit('outra_conta');
    const ids = async (handle: string, limit: number) => s.store.jobPosts((await run(s, 'tagged', { handle, limit })).id, { limit: 500 }).map((p) => p.id);
    expect(await ids(ROOT_HANDLE, 12)).toEqual(range(1, 12).map(taggedId));
    expect(await ids('outra_conta', 12)).toEqual(range(101, 112).map(taggedId));
    expect(await ids('outra_conta', 20)).toEqual(range(101, 120).map(taggedId));
    expect(await ids(ROOT_HANDLE, 200)).toEqual(range(1, 30).map(taggedId));
  });

  it('job pausado que volta com a aba na lista de outra conta: reabre a sua e nunca coleta a outra', async () => {
    const tab = new FakeDiscoverTab({ ...rootWith({ tagged: pages }), outra_conta: { id: '1000000099', tagged: [taggedBody(range(101, 112), true), taggedBody(range(113, 124), false)] } });
    const s = setup(tab);
    tab.scrollHidden = true;
    const job = start(s, 'tagged', { limit: 200 });
    await reaches(s, job, 'paused');
    tab.scrollHidden = false;
    expect((await run(s, 'tagged', { handle: 'outra_conta', limit: 200 })).summary).toMatchObject({ collected: 24, stop: 'end' });
    s.q.resume(job.id);
    expect((await reaches(s, job, 'done')).summary).toMatchObject({ collected: 30, stop: 'end' });
    expect(s.store.jobPosts(job.id).map((p) => p.id)).toEqual(range(1, 30).map(taggedId));
    expect(s.store.edges('tagged', taggedId(101)).map((e) => e.src_id)).toEqual(['1000000099']);
    expect(tab.paths().at(-1)).toBe('/' + ROOT_HANDLE + '/tagged/');
  });

  it('a lista que nunca fica onde se espera: para (stalled) depois de poucas reaberturas', async () => {
    const tab = new FakeDiscoverTab(rootWith({ tagged: pages }));
    tab.wrongPageFrom = 2;
    const s = setup(tab);
    const done = await run(s, 'tagged', { limit: 200 });
    expect(done.summary).toMatchObject({ collected: 24, stop: 'stalled' });
    expect(tab.count('navigate')).toBeLessThanOrEqual(1 + TAGGED_MAX_REOPENS);
  });

  it('extensão sem targetId (anterior à sessão 4.4): nada é creditado a ninguém', async () => {
    const tab = new FakeDiscoverTab(rootWith({ tagged: pages, suggested: suggestedBody([1]) }));
    tab.noTargetId = true;
    const s = setup(tab);
    expect((await run(s, 'tagged', { limit: 20 })).summary).toMatchObject({ collected: 0, stop: 'stalled' });
    expect((await run(s, 'similar', { depth: 1, limit: 20 })).summary).toMatchObject({ collected: 0, code: ErrorCode.SUGGESTIONS_UNAVAILABLE });
  });

  it('a aba recarrega ou sai da lista no meio: abre de novo e continua sem repetir', async () => {
    const tab = new FakeDiscoverTab(rootWith({ tagged: pages }));
    tab.beforeScroll = (n) => {
      if (n === 1) tab.leave();
      if (n === 3) tab.reload();
    };
    const s = setup(tab);
    const done = await run(s, 'tagged', { limit: 200, maxScrolls: 20 });
    expect(done.summary).toMatchObject({ collected: 30, stop: 'end' });
    expect(tab.count('navigate')).toBeGreaterThanOrEqual(3);
    expect(s.store.jobPosts(done.id).map((p) => p.id)).toEqual(range(1, 30).map(taggedId));
  });

  it('aba escondida pausa (TAB_HIDDEN); lista que para com a aba visível = stalled; perfil privado e inexistente', async () => {
    const tab = new FakeDiscoverTab({
      ...rootWith({ tagged: pages.slice(0, 1) }), privada: { id: '1000000003', isPrivate: true }, sem_lista: { id: '1000000004' },
    });
    const s = setup(tab);
    tab.scrollHidden = true;
    const job = start(s, 'tagged', { limit: 20 });
    expect(await reaches(s, job, 'paused')).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });
    tab.scrollHidden = false;
    s.q.resume(job.id);
    // Só há uma página: três rolagens vazias com a aba visível.
    expect((await reaches(s, job, 'done')).summary).toMatchObject({ collected: 12, scrolls: 3, stop: 'stalled' });
    expect((await run(s, 'tagged', { handle: 'sem_lista', limit: 20 })).summary).toMatchObject({ collected: 0, stop: 'stalled' });
    expect((await run(s, 'tagged', { handle: 'privada', limit: 20 })).summary).toMatchObject({ stop: 'private', code: ErrorCode.PRIVATE });
    expect((await run(s, 'tagged', { handle: 'conta_inexistente', limit: 20 })).summary).toMatchObject({ stop: 'not_found', code: ErrorCode.NOT_FOUND });
    expect(taggedParamsSchema.safeParse({ handle: 'a', limit: 201 }).success).toBe(false);
  });
});

describe('similar_list e posts_list', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });
  async function finished(type: string, params: Record<string, unknown>): Promise<string> {
    const r = td!.daemon.jobs.start(type, params);
    if (!r.ok) throw new Error(r.code);
    await until(() => td!.daemon.jobs.get(r.job.id)!.status === 'done', 'done');
    return r.job.id;
  }

  it('contas com profundidade e origem, paginadas; posts marcados com o dono e a data estimada; tipo errado = BAD_REQUEST', async () => {
    td = await startTestDaemon();
    const tab = new FakeDiscoverTab({
      ...rootWith({ suggested: suggestedBody([1, 2]), tagged: [taggedBody([1, 2, 3], false)] }), ...person(1, { suggested: suggestedBody([2, 10]) }),
      ...person(2, { suggested: suggestedBody([10]) }),
    });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const similar = await finished('similar', { handle: ROOT_HANDLE, depth: 2, limit: 50 });
    const tagged = await finished('tagged', { handle: ROOT_HANDLE, limit: 10 });
    const call = async (m: string, p: unknown): Promise<any> => (await rpcCall(td!.port, td!.token, m, p)).json;
    const all = await call(Method.similar_list, { jobId: similar });
    expect(all.result).toMatchObject({ total: 3, job: { type: 'similar', status: 'done' } });
    expect(all.result.ageMs).toBeGreaterThanOrEqual(0);
    expect(all.result.accounts.map((a: any) => [a.username, a.depth, a.from, a.followers])).toEqual([
      // As duas foram abertas na profundidade 2: o perfil do fixture traz os seguidores.
      [suggestedHandle(1), 1, [ROOT_HANDLE], 12345], [suggestedHandle(2), 1, [ROOT_HANDLE, suggestedHandle(1)], 12345],
      [suggestedHandle(10), 2, [suggestedHandle(1), suggestedHandle(2)], null],
    ]);
    const page = await call(Method.similar_list, { jobId: similar, offset: 1, limit: 1 });
    expect(page.result.accounts.map((a: any) => a.username)).toEqual([suggestedHandle(2)]);
    const posts = await call(Method.posts_list, { jobId: tagged });
    expect(posts.result).toMatchObject({ total: 3, olderThanSince: 0 });
    expect(posts.result.posts.map((p: any) => [p.shortcode, p.type, p.takenAtEstimated, p.takenAt !== null])).toEqual([
      [taggedCode(1), 'image', true, true], [taggedCode(2), 'reel', true, true], [taggedCode(3), 'carousel', true, true],
    ]);
    expect(posts.result.posts[0].ownerUsername).toMatch(/^conta_marcou_/);
    expect((await call(Method.similar_list, { jobId: tagged })).error.code).toBe(ErrorCode.BAD_REQUEST);
    expect((await call(Method.posts_list, { jobId: similar })).error.code).toBe(ErrorCode.BAD_REQUEST);
    expect((await call(Method.similar_list, { jobId: '00000000-0000-4000-8000-000000000000' })).error.code).toBe(ErrorCode.NOT_FOUND);
  });
});

// Seguidores e seguindo (sessão 4.3): os jobs 'followers' e 'following', o teto de pessoas do dia, a retomada, as paradas e
// connections_list, com o daemon de verdade e a aba simulada (fake-connections-tab.ts). Handles, ids e números inventados.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECTIONS_PER_DAY, ErrorCode, Method } from '@insta/shared';
import { CONNECTIONS_MAX_REOPENS, MIGRATIONS, SCHEMA_VERSION, Store, connectionsParamsSchema, defaultConnectionScrolls, openDatabase, resolvePeople } from '../src/index';
import type { GovernorConfig, JobRecord, JobStatus } from '../src/index';
import { FakeClock, TEST_ACCOUNT, TEST_EPOCH, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import { tempDir, teardown, until } from './comments-setup';
import { FakeConnectionsTab, OTHER_HANDLE, OTHER_ID, OWNER_HANDLE, OWNER_ID, handleOf, listBody, listUrl, range, uid } from './fake-connections-tab';
import type { FakeProfile, ListName } from './fake-connections-tab';

// Vários testes daqui sobem mais de um daemon.
vi.setConfig({ testTimeout: 30_000 });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await teardown();
});

interface Options {
  config?: (c: GovernorConfig) => void;
  clock?: FakeClock;
  dirs?: { configDir: string; dataDir: string };
}
/** Daemon de teste com a aba simulada. dirs e clock repetidos: outro daemon sobre o mesmo banco. */
async function setup(tab: FakeConnectionsTab, opts: Options = {}) {
  const clock = opts.clock ?? new FakeClock();
  const dirs = opts.dirs ?? { configDir: tempDir(), dataDir: tempDir() };
  const governorConfig = testGovernorConfig();
  opts.config?.(governorConfig);
  const td = await startTestDaemon({ ...dirs, governorConfig, clock });
  const close = async () => {
    const i = closers.indexOf(close);
    if (i < 0) return;
    closers.splice(i, 1);
    await td.close();
  };
  closers.push(close);
  const ext = await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  return { td, tab, ext, clock, dirs, close };
}
type S = Awaited<ReturnType<typeof setup>>;

const get = (s: S, id: string): JobRecord => s.td.daemon.jobs.get(id)!;
function start(s: S, type: string, params: Record<string, unknown>): string {
  const r = s.td.daemon.jobs.start(type, params);
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job.id;
}
async function reaches(s: S, id: string, status: JobStatus): Promise<JobRecord> {
  await until(() => get(s, id).status === status, () => status + ' (está ' + get(s, id).status + ', ' + get(s, id).errorCode + ')');
  return get(s, id);
}
const ASK = { handle: OWNER_HANDLE, limit: 200 };
const run = (s: S, list: ListName, params: Record<string, unknown> = ASK) => reaches(s, start(s, list, params), 'done');
function resume(s: S, id: string): void {
  const r = s.td.daemon.jobs.resume(id);
  if (!r.ok) throw new Error('resume falhou: ' + r.code);
}
const rpc = async (s: S, method: string, params: unknown): Promise<any> => (await rpcCall(s.td.port, s.td.token, method, params)).json;
const rows = <T = Record<string, unknown>>(s: S, sql: string): T[] => s.td.daemon.db.sql.prepare(sql).all() as T[];
const ids = (s: S, id: string, list: ListName = 'followers'): string[] => s.td.daemon.store.jobConnections(id, list, { limit: 1_000 }).map((r) => r.id);
/** Toda aresta 'follows' do banco, como [quem segue, quem é seguido]. */
const follows = (s: S): string[] => rows<{ src_id: string; dst_id: string }>(s, "SELECT src_id, dst_id FROM edges WHERE kind = 'follows'").map((r) => r.src_id + '>' + r.dst_id).sort();
const used = async (s: S): Promise<number> => (await rpc(s, Method.limits, {})).result.connections.used;
const gestureUse = (s: S) => Object.fromEntries(Object.entries(s.td.daemon.governor.limits().classes).map(([k, c]) => [k, c.day.used]));

const owner = (over: Partial<FakeProfile> = {}): FakeProfile => ({ handle: OWNER_HANDLE, id: OWNER_ID, followers: range(1, 1_000), following: range(1, 30), ...over });
const tabOf = (over: Partial<FakeProfile> = {}, ...more: FakeProfile[]) => new FakeConnectionsTab([owner(over), ...more]);

describe('jobs followers e following', () => {
  it('veio tudo: end, a ordem do Instagram, e a direção da aresta de cada lista (nunca misturada)', async () => {
    // 20 a 30 estão nas duas listas.
    const tab = tabOf({ followers: range(1, 30), following: range(20, 45) });
    const s = await setup(tab);
    const a = await run(s, 'followers');
    expect(a.summary).toMatchObject({ limit: 200, shown: 30, collected: 30, truncated: false, limited: false, stop: 'end', pages: 3, rows: 30, scrolls: 2, reopens: 0, warnings: 0 });
    expect(a.summary).not.toHaveProperty('code');
    expect(a.progress).toEqual({ done: 30, total: 30, unit: 'pessoas' });
    expect(ids(s, a.id)).toEqual(range(1, 30).map(uid));
    expect(follows(s)).toEqual(range(1, 30).map((n) => uid(n) + '>' + OWNER_ID).sort());
    expect(tab.gestures()).toEqual([1, 1, 2]);
    expect(tab.calls.find((c) => c.method === 'navigate')!.params).toMatchObject({ url: 'https://www.instagram.com/' + OWNER_HANDLE + '/', load: true });
    expect(tab.calls.find((c) => c.method === 'connections_open')!.params).toEqual({ handle: OWNER_HANDLE, list: 'followers', count: 30 });
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params)).toEqual([1, 2].map(() => ({ target: 'profile_followers', steps: 1 })));

    const b = await run(s, 'following');
    expect(b.summary).toMatchObject({ shown: 26, collected: 26, truncated: false, stop: 'end' });
    expect(ids(s, b.id, 'following')).toEqual(range(20, 45).map(uid));
    expect(ids(s, a.id)).toEqual(range(1, 30).map(uid));
    expect(tab.scrolls('profile_following')).toBe(2);
    expect(follows(s)).toEqual([...range(1, 30).map((n) => uid(n) + '>' + OWNER_ID), ...range(20, 45).map((n) => OWNER_ID + '>' + uid(n))].sort());
    expect(s.td.daemon.store.jobConnectionTotal(a.id)).toBe(30);
    expect(s.td.daemon.store.jobConnectionTotal(b.id)).toBe(26);
    // Nenhum handle nem id no resumo, no log e na auditoria.
    const written = JSON.stringify([a.summary, b.summary]) + s.td.logs.join('\n') + JSON.stringify(rows(s, 'SELECT * FROM audit'));
    for (const secret of [OWNER_HANDLE, OWNER_ID, uid(12), handleOf(12)]) expect(written).not.toContain(secret);
  });

  it('lista de outra conta, a outra lista, busca no diálogo e página fora da cadeia: nunca entram nem atrapalham', async () => {
    const tab = tabOf({ followers: range(1, 30) });
    const noise = () => {
      tab.arrive(listUrl(OTHER_ID, 'followers'), listBody(range(900, 911), { next: 'c911' }));
      tab.arrive(listUrl(OWNER_ID, 'following'), listBody(range(920, 931), { list: 'following' }));
      tab.arrive(listUrl(OWNER_ID, 'followers', { query: 'abc' }), listBody(range(940, 945)));
      tab.arrive(listUrl(OWNER_ID, 'followers', { maxId: 'c999' }), listBody(range(960, 965)));
    };
    tab.afterNavigate = noise;
    tab.beforeScroll = noise;
    const s = await setup(tab);
    const done = await run(s, 'followers');
    expect(done.summary).toMatchObject({ collected: 30, pages: 3, rows: 30, scrolls: 2, reopens: 0, stop: 'end' });
    expect(ids(s, done.id)).toEqual(range(1, 30).map(uid));
    expect(follows(s)).toHaveLength(30);
    expect(tab.gestures()).toEqual([1, 1, 2]);
  });

  it('limit: 200 de 1000 são 200 pessoas distintas, com truncated', async () => {
    const tab = tabOf();
    const s = await setup(tab);
    const done = await run(s, 'followers');
    expect(done.summary).toMatchObject({ shown: 1_000, collected: 200, truncated: true, limited: false, pages: 17, rows: 204, stop: 'limit' });
    expect(done.progress).toEqual({ done: 200, total: 200, unit: 'pessoas' });
    expect(ids(s, done.id)).toEqual(range(1, 200).map(uid));
    expect(new Set(follows(s)).size).toBe(200);
    expect(tab.gestures()).toEqual([1, 1, 16]);
  });

  it('cortada pelo Instagram (limited), encerrada sem aviso (cut) e perfil com 0', async () => {
    const limited = await run(await setup(tabOf({ followers: range(1, 45), shownFollowers: 300, limitAfter: 45 })), 'followers');
    expect(limited.summary).toMatchObject({ shown: 300, collected: 45, truncated: true, limited: true, stop: 'limited' });
    const following = await run(await setup(tabOf({ following: range(1, 14), shownFollowing: 90, limitAfter: 14 })), 'following');
    expect(following.summary).toMatchObject({ shown: 90, collected: 14, limited: true, stop: 'limited' });
    const cut = await run(await setup(tabOf({ followers: range(1, 100), shownFollowers: 103, cutAfter: 100 })), 'followers');
    expect(cut.summary).toMatchObject({ shown: 103, collected: 100, truncated: true, limited: false, stop: 'cut' });
    const zero = tabOf({ followers: [] });
    expect((await run(await setup(zero), 'followers')).summary).toMatchObject({ shown: 0, collected: 0, truncated: false, stop: 'end' });
    expect(zero.gestures()).toEqual([1, 0, 0]);
  });

  it('privado que a conta não segue: PRIVATE sem abrir nada; seguido, lê; inexistente e sem o contador', async () => {
    const closed = tabOf({ isPrivate: true, followed: false });
    const a = await run(await setup(closed), 'followers');
    expect(a.summary).toMatchObject({ collected: 0, stop: 'private', code: ErrorCode.PRIVATE });
    expect(closed.gestures()).toEqual([1, 0, 0]);

    const open = await run(await setup(tabOf({ isPrivate: true, followed: true, followers: range(1, 5) })), 'followers');
    expect(open.summary).toMatchObject({ collected: 5, stop: 'end' });

    const gone = new FakeConnectionsTab([]);
    const b = await run(await setup(gone), 'followers');
    expect(b.summary).toMatchObject({ shown: null, collected: 0, truncated: null, stop: 'not_found', code: ErrorCode.NOT_FOUND });
    expect(gone.gestures()).toEqual([1, 0, 0]);

    const bare = tabOf();
    bare.refuse['connections_open'] = { from: 1, code: ErrorCode.NO_LIST };
    const c = await run(await setup(bare), 'followers');
    expect(c.summary).toMatchObject({ shown: 1_000, collected: 0, truncated: true, stop: 'no_list', code: ErrorCode.NO_LIST });
    // Uma página limpa antes de desistir.
    expect(bare.gestures()).toEqual([2, 2, 0]);
  });

  it('o próprio perfil, mesmo privado, é lido; pausou com o diálogo já aberto: página limpa, e não no_list', async () => {
    const mine = new FakeConnectionsTab([owner({ id: TEST_ACCOUNT.id, followers: range(1, 5), isPrivate: true })]);
    expect((await run(await setup(mine), 'followers')).summary).toMatchObject({ collected: 5, stop: 'end' });

    const tab = tabOf({ followers: range(1, 5) });
    tab.refuse['connections_open'] = { from: 1, code: ErrorCode.NO_LIST };
    tab.afterNavigate = (n) => { if (n === 2) delete tab.refuse['connections_open']; };
    expect((await run(await setup(tab), 'followers')).summary).toMatchObject({ collected: 5, reopens: 1, stop: 'end' });
  });

  it('clique sem resposta: recarrega e, se a conta passou a seguir o perfil, para com FOLLOW_CHANGED', async () => {
    for (const changed of [false, true]) {
      const p = owner({ followers: range(1, 5) });
      const tab = new FakeConnectionsTab([p]);
      tab.refuse['connections_open'] = { from: 1, code: ErrorCode.TIMEOUT };
      tab.afterNavigate = (n) => { if (n === 1) p.followed = changed; else delete tab.refuse['connections_open']; };
      const s = await setup(tab);
      const job = await reaches(s, start(s, 'followers', ASK), changed ? 'failed' : 'done');
      if (changed) expect(job.errorCode).toBe(ErrorCode.FOLLOW_CHANGED);
      else expect(job.summary).toMatchObject({ collected: 5, stop: 'end' });
      expect(tab.count('connections_open')).toBe(changed ? 1 : 2);
    }
  });

  it('params: handle em minúsculas, limit até 200; rolagens por abertura', () => {
    expect(connectionsParamsSchema.parse({ handle: 'Conta_Exemplo', limit: 1 })).toEqual({ handle: OWNER_HANDLE, limit: 1 });
    for (const bad of [{}, { handle: 'explore', limit: 1 }, { handle: 'a/b', limit: 1 }, { ...ASK, limit: 0 }, { ...ASK, limit: 201 }, { ...ASK, extra: 1 }]) {
      expect(connectionsParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect([1, 12, 200].map(defaultConnectionScrolls)).toEqual([8, 8, 40]);
  });
});

/** Teto de 120 pessoas; o relógio anda 1 s a cada rolagem, para a leitura mais antiga ser a do clique. */
const CEILING = (c: GovernorConfig) => { c.connectionsPerDay = 120; };
async function atCeiling(tab: FakeConnectionsTab) {
  const clock = new FakeClock();
  tab.beforeScroll = () => clock.setNow(clock.now() + 1_000);
  const s = await setup(tab, { clock, config: CEILING });
  const id = start(s, 'followers', ASK);
  await reaches(s, id, 'paused');
  tab.beforeScroll = null;
  return { s, id };
}

describe('teto de pessoas do dia', () => {
  it('pausa com 120 exatas, o cursor salvo e a hora; nunca retoma sozinho, e antes da hora nenhum gesto sai', async () => {
    const tab = tabOf();
    const { s, id } = await atCeiling(tab);
    const retryAt = TEST_EPOCH + DAY;
    expect(get(s, id)).toMatchObject({ status: 'paused', pauseReason: ErrorCode.CONNECTIONS_DAY_LIMIT, errorCode: ErrorCode.CONNECTIONS_DAY_LIMIT, retryAt });
    expect((get(s, id).cursor as { ids: string[] }).ids).toEqual(range(1, 120).map(uid));
    expect(ids(s, id)).toEqual(range(1, 120).map(uid));
    expect(tab.gestures()).toEqual([1, 1, 9]);
    expect((await rpc(s, Method.limits, {})).result.connections).toEqual({ perDay: 120, used: 120, remaining: 0, nextAt: expect.any(Number) });

    await s.clock.advance(HOUR);
    resume(s, id);
    await reaches(s, id, 'paused');
    expect(get(s, id)).toMatchObject({ errorCode: ErrorCode.CONNECTIONS_DAY_LIMIT, retryAt });
    expect(tab.gestures()).toEqual([1, 1, 9]);
    // Com a página recarregada, nem o perfil é aberto.
    tab.reload();
    resume(s, id);
    await reaches(s, id, 'paused');
    // Abrir a lista de novo pede mais espaço que rolar: a hora é a da leitura que o libera.
    expect(get(s, id).errorCode).toBe(ErrorCode.CONNECTIONS_DAY_LIMIT);
    expect(get(s, id).retryAt! - retryAt).toBeGreaterThanOrEqual(0);
    expect(get(s, id).retryAt! - retryAt).toBeLessThan(HOUR);
    expect(tab.gestures()).toEqual([1, 1, 9]);
    expect((get(s, id).cursor as { ids: string[] }).ids).toHaveLength(120);

    await s.clock.advance(2 * DAY);
    await new Promise((r) => setTimeout(r, 30));
    expect(get(s, id).status).toBe('paused');
    expect(tab.gestures()).toEqual([1, 1, 9]);
  });

  it('soma as duas listas; um job novo com o teto cheio não abre o perfil; um daemon novo não zera a conta', async () => {
    const tab = tabOf({ following: range(2_001, 2_100) });
    const clock = new FakeClock();
    const a = await setup(tab, { clock, config: CEILING });
    expect((await run(a, 'followers', { ...ASK, limit: 60 })).summary).toMatchObject({ collected: 60, stop: 'limit' });
    expect(await used(a)).toBe(60);
    expect((await run(a, 'following', { ...ASK, limit: 60 })).summary).toMatchObject({ collected: 60, stop: 'limit' });
    expect(await used(a)).toBe(120);
    const before = tab.gestures();
    const job = await reaches(a, start(a, 'followers', { ...ASK, limit: 10 }), 'paused');
    expect(job).toMatchObject({ errorCode: ErrorCode.CONNECTIONS_DAY_LIMIT, retryAt: TEST_EPOCH + DAY });
    expect(tab.gestures()).toEqual(before);
    await a.close();

    const b = await setup(tab, { clock, config: CEILING, dirs: a.dirs });
    expect(await used(b)).toBe(120);
    expect(await reaches(b, start(b, 'following', { ...ASK, limit: 11 }), 'paused')).toMatchObject({ errorCode: ErrorCode.CONNECTIONS_DAY_LIMIT });
    expect(tab.gestures()).toEqual(before);
  });

  it('sem espaço para uma lista limitada inteira (50 numa resposta só), a lista nem abre; rolar ainda pode', async () => {
    const tab = tabOf({ following: range(2_001, 2_049) });
    const s = await setup(tab, { config: CEILING });
    await run(s, 'followers', { ...ASK, limit: 72 });
    expect(await used(s)).toBe(72);
    const before = tab.gestures();
    expect(await reaches(s, start(s, 'following', ASK), 'paused')).toMatchObject({ errorCode: ErrorCode.CONNECTIONS_DAY_LIMIT });
    expect(tab.gestures()).toEqual(before);
    // Um teto configurado menor que 50 ainda serve, com ele inteiro.
    const low = tabOf({ followers: range(1, 20) });
    expect((await run(await setup(low, { config: (c) => void (c.connectionsPerDay = 30) }), 'followers')).summary).toMatchObject({ collected: 20, stop: 'end' });
  });

  it('conta toda resposta que passa pelo daemon, de qualquer leitor, e cada uma só uma vez', async () => {
    const tab = tabOf();
    const s = await setup(tab);
    tab.arrive(listUrl(OTHER_ID, 'followers'), listBody(range(1, 12), { next: 'c12' }));
    expect(await used(s)).toBe(0);
    for (let i = 0; i < 2; i++) expect((await rpc(s, Method.net_responses, {})).ok).toBe(true);
    expect(await used(s)).toBe(12);
    expect((await rpc(s, Method.net_wait, { filter: { path: '/api/v1/friendships/' }, afterSeq: 0, pageId: tab.pageId })).ok).toBe(true);
    expect(await used(s)).toBe(12);
    tab.arrive(listUrl(OTHER_ID, 'following'), listBody(range(20, 24), { list: 'following' }));
    await rpc(s, Method.net_responses, {});
    expect(await used(s)).toBe(17);
    expect((await rpc(s, Method.limits, {})).result.connections).toMatchObject({ perDay: CONNECTIONS_PER_DAY, remaining: CONNECTIONS_PER_DAY - 17, nextAt: null });
  });

  it('o teto diário de gestos (connections_scroll) também pausa com CONNECTIONS_DAY_LIMIT e a hora', async () => {
    const tab = tabOf();
    const s = await setup(tab, { config: (c) => Object.assign(c.classes.connections_scroll, { perHour: 3, perDay: 3 }) });
    const job = await reaches(s, start(s, 'followers', ASK), 'paused');
    expect(job).toMatchObject({ pauseReason: ErrorCode.CONNECTIONS_DAY_LIMIT, errorCode: ErrorCode.CONNECTIONS_DAY_LIMIT, retryAt: TEST_EPOCH + DAY });
    expect(ids(s, job.id)).toHaveLength(36);
    expect(tab.gestures()).toEqual([1, 1, 2]);
  });

  it('o teto de gestos do dia pausa também quando a hora de voltar está perto; o de page_view não é desta classe', async () => {
    const tab = tabOf();
    const s = await setup(tab, { config: (c) => Object.assign(c.classes.connections_scroll, { perHour: 3, perDay: 3 }) });
    expect((await run(s, 'followers', { ...ASK, limit: 30 })).summary).toMatchObject({ collected: 30 });
    await s.clock.advance(DAY - HOUR / 2);
    const job = await reaches(s, start(s, 'followers', ASK), 'paused');
    expect(job.errorCode).toBe(ErrorCode.CONNECTIONS_DAY_LIMIT);
    expect(job.retryAt! - s.clock.now()).toBeLessThan(HOUR);

    const views = await setup(tabOf(), { config: (c) => Object.assign(c.classes.page_view, { perHour: 0, perDay: 0 }) });
    const other = start(views, 'followers', ASK);
    await until(() => get(views, other).errorCode !== null, 'recusa');
    expect(get(views, other).errorCode).toBe(ErrorCode.BUDGET_EXHAUSTED);
  });

  it('páginas que ninguém leu contam antes de a aba sair da lista; uma resposta que o parser não entende conta como uma página', async () => {
    const tab = tabOf();
    const s = await setup(tab);
    const id = start(s, 'followers', ASK);
    // Cancelado no meio de uma rolagem: a página chega e o job não a lê.
    tab.beforeScroll = (n) => { if (n === 2) s.td.daemon.jobs.cancel(id); };
    await reaches(s, id, 'cancelled');
    await until(() => tab.count('scroll') === 2 && tab.dialog?.pages === 3, 'a página da rolagem cancelada');
    tab.beforeScroll = null;
    await run(s, 'following', { ...ASK, limit: 12 });
    expect(await used(s)).toBe(3 * 12 + 12);

    tab.arrive(listUrl(OWNER_ID, 'followers'), JSON.stringify({ status: 'ok', people: [] }));
    await rpc(s, Method.net_responses, {});
    expect(await used(s)).toBe(5 * 12);
  });

  it('o teto por hora de gestos espera (waiting) e o job continua sozinho', async () => {
    const tab = tabOf();
    const s = await setup(tab, { config: (c) => Object.assign(c.classes.connections_scroll, { perHour: 3, perDay: 120 }) });
    const job = await reaches(s, start(s, 'followers', { ...ASK, limit: 60 }), 'waiting');
    expect(job).toMatchObject({ errorCode: ErrorCode.BUDGET_EXHAUSTED, retryAt: TEST_EPOCH + HOUR });
    expect(ids(s, job.id)).toHaveLength(36);
    await s.clock.advance(HOUR + 1_000);
    await reaches(s, job.id, 'done');
    expect(ids(s, job.id)).toEqual(range(1, 60).map(uid));
    expect(tab.gestures()).toEqual([1, 1, 4]);
  });
});

describe('retomada', () => {
  /** O mesmo banco num daemon com a config padrão (o teto deixa de encher). */
  async function raise(s: S) {
    await s.close();
    return setup(s.tab, { clock: s.clock, dirs: s.dirs });
  }
  const finished = async (s: S, id: string) => {
    resume(s, id);
    return reaches(s, id, 'done');
  };

  it('com a página ainda na lista: segue da página seguinte, sem navegar nem repetir', async () => {
    const { s: a, id } = await atCeiling(tabOf());
    const s = await raise(a);
    const done = await finished(s, id);
    expect(done.summary).toMatchObject({ collected: 200, pages: 17, rows: 204, reopens: 0, stop: 'limit' });
    expect(ids(s, id)).toEqual(range(1, 200).map(uid));
    expect(s.tab.gestures()).toEqual([1, 1, 16]);
  });

  it('com a página recarregada: abre de novo e lê do topo, sem repetir nem pular ninguém', async () => {
    const { s: a, id } = await atCeiling(tabOf());
    a.tab.reload();
    const s = await raise(a);
    const done = await finished(s, id);
    expect(done.summary).toMatchObject({ collected: 200, reopens: 1, stop: 'limit' });
    expect(ids(s, id)).toEqual(range(1, 200).map(uid));
    expect(follows(s)).toHaveLength(200);
    expect([s.tab.count('navigate'), s.tab.count('connections_open')]).toEqual([2, 2]);
  });

  it('seguidores novos no topo durante a pausa entram, e ninguém é pulado', async () => {
    const { s: a, id } = await atCeiling(tabOf());
    const list = [...range(5_001, 5_005), ...range(1, 1_000)];
    a.tab.profiles.get(OWNER_HANDLE)!.followers = list;
    a.tab.reload();
    const s = await raise(a);
    const done = await finished(s, id);
    expect(done.summary).toMatchObject({ shown: 1_005, collected: 200, stop: 'limit' });
    expect(ids(s, id).sort()).toEqual(list.slice(0, 200).map(uid).sort());
  });

  it('a aba em outro perfil, com os seguidores dele abertos: volta ao perfil certo e não credita ninguém do outro', async () => {
    const tab = tabOf({}, { handle: OTHER_HANDLE, id: OTHER_ID, followers: range(6_001, 6_100) });
    const { s: a, id } = await atCeiling(tab);
    tab.showList(OTHER_HANDLE, 'followers');
    const s = await raise(a);
    const done = await finished(s, id);
    expect(done.summary).toMatchObject({ collected: 200, reopens: 1, stop: 'limit' });
    expect(ids(s, id)).toEqual(range(1, 200).map(uid));
    expect(follows(s).every((e) => e.endsWith('>' + OWNER_ID))).toBe(true);
    expect(new URL(tab.url).pathname).toBe('/' + OWNER_HANDLE + '/');
  });

  for (const reload of [false, true]) {
    it('daemon reiniciado no meio do job (restart), ' + (reload ? 'com a página recarregada' : 'com a lista ainda aberta'), async () => {
      const tab = tabOf();
      let hang: () => void = () => {};
      const hanging = new Promise<void>((r) => { hang = r; });
      // A 3ª rolagem traz a página e a resposta dela nunca volta: o passo não é gravado.
      tab.afterScroll = (n) => (n === 3 ? new Promise<void>(() => hang()) : undefined);
      const a = await setup(tab);
      const id = start(a, 'followers', ASK);
      await hanging;
      await a.close();
      if (reload) tab.reload();
      const s = await setup(tab, { clock: a.clock, dirs: a.dirs });
      expect(get(s, id)).toMatchObject({ status: 'paused', pauseReason: 'restart' });
      expect(ids(s, id)).toHaveLength(36);
      const done = await finished(s, id);
      expect(done.summary).toMatchObject({ collected: 200, reopens: reload ? 1 : 0, stop: 'limit' });
      expect(ids(s, id)).toEqual(range(1, 200).map(uid));
      expect(tab.count('navigate')).toBe(reload ? 2 : 1);
    }, 20_000);
  }
});

describe('classe própria e paradas', () => {
  it('os jobs só gastam page_view e connections_scroll: nenhum list_scroll, nenhum follow', async () => {
    const tab = tabOf({ followers: range(1, 30), following: range(1, 20) });
    const s = await setup(tab);
    await run(s, 'followers');
    await run(s, 'following');
    const counts = gestureUse(s);
    expect(counts).toMatchObject({ page_view: 2, connections_scroll: 5, list_scroll: 0, follow: 0 });
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(7);
    expect(rows(s, 'SELECT DISTINCT class FROM audit WHERE class IS NOT NULL ORDER BY class')).toEqual([{ class: 'connections_scroll' }, { class: 'page_view' }]);
    expect(rows(s, "SELECT DISTINCT target FROM audit WHERE class = 'connections_scroll' ORDER BY target")).toEqual([{ target: 'profile_followers' }, { target: 'profile_following' }]);
  });

  it('pelo /rpc a rolagem destas listas pede connections_scroll e respeita o teto do dia; navigate nunca vai à lista', async () => {
    const tab = tabOf();
    tab.showList(OWNER_HANDLE, 'followers');
    const s = await setup(tab);
    expect((await rpc(s, Method.scroll, { target: 'profile_followers' })).ok).toBe(true);
    expect(gestureUse(s)).toMatchObject({ connections_scroll: 1, list_scroll: 0 });
    for (const path of ['followers', 'following']) {
      expect((await rpc(s, Method.navigate, { url: 'https://www.instagram.com/' + OWNER_HANDLE + '/' + path + '/' })).error.code).toBe(ErrorCode.BAD_REQUEST);
    }
    expect(tab.count('navigate')).toBe(0);

    const full = tabOf();
    const none = await setup(full, { config: (c) => { c.connectionsPerDay = 0; } });
    for (const target of ['profile_followers', 'profile_following']) {
      expect((await rpc(none, Method.scroll, { target })).error.code).toBe(ErrorCode.CONNECTIONS_DAY_LIMIT);
    }
    expect((await rpc(none, Method.connections_open, { handle: OWNER_HANDLE, list: 'followers', count: 1 })).error.code).toBe(ErrorCode.CONNECTIONS_DAY_LIMIT);
    expect(full.gestures()).toEqual([0, 0, 0]);
    expect(gestureUse(none)).toMatchObject({ connections_scroll: 0, list_scroll: 0 });

    const off = tabOf();
    const zero = await setup(off, { config: (c) => Object.assign(c.classes.connections_scroll, { perHour: 0, perDay: 0 }) });
    expect((await rpc(zero, Method.scroll, { target: 'profile_followers' })).error.code).toBe(ErrorCode.CONNECTIONS_DAY_LIMIT);
    expect(off.count('scroll')).toBe(0);
  });

  for (const code of [ErrorCode.FOLLOW_CHANGED, ErrorCode.UNEXPECTED_DIALOG]) {
    it(code + ': o job falha e nenhuma lista abre nem rola até um daemon novo; as curtidas seguem', async () => {
      const tab = tabOf({ followers: range(1, 5) });
      tab.refuse['connections_open'] = { from: 1, code };
      const s = await setup(tab);
      const job = await reaches(s, start(s, 'followers', ASK), 'failed');
      expect(job.errorCode).toBe(code);
      expect(tab.gestures()).toEqual([1, 1, 0]);
      for (const list of ['followers', 'following']) {
        expect((await rpc(s, Method.connections_open, { handle: OWNER_HANDLE, list, count: 5 })).error.code).toBe(code);
        expect((await rpc(s, Method.scroll, { target: 'profile_' + list })).error.code).toBe(code);
      }
      const other = await reaches(s, start(s, 'following', ASK), 'failed');
      expect(other.errorCode).toBe(code);
      expect(tab.gestures()).toEqual([1, 1, 0]);
      expect((await rpc(s, Method.likes_open, { shortcode: 'EXEMPLO01' })).ok).toBe(true);
      await s.close();

      delete tab.refuse['connections_open'];
      const fresh = await setup(tab, { dirs: s.dirs, clock: s.clock });
      expect((await run(fresh, 'followers')).summary).toMatchObject({ collected: 5, stop: 'end' });
    });
  }

  it('a lista para de carregar: reabre uma vez e termina em stalled', async () => {
    const tab = tabOf();
    tab.stallAfter = 2;
    const s = await setup(tab);
    const done = await run(s, 'followers');
    expect(done.summary).toMatchObject({ collected: 24, truncated: true, reopens: 1, stop: 'stalled' });
    expect(ids(s, done.id)).toEqual(range(1, 24).map(uid));
    expect([tab.count('navigate'), tab.count('connections_open')]).toEqual([2, 2]);
  }, 20_000);

  it('a página recarrega entre a pausa no clique e a retomada: nenhum clique perdido, e o teto conta todo mundo que veio', async () => {
    const tab = tabOf({ followers: range(1, 20) });
    tab.hidden = true;
    const s = await setup(tab);
    const id = start(s, 'followers', ASK);
    await reaches(s, id, 'paused');
    const before = tab.gestures();
    tab.hidden = false;
    tab.reload();
    resume(s, id);
    expect((await reaches(s, id, 'done')).summary).toMatchObject({ collected: 20, stop: 'end' });
    expect(tab.gestures()).toEqual([before[0]! + 1, before[1]! + 1, 1]);
  });

  it('aba escondida, no clique ou na rolagem: pausa TAB_HIDDEN e retoma', async () => {
    const tab = tabOf({ followers: range(1, 20) });
    tab.hidden = true;
    const s = await setup(tab);
    const id = start(s, 'followers', ASK);
    expect((await reaches(s, id, 'paused')).pauseReason).toBe(ErrorCode.TAB_HIDDEN);
    tab.hidden = false;
    tab.beforeScroll = (n) => { tab.hidden = n === 1; };
    resume(s, id);
    await until(() => get(s, id).status === 'paused' && tab.count('scroll') === 1, 'pausa na rolagem');
    expect(get(s, id).pauseReason).toBe(ErrorCode.TAB_HIDDEN);
    tab.hidden = false;
    resume(s, id);
    expect((await reaches(s, id, 'done')).summary).toMatchObject({ collected: 20, stop: 'end' });
    expect(tab.count('navigate')).toBe(1);
  });
});

describe('auditoria, migração 12 e connections_list', () => {
  /** Os arquivos de auditoria, juntos. */
  const auditFiles = (dir: string): string => readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.includes('audit') && statSync(join(dir, f)).isFile()).map((f) => readFileSync(join(dir, f), 'utf8')).join('');

  it('a linha people_read tem só a contagem e o alvo, nunca quem', async () => {
    const s = await setup(tabOf({ followers: range(1, 15) }));
    const done = await run(s, 'followers');
    const lines = rows(s, "SELECT * FROM audit WHERE event = 'people_read' ORDER BY id").map((r) =>
      Object.fromEntries(Object.entries(r).filter(([k, v]) => v !== null && k !== 'id' && k !== 'ts')));
    expect(lines).toEqual([12, 3].map((people) => ({ event: 'people_read', class: 'connections_scroll', target: 'profile_followers', people, job_id: done.id })));
    const written = auditFiles(s.td.dataDir);
    expect(written).toContain('"people":12');
    for (const secret of [OWNER_HANDLE, OWNER_ID, uid(1), handleOf(1)]) expect(written).not.toContain(secret);
  });

  it('um banco da versão 11 sobe com as linhas de auditoria intactas', () => {
    const dir = tempDir();
    const v11 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 11) });
    v11.sql.prepare("INSERT INTO audit (ts, event, class, target) VALUES ('2026-01-15T12:00:00.000Z', 'action_granted', 'page_view', 'profile')").run();
    v11.close();
    const db = openDatabase(dir);
    try {
      expect(db.version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(12);
      expect(db.sql.prepare('SELECT event, class, target, people FROM audit').all()).toEqual([{ event: 'action_granted', class: 'page_view', target: 'profile', people: null }]);
      expect(new Store(db, { now: () => 5, sleep: async () => {} }).connectionReadsSince(0)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('connections_list: pessoas, leitura, teto e paginação; job que não existe ou de outro tipo', async () => {
    const tab = tabOf({ followers: range(1, 5) });
    tab.over = (n) => (n === 2 ? { is_private: true, is_verified: true } : {});
    const s = await setup(tab);
    const { id } = await run(s, 'followers');
    const all = (await rpc(s, Method.connections_list, { jobId: id })).result;
    expect(all).toMatchObject({
      job: { id, type: 'followers', status: 'done' }, list: 'followers', total: 5,
      read: { shown: 5, collected: 5, truncated: false, limited: false, stop: 'end', code: null }, budget: { perDay: CONNECTIONS_PER_DAY, used: 5 },
    });
    expect(all.people.map((p: any) => p.id)).toEqual(range(1, 5).map(uid));
    expect(all.people[1]).toEqual({ id: uid(2), username: handleOf(2), fullName: 'Pessoa Exemplo 2', isVerified: true, isPrivate: true, followers: null });
    const page = (await rpc(s, Method.connections_list, { jobId: id, offset: 3, limit: 1 })).result;
    expect([page.total, page.people.map((p: any) => p.id)]).toEqual([5, [uid(4)]]);
    expect((await rpc(s, Method.connections_list, { jobId: '00000000-0000-4000-8000-000000000000' })).error.code).toBe(ErrorCode.NOT_FOUND);
    expect((await rpc(s, Method.connections_list, { jobId: id, limit: 101 })).error.code).toBe(ErrorCode.BAD_REQUEST);
    const probe = start(s, 'profile_probe', { url: 'https://www.instagram.com/' + OWNER_HANDLE + '/' });
    expect((await rpc(s, Method.connections_list, { jobId: probe })).error.code).toBe(ErrorCode.BAD_REQUEST);
  });

  it('enrich_users e filter_users partem de um job followers ou following, na ordem', async () => {
    // As pessoas das listas também têm perfil (privado: a leitura não espera a grade).
    const people = [3, 1, 2, 9, 7].map((n) => ({ handle: handleOf(n), id: uid(n), isPrivate: true }));
    const tab = tabOf({ followers: [3, 1, 2], following: [9, 7] }, ...people);
    const s = await setup(tab);
    for (const [list, ns] of [['followers', [3, 1, 2]], ['following', [9, 7]]] as const) {
      const { id } = await run(s, list);
      const from = resolvePeople(s.td.daemon.store, { jobId: id });
      expect('people' in from && from.people.map((p) => p.id)).toEqual(ns.map(uid));
      const before = tab.count('navigate');
      const enrich = await rpc(s, Method.people_enrich, { source: { jobId: id }, limit: 10, start: true });
      expect(enrich.result.counts).toMatchObject({ read: 0, reading: ns.length, missing: 0 });
      await until(() => s.td.daemon.jobs.list({ status: ['queued', 'running'] }).length === 0, 'fila vazia');
      expect(tab.calls.filter((c) => c.method === 'navigate').slice(before).map((c) => new URL(c.params.url).pathname)).toEqual(ns.map((n) => '/' + handleOf(n) + '/'));
      const filtered = await rpc(s, Method.people_filter, { source: { jobId: id }, filters: {} });
      expect(filtered.result.people.map((p: any) => p.username)).toEqual(ns.map(handleOf));
    }
  });
});

// Perfil de uma conta (sessão 2.1): o job 'profile' com a aba simulada (dispatch falso), o método profile_get e o que o
// Store guarda (profile_lookups, users.profile_read_at, últimos posts). Handles, ids e textos inventados.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import type { Post, User } from '@insta/shared/ig';
import { AuditLog, Breaker, JobQueue, JobRegistry, Store, openDatabase, profileJob } from '../src/index';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, TEST_ACCOUNT, TEST_ACCOUNT_B, fakeIgStatusResult, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
const fixtureText = (name: string): string => readFileSync(new URL(name + '.json', FIXTURES), 'utf8');
const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PAGE = 'abcdef0123456789abcdef0123456789';
const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
const PROFILE_Q = 'PolarisProfilePageContentQuery';
const POSTS_Q = 'PolarisProfilePostsQuery';

/** Perfil do fixture com outro handle e id (e privacidade/amizade quando pedidas). */
function profileBody(username: string, id: string, opts: { isPrivate?: boolean; following?: boolean } = {}): string {
  const j = JSON.parse(fixtureText('profile-page'));
  Object.assign(j.data.user, { username, id, pk: id });
  if (opts.isPrivate !== undefined) j.data.user.is_private = opts.isPrivate;
  if (opts.following !== undefined) j.data.user.friendship_status.following = opts.following;
  return JSON.stringify(j);
}
/** Grade do fixture (3 posts) com outro dono. */
const postsBody = (username: string, id: string) =>
  fixtureText('user-timeline').replaceAll('1000000001', id).replaceAll('"conta_exemplo"', JSON.stringify(username));

function entry(friendlyName: string, seq: number, body: string) {
  return {
    seq, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/graphql/query', status: 200, friendlyName,
    startedAt: Date.now() - 10, endedAt: Date.now(), body,
  };
}

interface FakePage { profile?: string; posts?: string; notice?: boolean }

/** Aba simulada: navigate muda a página atual; net_wait devolve a consulta da página (ou TIMEOUT); ig_status diz o aviso. */
function fakeTab(pages: Record<string, FakePage>) {
  let current = '';
  let seq = 5;
  const calls: { method: string; params: any }[] = [];
  const dispatch = (method: string, params: any): RpcResponse => {
    calls.push({ method, params });
    if (method === 'net_responses') return rpcOk({ pageId: PAGE, entries: [], nextSeq: seq, truncated: false, missed: 0, stats: STATS });
    if (method === 'navigate') {
      current = new URL(params.url).pathname.split('/').filter((s) => s !== '')[0] ?? '';
      return rpcOk({ method: 'click', ms: 300, totalMs: 900, pageId: PAGE });
    }
    if (method === 'net_wait') {
      const name = params.filter.friendlyName as string;
      const page = pages[current];
      const body = name === PROFILE_Q ? page?.profile : name === POSTS_Q ? page?.posts : undefined;
      return body === undefined ? rpcErr(ErrorCode.TIMEOUT, 'nada novo') : rpcOk({ pageId: PAGE, entry: entry(name, ++seq, body) });
    }
    return rpcErr(ErrorCode.UNKNOWN_METHOD, 'x');
  };
  const status = (): RpcResponse => rpcOk({ ...fakeIgStatusResult(), ...(pages[current]?.notice ? { pageNotice: 'unavailable' } : {}) });
  return { dispatch, status, calls, waits: (name: string) => calls.filter((c) => c.method === 'net_wait' && c.params.filter.friendlyName === name).length };
}

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-profile-test-'));
  dirs.push(d);
  return d;
}

/** Fila só com o tipo 'profile'. ig_status (antes, durante e depois do passo) vai a status(n), n = 1, 2, ... */
function setup(dispatch: (m: string, p: any) => RpcResponse, status: (n: number) => RpcResponse) {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  let n = 0;
  const q = new JobQueue({
    store, registry: new JobRegistry().register(profileJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'), log: (m) => logs.push(m),
    settleTimeoutMs: 50,
    dispatch: async (m, p) => (m === 'ig_status' ? status(++n) : dispatch(m, p)),
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  q.startRunner();
  return { q, store, db, clock, dir, logs };
}

async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
function startProfile(q: JobQueue, handles: unknown): JobRecord {
  const r = q.start('profile', { handles });
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;

describe('job profile', () => {
  it('perfil e grade lidos: usuário, posts, consulta (code null) e profile_read_at com read_by; resumo só com contagens', async () => {
    const tab = fakeTab({ conta_exemplo: { profile: fixtureText('profile-page'), posts: fixtureText('user-timeline') } });
    const s = setup(tab.dispatch, tab.status);
    const job = startProfile(s.q, ['Conta_Exemplo', 'conta_exemplo']);
    expect(job.params).toEqual({ handles: ['conta_exemplo'] });
    await until(statusIs(s.q, job.id, 'done'), 'done');
    const done = s.q.get(job.id)!;
    expect(done.summary).toMatchObject({
      handles: 1, read: 1, private: 0, notFound: 0, unavailable: 0, posts: 3, warnings: 0, items: { users: 1, posts: 3, edges: 0 },
    });
    expect(done.progress).toEqual({ done: 1, total: 1, unit: 'perfis' });
    expect(tab.calls.filter((c) => c.method === 'navigate').map((c) => c.params.url)).toEqual(['https://www.instagram.com/conta_exemplo/']);
    expect(tab.waits(PROFILE_Q)).toBe(1);
    expect(tab.waits(POSTS_Q)).toBe(1);
    const [lookup] = s.store.profileLookups(['CONTA_EXEMPLO']);
    expect(lookup).toEqual({ handle: 'conta_exemplo', user_id: '1000000001', code: null, read_at: s.clock.now(), job_id: job.id, read_by: TEST_ACCOUNT.id });
    expect(s.store.getUser('1000000001')).toMatchObject({ username: 'conta_exemplo', follower_count: 12345, profile_read_at: s.clock.now(), read_by: TEST_ACCOUNT.id });
    expect(s.store.latestPostsOf('1000000001')).toHaveLength(3);
    // Nada do perfil (handle, nome, bio) no log, na auditoria ou no resumo.
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    const jsonl = readdirSync(join(s.dir, 'audit')).map((f) => readFileSync(join(s.dir, 'audit', f), 'utf8')).join('\n');
    for (const secret of ['conta_exemplo', 'Conta Exemplo', 'Bio inventada', TEST_ACCOUNT.id]) {
      expect(s.logs.join('\n')).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(jsonl).not.toContain(secret);
      expect(JSON.stringify(done.summary)).not.toContain(secret);
    }
  });

  it('lote: privado não seguido (PRIVATE, sem esperar a grade), privado seguido (grade), inexistente (NOT_FOUND) e indisponível', async () => {
    const tab = fakeTab({
      conta_privada: { profile: profileBody('conta_privada', '1000000002', { isPrivate: true, following: false }), posts: postsBody('conta_privada', '1000000002') },
      conta_seguida: { profile: profileBody('conta_seguida', '1000000003', { isPrivate: true, following: true }), posts: postsBody('conta_seguida', '1000000003') },
      conta_inexistente: { notice: true },
      conta_restrita: {},
    });
    const s = setup(tab.dispatch, tab.status);
    const handles = ['conta_privada', 'conta_seguida', 'conta_inexistente', 'conta_restrita'];
    const job = startProfile(s.q, handles);
    await until(statusIs(s.q, job.id, 'done'), 'done');
    expect(s.q.get(job.id)!.summary).toMatchObject({
      handles: 4, read: 2, private: 1, notFound: 1, unavailable: 1, posts: 3, items: { users: 2, posts: 3, edges: 0 },
    });
    expect(s.q.get(job.id)!.progress).toEqual({ done: 4, total: 4, unit: 'perfis' });
    // A grade só foi esperada no perfil que a conta segue; o privado não seguido não espera nada depois do perfil.
    expect(tab.waits(POSTS_Q)).toBe(1);
    const codes = Object.fromEntries(s.store.profileLookups(handles).map((l) => [l.handle, [l.code, l.user_id]]));
    expect(codes).toEqual({
      conta_privada: [ErrorCode.PRIVATE, '1000000002'],
      conta_seguida: [null, '1000000003'],
      conta_inexistente: [ErrorCode.NOT_FOUND, null],
      conta_restrita: [ErrorCode.PROFILE_UNAVAILABLE, null],
    });
    expect(s.store.getUser('1000000002')).toMatchObject({ is_private: 1, profile_read_at: s.clock.now() });
    expect(s.store.latestPostsOf('1000000002')).toEqual([]);
    expect(s.store.latestPostsOf('1000000003')).toHaveLength(3);
    expect(JSON.stringify(s.q.get(job.id)!.summary)).not.toMatch(/conta_/);
  });

  it('consulta em cache do Relay (aba já no perfil, nada novo): acha perfil e grade no buffer da página', async () => {
    const buffer = [entry(PROFILE_Q, 3, fixtureText('profile-page')), entry(POSTS_Q, 4, fixtureText('user-timeline'))];
    const dispatch = (m: string, p: any): RpcResponse => {
      if (m === 'net_responses') {
        const after = p.afterSeq ?? 0;
        return rpcOk({ pageId: PAGE, entries: buffer.filter((e) => e.seq > after), nextSeq: 4, truncated: false, missed: 0, stats: STATS });
      }
      if (m === 'navigate') return rpcOk({ method: 'already', ms: 0, totalMs: 10, pageId: PAGE });
      return rpcErr(ErrorCode.TIMEOUT, 'nada novo');
    };
    const s = setup(dispatch, () => rpcOk(fakeIgStatusResult()));
    const job = startProfile(s.q, ['conta_exemplo']);
    await until(statusIs(s.q, job.id, 'done'), 'done pelo buffer');
    expect(s.q.get(job.id)!.summary).toMatchObject({ read: 1, posts: 3, items: { users: 1, posts: 3 } });
    expect(s.store.profileLookups(['conta_exemplo'])[0]).toMatchObject({ code: null, user_id: '1000000001' });
  });

  it('grade velha de outro dono (resposta de outro perfil no buffer): não é gravada; o perfil sim', async () => {
    const tab = fakeTab({ conta_exemplo: { profile: fixtureText('profile-page'), posts: postsBody('outro_perfil_inventado', '1000000088') } });
    const s = setup(tab.dispatch, tab.status);
    const job = startProfile(s.q, ['conta_exemplo']);
    await until(statusIs(s.q, job.id, 'done'), 'done');
    expect(s.q.get(job.id)!.summary).toMatchObject({ read: 1, posts: 0, items: { users: 1, posts: 0 } });
    expect(s.store.getUser('1000000088')).toBeNull();
    expect(s.store.latestPostsOf('1000000088')).toEqual([]);
    expect(s.store.counts().posts).toBe(0);
    expect(s.store.profileLookups(['conta_exemplo'])[0]).toMatchObject({ code: null, user_id: '1000000001' });
  });

  it('deslogada quando o perfil não veio: pausa com NOT_LOGGED_IN e não grava a consulta como indisponível', async () => {
    const tab = fakeTab({});
    const loggedOut = rpcOk({ ...fakeIgStatusResult(), loggedIn: false, account: null, accountReason: 'not_logged_in' });
    // 1 = a checagem antes do passo; 2 = a pergunta do passo (perfil não veio).
    const s = setup(tab.dispatch, (n) => (n === 1 ? tab.status() : loggedOut));
    const job = startProfile(s.q, ['conta_exemplo']);
    await until(statusIs(s.q, job.id, 'paused'), 'pausa');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.NOT_LOGGED_IN, cursor: null });
    expect(s.store.profileLookups(['conta_exemplo'])).toEqual([]);
  });

  it('troca de conta durante o passo: nada do passo é gravado (nem usuário, nem consulta, nem profile_read_at)', async () => {
    const tab = fakeTab({ conta_exemplo: { profile: fixtureText('profile-page'), posts: fixtureText('user-timeline') } });
    const s = setup(tab.dispatch, (n) => rpcOk(fakeIgStatusResult(n === 1 ? TEST_ACCOUNT : TEST_ACCOUNT_B)));
    const job = startProfile(s.q, ['conta_exemplo']);
    await until(statusIs(s.q, job.id, 'paused'), 'pausa pela troca de conta');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.ACCOUNT_CHANGED, cursor: null });
    expect(tab.waits(PROFILE_Q)).toBe(1);
    expect(s.store.profileLookups(['conta_exemplo'])).toEqual([]);
    expect(s.store.getUser('1000000001')).toBeNull();
  });

  it('params: handles válidos (1 a 50, sem @, URL ou rota); minúsculas e sem repetição', () => {
    const s = setup(() => rpcOk({}), () => rpcOk(fakeIgStatusResult()));
    for (const bad of [[], ['@conta'], ['p'], ['explore'], ['https://www.instagram.com/conta/'], ['conta exemplo'], 'conta', Array.from({ length: 51 }, (_, i) => 'c' + i)]) {
      expect(s.q.start('profile', { handles: bad }), JSON.stringify(bad).slice(0, 40)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    }
    expect(s.q.start('profile', { handles: ['conta'], extra: 1 })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(startProfile(s.q, ['B.conta', 'a_conta', 'b.conta']).params).toEqual({ handles: ['b.conta', 'a_conta'] });
  });
});

function user(id: string, extra: Partial<User> = {}): User {
  return {
    id, username: null, fullName: null, isPrivate: null, isVerified: null, isBusiness: null, accountType: null, category: null,
    biography: null, externalUrl: null, bioLinks: null, followerCount: null, followingCount: null, mediaCount: null, clipsCount: null,
    mutualFollowersCount: null, profilePicUrl: null, hdProfilePicUrl: null, friendship: null, ...extra,
  };
}
function post(i: number, owner: User, takenAt: number | null): Post {
  return {
    id: '3100000000000000' + String(i).padStart(3, '0') + '_' + owner.id, shortcode: 'INVENTADO' + i, owner, productType: 'feed', takenAt,
    caption: null, likeCount: 1, commentCount: 0, playCount: null, viewCount: null, videoDuration: null,
    media: { id: null, kind: 'image', width: 1, height: 1, imageUrl: null, videoUrl: null, dashVideoUrl: null, dashAudioUrl: null, children: [] },
  } as unknown as Post;
}

describe('profile_get', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('fresh, stale e missing; o usuário com os campos e os últimos posts por data (sem data por último); não toca na extensão', async () => {
    td = await startTestDaemon();
    const st = td.daemon.store;
    const owner = user('1000000010', {
      username: 'conta_fresca', fullName: 'Conta Fresca', biography: 'Bio inventada', followerCount: 10, followingCount: 2, mediaCount: 14,
      category: 'Categoria inventada', externalUrl: 'https://example.com/', isBusiness: true, isVerified: false, isPrivate: false,
    });
    st.upsertUser(owner);
    // 14 posts: um sem data; os 12 mais novos saem, do mais novo ao mais velho.
    for (let i = 0; i < 13; i++) st.upsertPost(post(i, owner, 1_700_000_000 + i));
    st.upsertPost(post(99, owner, null));
    st.upsertUser(user('1000000011', { username: 'conta_velha' }));
    st.recordProfileLookup({ handle: 'Conta_Fresca', userId: '1000000010', code: null, jobId: null, readBy: null });
    st.recordProfileLookup({ handle: 'conta_velha', userId: '1000000011', code: null, jobId: null, readBy: null });
    st.recordProfileLookup({ handle: 'conta_inexistente', userId: null, code: ErrorCode.NOT_FOUND, jobId: null, readBy: null });
    td.daemon.db.sql.prepare("UPDATE profile_lookups SET read_at = read_at - 25 * 3600000 WHERE handle = 'conta_velha'").run();

    const r = await rpcCall(td.port, td.token, Method.profile_get, { handles: ['conta_fresca', 'CONTA_VELHA', 'conta_inexistente', 'nunca_vista', 'conta_fresca'] });
    expect(r.json.ok).toBe(true);
    const profiles = r.json.result.profiles;
    expect(profiles.map((p: any) => [p.handle, p.state, p.code])).toEqual([
      ['conta_fresca', 'fresh', null], ['conta_velha', 'stale', null], ['conta_inexistente', 'fresh', 'NOT_FOUND'], ['nunca_vista', 'missing', null],
    ]);
    const fresh = profiles[0];
    expect(fresh.user).toMatchObject({
      id: '1000000010', username: 'conta_fresca', fullName: 'Conta Fresca', biography: 'Bio inventada', followerCount: 10, followingCount: 2,
      mediaCount: 14, category: 'Categoria inventada', externalUrl: 'https://example.com/', isBusiness: true, isVerified: false, isPrivate: false,
    });
    expect(fresh.user.profileReadAt).toBe(fresh.readAt);
    expect(fresh.user.latestPosts).toEqual(Array.from({ length: 12 }, (_, k) => 'INVENTADO' + (12 - k)));
    expect(profiles[2].user).toBeNull();
    expect(profiles[3]).toEqual({ handle: 'nunca_vista', state: 'missing', code: null, readAt: null, user: null });
    // maxAgeMs maior: a velha volta a ser fresca. Com 26 h, os posts sem data também cabem (12 primeiros só).
    const wide = await rpcCall(td.port, td.token, Method.profile_get, { handles: ['conta_velha'], maxAgeMs: 26 * 3_600_000 });
    expect(wide.json.result.profiles[0].state).toBe('fresh');
    expect(st.latestPostsOf('1000000010', 20).map((p) => p.shortcode).at(-1)).toBe('INVENTADO99');
    // Privado que a conta não segue (code PRIVATE): sem últimos posts, mesmo com posts dele no banco (de uma leitura antiga).
    const privado = user('1000000012', { username: 'conta_privada', isPrivate: true });
    st.upsertUser(privado);
    st.upsertPost(post(50, privado, 1_700_000_000));
    st.recordProfileLookup({ handle: 'conta_privada', userId: '1000000012', code: ErrorCode.PRIVATE, jobId: null, readBy: null });
    const priv = (await rpcCall(td.port, td.token, Method.profile_get, { handles: ['conta_privada'] })).json.result.profiles[0];
    expect(priv).toMatchObject({ state: 'fresh', code: 'PRIVATE', user: { id: '1000000012', isPrivate: true, latestPosts: [] } });
    expect(st.latestPostsOf('1000000012')).toHaveLength(1);
    for (const bad of [{ handles: [] }, { handles: ['@x'] }, { handles: ['p'] }, { handles: ['legal'] }, {}, { handles: ['x'], maxAgeMs: -1 }]) {
      expect((await rpcCall(td.port, td.token, Method.profile_get, bad)).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
  });
});

// Post avulso (sessão 2.3): a migração 5, o que o Store guarda (comentários, consultas de post), o job 'post' com a aba simulada
// (dispatch falso) e o método post_get. Shortcodes, ids e textos inventados.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { parseCommentsMedia, parseMediaInfo, parseUserTimeline } from '@insta/shared/ig';
import type { Comment, Post } from '@insta/shared/ig';
import { AuditLog, Breaker, JobQueue, JobRegistry, MIGRATIONS, SCHEMA_VERSION, Store, commentsInEntry, openDatabase, postJob } from '../src/index';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, TEST_ACCOUNT, fakeIgStatusResult, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
const fixtureText = (name: string): string => readFileSync(new URL(name + '.json', FIXTURES), 'utf8');
const fx = (name: string): unknown => JSON.parse(fixtureText(name));
const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };

const CAROUSEL_ID = '3000000000000000005_1000000001';
const VIDEO_ID = '3000000000000000004_1000000001';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-post-test-'));
  dirs.push(d);
  return d;
}

/** O carrossel embutido de /p/EXEMPLO05/ e o vídeo de media-info (EXEMPLO04). */
const carouselPost = (): Post => {
  const j = fx('embedded-post') as { xdt_api__v1__media__shortcode__web_info: unknown };
  return parseMediaInfo({ data: j }).value!;
};
const videoPost = (): Post => parseMediaInfo(fx('media-info')).value!;
const embeddedComments = (): Comment[] => parseCommentsMedia({ data: fx('comments-media') }).value!.items;

type Entry = Record<string, unknown> & { seq: number };
const embedded = (seq: number, data: unknown): Entry => ({
  seq, kind: 'embedded', method: 'GET', url: 'https://www.instagram.com/p/EXEMPLO05/', status: 200, startedAt: Date.now(), endedAt: Date.now(),
  body: JSON.stringify({ data }),
});
const network = (seq: number, url: string, body: string, friendlyName?: string): Entry => ({
  seq, kind: 'fetch', method: friendlyName ? 'POST' : 'GET', url, status: 200, ...(friendlyName ? { friendlyName } : {}),
  startedAt: Date.now(), endedAt: Date.now(), body,
});

interface FakePostPage { entries: Entry[]; notice?: boolean; method?: 'location' | 'click' }

/** Aba simulada: navigate abre a página do shortcode (pageId próprio); o buffer é a lista dela; net_wait nunca traz nada. */
function fakeTab(pages: Record<string, FakePostPage>) {
  const calls: { method: string; params: any }[] = [];
  let current: { pageId: string; page: FakePostPage } = { pageId: '0'.repeat(32), page: { entries: [] } };
  let n = 0;
  const dispatch = (method: string, params: any): RpcResponse => {
    calls.push({ method, params });
    if (method === 'net_responses') {
      const after = params.pageId !== undefined && params.pageId !== current.pageId ? 0 : (params.afterSeq ?? 0);
      const entries = current.page.entries.filter((e) => e.seq > after);
      const nextSeq = current.page.entries.reduce((m, e) => Math.max(m, e.seq), 0);
      return rpcOk({ pageId: current.pageId, entries, nextSeq, truncated: false, missed: 0, stats: STATS });
    }
    if (method === 'navigate') {
      const sc = new URL(params.url).pathname.split('/').filter((s) => s !== '')[1] ?? '';
      current = { pageId: (++n).toString(16).padStart(32, 'a'), page: pages[sc] ?? { entries: [] } };
      return rpcOk({ method: current.page.method ?? 'location', ms: 900, totalMs: 1_500, pageId: current.pageId });
    }
    if (method === 'net_wait') return rpcErr(ErrorCode.TIMEOUT, 'nada novo');
    return rpcErr(ErrorCode.UNKNOWN_METHOD, 'x');
  };
  const status = (): RpcResponse => rpcOk({ ...fakeIgStatusResult(), ...(current.page.notice ? { pageNotice: 'unavailable' } : {}) });
  return { dispatch, status, calls };
}

function setup(dispatch: (m: string, p: any) => RpcResponse, status: () => RpcResponse) {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(postJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'), log: (m) => logs.push(m),
    settleTimeoutMs: 50,
    dispatch: async (m, p) => (m === 'ig_status' ? status() : dispatch(m, p)),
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
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;
function startPost(q: JobQueue, shortcodes: unknown): JobRecord {
  const r = q.start('post', { shortcodes });
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}

describe('banco: migração 5 e Store do post avulso', () => {
  it('um banco v4 com dados sobe para a v5 sem perder nada (post_lookups, comments, posts.location e coauthor_ids)', () => {
    const dir = tempDir();
    const v4 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 4) });
    expect(v4.version).toBe(4);
    v4.sql.exec(`
      INSERT INTO users (id, username, first_seen_at, updated_at) VALUES ('1000000080', 'conta_inventada_v4', 1, 1);
      INSERT INTO posts (id, shortcode, owner_id, media_type, play_count, hashtags, first_seen_at, updated_at)
        VALUES ('3000000000000000080_1000000080', 'EXEMPLOV4', '1000000080', 'video', 900, '["tag_v4"]', 1, 1);
    `);
    v4.close();
    // Só até a v5 (a v6, da busca, tem o próprio teste em search.test.ts).
    const v5 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 5) });
    expect(v5.version).toBe(5);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
    const cols = (t: string) => (v5.sql.prepare('PRAGMA table_info(' + t + ')').all() as { name: string }[]).map((c) => c.name);
    expect(cols('post_lookups')).toEqual(['shortcode', 'post_id', 'code', 'read_at', 'job_id', 'read_by', 'comments_read']);
    expect(cols('comments')).toEqual([
      'id', 'post_id', 'user_id', 'parent_id', 'text', 'created_at', 'like_count', 'child_comment_count', 'first_seen_at', 'updated_at', 'read_by',
    ]);
    const s = new Store(v5, new FakeClock());
    expect(s.getPost('3000000000000000080_1000000080')).toMatchObject({ shortcode: 'EXEMPLOV4', play_count: 900, hashtags: '["tag_v4"]', location: null, coauthor_ids: null });
    v5.close();
  });

  it('comentários: autor gravado, null não apaga, inválido não grava; commentsOf por curtidas, só primeiro nível, com limite', () => {
    const clock = new FakeClock();
    const db = openDatabase(tempDir());
    cleanups.push(() => db.close());
    const s = new Store(db, clock);
    const post = carouselPost();
    s.upsertPost(post);
    const cs = embeddedComments();
    for (const c of cs) expect(s.upsertComment(CAROUSEL_ID, c)).toBe(c.id);
    expect(s.getUser('2000000011')).toMatchObject({ username: 'conta_exemplo_pessoa11' });
    expect(s.commentsOf(CAROUSEL_ID, 10).map((c) => [c.id, c.like_count, c.username])).toEqual([
      ['7000000101', 5, 'conta_exemplo_pessoa11'], ['7000000102', 1, 'conta_exemplo'], ['7000000103', 0, 'conta_exemplo_pessoa13'],
    ]);
    expect(s.commentsOf(CAROUSEL_ID, 2)).toHaveLength(2);
    expect(s.commentsOf(CAROUSEL_ID, 0)).toEqual([]);
    // Uma leitura sem texto e com mais curtidas: o texto fica, as curtidas mudam.
    s.upsertComment(CAROUSEL_ID, { ...cs[2]!, text: null, likeCount: 9 });
    expect(s.commentsOf(CAROUSEL_ID, 1)[0]).toMatchObject({ id: '7000000103', like_count: 9, text: cs[2]!.text });
    // Resposta (parent_id) não entra na amostra de primeiro nível.
    s.upsertComment(CAROUSEL_ID, { ...cs[0]!, id: '7000000199', parentId: '7000000101', likeCount: 99 });
    expect(s.commentsOf(CAROUSEL_ID, 10).map((c) => c.id)).not.toContain('7000000199');
    expect(s.upsertComment(CAROUSEL_ID, { ...cs[0]!, id: 'abc' })).toBeNull();
    expect(s.upsertComment('nao-e-id', cs[0]!)).toBeNull();
  });

  it('consultas de post: grava, substitui, devolve na ordem pedida; postsByShortcodes diferencia maiúsculas', () => {
    const clock = new FakeClock();
    const db = openDatabase(tempDir());
    cleanups.push(() => db.close());
    const s = new Store(db, clock);
    s.upsertPost(carouselPost());
    s.recordPostLookup({ shortcode: 'EXEMPLO05', postId: CAROUSEL_ID, code: null, commentsRead: true, jobId: 'j1', readBy: null });
    s.recordPostLookup({ shortcode: 'SUMIDO01', postId: null, code: ErrorCode.POST_UNAVAILABLE, commentsRead: false, jobId: 'j1', readBy: null });
    clock.setNow(clock.now() + 1_000);
    s.recordPostLookup({ shortcode: 'SUMIDO01', postId: null, code: ErrorCode.NOT_FOUND, commentsRead: false, jobId: 'j2', readBy: null });
    s.recordPostLookup({ shortcode: 'inválido!', postId: null, code: null, commentsRead: false, jobId: null, readBy: null });
    expect(s.postLookups(['SUMIDO01', 'NUNCA01', 'EXEMPLO05', 'SUMIDO01'])).toEqual([
      { shortcode: 'SUMIDO01', post_id: null, code: ErrorCode.NOT_FOUND, read_at: clock.now(), job_id: 'j2', read_by: null, comments_read: 0 },
      { shortcode: 'EXEMPLO05', post_id: CAROUSEL_ID, code: null, read_at: clock.now() - 1_000, job_id: 'j1', read_by: null, comments_read: 1 },
    ]);
    expect(s.postsByShortcodes(['exemplo05', 'EXEMPLO05']).map((p) => p.id)).toEqual([CAROUSEL_ID]);
    // Post inexistente na consulta = chave estrangeira recusa.
    expect(() => s.recordPostLookup({ shortcode: 'X1', postId: '1_1', code: null, commentsRead: false, jobId: null, readBy: null })).toThrow();
  });

  it('upsertPost do post aberto não apaga o play_count que list_posts gravou; coautores viram usuários', () => {
    const db = openDatabase(tempDir());
    cleanups.push(() => db.close());
    const s = new Store(db, new FakeClock());
    const reel = parseUserTimeline(fx('user-timeline')).value!.items.find((p) => p.media.kind === 'video')!;
    s.upsertPost({ ...reel, playCount: 4_321 });
    s.upsertPost({ ...reel, playCount: null, viewCount: null, coauthors: [] });
    const row = s.getPost(reel.id!)!;
    expect(row.play_count).toBe(4_321);
    expect(JSON.parse(row.coauthor_ids!)).toEqual(['2000000007']);
    expect(s.getUser('2000000007')).toMatchObject({ username: 'conta_exemplo_pessoa7' });
  });
});

describe('job post', () => {
  it('lote: carrossel embutido com comentários, vídeo pela SPA com o REST de comentários, NOT_FOUND e POST_UNAVAILABLE', async () => {
    const tab = fakeTab({
      EXEMPLO05: { entries: [embedded(1, fx('embedded-post')), embedded(2, fx('comments-media'))] },
      EXEMPLO04: {
        method: 'click',
        entries: [
          network(1, 'https://www.instagram.com/graphql/query', fixtureText('media-info'), 'PolarisPostActionLoadPostQueryShortcodeQuery'),
          network(2, 'https://www.instagram.com/api/v1/media/3000000000000000004/comments/?can_support_threading=true', fixtureText('comments')),
        ],
      },
      APAGADO01: { entries: [], notice: true },
      SUMIDO01: { entries: [] },
    });
    const s = setup(tab.dispatch, tab.status);
    const job = startPost(s.q, ['EXEMPLO05', 'EXEMPLO04', 'APAGADO01', 'SUMIDO01', 'EXEMPLO05']);
    expect(job.params).toEqual({ shortcodes: ['EXEMPLO05', 'EXEMPLO04', 'APAGADO01', 'SUMIDO01'] });
    await until(statusIs(s.q, job.id, 'done'), 'done');
    const done = s.q.get(job.id)!;
    expect(done.progress).toEqual({ done: 4, total: 4, unit: 'posts' });
    expect(done.summary).toMatchObject({
      shortcodes: 4, read: 2, notFound: 1, unavailable: 1, reels: 1, carousels: 1, images: 0, embedded: 1, network: 1, warnings: 0,
    });
    // Sempre /p/<sc>/, um navigate por shortcode.
    expect(tab.calls.filter((c) => c.method === 'navigate').map((c) => c.params.url)).toEqual([
      'https://www.instagram.com/p/EXEMPLO05/', 'https://www.instagram.com/p/EXEMPLO04/', 'https://www.instagram.com/p/APAGADO01/',
      'https://www.instagram.com/p/SUMIDO01/',
    ]);
    expect(tab.calls.map((c) => c.method)).not.toContain('click');
    const st = s.store;
    expect(st.getPost(CAROUSEL_ID)).toMatchObject({ shortcode: 'EXEMPLO05', media_type: 'carousel', read_by: TEST_ACCOUNT.id });
    expect(st.getMedia(CAROUSEL_ID).filter((m) => m.media_type !== 'carousel').length).toBeGreaterThan(0);
    expect(st.getPost(VIDEO_ID)).toMatchObject({ shortcode: 'EXEMPLO04', media_type: 'video' });
    expect(st.commentsOf(CAROUSEL_ID, 10).map((c) => c.id)).toEqual(['7000000101', '7000000102', '7000000103']);
    expect(st.commentsOf(VIDEO_ID, 10).length).toBeGreaterThan(0);
    expect(done.summary).toMatchObject({ comments: 3 + st.commentsOf(VIDEO_ID, 100).length });
    const lookups = Object.fromEntries(st.postLookups(['EXEMPLO05', 'EXEMPLO04', 'APAGADO01', 'SUMIDO01']).map((l) => [l.shortcode, [l.post_id, l.code, l.comments_read, l.job_id]]));
    expect(lookups).toEqual({
      EXEMPLO05: [CAROUSEL_ID, null, 1, job.id],
      EXEMPLO04: [VIDEO_ID, null, 1, job.id],
      APAGADO01: [null, ErrorCode.NOT_FOUND, 0, job.id],
      SUMIDO01: [null, ErrorCode.POST_UNAVAILABLE, 0, job.id],
    });
    // Nada de shortcode, handle ou texto de comentário no log, na auditoria ou no resumo.
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of ['EXEMPLO', 'APAGADO', 'conta_exemplo', 'inventado']) {
      expect(s.logs.join('\n')).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(JSON.stringify(done.summary)).not.toContain(secret);
    }
  });

  it('comentários de outro post no buffer não são gravados nem contados', async () => {
    const other = JSON.parse(fixtureText('comments-media'));
    other.comments_media.id = 'POLARIS_3000000000000000077';
    const tab = fakeTab({ EXEMPLO05: { entries: [embedded(1, fx('embedded-post')), embedded(2, other)] } });
    const s = setup(tab.dispatch, tab.status);
    const job = startPost(s.q, ['EXEMPLO05']);
    await until(statusIs(s.q, job.id, 'done'), 'done');
    expect(s.q.get(job.id)!.summary).toMatchObject({ read: 1, comments: 0 });
    expect(s.store.commentsOf(CAROUSEL_ID, 10)).toEqual([]);
    expect(s.store.postLookups(['EXEMPLO05'])[0]).toMatchObject({ code: null, comments_read: 0 });
  });

  it('commentsInEntry: comments_media pelo id da mídia (ou o pk) e o REST pelo pk do caminho', () => {
    const post = carouselPost();
    const e = embedded(1, fx('comments-media')) as any;
    expect(commentsInEntry(e, post)?.items).toHaveLength(3);
    expect(commentsInEntry(e, { ...post, id: null, pk: '3000000000000000005' })?.items).toHaveLength(3);
    expect(commentsInEntry(e, { ...post, id: '3000000000000000006_1000000001', pk: null })).toBeNull();
    // A forma '<pk>_<dono>' e o pk puro também casam; outro prefixo, não.
    const withId = (id: string) => embedded(1, { comments_media: { ...(fx('comments-media') as any).comments_media, id } }) as any;
    expect(commentsInEntry(withId('3000000000000000005_1000000001'), post)).not.toBeNull();
    expect(commentsInEntry(withId('3000000000000000005'), post)).not.toBeNull();
    expect(commentsInEntry(withId('OUTRO_3000000000000000005'), post)).toBeNull();
    expect(commentsInEntry(withId('POLARIS_30000000000000000051'), post)).toBeNull();
    const rest = (url: string) => network(1, url, fixtureText('comments')) as any;
    const video = videoPost();
    expect(commentsInEntry(rest('https://www.instagram.com/api/v1/media/3000000000000000004/comments/'), video)).not.toBeNull();
    expect(commentsInEntry(rest('https://www.instagram.com/api/v1/media/3000000000000000009/comments/'), video)).toBeNull();
    expect(commentsInEntry(rest('https://www.instagram.com/api/v1/media/3000000000000000004/comments/7000000001/child_comments/'), video)).toBeNull();
  });

  it('params: 1 a 30 shortcodes válidos, sem repetição', () => {
    const s = setup(() => rpcOk({}), () => rpcOk(fakeIgStatusResult()));
    for (const bad of [[], ['https://www.instagram.com/p/EXEMPLO05/'], ['com espaço'], 'EXEMPLO05', Array.from({ length: 31 }, (_, i) => 'SC' + i)]) {
      expect(s.q.start('post', { shortcodes: bad }), JSON.stringify(bad).slice(0, 40)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    }
    expect(s.q.start('post', { shortcodes: ['A1'], extra: 1 })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
  });
});

describe('post_get', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('fresh, stale e missing; detalhe com filhos, coautores, comentários (byOwner) até o pedido; não toca na extensão', async () => {
    td = await startTestDaemon();
    const st = td.daemon.store;
    st.upsertPost(carouselPost());
    for (const c of embeddedComments()) st.upsertComment(CAROUSEL_ID, c);
    st.recordPostLookup({ shortcode: 'EXEMPLO05', postId: CAROUSEL_ID, code: null, commentsRead: true, jobId: null, readBy: null });
    const reel = parseUserTimeline(fx('user-timeline')).value!.items.find((p) => p.media.kind === 'video')!;
    st.upsertPost({ ...reel, playCount: 4_321 });
    st.recordPostLookup({ shortcode: reel.shortcode!, postId: reel.id, code: null, commentsRead: false, jobId: null, readBy: null });
    td.daemon.db.sql.prepare('UPDATE post_lookups SET read_at = read_at - 7 * 3600000 WHERE shortcode = ?').run(reel.shortcode!);
    // Gravado há mais de 6 h também (senão o post do banco vale como fresco: sessão 2.5, post-views.test.ts).
    td.daemon.db.sql.prepare('UPDATE posts SET updated_at = updated_at - 7 * 3600000 WHERE id = ?').run(reel.id!);
    st.recordPostLookup({ shortcode: 'APAGADO01', postId: null, code: ErrorCode.NOT_FOUND, commentsRead: false, jobId: null, readBy: null });
    st.recordPostLookup({ shortcode: 'SUMIDO01', postId: null, code: ErrorCode.POST_UNAVAILABLE, commentsRead: false, jobId: null, readBy: null });
    st.upsertPost(videoPost());

    const r = await rpcCall(td.port, td.token, Method.post_get, { shortcodes: ['EXEMPLO05', reel.shortcode, 'APAGADO01', 'SUMIDO01', 'EXEMPLO04', 'NUNCA01'], comments: 2 });
    expect(r.json.ok).toBe(true);
    const posts = (r.json as any).result.posts as any[];
    expect(posts.map((p) => [p.shortcode, p.status, p.code, p.post === null])).toEqual([
      ['EXEMPLO05', 'fresh', null, false],
      [reel.shortcode, 'stale', null, false],
      ['APAGADO01', 'fresh', ErrorCode.NOT_FOUND, true],
      ['SUMIDO01', 'stale', ErrorCode.POST_UNAVAILABLE, true],
      // Nunca consultado, mas gravado agora por outra leitura e completo (com data): fresco pelo banco (sessão 2.5).
      ['EXEMPLO04', 'fresh', null, false],
      ['NUNCA01', 'missing', null, true],
    ]);
    const car = posts[0].post;
    expect(car).toMatchObject({ type: 'carousel', commentsRead: true, owner: { id: '1000000001', username: 'conta_exemplo' } });
    expect(car.children.length).toBeGreaterThan(0);
    expect(car.children.map((c: any) => c.position)).toEqual([...car.children.keys()].map((i) => car.children[i].position).sort((a, b) => a - b));
    expect(JSON.stringify(car.children)).not.toContain('cdn.example');
    expect(car.commentSample).toEqual([
      expect.objectContaining({ id: '7000000101', username: 'conta_exemplo_pessoa11', likes: 5, byOwner: false }),
      expect.objectContaining({ id: '7000000102', username: 'conta_exemplo', likes: 1, byOwner: true }),
    ]);
    // O reel guarda as views de list_posts e o coautor.
    expect(posts[1].post).toMatchObject({ type: 'reel', views: 4_321, coauthors: ['conta_exemplo_pessoa7'], commentsRead: false, commentSample: [] });
    // Sem comments: nenhum comentário.
    const none = await rpcCall(td.port, td.token, Method.post_get, { shortcodes: ['EXEMPLO05'] });
    expect((none.json as any).result.posts[0].post.commentSample).toEqual([]);
    const bad = await rpcCall(td.port, td.token, Method.post_get, { shortcodes: ['x y'] });
    expect(bad.json).toMatchObject({ ok: false, error: { code: ErrorCode.BAD_REQUEST } });
  });
});

// Views de reels no get_post (sessão 2.5): a migração 7 (posts.views_read_at), a regra do Store, post_get (viewsReadAt e o
// post fresco pelo banco) e o estágio das views do job 'post' com a aba simulada (fake-ig-tab.ts: aba Reels de um ou dois
// donos, pks escolhidos e fixados). Handles, ids, shortcodes e números inventados.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, VIEWS_MAX_AGE_MS, VIEWS_MAX_SCROLLS } from '@insta/shared';
import { parseUserClips, parseUserTimeline } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import {
  AuditLog, Breaker, JobQueue, JobRegistry, MIGRATIONS, SCHEMA_VERSION, Store, VIEWS_FALLBACK_SCROLLS, VIEWS_SCROLL_SLACK, openDatabase, postJob,
  viewsCeiling,
} from '../src/index';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import { FakeIgTab, OWNER_HANDLE, OWNER_ID, REELS_NEXT, clipsBody, postPk, shortcodeOf, timelineBody } from './fake-ig-tab';
import type { ReelItem } from './fake-ig-tab';

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const OTHER = { id: '1000000002', username: 'conta_exemplo_dois' };
const BASE = 3_000_000_000_000_100_000n;
/** pk inventado como texto (BASE - d): quanto maior d, mais velho. */
const pkAt = (d: number): string => String(BASE - BigInt(d));
const idOf = (it: ReelItem): string => (it.pk ?? postPk(it.n)) + '_' + (it.owner?.id ?? OWNER_ID);

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-views-test-'));
  dirs.push(d);
  return d;
}

function setup(tab: FakeIgTab) {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(postJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'), log: (m) => logs.push(m),
    settleTimeoutMs: 50, dispatch: async (m, p) => tab.dispatch(m, p),
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  q.startRunner();
  return { q, store, db, clock, dir, logs };
}
type Setup = ReturnType<typeof setup>;

async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 3_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;
function startViews(q: JobQueue, params: Record<string, unknown>): JobRecord {
  const r = q.start('post', { shortcodes: [], ...params });
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
async function finished(s: Setup, job: JobRecord): Promise<JobRecord> {
  await until(statusIs(s.q, job.id, 'done'), 'done');
  return s.q.get(job.id)!;
}
const navs = (tab: FakeIgTab) => tab.calls.filter((c) => c.method === 'navigate').map((c) => new URL(c.params.url).pathname);

/** O reel na forma da aba Reels (com dono e pk), para gravar no banco. */
const clipsPost = (it: ReelItem): Post => parseUserClips(JSON.parse(clipsBody([it], false))).value!.items[0]!;
/** Grava no banco os reels sem views, com data (como uma leitura por /p/ ou pela grade). */
function seedReels(store: Store, items: ReelItem[], extra: Partial<Post> = {}): void {
  for (const it of items) store.upsertPost({ ...clipsPost(it), playCount: null, viewCount: null, combinedViewCount: null, takenAt: 1_765_000_000 + it.n, ...extra });
}
/** Itens newest-first: pks BASE - d para cada d. */
const page = (ds: number[], extra: Partial<ReelItem> = {}, n0 = 0): ReelItem[] => ds.map((d, i) => ({ n: n0 + i + 1, pk: pkAt(d), ...extra }));

describe('banco: migração 7 e a data das views', () => {
  it('um banco v6 com dados sobe para a v7: posts.views_read_at, null nas linhas de antes', () => {
    const dir = tempDir();
    const v6 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 6) });
    expect(v6.version).toBe(6);
    v6.sql.exec(`
      INSERT INTO users (id, username, first_seen_at, updated_at) VALUES ('1000000091', 'conta_inventada_v6', 1, 1);
      INSERT INTO posts (id, shortcode, owner_id, media_type, play_count, first_seen_at, updated_at)
        VALUES ('3000000000000000091_1000000091', 'EXEMPLOV6', '1000000091', 'video', 700, 1, 1);
    `);
    v6.close();
    const v7 = openDatabase(dir);
    expect(v7.version).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    const s = new Store(v7, new FakeClock());
    expect(s.getPost('3000000000000000091_1000000091')).toMatchObject({ shortcode: 'EXEMPLOV6', play_count: 700, views_read_at: null });
    v7.close();
  });

  it('views_read_at: gravada com play_count ou view_count; mantida por leitura sem views; combined_view_count sozinho não conta', () => {
    const clock = new FakeClock();
    const db = openDatabase(tempDir());
    cleanups.push(() => db.close());
    const s = new Store(db, clock);
    const reel = clipsPost({ n: 1 });
    s.upsertPost({ ...reel, playCount: null, viewCount: null, combinedViewCount: 50 });
    expect(s.getPost(reel.id!)!.views_read_at).toBeNull();
    const t1 = clock.now();
    s.upsertPost({ ...reel, playCount: 1_000 });
    expect(s.getPost(reel.id!)).toMatchObject({ play_count: 1_000, views_read_at: t1 });
    clock.setNow(t1 + 60_000);
    s.upsertPost({ ...reel, playCount: null, viewCount: null });
    expect(s.getPost(reel.id!)).toMatchObject({ play_count: 1_000, views_read_at: t1 });
    clock.setNow(t1 + 120_000);
    s.upsertPost({ ...reel, playCount: null, viewCount: 2_000 });
    expect(s.getPost(reel.id!)).toMatchObject({ play_count: 1_000, view_count: 2_000, views_read_at: t1 + 120_000 });
  });
});

describe('post_get: viewsReadAt e o post fresco pelo banco', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('fresco pelo banco só se gravado há menos de 6 h e completo; o resto vai a /p/', async () => {
    td = await startTestDaemon();
    const st = td.daemon.store;
    const sql = td.daemon.db.sql;
    // 1: reel com data e views (lido pela grade e pela aba Reels agora).
    st.upsertPost({ ...clipsPost({ n: 1 }), takenAt: 1_765_000_001, playCount: 1_234 });
    // 2: reel só da aba Reels (sem data).
    st.upsertPost(clipsPost({ n: 2 }));
    // 3: carrossel da grade sem os filhos.
    const tl = parseUserTimeline(JSON.parse(timelineBody([{ n: 3, type: 'carousel' }], false))).value!.items[0]!;
    st.upsertPost({ ...tl, carouselCount: 3, media: { ...tl.media, children: [] } });
    // 4: reel com data gravado há 7 h.
    st.upsertPost({ ...clipsPost({ n: 4 }), takenAt: 1_765_000_004 });
    sql.prepare('UPDATE posts SET updated_at = updated_at - 7 * 3600000 WHERE shortcode = ?').run(shortcodeOf(4));
    // 5: consulta velha (7 h, com comentários lidos) e o post regravado agora por list_posts.
    st.upsertPost({ ...clipsPost({ n: 5 }), takenAt: 1_765_000_005 });
    st.recordPostLookup({ shortcode: shortcodeOf(5), postId: clipsPost({ n: 5 }).id, code: null, commentsRead: true, jobId: null, readBy: null });
    sql.prepare('UPDATE post_lookups SET read_at = read_at - 7 * 3600000 WHERE shortcode = ?').run(shortcodeOf(5));
    const updated1 = st.getPost(clipsPost({ n: 1 }).id!)!.updated_at;

    const r = await rpcCall(td.port, td.token, Method.post_get, { shortcodes: [1, 2, 3, 4, 5].map(shortcodeOf) });
    const posts = (r.json as any).result.posts as any[];
    expect(posts.map((p) => [p.status, p.code, p.post === null])).toEqual([
      ['fresh', null, false], ['missing', null, false], ['missing', null, false], ['missing', null, false], ['fresh', null, false],
    ]);
    expect(posts[0]).toMatchObject({ readAt: updated1, post: { views: 1_234, viewsReadAt: updated1, commentsRead: false } });
    // Reel só da aba Reels: a data vem estimada pelo id, marcada; o banco continua sem taken_at.
    expect(posts[1].post).toMatchObject({ type: 'reel', takenAt: expect.any(Number), takenAtEstimated: true, viewsReadAt: expect.any(Number) });
    expect(posts[0].post).toMatchObject({ takenAt: 1_765_000_001, takenAtEstimated: false });
    expect(st.getPost(clipsPost({ n: 2 }).id!)!.taken_at).toBeNull();
    expect(posts[2].post).toMatchObject({ type: 'carousel', childrenMissing: true });
    // A consulta velha deste mesmo post leu os comentários: continua valendo.
    expect(posts[4].post.commentsRead).toBe(true);
  });
});

describe('job post: estágio das views (aba Reels do dono)', () => {
  it('2 reels de um dono na 1ª página: uma visita, nenhuma rolagem; só os pedidos são gravados; resumo só com contagens', async () => {
    const items = page([0, 1_000, 2_000, 3_000, 4_000]);
    const tab = new FakeIgTab({ reels: [clipsBody(items, true)] });
    const s = setup(tab);
    seedReels(s.store, [items[1]!, items[3]!]);
    const job = startViews(s.q, { views: [shortcodeOf(2), shortcodeOf(4)] });
    expect(job.params).toEqual({ shortcodes: [], views: [shortcodeOf(2), shortcodeOf(4)] });
    const done = await finished(s, job);
    expect(navs(tab)).toEqual(['/' + OWNER_HANDLE + '/reels/']);
    expect(tab.count('scroll')).toBe(0);
    expect(done.progress).toEqual({ done: 2, total: 2, unit: 'posts' });
    expect(done.summary).toMatchObject({
      shortcodes: 0, read: 0,
      views: {
        requested: 2, reels: 2, notReels: 0, unknown: 0, notInTab: 0, withViews: 0, noHandle: 0, owners: 1, visits: 1, found: 2, notFound: 0,
        scrolls: 0, pages: 1, stops: { covered: 1, passed: 0, end: 0, budget: 0, stalled: 0 },
      },
    });
    for (const it of [items[1]!, items[3]!]) {
      expect(s.store.getPost(idOf(it))).toMatchObject({ play_count: 1_000 * it.n, views_read_at: s.clock.now(), taken_at: 1_765_000_000 + it.n });
    }
    // Os outros reels da página não entram no banco.
    for (const it of [items[0]!, items[2]!, items[4]!]) expect(s.store.getPost(idOf(it))).toBeNull();
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [OWNER_HANDLE, OWNER_ID, shortcodeOf(2), pkAt(1_000), 'INVENTADO']) {
      expect(JSON.stringify(done.summary)).not.toContain(secret);
      expect(s.logs.join('\n')).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
  });

  it('achado depois de rolar, com o teto estimado pela 1ª página', async () => {
    const p1 = page([0, 1_000, 2_000, 3_000, 4_000]);
    const p2 = page([5_000, 6_000, 7_000, 8_000, 9_000], {}, 5);
    const tab = new FakeIgTab({ reels: [clipsBody(p1, true), clipsBody(p2, true)] });
    const s = setup(tab);
    seedReels(s.store, [p1[0]!, p2[3]!]);
    const done = await finished(s, startViews(s.q, { views: [shortcodeOf(1), shortcodeOf(9)] }));
    // Passo de 1000 por reel, 4 reels até o mais velho pedido: ceil(4/5)*2 + 4 = 6.
    expect(done.summary).toMatchObject({ views: { found: 2, scrolls: 1, maxScrolls: 6, pages: 2, visits: 1, stops: { covered: 1 } } });
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params.target)).toEqual(['profile_reels']);
    expect(s.store.getPost(idOf(p2[3]!))!.play_count).toBe(9_000);
    // A rolagem do job posts (sessão 2.9): um passo de roda na aba Reels e a espera curta de 3 s.
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params.steps)).toEqual([1]);
    expect(tab.calls.filter((c) => c.method === 'net_wait' && c.params.filter.friendlyName === REELS_NEXT).map((c) => c.params.timeoutMs)).toEqual([3_000]);
  });

  it('passed: um fixado velho no topo não para; o primeiro não fixado mais velho que o pedido para; não achado fica sem views', async () => {
    const p1 = [{ n: 1, pk: pkAt(50_000), pinned: true }, ...page([0, 1_000, 2_000], {}, 1)];
    const p2 = page([3_000, 4_000, 6_000], {}, 4);
    const tab = new FakeIgTab({ reels: [clipsBody(p1, true), clipsBody(p2, true), clipsBody(page([7_000], {}, 7), false)] });
    const s = setup(tab);
    const missing: ReelItem = { n: 20, pk: pkAt(5_000) };
    seedReels(s.store, [missing]);
    const done = await finished(s, startViews(s.q, { views: [shortcodeOf(20)] }));
    expect(done.summary).toMatchObject({ views: { found: 0, notFound: 1, scrolls: 1, pages: 2, stops: { passed: 1 } } });
    expect(s.store.getPost(idOf(missing))).toMatchObject({ play_count: null, views_read_at: null });
  });

  it('end: a lista acaba sem achar', async () => {
    const tab = new FakeIgTab({ reels: [clipsBody(page([0, 1_000]), false)] });
    const s = setup(tab);
    seedReels(s.store, [{ n: 30, pk: pkAt(5_000) }]);
    const done = await finished(s, startViews(s.q, { views: [shortcodeOf(30)] }));
    expect(done.summary).toMatchObject({ views: { found: 0, notFound: 1, scrolls: 0, stops: { end: 1 } } });
  });

  it('teto do dono: rola até a estimativa e para com budget; menos de 2 não fixados = VIEWS_FALLBACK_SCROLLS', async () => {
    const first = page([0, 1_000, 2_000, 3_000, 4_000]);
    // As páginas seguintes andam devagar (pks quase iguais): nunca passam do pedido.
    const slow = Array.from({ length: 15 }, (_, k) => clipsBody(page([4_001 + k * 10, 4_002 + k * 10], {}, 100 + k * 2), true));
    const tab = new FakeIgTab({ reels: [clipsBody(first, true), ...slow] });
    const s = setup(tab);
    seedReels(s.store, [{ n: 40, pk: pkAt(10_000) }]);
    const done = await finished(s, startViews(s.q, { views: [shortcodeOf(40)] }));
    // (BASE-4000 - (BASE-10000)) / 1000 = 6 reels: ceil(6/5)*2 + 4 = 8.
    expect(done.summary).toMatchObject({ views: { found: 0, scrolls: 8, maxScrolls: 8, stops: { budget: 1 } } });
    expect(tab.count('scroll')).toBe(8);
    expect(viewsCeiling([BASE], BASE - 1n)).toBe(VIEWS_FALLBACK_SCROLLS);
    expect(viewsCeiling([BASE, BASE - 10n], BASE)).toBe(VIEWS_SCROLL_SLACK);
    expect(viewsCeiling([BASE, BASE - 1n], 0n)).toBeLessThanOrEqual(10_000);
    expect(VIEWS_MAX_SCROLLS).toBe(100);
  });

  it('dois donos = duas visitas, na ordem em que aparecem; vídeo fora da aba, dono sem username, imagem, desconhecido e com views são pulados', async () => {
    const mine = page([0, 1_000]);
    const theirs = page([0, 1_000], { owner: OTHER }, 10);
    const tab = new FakeIgTab({ reelsOf: { [OWNER_HANDLE]: [clipsBody(mine, false)], [OTHER.username]: [clipsBody(theirs, false)] } });
    const s = setup(tab);
    seedReels(s.store, [theirs[0]!, mine[1]!]);
    // Vídeo do feed (não clips), reel de dono sem username, reel que já tem views, uma imagem.
    seedReels(s.store, [{ n: 50, pk: pkAt(50) }], { productType: 'feed' });
    const noName = clipsPost({ n: 51, pk: pkAt(51), owner: { id: '1000000003', username: 'x' } });
    s.store.upsertPost({ ...noName, playCount: null, viewCount: null, owner: { ...noName.owner!, username: null } });
    s.store.upsertPost(clipsPost({ n: 52, pk: pkAt(52) }));
    const image = parseUserTimeline(JSON.parse(timelineBody([{ n: 53 }], false))).value!.items[0]!;
    s.store.upsertPost(image);
    const views = [11, 2, 50, 51, 52, 53, 99].map(shortcodeOf);
    const done = await finished(s, startViews(s.q, { views }));
    expect(navs(tab)).toEqual(['/' + OTHER.username + '/reels/', '/' + OWNER_HANDLE + '/reels/']);
    expect(done.summary).toMatchObject({
      views: { requested: 7, reels: 2, notInTab: 1, noHandle: 1, withViews: 1, notReels: 1, unknown: 1, owners: 2, visits: 2, found: 2, stops: { covered: 2 } },
    });
    expect(s.store.getPost(idOf(theirs[0]!))!.play_count).toBe(11_000);
    expect(s.store.getPost(idOf(mine[1]!))!.play_count).toBe(2_000);
  });

  it('viewsMaxAgeMs: views velhas (ou sem data) contam como faltando; sem ele, só as sem views', async () => {
    const items = page([0, 1_000]);
    const tab = new FakeIgTab({ reels: [clipsBody(items, false)] });
    const s = setup(tab);
    s.store.upsertPost({ ...clipsPost(items[0]!), playCount: 5 });
    s.clock.setNow(s.clock.now() + VIEWS_MAX_AGE_MS + 1);
    const a = await finished(s, startViews(s.q, { views: [shortcodeOf(1)] }));
    expect(a.summary).toMatchObject({ views: { reels: 0, withViews: 1, visits: 0 } });
    expect(navs(tab)).toEqual([]);
    const b = await finished(s, startViews(s.q, { views: [shortcodeOf(1)], viewsMaxAgeMs: VIEWS_MAX_AGE_MS }));
    expect(b.summary).toMatchObject({ views: { reels: 1, found: 1, visits: 1 } });
    expect(s.store.getPost(idOf(items[0]!))).toMatchObject({ play_count: 1_000, views_read_at: s.clock.now() });
  });

  it('orçamento do dia na rolagem: o estágio acaba com budget, code e retryAt; o próximo dono não é visitado', async () => {
    const tab = new FakeIgTab({
      reelsOf: { [OWNER_HANDLE]: [clipsBody(page([0, 1_000, 2_000]), true)], [OTHER.username]: [clipsBody(page([0], { owner: OTHER }, 10), false)] },
    });
    const s = setup(tab);
    seedReels(s.store, [{ n: 60, pk: pkAt(9_000) }, { n: 61, pk: pkAt(0), owner: OTHER }]);
    const retryAt = s.clock.now() + 10 * 3_600_000;
    tab.scrollError = { code: ErrorCode.BUDGET_EXHAUSTED, message: 'teto do dia', retryAt };
    const done = await finished(s, startViews(s.q, { views: [shortcodeOf(60), shortcodeOf(61)] }));
    expect(navs(tab)).toEqual(['/' + OWNER_HANDLE + '/reels/']);
    expect(done.summary).toMatchObject({ views: { code: ErrorCode.BUDGET_EXHAUSTED, retryAt, visits: 1, found: 0, notFound: 2, stops: { budget: 2 } } });
  });

  it('orçamento por hora: o job espera (waiting) e o runner volta sozinho', async () => {
    const tab = new FakeIgTab({ reels: [clipsBody(page([0, 1_000]), true)] });
    const s = setup(tab);
    seedReels(s.store, [{ n: 70, pk: pkAt(9_000) }]);
    tab.scrollError = { code: ErrorCode.BUDGET_EXHAUSTED, message: 'teto da hora', retryAt: s.clock.now() + 600_000 };
    const job = startViews(s.q, { views: [shortcodeOf(70)] });
    await until(statusIs(s.q, job.id, 'waiting'), 'waiting');
    expect(s.q.get(job.id)!.errorCode).toBe(ErrorCode.BUDGET_EXHAUSTED);
  });

  it('aba em segundo plano na rolagem: pausa com TAB_HIDDEN', async () => {
    const tab = new FakeIgTab({ reels: [clipsBody(page([0, 1_000]), true), clipsBody(page([2_000]), false)] });
    const s = setup(tab);
    seedReels(s.store, [{ n: 80, pk: pkAt(1_500) }]);
    tab.scrollHidden = true;
    const job = startViews(s.q, { views: [shortcodeOf(80)] });
    await until(statusIs(s.q, job.id, 'paused'), 'paused');
    expect(s.q.get(job.id)!.pauseReason).toBe(ErrorCode.TAB_HIDDEN);
  });

  it('params: ao menos um shortcode em shortcodes ou views; views 1 a 30 válidos; viewsMaxAgeMs positivo; o formato antigo vale', () => {
    const s = setup(new FakeIgTab());
    for (const bad of [
      { shortcodes: [] }, { shortcodes: [], views: [] }, { shortcodes: ['A1'], views: [] }, { shortcodes: [], views: ['com espaço'] },
      { shortcodes: [], views: Array.from({ length: 31 }, (_, i) => 'SC' + i) }, { shortcodes: [], views: ['A1'], viewsMaxAgeMs: 0 },
      { views: ['A1'] },
    ]) {
      expect(s.q.start('post', bad), JSON.stringify(bad).slice(0, 50)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    }
    expect(s.q.start('post', { shortcodes: ['A1', 'A1'] })).toMatchObject({ ok: true, job: { params: { shortcodes: ['A1'] } } });
    expect(s.q.start('post', { shortcodes: [], views: ['A1', 'A1'], viewsMaxAgeMs: VIEWS_MAX_AGE_MS })).toMatchObject({
      ok: true, job: { params: { shortcodes: [], views: ['A1'], viewsMaxAgeMs: VIEWS_MAX_AGE_MS } },
    });
  });
});

// Posts de uma conta (sessão 2.2): o job 'posts' com a aba simulada (fake-ig-tab.ts: grade e aba Reels inventadas) e o
// método posts_list. Handles, ids, legendas e números inventados.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, POSTS_MAX_SCROLLS } from '@insta/shared';
import { parseUserTimeline } from '@insta/shared/ig';
import {
  AuditLog, Breaker, JobQueue, JobRegistry, POSTS_PAGE_WAIT_MS, POSTS_STALL_WAIT_MS, Store, defaultMaxScrolls, openDatabase, postsJob, profileJob,
  profileMaxScrolls, resultMarks,
} from '../src/index';
import { JobInterrupt } from '../src/jobs';
import type { StepContext } from '../src/jobs/types';
import { postListItem } from '../src/post-rows';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import {
  FakeIgTab, GRID_NEXT, OWNER_HANDLE, OWNER_ID, clipsBody, postId, postPk, profileBody, shortcodeOf, timelineBody,
} from './fake-ig-tab';
import type { GridItem, ReelItem } from './fake-ig-tab';

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const grid = (ns: number[], extra: Partial<GridItem> = {}): GridItem[] => ns.map((n) => ({ n, ...extra }));
const reels = (ns: number[], extra: Partial<ReelItem> = {}): ReelItem[] => ns.map((n) => ({ n, ...extra }));

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(tab: FakeIgTab) {
  const dir = mkdtempSync(join(tmpdir(), 'insta-posts-test-'));
  dirs.push(dir);
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(postsJob).register(profileJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'),
    log: (m) => logs.push(m), settleTimeoutMs: 50, dispatch: async (m, p) => tab.dispatch(m, p),
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  q.startRunner();
  return { q, store, db, clock, dir, logs };
}

async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 3_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
function startPosts(q: JobQueue, params: Record<string, unknown>): JobRecord {
  const r = q.start('posts', { handle: OWNER_HANDLE, ...params });
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;
async function finished(s: ReturnType<typeof setup>, job: JobRecord): Promise<JobRecord> {
  await until(statusIs(s.q, job.id, 'done'), 'done');
  return s.q.get(job.id)!;
}
const resultIds = (s: ReturnType<typeof setup>, id: string) => s.store.jobPosts(id, { limit: 1_000 }).map((p) => p.id);
const navs = (tab: FakeIgTab) => tab.calls.filter((c) => c.method === 'navigate').map((c) => new URL(c.params.url).pathname);
const scrolls = (tab: FakeIgTab) => tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params.target);

describe('job posts', () => {
  it('kind posts: perfil e 1ª página no primeiro passo, uma rolagem por página, para no limit; resumo só com números', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 24)), true), timelineBody(grid(range(25, 36)), false)],
    });
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'posts', limit: 15 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({
      kind: 'posts', limit: 15, collected: 15, images: 15, reels: 0, carousels: 0, stop: 'limit', pages: 2, scrolls: 1,
      maxScrolls: defaultMaxScrolls('posts', 15), skippedPinned: 0, items: { users: 1, posts: 15, edges: 0 },
    });
    expect(done.summary).not.toHaveProperty('complementStop');
    expect(done.progress).toEqual({ done: 15, total: 15, unit: 'posts' });
    expect(resultIds(s, job.id)).toEqual(range(1, 15).map(postId));
    expect(navs(tab)).toEqual(['/' + OWNER_HANDLE + '/']);
    expect(scrolls(tab)).toEqual(['profile_grid']);
    // A consulta do perfil fica gravada (get_profile fica fresco).
    expect(s.store.profileLookups([OWNER_HANDLE])[0]).toMatchObject({ user_id: OWNER_ID, code: null, job_id: job.id });
    // Nada do Instagram (handle, id, shortcode, legenda) no resumo, no log ou na auditoria.
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [OWNER_HANDLE, OWNER_ID, shortcodeOf(1), postId(1), 'Legenda']) {
      expect(JSON.stringify(done.summary)).not.toContain(secret);
      expect(s.logs.join('\n')).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
  });

  it('fim da lista (has_next_page false) e dedupe: o mesmo post em duas páginas conta uma vez', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid([12, ...range(13, 20)], { type: 'carousel' }), false)],
    });
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'posts', limit: 50 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ collected: 20, images: 12, carousels: 8, stop: 'end', pages: 2, scrolls: 1, childrenMissing: 0, items: { posts: 20 } });
    expect(resultIds(s, job.id)).toEqual(range(1, 20).map(postId));
  });

  it('since: o primeiro post não fixado mais velho para; o fixado velho só é pulado; skipPinned pula os fixados e conta', async () => {
    const page = [
      { n: 1, pinned: true, taken: 1_000 }, { n: 2, pinned: true, taken: 5_000 }, { n: 3, taken: 4_000 }, { n: 4, taken: 3_000 },
      { n: 5, taken: 1_500 }, { n: 6, taken: 1_400 },
    ];
    const tab = new FakeIgTab({ grid: [timelineBody(page, true), timelineBody(grid([7]), false)] });
    const s = setup(tab);
    const a = await finished(s, startPosts(s.q, { kind: 'posts', limit: 30, since: 2_000 }));
    expect(a.summary).toMatchObject({ collected: 3, stop: 'since', skippedPinned: 0, scrolls: 0, olderThanSince: 0 });
    expect(resultIds(s, a.id)).toEqual([2, 3, 4].map(postId));
    const tab2 = new FakeIgTab({ grid: [timelineBody(page, true), timelineBody(grid([7]), false)] });
    const s2 = setup(tab2);
    const b = await finished(s2, startPosts(s2.q, { kind: 'posts', limit: 30, since: 2_000, skipPinned: true }));
    expect(b.summary).toMatchObject({ collected: 2, stop: 'since', skippedPinned: 2 });
    expect(resultIds(s2, b.id)).toEqual([3, 4].map(postId));
    // Sem since, skipPinned só pula os fixados e segue até o fim.
    const tab3 = new FakeIgTab({ grid: [timelineBody(page, true), timelineBody(grid([7]), false)] });
    const s3 = setup(tab3);
    const c = await finished(s3, startPosts(s3.q, { kind: 'posts', limit: 30, skipPinned: true }));
    expect(c.summary).toMatchObject({ collected: 5, stop: 'end', skippedPinned: 2, scrolls: 1 });
  });

  it('kind reels: aba Reels (principal, com views) e a grade como complemento (legenda e data); para quando cobre', async () => {
    // As listas vão do mais novo ao mais velho (pk maior primeiro). Reels 160, 150, 140, 130, 120 e 110; na grade, 160 e 150 na
    // 1ª página (lida no perfil, achada depois no buffer), 140, 130 e 110 na 2ª (o 120 não está na grade).
    const R = [160, 150, 140, 130, 120, 110];
    const tab = new FakeIgTab({
      grid: [
        timelineBody([{ n: 170 }, { n: 160, type: 'reel', cvc: null }, { n: 150, type: 'reel', cvc: null }], true),
        timelineBody([{ n: 140, type: 'reel' }, { n: 130, type: 'reel' }, { n: 125 }, { n: 110, type: 'reel' }, { n: 100 }], true),
        timelineBody(grid([90]), false),
      ],
      reels: [clipsBody(reels(R.slice(0, 4)), true), clipsBody(reels(R.slice(4)), false)],
    });
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'reels', limit: 10 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({
      kind: 'reels', collected: 6, reels: 6, stop: 'end', complementStop: 'covered', withViews: 6, withoutViews: 0, withCaption: 5,
      undated: 1, pages: 4, scrolls: 2, items: { users: 1, posts: 6 },
    });
    expect(navs(tab)).toEqual(['/' + OWNER_HANDLE + '/', '/' + OWNER_HANDLE + '/reels/', '/' + OWNER_HANDLE + '/']);
    expect(scrolls(tab)).toEqual(['profile_reels', 'profile_grid']);
    // O resultado é só o dos reels, na ordem da aba Reels; nenhum post da grade que não é deles.
    expect(resultIds(s, job.id)).toEqual(R.map(postId));
    expect(s.store.getPost(postId(170))).toBeNull();
    // O banco juntou as duas formas: views da aba Reels, legenda e data da grade.
    expect(s.store.getPost(postId(160))).toMatchObject({ play_count: 160_000, taken_at: 1_765_000_160 });
    expect(s.store.getPost(postId(160))!.caption).not.toBeNull();
    expect(s.store.getPost(postId(120))).toMatchObject({ play_count: 120_000, taken_at: null, caption: null });
    // O reel fora da grade (sem taken_at) sai de posts_list com a data estimada pelo id, marcada; o banco segue sem data.
    const list = s.store.jobPosts(job.id, { limit: 1_000 }).map((row) => postListItem(row, OWNER_HANDLE, []));
    expect(list.find((p) => p.id === postId(120))).toMatchObject({ takenAt: expect.any(Number), takenAtEstimated: true });
    expect(list.find((p) => p.id === postId(160))).toMatchObject({ takenAt: 1_765_000_160, takenAtEstimated: false });
    expect(s.store.getPost(postId(120))!.taken_at).toBeNull();
  });

  it('kind reels sem reels no perfil (total_clips_count 0): termina no primeiro passo, sem abrir a aba', async () => {
    const tab = new FakeIgTab({ profile: profileBody({ clipsCount: 0 }), grid: [timelineBody(grid([1]), false)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'reels', limit: 10 }));
    expect(done.summary).toMatchObject({ collected: 0, stop: 'end', items: { users: 1, posts: 0 } });
    expect(navs(tab)).toHaveLength(1);
  });

  it('kind all: a grade coleta; a aba Reels traz as views dos reels coletados (complemento que cobre)', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody([{ n: 1 }, { n: 201, type: 'reel', cvc: null }, { n: 2, type: 'carousel' }, { n: 202, type: 'reel', cvc: null }, { n: 3 }], true)],
      reels: [clipsBody(reels([201, 203, 202]), true), clipsBody(reels([204]), false)],
    });
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'all', limit: 4 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({
      kind: 'all', collected: 4, reels: 2, images: 1, carousels: 1, stop: 'limit', complementStop: 'covered', withViews: 2, withoutViews: 2,
      scrolls: 0, items: { posts: 4 },
    });
    expect(resultIds(s, job.id)).toEqual([1, 201, 2, 202].map(postId));
    // O reel da aba que não foi coletado (203) não entra no resultado nem no banco.
    expect(s.store.getPost(postId(203))).toBeNull();
    expect(s.store.getPost(postId(202))).toMatchObject({ play_count: 202_000 });
  });

  it('kind all: complemento que não cobre (o reel não está na aba) para no fim da lista; views ausentes no resumo', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody([{ n: 201, type: 'reel', cvc: null }, { n: 1 }], false)],
      reels: [clipsBody(reels([301, 302]), true), clipsBody(reels([303]), false)],
    });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'all', limit: 10 }));
    expect(done.summary).toMatchObject({ collected: 2, stop: 'end', complementStop: 'end', withViews: 0, withoutViews: 2, scrolls: 1 });
  });

  it('kind all sem reel coletado: o complemento é pulado', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid([1, 2]), false)], reels: [clipsBody(reels([301]), false)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'all', limit: 10 }));
    expect(done.summary).toMatchObject({ collected: 2, stop: 'end' });
    expect(done.summary).not.toHaveProperty('complementStop');
    expect(navs(tab)).toHaveLength(1);
  });

  it('orçamento: maxScrolls para o job com o que tem (budget), sem complemento', async () => {
    const pages = range(0, 9).map((k) => timelineBody(grid(range(k * 12 + 1, k * 12 + 12), { type: 'reel' }), true));
    const tab = new FakeIgTab({ grid: pages, reels: [clipsBody(reels([1]), false)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'all', limit: 100, maxScrolls: 2 }));
    expect(done.summary).toMatchObject({ collected: 36, stop: 'budget', scrolls: 2, maxScrolls: 2 });
    expect(done.summary).not.toHaveProperty('complementStop');
    expect(done.summary).not.toHaveProperty('code');
    expect(navs(tab)).toHaveLength(1);
  });

  it('recusa do scroll por orçamento do dia (BUDGET_EXHAUSTED além de 1 h) ou LOCAL_CAP: termina com budget, o código e o prazo', async () => {
    for (const code of [ErrorCode.BUDGET_EXHAUSTED, ErrorCode.LOCAL_CAP]) {
      const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid([13]), false)] });
      const s = setup(tab);
      const retryAt = s.clock.now() + 2 * 3_600_000;
      tab.scrollError = { code, message: 'orçamento', retryAt };
      const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 30 }));
      expect(done.summary).toMatchObject({ collected: 12, stop: 'budget', code, retryAt, scrolls: 0 });
    }
  });

  it('BUDGET_EXHAUSTED com prazo de até 1 h (teto por hora): o job espera (waiting) e continua sozinho', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid([13]), false)] });
    const s = setup(tab);
    tab.scrollError = { code: ErrorCode.BUDGET_EXHAUSTED, message: 'orçamento da hora', retryAt: s.clock.now() + 10 * 60_000 };
    const job = startPosts(s.q, { kind: 'posts', limit: 30 });
    await until(statusIs(s.q, job.id, 'waiting'), 'waiting');
    expect(s.q.get(job.id)).toMatchObject({ errorCode: ErrorCode.BUDGET_EXHAUSTED, retryAt: s.clock.now() + 10 * 60_000 });
    tab.scrollError = null;
    await s.clock.advance(10 * 60_000 + 1_000);
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ collected: 13, stop: 'end', scrolls: 1 });
    expect(done.summary).not.toHaveProperty('code');
  });

  it('no teto de rolagens, as páginas que já chegaram ainda são lidas antes de parar', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 24)), true), timelineBody(grid(range(25, 36)), true), timelineBody(grid([37]), false)],
    });
    tab.beforeScroll = (n) => {
      if (n === 1) tab.answer('scroll', { target: 'profile_grid' });
    };
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 100, maxScrolls: 1 }));
    expect(done.summary).toMatchObject({ collected: 36, stop: 'budget', scrolls: 1, pages: 3 });
  });

  it('scroll na página errada (WRONG_PAGE: um post aberto): abre a aba do estágio de novo e segue; de novo logo depois = stalled', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 20)), false)] });
    tab.beforeScroll = (n) => {
      if (n === 1) tab.goTo('post');
    };
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 50 }));
    expect(done.summary).toMatchObject({ collected: 20, stop: 'end', items: { posts: 20 } });
    expect(navs(tab)).toEqual(['/' + OWNER_HANDLE + '/', '/' + OWNER_HANDLE + '/']);
    const stuck = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid([13]), false)] });
    stuck.alwaysWrongPage = true;
    const s2 = setup(stuck);
    const d2 = await finished(s2, startPosts(s2.q, { kind: 'posts', limit: 50 }));
    expect(d2.summary).toMatchObject({ collected: 12, stop: 'stalled', scrolls: 0 });
    expect(navs(stuck)).toHaveLength(2);
  });

  it('Store: carrossel sem carousel_media na resposta não grava linhas de mídia (nem apaga as que existem)', () => {
    const s = setup(new FakeIgTab());
    const full = JSON.parse(timelineBody([{ n: 2, type: 'carousel' }], false));
    const node = full.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges[0].node;
    const kids = node.carousel_media.length as number;
    const parse = (body: unknown) => parseUserTimeline(body).value!.items[0]!;
    s.store.upsertPost(parse(full));
    const before = s.store.getMedia(postId(2));
    expect(before).toHaveLength(kids);
    const bare = structuredClone(full);
    bare.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges[0].node.carousel_media = null;
    s.store.upsertPost(parse(bare));
    expect(s.store.getMedia(postId(2))).toEqual(before);
    // Visto só sem os filhos: nenhuma linha (childrenMissing marca para get_post).
    const other = JSON.parse(JSON.stringify(bare).replaceAll(postPk(2), postPk(3)));
    s.store.upsertPost(parse(other));
    expect(s.store.getPost(postId(3))).not.toBeNull();
    expect(s.store.getMedia(postId(3))).toEqual([]);
  });

  it('outra recusa do governador no scroll (PACING): o job espera (waiting), como todo job', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid([13]), false)] });
    tab.scrollError = { code: ErrorCode.PACING, message: 'pausa', retryAt: Date.now() + 60_000 };
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'posts', limit: 30 });
    await until(statusIs(s.q, job.id, 'waiting'), 'waiting');
    expect(s.q.get(job.id)).toMatchObject({ errorCode: ErrorCode.PACING });
  });

  it('três rolagens sem página com a aba visível: o estágio para (stalled)', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 30 }));
    expect(done.summary).toMatchObject({ collected: 12, stop: 'stalled', scrolls: 3 });
  });

  it('três rolagens vazias com a aba escondida (ig_status): pausa TAB_HIDDEN', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true)] });
    tab.visible = false;
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'posts', limit: 30 });
    await until(statusIs(s.q, job.id, 'paused'), 'pausa');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN, errorCode: ErrorCode.TAB_HIDDEN });
    expect(tab.count('scroll')).toBe(3);
  });

  it('scroll com a aba em segundo plano (visible false, moved 0): pausa TAB_HIDDEN na hora; retomada com a página recarregada abre a aba de novo e deduplica', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 24)), true), timelineBody(grid(range(25, 30)), false)],
    });
    tab.scrollHidden = true;
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'posts', limit: 50 });
    await until(statusIs(s.q, job.id, 'paused'), 'pausa');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });
    expect(tab.count('scroll')).toBe(1);
    expect(resultIds(s, job.id)).toHaveLength(12);
    // A pessoa traz a aba para a frente e ela recarrega (outro pageId): o job abre a grade de novo e segue sem contar duas vezes.
    tab.scrollHidden = false;
    tab.reload();
    expect(s.q.resume(job.id).ok).toBe(true);
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ collected: 30, stop: 'end', items: { posts: 30 } });
    expect(resultIds(s, job.id)).toEqual(range(1, 30).map(postId));
    expect(navs(tab)).toEqual(['/' + OWNER_HANDLE + '/', '/' + OWNER_HANDLE + '/']);
  });

  it('perfil inteiro: 1.300 posts num job só; pausa no meio, retoma pelo cursor sem contar duas vezes, e posts_list acha o último', async () => {
    const pages = Math.ceil(1_300 / 12);
    const tab = new FakeIgTab({
      grid: Array.from({ length: pages }, (_, i) => timelineBody(grid(range(i * 12 + 1, Math.min((i + 1) * 12, 1_300))), i < pages - 1)),
    });
    tab.beforeScroll = (n) => {
      if (n === 60) tab.scrollHidden = true;
    };
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'posts', limit: 1_500, maxScrolls: POSTS_MAX_SCROLLS });
    await until(statusIs(s.q, job.id, 'paused'), 'pausa');
    const before = resultMarks(s.q.get(job.id)!.cursor)!.size;
    expect(before).toBeGreaterThan(200);
    expect(before).toBeLessThan(1_300);
    tab.beforeScroll = null;
    tab.scrollHidden = false;
    expect(s.q.resume(job.id).ok).toBe(true);
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ limit: 1_500, collected: 1_300, stop: 'end', items: { posts: 1_300 } });
    expect(resultMarks(done.cursor)!.size).toBe(1_300);
    expect(s.store.jobPosts(job.id, { limit: 2_000 }).map((p) => p.id)).toEqual(range(1, 1_300).map(postId));
  });

  it('página recarregada no meio de uma rolagem: o passo seguinte abre a aba de novo', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 20)), false)],
    });
    tab.beforeScroll = (n) => {
      if (n === 1) tab.reload();
    };
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 50 }));
    expect(done.summary).toMatchObject({ collected: 20, stop: 'end', items: { posts: 20 } });
    expect(navs(tab)).toHaveLength(2);
  });

  it('duas páginas chegaram de uma rolagem: a segunda é lida do buffer sem rolar de novo', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 24)), true), timelineBody(grid(range(25, 26)), false)],
    });
    // Na 1ª rolagem a aba baixa duas páginas.
    tab.beforeScroll = (n) => {
      if (n === 1) tab.answer('scroll', { target: 'profile_grid' });
    };
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 50 }));
    expect(done.summary).toMatchObject({ collected: 26, stop: 'end', pages: 3 });
    expect(tab.calls.filter((c) => c.method === 'scroll')).toHaveLength(2);
  });

  it('perfil inexistente (NOT_FOUND) e indisponível: done com o código, a consulta gravada; privado fechado: PRIVATE sem grade', async () => {
    const nf = new FakeIgTab({ profile: null, notice: true });
    const s = setup(nf);
    const a = await finished(s, startPosts(s.q, { kind: 'all', limit: 10 }));
    expect(a.summary).toMatchObject({ collected: 0, stop: 'not_found', code: ErrorCode.NOT_FOUND, items: { users: 0, posts: 0 } });
    expect(s.store.profileLookups([OWNER_HANDLE])[0]).toMatchObject({ code: ErrorCode.NOT_FOUND, user_id: null });
    const un = new FakeIgTab({ profile: null });
    const s2 = setup(un);
    expect((await finished(s2, startPosts(s2.q, { kind: 'reels', limit: 10 }))).summary).toMatchObject({ stop: 'unavailable', code: ErrorCode.PROFILE_UNAVAILABLE });
    const pv = new FakeIgTab({ profile: profileBody({ isPrivate: true, following: false }), grid: [timelineBody(grid([1]), false)] });
    const s3 = setup(pv);
    const c = await finished(s3, startPosts(s3.q, { kind: 'posts', limit: 10 }));
    expect(c.summary).toMatchObject({ collected: 0, stop: 'private', code: ErrorCode.PRIVATE, items: { users: 1, posts: 0 } });
    expect(pv.calls.filter((x) => x.method === 'net_wait').map((x) => x.params.filter.friendlyName)).toEqual(['PolarisProfilePageContentQuery']);
    expect(s3.store.profileLookups([OWNER_HANDLE])[0]).toMatchObject({ code: ErrorCode.PRIVATE, user_id: OWNER_ID });
  });

  it('params: handle válido em minúsculas, kind, limit 1..1500, since, skipPinned, maxScrolls 1..400; extras recusados', () => {
    const s = setup(new FakeIgTab());
    for (const bad of [
      { handle: '@conta', kind: 'all', limit: 1 }, { handle: 'explore', kind: 'all', limit: 1 }, { handle: 'conta', kind: 'stories', limit: 1 },
      { handle: 'conta', kind: 'all', limit: 0 }, { handle: 'conta', kind: 'all', limit: 1_501 }, { handle: 'conta', kind: 'all', limit: 1.5 },
      { handle: 'conta', kind: 'all', limit: 1, since: -1 }, { handle: 'conta', kind: 'all', limit: 1, maxScrolls: 401 },
      { handle: 'conta', kind: 'all', limit: 1, skipPinned: 'sim' }, { handle: 'conta', kind: 'all', limit: 1, extra: 1 }, { kind: 'all', limit: 1 },
    ]) {
      expect(s.q.start('posts', bad), JSON.stringify(bad)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    }
    const r = s.q.start('posts', { handle: 'Conta.Exemplo', kind: 'reels', limit: 5, since: 1_700_000_000, skipPinned: true, maxScrolls: 3 });
    expect(r.ok && r.job.params).toEqual({ handle: 'conta.exemplo', kind: 'reels', limit: 5, since: 1_700_000_000, skipPinned: true, maxScrolls: 3 });
    expect(defaultMaxScrolls('posts', 30)).toBe(12);
    expect(defaultMaxScrolls('reels', 30)).toBe(24);
    // 200 posts com kind all: 34 da grade + 80 da aba Reels + 6 de folga, abaixo do teto de 150 (sessão 1.9).
    expect(defaultMaxScrolls('all', 200)).toBe(120);
  });
});

describe('job posts: leitura mais rápida (sessão 2.9)', () => {
  /** Esperas (timeoutMs) dos net_wait pela página seguinte da lista. */
  const nextWaits = (tab: FakeIgTab, name = GRID_NEXT) =>
    tab.calls.filter((c) => c.method === 'net_wait' && c.params.filter.friendlyName === name).map((c) => c.params.timeoutMs);

  it('passos de roda por lista: 2 na grade, 1 na aba Reels', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody([{ n: 170 }, { n: 160, type: 'reel' }], true), timelineBody([{ n: 150, type: 'reel' }, { n: 140, type: 'reel' }], false)],
      reels: [clipsBody(reels([160, 150]), true), clipsBody(reels([140]), false)],
    });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'reels', limit: 10 }));
    expect(done.summary).toMatchObject({ collected: 3, stop: 'end', complementStop: 'covered', undated: 0, scrolls: 2 });
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params)).toEqual([
      { target: 'profile_reels', steps: 1 }, { target: 'profile_grid', steps: 2 },
    ]);
  });

  it('espera curta (3 s) depois de cada rolagem; 10 s só na rolagem que, vazia, declara a lista parada', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 30 }));
    expect(done.summary).toMatchObject({ collected: 12, stop: 'stalled', scrolls: 3 });
    expect(POSTS_PAGE_WAIT_MS).toBe(3_000);
    expect(POSTS_STALL_WAIT_MS).toBe(10_000);
    expect(nextWaits(tab)).toEqual([3_000, 3_000, 10_000]);
  });

  it('página que chega depois da espera curta: lida no passo seguinte, sem outra rolagem', async () => {
    const tab = new FakeIgTab({
      grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid(range(13, 24)), true), timelineBody(grid(range(25, 30)), false)],
    });
    tab.lateScrolls = new Set([1]);
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 50 }));
    expect(done.summary).toMatchObject({ collected: 30, stop: 'end', pages: 3, scrolls: 2 });
    expect(resultIds(s, done.id)).toEqual(range(1, 30).map(postId));
    expect(tab.count('scroll')).toBe(2);
    // A rolagem vazia (página atrasada) não levou à espera longa: a página atrasada zerou as vazias.
    expect(nextWaits(tab)).toEqual([3_000, 3_000]);
  });

  it('profileMaxScrolls: kind reels pela razão posts/reels do perfil (presa em 1..8; sem reels contados = 3); posts e all como antes', () => {
    // limit 30: aba Reels 12, grade ceil(30 * razão / 12) * 2, mais 6.
    expect(profileMaxScrolls('reels', 30, 240, 30)).toBe(12 + 40 + 6);
    expect(profileMaxScrolls('reels', 30, 30, 30)).toBe(defaultMaxScrolls('reels', 30));
    expect(profileMaxScrolls('reels', 30, 10, 30)).toBe(defaultMaxScrolls('reels', 30));
    expect(profileMaxScrolls('reels', 30, 9_000, 30)).toBe(58);
    expect(profileMaxScrolls('reels', 30, 42, 17)).toBe(12 + 14 + 6);
    expect(profileMaxScrolls('reels', 30, 100, 0)).toBe(12 + 16 + 6);
    expect(profileMaxScrolls('reels', 30, null, 10)).toBe(34);
    expect(profileMaxScrolls('reels', 30, 100, null)).toBe(34);
    expect(profileMaxScrolls('reels', 200, 2_000, 100)).toBe(354);
    expect(profileMaxScrolls('reels', 200, 2_000, 100)).toBeLessThanOrEqual(POSTS_MAX_SCROLLS);
    expect(profileMaxScrolls('posts', 30, 240, 30)).toBe(defaultMaxScrolls('posts', 30));
    expect(profileMaxScrolls('all', 30, 240, 30)).toBe(defaultMaxScrolls('all', 30));
  });

  it('kind reels numa conta cheia de carrosséis: o teto pelo perfil alcança os reels velhos na grade; com o teto de antes, não', async () => {
    // 5 reels; na grade, o 1º na 1ª página, depois 11 páginas só de carrosséis e os outros 4 na 13ª.
    const make = () =>
      new FakeIgTab({
        profile: profileBody({ mediaCount: 400, clipsCount: 50 }),
        reels: [clipsBody(reels([500, 400, 300, 200, 100]), true)],
        grid: [
          timelineBody([{ n: 600, type: 'carousel' }, { n: 500, type: 'reel' }], true),
          ...range(1, 11).map((k) => timelineBody([{ n: 490 - k, type: 'carousel' }], true)),
          timelineBody([400, 300, 200, 100].map((n) => ({ n, type: 'reel' as const })), false),
        ],
      });
    const tab = make();
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'reels', limit: 5 });
    const done = await finished(s, job);
    // limit 5, razão 8: 2 + ceil(40 / 12) * 2 + 6 = 16 (o padrão de antes dava 10).
    expect(done.summary).toMatchObject({ collected: 5, stop: 'limit', complementStop: 'covered', undated: 0, scrolls: 12, maxScrolls: 16 });
    expect(s.q.get(job.id)!.cursor).toMatchObject({ maxScrolls: 16 });
    expect(defaultMaxScrolls('reels', 5)).toBe(10);
    // maxScrolls explícito sempre vence (e não vai para o cursor).
    const tab2 = make();
    const s2 = setup(tab2);
    const job2 = startPosts(s2.q, { kind: 'reels', limit: 5, maxScrolls: 10 });
    const d2 = await finished(s2, job2);
    expect(d2.summary).toMatchObject({ collected: 5, complementStop: 'budget', undated: 4, scrolls: 10, maxScrolls: 10 });
    expect(s2.q.get(job2.id)!.cursor).not.toHaveProperty('maxScrolls');
  });

  it('cursor antigo, sem maxScrolls: o teto volta a ser defaultMaxScrolls', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid(range(1, 12)), true), timelineBody(grid([13]), false)] });
    tab.answer('navigate', { url: 'https://www.instagram.com/' + OWNER_HANDLE + '/' });
    const call = async (m: string, p?: unknown) => {
      const r = tab.dispatch(m, p);
      if (!r.ok) throw new JobInterrupt(r.error.code, r.error.retryAt ?? null);
      return r.result;
    };
    const read = { postsByIds: () => [], getMedia: () => [] };
    const ctx = { jobId: 'job-2-2', signal: new AbortController().signal, call, rpc: async () => tab.dispatch('ping', {}), read, now: () => Date.now() } as unknown as StepContext;
    const old = {
      stage: 'main', entered: true, pageId: tab.pageId, afterSeq: 99, hasNext: true, scrolls: 12, empty: 0, pages: 1, warnings: 0, userId: OWNER_ID,
      posts: [{ id: postId(1), t: 'i', f: 8 }], skippedPinned: 0, skipped: [], stop: null, complementStop: null, code: null, retryAt: null,
    };
    const out = await postsJob.step(ctx, { id: 'job-2-2', params: { handle: OWNER_HANDLE, kind: 'posts', limit: 30 }, cursor: old });
    expect(out.done).toMatchObject({ stop: 'budget', scrolls: 12, maxScrolls: defaultMaxScrolls('posts', 30) });
    expect(tab.count('scroll')).toBe(0);
  });

  it('complemento passou dos reels que faltam (a página inteira é mais velha): covered, e eles ficam sem data', async () => {
    const tab = new FakeIgTab({
      reels: [clipsBody(reels([160, 150, 140, 130]), false)],
      grid: [
        timelineBody([{ n: 170 }, { n: 160, type: 'reel' }], true),
        timelineBody([{ n: 150, type: 'reel' }, { n: 145 }], true),
        // Um fixado novo no topo da página não conta; 120 e 110 são mais velhos que o 130 (o mais velho que falta).
        timelineBody([{ n: 900, pinned: true }, { n: 120 }, { n: 110 }], true),
        timelineBody([{ n: 140, type: 'reel' }, { n: 130, type: 'reel' }], false),
      ],
    });
    const s = setup(tab);
    const job = startPosts(s.q, { kind: 'reels', limit: 10 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ collected: 4, stop: 'end', complementStop: 'covered', undated: 2, scrolls: 2, pages: 4 });
    expect(s.store.getPost(postId(140))).toMatchObject({ taken_at: null });
    expect(s.store.getPost(postId(150))).toMatchObject({ taken_at: 1_765_000_150 });
  });

  it('complemento: uma página com um mais velho e um mais novo que o que falta não encerra', async () => {
    const tab = new FakeIgTab({
      reels: [clipsBody(reels([160, 150, 140, 130]), false)],
      grid: [
        timelineBody([{ n: 170 }, { n: 160, type: 'reel' }], true),
        timelineBody([{ n: 150, type: 'reel' }, { n: 145 }], true),
        timelineBody([{ n: 135 }, { n: 120 }], true),
        timelineBody([{ n: 132 }, { n: 110 }], false),
      ],
    });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'reels', limit: 10 }));
    expect(done.summary).toMatchObject({ collected: 4, complementStop: 'end', undated: 2, scrolls: 3, pages: 5 });
  });
});

describe('posts_list', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('o resultado do job na ordem, lido do banco (views, tipo, carrossel, música); offset e limit; erros', async () => {
    td = await startTestDaemon();
    const tab = new FakeIgTab({
      grid: [timelineBody([{ n: 1, pinned: true }, { n: 201, type: 'reel', cvc: null }, { n: 2, type: 'carousel' }, { n: 3 }], false)],
      reels: [clipsBody(reels([201]), false)],
    });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const r = td.daemon.jobs.start('posts', { handle: OWNER_HANDLE, kind: 'all', limit: 10 });
    if (!r.ok) throw new Error(r.code);
    for (let i = 0; i < 1_000 && td.daemon.jobs.get(r.job.id)!.status !== 'done'; i++) await realSleep(5);
    expect(td.daemon.jobs.get(r.job.id)!.status).toBe('done');
    const all = await rpcCall(td.port, td.token, Method.posts_list, { jobId: r.job.id });
    expect(all.json.ok).toBe(true);
    const res = all.json.result;
    expect(res.total).toBe(4);
    expect(res.olderThanSince).toBe(0);
    expect(res.job).toMatchObject({ id: r.job.id, type: 'posts', status: 'done', params: { handle: OWNER_HANDLE, kind: 'all', limit: 10 } });
    expect(res.job.summary).toMatchObject({ collected: 4, complementStop: 'covered' });
    expect(res.posts.map((p: any) => [p.shortcode, p.type])).toEqual([
      [shortcodeOf(1), 'image'], [shortcodeOf(201), 'reel'], [shortcodeOf(2), 'carousel'], [shortcodeOf(3), 'image'],
    ]);
    expect(res.posts[0]).toMatchObject({ id: postId(1), ownerUsername: OWNER_HANDLE, isPinned: true, mediaCount: 1, childrenMissing: false });
    expect(res.posts[1]).toMatchObject({ views: 201_000, playCount: 201_000, productType: 'clips', takenAt: 1_765_000_201 });
    expect(res.posts[1].caption).toEqual(expect.any(String));
    expect(res.posts.map((p: any) => p.takenAtEstimated)).toEqual([false, false, false, false]);
    expect(res.posts[2]).toMatchObject({ type: 'carousel', mediaCount: 2, childrenMissing: false });
    const page = await rpcCall(td.port, td.token, Method.posts_list, { jobId: r.job.id, offset: 1, limit: 2 });
    expect(page.json.result.total).toBe(4);
    expect(page.json.result.posts.map((p: any) => p.shortcode)).toEqual([shortcodeOf(201), shortcodeOf(2)]);
    // Job inexistente, de outro tipo, params inválidos.
    expect((await rpcCall(td.port, td.token, Method.posts_list, { jobId: '00000000-0000-4000-8000-000000000001' })).json.error.code).toBe(ErrorCode.NOT_FOUND);
    const other = td.daemon.jobs.start('profile', { handles: ['conta_b'] });
    if (!other.ok) throw new Error(other.code);
    expect((await rpcCall(td.port, td.token, Method.posts_list, { jobId: other.job.id })).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    for (const bad of [{}, { jobId: 'x' }, { jobId: r.job.id, limit: 101 }, { jobId: r.job.id, offset: -1 }, { jobId: r.job.id, extra: 1 }]) {
      expect((await rpcCall(td.port, td.token, Method.posts_list, bad)).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
  });

  it('kind reels com since: fora os que a grade mostrou mais velhos e os que vêm depois do último que ela mostrou; pinned da lista principal', async () => {
    td = await startTestDaemon();
    const tab = new FakeIgTab({
      // A grade: 100 (fixado na aba Reels, não na grade), 101 novo, 102 velho (para em since). 104 não está na grade; 103 vem depois do 102.
      grid: [timelineBody([{ n: 100, type: 'reel', taken: 9_000 }, { n: 101, type: 'reel', taken: 5_000 }, { n: 102, type: 'reel', taken: 1_000 }, { n: 9, taken: 900 }], true)],
      reels: [clipsBody([{ n: 100, pinned: true }, { n: 101 }, { n: 104 }, { n: 102 }, { n: 103 }], false)],
    });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const r = td.daemon.jobs.start('posts', { handle: OWNER_HANDLE, kind: 'reels', limit: 10, since: 2_000 });
    if (!r.ok) throw new Error(r.code);
    for (let i = 0; i < 1_000 && td.daemon.jobs.get(r.job.id)!.status !== 'done'; i++) await realSleep(5);
    const job = td.daemon.jobs.get(r.job.id)!;
    expect(job.summary).toMatchObject({ collected: 5, undated: 1, olderThanSince: 2, complementStop: 'since' });
    const marks = resultMarks(job.cursor)!;
    expect(marks.get(postId(103))).toEqual({ pinned: false, old: true });
    expect(marks.get(postId(100))).toEqual({ pinned: true, old: false });
    const res = (await rpcCall(td.port, td.token, Method.posts_list, { jobId: r.job.id })).json.result;
    expect(res.total).toBe(3);
    expect(res.olderThanSince).toBe(2);
    expect(res.posts.map((p: any) => p.shortcode)).toEqual([100, 101, 104].map(shortcodeOf));
    // O banco guarda o fixado da última forma lida (a grade: não fixado); o resultado traz o da aba Reels.
    expect(td.daemon.store.getPost(postId(100))!.is_pinned).toBe(0);
    expect(res.posts[0].isPinned).toBe(true);
    expect(resultMarks({ bad: true })).toBeNull();
  });
});

describe('job posts: untilId (sessão 3.1, releitura do download)', () => {
  it('para ao coletar o post pedido (stop until), sem rolar mais', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody(grid([6, 5, 4, 3, 2, 1]), true), timelineBody(grid([0]), false)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 200, untilId: postId(3) }));
    expect(done.summary).toMatchObject({ collected: 4, stop: 'until', scrolls: 0 });
    expect(resultIds(s, done.id)).toEqual([6, 5, 4, 3].map(postId));
  });

  it('o post pedido sumiu: para no primeiro não fixado mais velho (pk menor), sem coletá-lo; fixado mais velho não para', async () => {
    const page = [{ n: 1, pinned: true }, { n: 6 }, { n: 5 }, { n: 2 }];
    const tab = new FakeIgTab({ grid: [timelineBody(page, true), timelineBody(grid([0]), false)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 200, untilId: postPk(3) }));
    expect(done.summary).toMatchObject({ collected: 3, stop: 'until', scrolls: 0 });
    expect(resultIds(s, done.id)).toEqual([1, 6, 5].map(postId));
  });

  it('untilId igual a um fixado (no topo, fora da ordem) não encerra: segue até o fim', async () => {
    const tab = new FakeIgTab({ grid: [timelineBody([{ n: 1, pinned: true }, { n: 6 }, { n: 5 }], false)] });
    const s = setup(tab);
    const done = await finished(s, startPosts(s.q, { kind: 'posts', limit: 200, untilId: postId(1) }));
    expect(done.summary).toMatchObject({ collected: 3, stop: 'end' });
  });

  it('untilId fora do formato é recusado', () => {
    const s = setup(new FakeIgTab());
    expect(s.q.start('posts', { handle: OWNER_HANDLE, kind: 'posts', limit: 5, untilId: 'abc' })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
  });
});

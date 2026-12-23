// Audiência engajada de uma conta (sessão 4.1): o job 'audience' com a aba simulada (fake-comments-tab.ts): a escolha dos posts pela grade, a
// leitura de cada um e as pessoas. Handles, ids, shortcodes, textos e números inventados.
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIENCE_MAX_PER_POST, AUDIENCE_MAX_POSTS, ErrorCode } from '@insta/shared';
import { audienceParamsSchema } from '../src/index';
import {
  COMMENTS_NEXT, FakeCommentsTab, OWNER, OWNER_HANDLE, OWNER_ID, cid, cm, cms, code, commentsBody, gridBody, handleOf, pathOf, pid, range, uid,
} from './fake-comments-tab';
import type { FakePost, GridPost } from './fake-comments-tab';
import { postPk, profileBody } from './fake-ig-tab';
import { commentedEdges, reaches, resultIds, resume, run, savedComments, setup, start, teardown } from './comments-setup';

afterEach(teardown);

const HOME = '/' + OWNER_HANDLE + '/';
const ASK = { handle: OWNER_HANDLE, perPost: 100 };
const down = (a: number, b: number) => range(b, a).reverse();
/** Post n com um comentário só (id 100 + n, da pessoa 100 + n). */
const small = (n: number): FakePost => ({ n, pages: [[cm(100 + n)]] });
const grid = (items: (number | GridPost)[], hasNext = false) => gridBody(items.map((x) => (typeof x === 'number' ? { n: x } : x)), hasNext);

describe('job audience: os posts', () => {
  it('os n mais novos pelo pk: um fixado antigo não toma o lugar de um recente; um fixado recente entra', async () => {
    const tab = new FakeCommentsTab({ profile: profileBody(), grid: [grid([{ n: 1, pinned: true }, { n: 21, pinned: true }, 22, 20, 19, 18], true)], posts: [18, 19, 20, 21, 22, 1].map(small) });
    const s = setup(tab);
    const done = await run(s, 'audience', { ...ASK, posts: 3 });
    expect(tab.paths()).toEqual([HOME, pathOf(22), pathOf(21), pathOf(20)]);
    expect(done.summary).toMatchObject({ posts: 3, perPost: 100, found: 3, read: 3, failed: 0, cut: 0, shown: 3, collected: 3, scrolls: 0, stop: 'end' });
    expect(done.progress).toEqual({ done: 3, total: 3, unit: 'posts' });
    expect(resultIds(s, done)).toEqual([cid(122), cid(121), cid(120)]);
    expect(s.store.profileLookups([OWNER_HANDLE])[0]).toMatchObject({ user_id: OWNER_ID, code: null, job_id: done.id });
    const written = JSON.stringify(done.summary) + s.logs.join('\n') + JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [OWNER_HANDLE, OWNER_ID, code(22), postPk(22), cid(122), uid(122), handleOf(122)]) expect(written).not.toContain(secret);
  });

  it('post com 0 comentários na grade não é aberto: fica registrado como lido até o fim', async () => {
    const tab = new FakeCommentsTab({ profile: profileBody(), grid: [grid([{ n: 5, comments: 0 }, 4, { n: 3, comments: 0 }], true)], posts: [small(4)] });
    const s = setup(tab);
    const done = await run(s, 'audience', { ...ASK, posts: 3 });
    expect(tab.paths()).toEqual([HOME, pathOf(4)]);
    expect(done.summary).toMatchObject({ found: 3, read: 3, failed: 0, collected: 1, stop: 'end' });
    // Só posts sem comentários: um page_view, o do perfil.
    const tab2 = new FakeCommentsTab({ profile: profileBody(), grid: [grid([{ n: 5, comments: 0 }], true)] });
    expect((await run(setup(tab2), 'audience', { ...ASK, posts: 1 })).summary).toMatchObject({ read: 1, collected: 0, stop: 'end' });
    expect(tab2.count('navigate')).toBe(1);
  });

  it('mais de 12 posts: rola a grade até tê-los', async () => {
    const tab = new FakeCommentsTab({ profile: profileBody(), grid: [grid(down(40, 29), true), grid(down(28, 17), true), grid(down(16, 5), true)], posts: range(5, 40).map(small) });
    const s = setup(tab);
    const done = await run(s, 'audience', { ...ASK, posts: 14 });
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params.target)).toEqual(['profile_grid']);
    expect(tab.paths()).toEqual([HOME, ...down(40, 27).map(pathOf)]);
    expect(done.summary).toMatchObject({ found: 14, read: 14, scrolls: 1, stop: 'end' });
  });

  it('menos posts que o pedido: lê os que há; a grade que acabou (has_next_page false) é end; conta sem posts também', async () => {
    const all = new FakeCommentsTab({ profile: profileBody({ mediaCount: 2 }), grid: [grid([2, 1])], posts: [small(1), small(2)] });
    expect((await run(setup(all), 'audience', { ...ASK, posts: 10 })).summary).toMatchObject({ found: 2, read: 2, scrolls: 0, stop: 'end' });
    // O perfil diz 42, mas a 2ª página é a última.
    const scrolled = new FakeCommentsTab({ profile: profileBody(), grid: [grid([4, 3], true), grid([2, 1])], posts: range(1, 4).map(small) });
    expect((await run(setup(scrolled), 'audience', { ...ASK, posts: 10 })).summary).toMatchObject({ found: 4, read: 4, scrolls: 1, stop: 'end' });
    const none = new FakeCommentsTab({ profile: profileBody({ mediaCount: 0 }), grid: [grid([])] });
    expect((await run(setup(none), 'audience', { ...ASK, posts: 3 })).summary).toMatchObject({ found: 0, read: 0, collected: 0, stop: 'end' });
  });

  it('a 1ª página já é a última (has_next_page false) e o perfil diz ter mais posts: end, sem rolar', async () => {
    const tab = new FakeCommentsTab({ profile: profileBody(), grid: [grid([2, 1])], posts: [small(1), small(2)] });
    const done = await run(setup(tab), 'audience', { ...ASK, posts: 10 });
    expect(done.summary).toMatchObject({ found: 2, read: 2, scrolls: 0, stop: 'end' });
  });

  it('a grade para de carregar ou bate no teto de rolagens antes dos pedidos: lê os que achou e termina com stalled ou budget', async () => {
    const stalled = new FakeCommentsTab({ profile: profileBody(), grid: [grid([4, 3], true)], posts: [small(3), small(4)] });
    const s = setup(stalled);
    const done = await run(s, 'audience', { ...ASK, posts: 5 });
    expect(done.summary).toMatchObject({ found: 2, read: 2, failed: 0, collected: 2, scrolls: 3, stop: 'stalled' });
    expect(resultIds(s, done)).toEqual([cid(104), cid(103)]);
    // Teto da grade com posts 5: ceil(5 / 12) * 2 + 6 = 8 rolagens, uma página de fixados por vez.
    const pinned = (n: number): GridPost => ({ n, pinned: true, comments: n === 30 ? 1 : 0 });
    const capped = new FakeCommentsTab({ profile: profileBody(), grid: down(30, 10).map((n) => grid([pinned(n)], true)), posts: [small(30)] });
    const cut = await run(setup(capped), 'audience', { ...ASK, posts: 5 });
    expect(cut.summary).toMatchObject({ found: 5, read: 5, collected: 1, scrolls: 8, stop: 'budget' });
    expect(cut.summary).not.toHaveProperty('code');
  });

  it('perfil privado, inexistente, que não abriu e grade que não veio: nada é aberto além do perfil', async () => {
    const cases = [
      [{ profile: profileBody({ isPrivate: true }) }, { stop: 'private', code: ErrorCode.PRIVATE }],
      [{ profile: null, profileNotice: true }, { stop: 'not_found', code: ErrorCode.NOT_FOUND }],
      [{ profile: null }, { stop: 'unavailable', code: ErrorCode.PROFILE_UNAVAILABLE }],
      [{ profile: profileBody() }, { stop: 'stalled' }],
    ] as const;
    for (const [opts, want] of cases) {
      const tab = new FakeCommentsTab(opts);
      expect((await run(setup(tab), 'audience', { ...ASK, posts: 3 })).summary, want.stop).toMatchObject({ found: 0, read: 0, collected: 0, ...want });
      expect(tab.paths()).toEqual([HOME]);
    }
  });

  it('params: tetos, handle normalizado, chaves a mais', () => {
    const ok = (p: unknown) => audienceParamsSchema.safeParse(p).success;
    expect(audienceParamsSchema.parse({ handle: 'Conta_Exemplo', posts: AUDIENCE_MAX_POSTS, perPost: AUDIENCE_MAX_PER_POST })).toMatchObject({ handle: OWNER_HANDLE });
    for (const bad of [
      { ...ASK }, { ...ASK, posts: 0 }, { ...ASK, posts: AUDIENCE_MAX_POSTS + 1 }, { handle: 'a', posts: 1 }, { handle: 'a', posts: 1, perPost: AUDIENCE_MAX_PER_POST + 1 },
      { ...ASK, handle: 'explore', posts: 1 }, { ...ASK, posts: 1, threads: 1 },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('job audience: a leitura', () => {
  const two = { profile: profileBody(), grid: [grid([2, 1], true)] };

  it('post que não abre conta em failed e o próximo é lido; per_post corta (cut)', async () => {
    const tab = new FakeCommentsTab({ ...two, posts: [{ n: 2, pages: [[]], gone: 'silent' }, { n: 1, pages: [cms(101, 115), cms(116, 125)] }] });
    const s = setup(tab);
    const done = await run(s, 'audience', { ...ASK, perPost: 20, posts: 2 });
    expect(done.summary).toMatchObject({ found: 2, read: 2, failed: 1, cut: 1, collected: 20, stop: 'end' });
    expect(resultIds(s, done)).toEqual(range(101, 120).map(cid));
    expect(s.store.postLookups([code(2)])[0]).toMatchObject({ code: ErrorCode.POST_UNAVAILABLE });
  });

  it('orçamento do dia ao abrir um post ou ao rolar: termina com budget e o que leu; o da hora espera e continua', async () => {
    const posts = [{ n: 2, pages: [cms(201, 215), cms(216, 220)] }, { n: 1, pages: [cms(101, 103)] }];
    for (const [method, from, collected] of [['navigate', 3, 20], ['scroll', 1, 15]] as const) {
      const tab = new FakeCommentsTab({ ...two, posts });
      const s = setup(tab);
      const retryAt = s.clock.now() + 5 * 3_600_000;
      tab.refuse[method] = { from, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt };
      const done = await run(s, 'audience', { ...ASK, posts: 2 });
      expect(done.summary, method).toMatchObject({ read: 1, collected, stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, retryAt });
      expect(tab.paths().includes(pathOf(1))).toBe(method === 'navigate');
    }
    const tab = new FakeCommentsTab({ ...two, posts });
    const s = setup(tab);
    tab.refuse['navigate'] = { from: 3, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt: s.clock.now() + 60_000 };
    const job = start(s, 'audience', { ...ASK, posts: 2 });
    await reaches(s, job, 'waiting');
    delete tab.refuse['navigate'];
    await s.clock.advance(61_000);
    expect((await reaches(s, job, 'done')).summary).toMatchObject({ read: 2, collected: 23, stop: 'end' });
  });

  it('pausado no meio de um post e retomado com a aba em outro: reabre o post, sem repetir nem misturar, e segue para o próximo', async () => {
    const tab = new FakeCommentsTab({ ...two, posts: [{ n: 2, pages: [cms(201, 215), cms(216, 225), cms(226, 230)] }, { n: 1, pages: [cms(101, 103)] }] });
    tab.beforeScroll = (n) => {
      tab.hidden = n === 2;
    };
    const s = setup(tab);
    const job = start(s, 'audience', { ...ASK, posts: 2 });
    expect(await reaches(s, job, 'paused')).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN, progress: { done: 0, total: 2 } });
    tab.goTo(pathOf(1));
    tab.arrive(COMMENTS_NEXT, commentsBody(postPk(1), cms(901, 910), true));
    resume(s, job);
    const done = await reaches(s, job, 'done');
    expect(tab.paths()).toEqual([HOME, pathOf(2), pathOf(2), pathOf(1)]);
    expect(done.summary).toMatchObject({ read: 2, collected: 33, stop: 'end' });
    expect(resultIds(s, done)).toEqual([...range(201, 230), ...range(101, 103)].map(cid));
    expect(savedComments(s)).toEqual([...range(101, 103).map((n) => [cid(n), pid(1)]), ...range(201, 230).map((n) => [cid(n), pid(2)])]);
  });

  it('pessoas: mais posts, depois mais comentários, depois mais curtidas; a conta nunca aparece nem ganha aresta', async () => {
    const COLLAB = { id: '1000000044', username: 'conta_exemplo_collab' };
    const tab = new FakeCommentsTab({
      profile: profileBody(), grid: [grid([3, 2, 1], true)],
      posts: [
        { n: 3, pages: [[cm(301, { by: 13, likes: 1 }), cm(302, { by: 14, likes: 50 }), cm(303, { by: 11 }), cm(304, { by: OWNER, likes: 99 })]] },
        { n: 2, pages: [[cm(201, { by: 11 }), cm(202, { by: 12 }), cm(203, { by: 12 }), cm(204, { by: 12 })]] },
        // Post de outra conta que aparece na grade: nem o dono dele nem a conta pedida são público.
        { n: 1, owner: COLLAB, pages: [[cm(101, { by: OWNER }), cm(102, { by: COLLAB }), cm(103, { by: 14 })]] },
      ],
    });
    const s = setup(tab);
    const done = await run(s, 'audience', { ...ASK, posts: 3 });
    const people = s.store.jobCommenters(done.id, { limit: 50, exclude: OWNER_ID });
    expect(people.map((p) => [p.id, p.posts, p.comments, p.likes])).toEqual([[uid(14), 2, 2, 50], [uid(11), 2, 2, 0], [uid(12), 1, 3, 0], [uid(13), 1, 1, 1]]);
    expect(s.store.jobCommenters(done.id, { limit: 2, offset: 1, exclude: OWNER_ID }).map((p) => p.id)).toEqual([uid(11), uid(12)]);
    expect(s.store.jobCommentTotals(done.id, OWNER_ID)).toMatchObject({ comments: 11, commenters: 4 });
    expect(done.summary).toMatchObject({ collected: 11 });
    const edges = commentedEdges(s);
    expect(edges.some(([who]) => who === OWNER_ID || who === COLLAB.id)).toBe(false);
    expect(edges).toHaveLength(6);
  });
});

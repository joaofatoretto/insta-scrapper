// Quem curtiu um post (sessão 4.2): o job 'likers', as curtidas no job 'audience' e a ordem com pesos, com a aba simulada
// (fake-comments-tab.ts); likers_list e likes_open pelo daemon. Handles, ids, shortcodes e números inventados.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIENCE_WEIGHTS, ErrorCode, LIKERS_MAX_SCROLLS, Method } from '@insta/shared';
import { AudienceConfigError, LIKERS_MAX_REOPENS, likersParamsSchema, loadAudienceWeights, loadGovernorConfig, resolvePeople } from '../src/index';
import { FakeExtensionError, connectFakeExtension, rpcCall, startTestDaemon } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import {
  FakeCommentsTab, LIKERS_LIST, OWNER, OWNER_HANDLE, OWNER_ID, cm, code, gridBody, handleOf, likersBody, pathOf, people, pid, range, uid,
} from './fake-comments-tab';
import type { FakeLikes, FakePost } from './fake-comments-tab';
import { profileBody } from './fake-ig-tab';
import { commentedEdges, reaches, resume, run, setup, start, teardown, tempDir, until } from './comments-setup';
import type { Setup } from './comments-setup';

afterEach(teardown);

const post = (likes: FakeLikes, over: Partial<FakePost> = {}): FakePost => ({ n: 1, pages: [[cm(101)]], likes, ...over });
const ASK = { shortcode: code(1), limit: 200 };
const likers = (s: Setup, id: string): string[] => s.store.jobLikers(id, { limit: 1_000 }).map((r) => r.id);
const likedEdges = (s: Setup) => commentedEdges(s, 'liked');

describe('job likers', () => {
  it('veio tudo o que o post mostra: end, sem rolar; quem publicou conta em collected e não ganha aresta; a ordem é a do Instagram', async () => {
    const COLLAB = { id: '1000000044', username: 'conta_exemplo_collab' };
    const tab = new FakeCommentsTab({ posts: [post({ shown: 5, people: [...people(12, 13), OWNER, COLLAB, ...people(11, 11)] }, { coauthors: [COLLAB] })] });
    const s = setup(tab);
    const done = await run(s, 'likers', ASK);
    expect(done.summary).toMatchObject({
      limit: 200, shown: 5, hidden: false, collected: 5, byCreator: 2, truncated: false, pages: 1, scrolls: 0, maxScrolls: LIKERS_MAX_SCROLLS, reopens: 0, warnings: 0, stop: 'end',
    });
    expect(done.summary).not.toHaveProperty('code');
    expect([tab.count('navigate'), tab.count('likes_open'), tab.count('scroll')]).toEqual([1, 1, 0]);
    expect(tab.calls.find((c) => c.method === 'navigate')!.params).toMatchObject({ load: true });
    expect(tab.calls.find((c) => c.method === 'likes_open')!.params).toEqual({ shortcode: code(1) });
    expect(likers(s, done.id)).toEqual([uid(12), uid(13), uid(11)]);
    expect(s.store.jobLikerTotals(done.id)).toEqual({ likers: 3, onlyLiked: 3 });
    expect(likedEdges(s)).toEqual([11, 12, 13].map((n) => [uid(n), pid(1)]));
    expect(s.store.edges('liked', pid(1))[0]).toMatchObject({ source_job_id: done.id });
    // Nenhum id, handle ou shortcode no resumo, no log e na auditoria.
    const written = JSON.stringify(done.summary) + s.logs.join('\n') + JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [code(1), uid(12), handleOf(12), OWNER_HANDLE]) expect(written).not.toContain(secret);
  });

  it('a lista veio menor que a contagem: rola o diálogo até o fim e para com cut', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 202, people: people(1, 100) })] });
    tab.dialogScrolls = 3;
    const done = await run(setup(tab), 'likers', ASK);
    expect(done.summary).toMatchObject({ shown: 202, collected: 100, truncated: true, scrolls: 3, stop: 'cut' });
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params)).toEqual([1, 2, 3].map(() => ({ target: 'post_likers', steps: 3 })));
    // Um diálogo que nunca chega ao fim para no teto de rolagens.
    const endless = new FakeCommentsTab({ posts: [post({ shown: 202, people: people(1, 100) })] });
    endless.dialogScrolls = 1_000;
    expect((await run(setup(endless), 'likers', { ...ASK, maxScrolls: 4 })).summary).toMatchObject({ collected: 100, truncated: true, scrolls: 4, stop: 'budget' });
  });

  it('se a rolagem trouxer outra página da lista, ela entra (sem repetir ninguém)', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 150, people: people(1, 100) })] });
    tab.dialogScrolls = 9;
    tab.beforeScroll = (n) => { if (n === 2) tab.arrive(LIKERS_LIST, likersBody(pid(1), people(91, 150))); };
    const s = setup(tab);
    const done = await run(s, 'likers', ASK);
    expect(done.summary).toMatchObject({ collected: 150, pages: 2, truncated: false, stop: 'end' });
    expect(likers(s, done.id)).toEqual(range(1, 150).map(uid));
  });

  it('contagem oculta: hidden, sem total inventado (o like_count de enfeite não vira shown)', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 3, hidden: true, people: people(1, 89) })] });
    const done = await run(setup(tab), 'likers', ASK);
    expect(done.summary).toMatchObject({ shown: null, hidden: true, collected: 89, truncated: null, stop: 'hidden' });
    expect(done.progress).toEqual({ done: 89, total: null, unit: 'pessoas' });
    // Oculta e sem o link para a lista: nada clicado, nada coletado.
    const none = await run(setup(new FakeCommentsTab({ posts: [post({ shown: 3, hidden: true })] })), 'likers', ASK);
    expect(none.summary).toMatchObject({ shown: null, hidden: true, collected: 0, truncated: null, stop: 'hidden', code: ErrorCode.NO_LIKES });
  });

  it('a contagem não veio e não está oculta: no_total, nunca end', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: -1, people: people(1, 100) })] });
    expect((await run(setup(tab), 'likers', ASK)).summary).toMatchObject({ shown: null, hidden: false, collected: 100, truncated: null, stop: 'no_total' });
  });

  it('0 curtidas: end sem clicar; sem o controle: no_list', async () => {
    const zero = new FakeCommentsTab({ posts: [post({ shown: 0 })] });
    expect((await run(setup(zero), 'likers', ASK)).summary).toMatchObject({ shown: 0, collected: 0, truncated: false, stop: 'end' });
    expect(zero.count('likes_open')).toBe(0);
    const none = await run(setup(new FakeCommentsTab({ posts: [post({ shown: 40 })] })), 'likers', ASK);
    expect(none.summary).toMatchObject({ shown: 40, collected: 0, truncated: true, stop: 'no_list', code: ErrorCode.NO_LIKES });
  });

  it('limit corta: só as primeiras, com truncated', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 30, people: people(1, 30) })] });
    const s = setup(tab);
    const done = await run(s, 'likers', { ...ASK, limit: 10 });
    expect(done.summary).toMatchObject({ collected: 10, truncated: true, scrolls: 0, stop: 'limit' });
    expect(likedEdges(s)).toHaveLength(10);
  });

  it('a lista de outro post nunca entra: nem do buffer, nem atrasada, nem sem o id da mídia', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2), silent: true })] });
    const orphan = JSON.parse(likersBody(pid(1), people(50, 60)));
    delete orphan.data.fetch__XDTMediaDict.id;
    tab.afterNavigate = () => tab.arrive(LIKERS_LIST, likersBody(pid(2), people(50, 60)));
    tab.beforeLikes = () => {
      tab.arrive(LIKERS_LIST, likersBody(pid(2), people(61, 70)));
      tab.arrive(LIKERS_LIST, JSON.stringify(orphan));
    };
    const s = setup(tab);
    const done = await run(s, 'likers', ASK);
    expect(done.summary).toMatchObject({ collected: 0, truncated: true, stop: 'stalled' });
    expect(likedEdges(s)).toEqual([]);
  });

  it('a lista que já chegou (job retomado) é lida do buffer, sem clicar de novo', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) })] });
    tab.afterNavigate = () => tab.arrive(LIKERS_LIST, likersBody(pid(1), people(1, 2)));
    expect((await run(setup(tab), 'likers', ASK)).summary).toMatchObject({ collected: 2, stop: 'end' });
    expect(tab.count('likes_open')).toBe(0);
  });

  it('a aba saiu do post antes de abrir a lista: recarrega o post certo, até desistir', async () => {
    const other: FakePost = { n: 2, pages: [[cm(201)]], likes: { shown: 3, people: people(70, 72) } };
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) }), other] });
    tab.afterNavigate = (n) => { if (n === 1) tab.goTo(pathOf(2)); };
    const s = setup(tab);
    expect((await run(s, 'likers', ASK)).summary).toMatchObject({ collected: 2, reopens: 1, stop: 'end' });
    expect(tab.paths()).toEqual([pathOf(1), pathOf(1)]);
    expect(likedEdges(s).every(([, p]) => p === pid(1))).toBe(true);
    const lost = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) })] });
    lost.afterNavigate = () => lost.goTo('/explore/');
    expect((await run(setup(lost), 'likers', ASK)).summary).toMatchObject({ reopens: LIKERS_MAX_REOPENS, stop: 'stalled' });
    expect(lost.count('likes_open')).toBe(0);
  });

  it('LIKE_CHANGED: o job falha com o código e nada mais é clicado', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) })] });
    tab.refuse['likes_open'] = { from: 1, code: ErrorCode.LIKE_CHANGED, message: 'x' };
    const s = setup(tab);
    const job = await reaches(s, start(s, 'likers', ASK), 'failed');
    expect(job.errorCode).toBe(ErrorCode.LIKE_CHANGED);
    expect(tab.count('likes_open')).toBe(1);
  });

  it('aba escondida: pausa TAB_HIDDEN e retoma com o clique', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) })] });
    tab.hidden = true;
    const s = setup(tab);
    const job = await reaches(s, start(s, 'likers', ASK), 'paused');
    expect(job.pauseReason).toBe(ErrorCode.TAB_HIDDEN);
    tab.hidden = false;
    resume(s, job);
    expect((await reaches(s, job, 'done')).summary).toMatchObject({ collected: 2, stop: 'end' });
    expect(tab.count('navigate')).toBe(1);
  });

  it('orçamento do dia no clique: budget com o código e a hora; post que não abre: not_found e unavailable', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) })] });
    const s = setup(tab);
    const retryAt = s.clock.now() + 5 * 3_600_000;
    tab.refuse['likes_open'] = { from: 1, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt };
    expect((await run(s, 'likers', ASK)).summary).toMatchObject({ collected: 0, truncated: true, stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, retryAt });
    for (const [gone, stop, c] of [['notice', 'not_found', ErrorCode.NOT_FOUND], ['silent', 'unavailable', ErrorCode.POST_UNAVAILABLE]] as const) {
      const done = await run(setup(new FakeCommentsTab({ posts: [post({ shown: 2 }, { gone })] })), 'likers', ASK);
      expect(done.summary).toMatchObject({ shown: null, collected: 0, truncated: null, stop, code: c });
    }
  });

  it('não mexe na consulta de get_post: os comentários lidos antes continuam contando', async () => {
    const tab = new FakeCommentsTab({ posts: [post({ shown: 2, people: people(1, 2) })] });
    const s = setup(tab);
    await run(s, 'comments', { shortcode: code(1), limit: 50 });
    const before = s.store.postLookups([code(1)]);
    await run(s, 'likers', ASK);
    expect(s.store.postLookups([code(1)])).toEqual(before);
    expect(before[0]!.comments_read).toBe(1);
  });

  it('params: shortcode, limit até 200, rolagens até o teto', () => {
    const ok = (p: unknown) => likersParamsSchema.safeParse(p).success;
    expect(ok({ ...ASK, maxScrolls: 0 })).toBe(true);
    for (const bad of [{}, { shortcode: 'a/b', limit: 1 }, { ...ASK, limit: 0 }, { ...ASK, limit: 201 }, { ...ASK, maxScrolls: LIKERS_MAX_SCROLLS + 1 }, { ...ASK, extra: 1 }]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('job audience com likes', () => {
  const HOME = '/' + OWNER_HANDLE + '/';
  const AUD = { handle: OWNER_HANDLE, posts: 3, perPost: 100 };
  /** 3 posts: 11 comentou em 1; 12 comentou em 2; 13 só curtiu os 3; 14 comentou em 1 e curtiu 2; a conta curtiu e comentou. */
  const tabOf = (over: Partial<Record<1 | 2 | 3, Partial<FakePost>>> = {}) => new FakeCommentsTab({
    profile: profileBody(), grid: [gridBody([{ n: 3 }, { n: 2 }, { n: 1 }], true)],
    posts: [
      { n: 3, pages: [[cm(301, { by: 12 }), cm(302, { by: 11, likes: 7 })]], likes: { shown: 3, people: [...people(13, 14), OWNER] }, ...over[3] },
      { n: 2, pages: [[cm(201, { by: 12 }), cm(202, { by: OWNER })]], likes: { shown: 2, people: people(13, 14) }, ...over[2] },
      { n: 1, pages: [[cm(101, { by: 14 })]], likes: { shown: 250, people: people(13, 13) }, ...over[1] },
    ],
  });
  const rank = (s: Setup, id: string, weights: { comment: number; like: number } | null = AUDIENCE_WEIGHTS) =>
    s.store.jobCommenters(id, { limit: 50, exclude: OWNER_ID, weights }).map((p) => [p.id, p.posts, p.posts_liked, p.score]);

  it('lê as curtidas na página já aberta (um clique por post, nenhuma página nem rolagem a mais) e ordena pela nota', async () => {
    const tab = tabOf();
    const s = setup(tab);
    const done = await run(s, 'audience', { ...AUD, likes: true });
    expect(tab.paths()).toEqual([HOME, pathOf(3), pathOf(2), pathOf(1)]);
    expect([tab.count('likes_open'), tab.count('scroll')]).toEqual([3, 0]);
    expect(done.summary).toMatchObject({ read: 3, failed: 0, collected: 5, likesShown: 255, likesCollected: 6, likesCut: 1, likesHidden: 0, likesFailed: 0, stop: 'end' });
    // 12: 2 posts x 3; 14: 1 x 3 + 2 x 1; 11: 3 (comentou) antes de 13: 3 (só curtiu).
    expect(rank(s, done.id)).toEqual([[uid(12), 2, 0, 6], [uid(14), 1, 2, 5], [uid(11), 1, 0, 3], [uid(13), 0, 3, 3]]);
    expect(rank(s, done.id, { comment: 1, like: 0.9 })[0]).toEqual([uid(14), 1, 2, 2.8]);
    // Sem os pesos, a lista e a ordem são as de sempre.
    expect(rank(s, done.id, null)).toEqual([[uid(12), 2, null, null], [uid(11), 1, null, null], [uid(14), 1, null, null]]);
    expect(s.store.jobLikerTotals(done.id, OWNER_ID)).toEqual({ likers: 2, onlyLiked: 1 });
    expect(likedEdges(s).some(([who]) => who === OWNER_ID)).toBe(false);
    // enrich_users e filter_users partem da mesma lista, na mesma ordem.
    const from = resolvePeople(s.store, { jobId: done.id });
    expect('people' in from && from.people.map((p) => p.id)).toEqual([uid(12), uid(14), uid(11), uid(13)]);
  });

  it('sem likes: nenhum clique, nenhuma aresta e o resumo de sempre', async () => {
    const tab = tabOf();
    const s = setup(tab);
    const done = await run(s, 'audience', AUD);
    expect(tab.count('likes_open')).toBe(0);
    expect(likedEdges(s)).toEqual([]);
    expect(Object.keys(done.summary!).filter((k) => k.startsWith('likes'))).toEqual([]);
  });

  it('post com 0 comentários: aberto se tem curtidas (ou contagem oculta), pulado se também tem 0', async () => {
    const tab = new FakeCommentsTab({
      profile: profileBody(), grid: [gridBody([{ n: 3, comments: 0, likes: 4 }, { n: 2, comments: 0, likes: 0 }, { n: 1, comments: 0, likes: 3, hidden: true }], true)],
      posts: [{ n: 3, pages: [[]], likes: { shown: 4, people: people(1, 4) } }, { n: 1, pages: [[]], likes: { shown: 3, hidden: true, people: people(3, 9) } }],
    });
    const s = setup(tab);
    const done = await run(s, 'audience', { ...AUD, likes: true });
    expect(tab.paths()).toEqual([HOME, pathOf(3), pathOf(1)]);
    expect(done.summary).toMatchObject({ read: 3, collected: 0, likesShown: 4, likesCollected: 11, likesCut: 0, likesHidden: 1, likesFailed: 0, stop: 'end' });
    expect(rank(s, done.id).slice(0, 2)).toEqual([[uid(3), 0, 2, 2], [uid(4), 0, 2, 2]]);
  });

  it('post sem controle (likesNoList) ou com a lista que não chega (likesFailed): o próximo é lido; o orçamento do dia no clique encerra o job', async () => {
    const tab = tabOf({ 3: { likes: { shown: 9 } }, 2: { likes: { shown: 9, people: people(13, 14), silent: true } } });
    const failed = await run(setup(tab), 'audience', { ...AUD, likes: true });
    expect(failed.summary).toMatchObject({ read: 3, failed: 0, likesNoList: 1, likesFailed: 1, likesCollected: 1, stop: 'end' });
    const over = tabOf();
    const s = setup(over);
    const retryAt = s.clock.now() + 5 * 3_600_000;
    over.refuse['likes_open'] = { from: 2, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt };
    const done = await run(s, 'audience', { ...AUD, likes: true });
    expect(done.summary).toMatchObject({ read: 2, collected: 4, likesCollected: 3, stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, retryAt });
    expect(over.paths()).toEqual([HOME, pathOf(3), pathOf(2)]);
  });

  it('pausado antes das curtidas com a aba levada a outro post: recarrega o post certo, sem repetir os comentários', async () => {
    const tab = tabOf();
    tab.beforeLikes = (n) => { tab.hidden = n === 1; };
    const s = setup(tab);
    const job = await reaches(s, start(s, 'audience', { ...AUD, likes: true }), 'paused');
    tab.goTo(pathOf(1));
    resume(s, job);
    const done = await reaches(s, job, 'done');
    expect(tab.paths()).toEqual([HOME, pathOf(3), pathOf(3), pathOf(2), pathOf(1)]);
    expect(done.summary).toMatchObject({ read: 3, collected: 5, likesCollected: 6 });
    expect(likedEdges(s).filter(([, p]) => p === pid(3))).toEqual([[uid(13), pid(3)], [uid(14), pid(3)]]);
  });
});

describe('audience.weights no config.json', () => {
  const load = (json: unknown) => {
    const dir = tempDir();
    writeFileSync(join(dir, 'config.json'), JSON.stringify(json));
    return () => { loadGovernorConfig(dir); return loadAudienceWeights(dir); };
  };
  it('ausente ou parcial = os padrões; comentar precisa valer mais que curtir; chave desconhecida = erro com o campo', () => {
    expect(loadAudienceWeights(tempDir())).toEqual(AUDIENCE_WEIGHTS);
    expect(load({ audience: {} })()).toEqual(AUDIENCE_WEIGHTS);
    expect(load({ audience: { weights: { comment: 5 } } })()).toEqual({ comment: 5, like: 1 });
    for (const [json, field] of [
      [{ weights: { like: 3 } }, 'audience.weights.like'], [{ weights: { comment: 'x' } }, 'audience.weights.comment'], [{ weights: { share: 1 } }, 'audience.weights'], [{ pesos: {} }, 'audience'],
    ] as const) {
      expect(load({ audience: json }), field).toThrow(AudienceConfigError);
      expect(load({ audience: json }), field).toThrow(field);
    }
  });
});

describe('pelo daemon: likers_list e likes_open', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });
  const call = async (m: string, p: unknown): Promise<any> => (await rpcCall(td!.port, td!.token, m, p)).json;
  async function finished(tab: FakeCommentsTab, type: string, params: Record<string, unknown>): Promise<string> {
    td = await startTestDaemon();
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const r = td.daemon.jobs.start(type, params);
    if (!r.ok) throw new Error(r.code);
    await until(() => td!.daemon.jobs.get(r.job.id)!.status === 'done');
    return r.job.id;
  }

  it('likers_list: as pessoas, o que o post mostra e a paginação; a licença é list_scroll, nunca like', async () => {
    const jobId = await finished(new FakeCommentsTab({ posts: [post({ shown: 4, people: [...people(1, 3), OWNER] })] }), 'likers', ASK);
    const all = (await call(Method.likers_list, { jobId })).result;
    expect(all).toMatchObject({
      job: { id: jobId, type: 'likers', status: 'done' }, total: 3, likes: { shown: 4, hidden: false, collected: 4, byCreator: 1, truncated: false, stop: 'end', code: null },
    });
    expect(all.likers[0]).toEqual({ id: uid(1), username: handleOf(1), fullName: 'Pessoa Exemplo', isVerified: false, isPrivate: null, followers: null });
    expect((await call(Method.likers_list, { jobId, offset: 1, limit: 1 })).result.likers.map((p: any) => p.id)).toEqual([uid(2)]);
    const rows = td!.daemon.db.sql.prepare("SELECT class, target FROM audit WHERE event = 'action_granted'").all();
    expect(rows).toEqual([{ class: 'page_view', target: 'post' }, { class: 'list_scroll', target: 'likes_list' }]);
    expect((await call(Method.comments_list, { jobId, list: 'commenters' })).error.code).toBe(ErrorCode.BAD_REQUEST);
    expect((await call(Method.likers_list, { jobId: '00000000-0000-4000-8000-000000000000' })).error.code).toBe(ErrorCode.NOT_FOUND);
    expect((await call(Method.likers_list, { jobId, limit: 101 })).error.code).toBe(ErrorCode.BAD_REQUEST);
  });

  it('comments_list de um job audience com likes: nota, posts curtidos, pesos, totais e as curtidas de cada post', async () => {
    const tab = new FakeCommentsTab({
      profile: profileBody(), grid: [gridBody([{ n: 1 }], true)], posts: [post({ shown: 3, hidden: true, people: people(101, 102) })],
    });
    const jobId = await finished(tab, 'audience', { handle: OWNER_HANDLE, posts: 1, perPost: 50, likes: true });
    const r = (await call(Method.comments_list, { jobId, list: 'commenters' })).result;
    expect(r).toMatchObject({ total: 2, totals: { commenters: 1, likers: 2 }, weights: { ...AUDIENCE_WEIGHTS } });
    expect(r.commenters.map((p: any) => [p.id, p.posts, p.postsLiked, p.score])).toEqual([[uid(101), 1, 1, 4], [uid(102), 0, 1, 1]]);
    expect(r.posts[0].likes).toEqual({ shown: null, hidden: true, collected: 2, byCreator: 0, truncated: null, stop: 'hidden', code: null });
    expect((await call(Method.likers_list, { jobId })).error.code).toBe(ErrorCode.BAD_REQUEST);
  });

  it('depois de um LIKE_CHANGED nenhum likes_open sai mais, de nenhum job, até o daemon reiniciar', async () => {
    td = await startTestDaemon();
    const ext = await connectFakeExtension(td.port, { token: td.token, handlers: { likes_open: () => { throw new FakeExtensionError(ErrorCode.LIKE_CHANGED, 'x'); } } });
    for (const shortcode of ['EXEMPLO01', 'EXEMPLO02']) expect((await call(Method.likes_open, { shortcode })).error.code).toBe(ErrorCode.LIKE_CHANGED);
    expect(ext.requests.filter((x) => x.method === 'likes_open')).toHaveLength(1);
    expect(td.daemon.governor.limits().classes.list_scroll.day.used).toBe(1);
  });

  it('likes_open: params inválidos, sem extensão e disjuntor aberto não chegam à extensão', async () => {
    td = await startTestDaemon();
    const P = { shortcode: 'EXEMPLO77' };
    expect((await call(Method.likes_open, P)).error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    const ext = await connectFakeExtension(td.port, { token: td.token, handlers: { likes_open: () => ({ pageId: 'a'.repeat(32), visible: true, ms: 900 }) } });
    for (const bad of [{}, { shortcode: 'a/b' }, { ...P, commentId: '1' }]) expect((await call(Method.likes_open, bad)).error.code, JSON.stringify(bad)).toBe(ErrorCode.BAD_REQUEST);
    expect((await call(Method.likes_open, P)).ok).toBe(true);
    td.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    expect((await call(Method.likes_open, P)).error.code).toBe(ErrorCode.BLOCKED);
    expect(ext.requests.filter((x) => x.method === 'likes_open')).toHaveLength(1);
    expect(td.logs.join('\n')).not.toContain('EXEMPLO77');
  });
});

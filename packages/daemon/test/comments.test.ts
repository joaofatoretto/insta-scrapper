// Comentários de um post (sessão 4.1): o job 'comments' com a aba simulada (fake-comments-tab.ts), a migração 10, comments_list e replies_open.
// Handles, ids, shortcodes, textos e números inventados.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { COMMENTS_MAX_LIMIT, COMMENTS_MAX_SCROLLS, COMMENTS_MAX_THREADS, ErrorCode, Method } from '@insta/shared';
import { COMMENTS_MAX_REOPENS, MIGRATIONS, SCHEMA_VERSION, Store, commentsParamsSchema, defaultCommentScrolls, openDatabase } from '../src/index';
import { FakeClock, FakeExtensionError, TEST_ACCOUNT, connectFakeExtension, rpcCall, startTestDaemon } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import {
  COMMENTS_NEXT, FakeCommentsTab, OWNER, OWNER_HANDLE, OWNER_ID, REPLIES, cid, cm, cms, code, commentsBody, gridBody, handleOf, pathOf, pid, range, repliesBody, uid,
} from './fake-comments-tab';
import type { FakePost } from './fake-comments-tab';
import { postPk, profileBody } from './fake-ig-tab';
import { commentedEdges, reaches, resultIds, resume, run, savedComments, setup, start, teardown, tempDir, until } from './comments-setup';

afterEach(teardown);

const POST = { shortcode: code(1) };
/** 35 comentários: 15 embutidos, 10 e 10 por rolagem. */
const three = (over: Partial<FakePost> = {}): FakePost => ({ n: 1, pages: [cms(101, 115), cms(116, 125), cms(126, 135)], ...over });
const other = (over: Partial<FakePost> = {}): FakePost => ({ n: 2, pages: [cms(901, 915), cms(916, 925)], ...over });
/** Uma página da lista de outro post. */
const foreignPage = () => commentsBody(postPk(2), cms(916, 925), true);
const ids = (a: number, b: number) => range(a, b).map(cid);
const COLLAB = { id: '1000000044', username: 'conta_exemplo_collab' };

describe('job comments: a lista', () => {
  it('a 1ª página embutida e uma rolagem por página até o fim; comentários, ordem, pessoas e arestas gravados com o job', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({
      limit: 100, shown: 35, collected: 35, repliesShown: 0, pages: 3, scrolls: 2, maxScrolls: defaultCommentScrolls(100), reopens: 0, warnings: 0, stop: 'end',
      items: { posts: 1, edges: 35 },
    });
    // Sem threads: nada de respostas no resumo, e nenhum clique.
    expect(done.summary).not.toHaveProperty('threads');
    expect(tab.count('replies_open')).toBe(0);
    expect(done.progress).toEqual({ done: 35, total: 100, unit: 'comentários' });
    expect(tab.calls.filter((c) => c.method === 'navigate').map((c) => c.params)).toEqual([{ url: 'https://www.instagram.com' + pathOf(1), load: true }]);
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params)).toEqual([1, 2].map(() => ({ target: 'post_comments', steps: 2 })));
    expect(resultIds(s, done)).toEqual(ids(101, 135));
    expect(s.db.sql.prepare('SELECT seq FROM job_comments WHERE job_id = ? ORDER BY seq').all(done.id).map((r) => r['seq'])).toEqual(range(1, 35));
    expect(s.store.jobComments(done.id, { limit: 1, offset: 15 })[0]).toMatchObject({
      id: cid(116), post_id: pid(1), user_id: uid(116), parent_id: null, text: 'Comentário inventado 116', username: handleOf(116), shortcode: code(1), by_creator: 0,
      read_by: TEST_ACCOUNT.id,
    });
    expect(s.store.getUser(uid(135))).toMatchObject({ username: handleOf(135) });
    expect(s.store.edges('commented', pid(1))).toHaveLength(35);
    expect(s.store.edges('commented', pid(1)).every((e) => e.source_job_id === done.id && e.read_by === TEST_ACCOUNT.id)).toBe(true);
    expect(s.store.postLookups([code(1)])[0]).toMatchObject({ post_id: pid(1), code: null, comments_read: 1, job_id: done.id });
  });

  it('nada do Instagram no resumo, no log, na auditoria nem no arquivo além de ids e handles', async () => {
    const s = setup(new FakeCommentsTab({ posts: [three({ pages: [[cm(101, { text: 'Texto secreto inventado', replies: 1 })]], replies: { [cid(101)]: [[cm(501)]] } })] }));
    const done = await run(s, 'comments', { ...POST, limit: 10, threads: 1 });
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of [code(1), postPk(1), cid(101), uid(101), handleOf(101), OWNER_HANDLE, 'secreto']) {
      for (const text of [JSON.stringify(done.summary), s.logs.join('\n'), audit]) expect(text).not.toContain(secret);
    }
    expect(readFileSync(done.resultPath!, 'utf8')).not.toContain('secreto');
  });

  it('limit no meio de uma página: para em limit, sem os que passam; limit na 1ª página não rola', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 20 });
    expect(done.summary).toMatchObject({ collected: 20, scrolls: 1, stop: 'limit' });
    expect(resultIds(s, done)).toEqual(ids(101, 120));
    expect(savedComments(s)).toHaveLength(20);
    const small = await run(s, 'comments', { ...POST, limit: 5 });
    expect(small.summary).toMatchObject({ collected: 5, scrolls: 0, stop: 'limit' });
    expect(resultIds(s, small)).toEqual(ids(101, 105));
  });

  it('limit igual ao total da lista: end, não limit; igual ao fim de uma página com mais depois: limit', async () => {
    const s = setup(new FakeCommentsTab({ posts: [three()] }));
    expect((await run(s, 'comments', { ...POST, limit: 35 })).summary).toMatchObject({ collected: 35, stop: 'end' });
    expect((await run(s, 'comments', { ...POST, limit: 25 })).summary).toMatchObject({ collected: 25, scrolls: 1, stop: 'limit' });
    expect((await run(s, 'comments', { ...POST, limit: 34 })).summary).toMatchObject({ collected: 34, stop: 'limit' });
  });

  it('comentário repetido entre páginas entra uma vez; a última página vazia (has_next_page false) é o fim', async () => {
    const s = setup(new FakeCommentsTab({ posts: [three({ pages: [cms(101, 115), [cm(115), cm(110), ...cms(116, 120)], []], shown: 20 })] }));
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({ collected: 20, pages: 3, scrolls: 2, stop: 'end' });
    expect(resultIds(s, done)).toEqual(ids(101, 120));
    // Outra leitura do mesmo post: as mesmas linhas de comments, um resultado para cada job.
    const again = await run(s, 'comments', { ...POST, limit: 100 });
    expect(resultIds(s, again)).toEqual(ids(101, 120));
    expect(savedComments(s)).toHaveLength(20);
  });

  it('dono e coautor: os comentários ficam, marcados; sem aresta e fora de quem comentou', async () => {
    const s = setup(new FakeCommentsTab({
      posts: [three({ pages: [[cm(101), cm(102, { by: OWNER }), cm(103, { by: COLLAB }), cm(104, { by: 101 })]], coauthors: [COLLAB] })],
    }));
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(s.store.jobComments(done.id, { limit: 10 }).map((c) => [c.id, c.by_creator])).toEqual([[cid(101), 0], [cid(102), 1], [cid(103), 1], [cid(104), 0]]);
    expect(commentedEdges(s)).toEqual([[uid(101), pid(1)]]);
    expect(s.store.jobCommenters(done.id, { limit: 10 }).map((p) => [p.id, p.comments])).toEqual([[uid(101), 2]]);
    expect(s.store.jobCommentTotals(done.id)).toEqual({ comments: 4, replies: 0, byCreator: 2, commenters: 1 });
    expect(s.store.getUser(COLLAB.id)).toMatchObject({ username: COLLAB.username });
  });

  it('params: tetos, shortcode, chaves a mais; rolagens padrão', () => {
    const ok = (p: unknown) => commentsParamsSchema.safeParse(p).success;
    expect(ok({ ...POST, limit: COMMENTS_MAX_LIMIT, threads: COMMENTS_MAX_THREADS, maxScrolls: COMMENTS_MAX_SCROLLS })).toBe(true);
    for (const bad of [
      { limit: 5 }, { ...POST }, { ...POST, limit: 0 }, { ...POST, limit: COMMENTS_MAX_LIMIT + 1 }, { ...POST, limit: 1.5 }, { ...POST, limit: 5, threads: 0 },
      { ...POST, limit: 5, threads: COMMENTS_MAX_THREADS + 1 }, { ...POST, limit: 5, maxScrolls: COMMENTS_MAX_SCROLLS + 1 }, { ...POST, limit: 5, x: 1 },
      { shortcode: 'a/b', limit: 5 },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
    expect([defaultCommentScrolls(10), defaultCommentScrolls(100), defaultCommentScrolls(COMMENTS_MAX_LIMIT)]).toEqual([8, 26, 206]);
  });
});

describe('job comments: as respostas', () => {
  const withReplies = (over: Partial<FakePost> = {}): FakePost => ({
    n: 1,
    pages: [[cm(101, { replies: 2 }), cm(102), cm(103, { replies: 1 })], [cm(104, { replies: 1 })]],
    replies: { [cid(101)]: [[cm(501), cm(502, { by: OWNER })]], [cid(103)]: [[cm(503, { by: 101 })]], [cid(104)]: [[cm(504)]] },
    ...over,
  });

  it('só com threads: as de cada página antes de rolar, cada uma com o comentário de cima; quem publicou não ganha aresta', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies()] });
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100, threads: 10 });
    expect(done.summary).toMatchObject({ collected: 4, repliesShown: 4, replies: 4, threads: 3, threadsRead: 3, threadsMissed: 0, shown: 8, stop: 'end' });
    expect(tab.calls.filter((c) => ['scroll', 'replies_open'].includes(c.method)).map((c) => c.params.commentId ?? c.params.target)).toEqual([
      cid(101), cid(103), 'post_comments', cid(104),
    ]);
    expect(tab.calls.find((c) => c.method === 'replies_open')!.params).toEqual({ shortcode: code(1), commentId: cid(101) });
    expect(s.store.jobComments(done.id, { limit: 20 }).map((c) => [c.id, c.parent_id])).toEqual([
      [cid(101), null], [cid(102), null], [cid(103), null], [cid(501), cid(101)], [cid(502), cid(101)], [cid(503), cid(103)], [cid(104), null], [cid(504), cid(104)],
    ]);
    expect(commentedEdges(s)).toEqual([101, 102, 103, 104, 501, 504].map((n) => [uid(n), pid(1)]));
    expect(s.store.jobCommentTotals(done.id)).toEqual({ comments: 4, replies: 4, byCreator: 1, commenters: 6 });
    // Sem threads: nada é aberto.
    const plain = await run(s, 'comments', { ...POST, limit: 100 });
    expect(plain.summary).toMatchObject({ collected: 4, repliesShown: 4 });
    expect(tab.count('replies_open')).toBe(3);
  });

  it('threads é o teto de comentários abertos; o limit cortado no meio da página ainda abre os coletados', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies()] });
    const s = setup(tab);
    expect((await run(s, 'comments', { ...POST, limit: 100, threads: 1 })).summary).toMatchObject({ collected: 4, replies: 2, threads: 1, threadsRead: 1, stop: 'end' });
    expect(tab.count('replies_open')).toBe(1);
    const cut = await run(s, 'comments', { ...POST, limit: 1, threads: 10 });
    expect(cut.summary).toMatchObject({ collected: 1, replies: 2, threads: 1, threadsRead: 1, stop: 'limit' });
    expect(resultIds(s, cut)).toEqual([cid(101), cid(501), cid(502)]);
  });

  it('respostas em mais de uma página: um clique por página, sem repetir', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies({ pages: [[cm(101, { replies: 5 })]], replies: { [cid(101)]: [cms(501, 503), [cm(503), ...cms(504, 505)]] } })] });
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100, threads: 5 });
    expect(done.summary).toMatchObject({ replies: 5, threads: 1, threadsRead: 1, threadsMissed: 0 });
    expect(tab.count('replies_open')).toBe(2);
    expect(resultIds(s, done)).toEqual([cid(101), ...ids(501, 505)]);
  });

  it('NO_REPLIES e resposta que não chega contam em threadsMissed e o job segue', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies({ replies: { [cid(103)]: [[cm(503)]], [cid(104)]: [[cm(504)]] } })] });
    tab.beforeReplies = (n) => {
      tab.silentReplies = n === 2;
    };
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100, threads: 10 });
    // 101: sem botão; 103: o clique não traz nada; 104: abre.
    expect(done.summary).toMatchObject({ collected: 4, replies: 1, threads: 3, threadsRead: 1, threadsMissed: 2, stop: 'end' });
    expect(resultIds(s, done)).toEqual([cid(101), cid(102), cid(103), cid(104), cid(504)]);
  });

  it('TIMEOUT no clique das respostas conta em threadsMissed e o job segue; as outras abrem', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies()] });
    tab.refuse['replies_open'] = { from: 1, code: ErrorCode.TIMEOUT, message: 'x' };
    const s = setup(tab);
    const answer = tab.answer.bind(tab);
    // Só o 1º clique estoura o prazo.
    tab.answer = (method, params) => {
      const a = answer(method, params);
      if (method === 'replies_open') delete tab.refuse['replies_open'];
      return a;
    };
    const done = await run(s, 'comments', { ...POST, limit: 100, threads: 10 });
    expect(done.summary).toMatchObject({ collected: 4, replies: 2, threads: 3, threadsRead: 2, threadsMissed: 1, stop: 'end' });
    expect(resultIds(s, done)).toEqual([cid(101), cid(102), cid(103), cid(503), cid(104), cid(504)]);
    expect(tab.count('replies_open')).toBe(3);
  });

  it('a resposta de outro comentário nunca é usada, nem uma resposta cujo parent é outro', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies({ pages: [[cm(101, { replies: 2 })]] })] });
    tab.beforeReplies = () => {
      tab.silentReplies = true;
      tab.arrive(REPLIES, repliesBody(cid(999), [cm(601)], false));
    };
    const s = setup(tab);
    expect((await run(s, 'comments', { ...POST, limit: 100, threads: 10 })).summary).toMatchObject({ replies: 0, threadsRead: 0, threadsMissed: 1, stop: 'end' });
    expect(savedComments(s).map((c) => c[0])).toEqual([cid(101)]);
    // A de fora chega antes da certa, e a certa traz uma linha de outro comentário.
    const tab2 = new FakeCommentsTab({ posts: [withReplies({ pages: [[cm(101, { replies: 2 })]] })] });
    tab2.beforeReplies = () => {
      tab2.silentReplies = true;
      tab2.arrive(REPLIES, repliesBody(cid(999), [cm(601)], false));
      const mixed = JSON.parse(repliesBody(cid(101), [cm(501), cm(602)], false));
      mixed.data.fetch__XIGComment.child_comments_connection.edges[1].node.parent_comment_id = cid(999);
      tab2.arrive(REPLIES, JSON.stringify(mixed));
    };
    const s2 = setup(tab2);
    const done = await run(s2, 'comments', { ...POST, limit: 100, threads: 10 });
    expect(done.summary).toMatchObject({ replies: 1, threadsRead: 1, threadsMissed: 0 });
    expect(savedComments(s2).map((c) => c[0])).toEqual([cid(101), cid(501)]);
  });

  it('a aba recarrega ou vai a outro post antes de abrir as respostas: reabre o post e só guarda as dele', async () => {
    for (const how of ['reload', 'goTo'] as const) {
      const tab = new FakeCommentsTab({ posts: [withReplies(), other({ pages: [[cm(101, { replies: 1 })]], replies: { [cid(101)]: [[cm(650)]] } })] });
      tab.beforeReplies = (n) => {
        if (n !== 1) return;
        if (how === 'reload') tab.reload();
        else {
          tab.goTo(pathOf(2));
          tab.arrive(REPLIES, repliesBody(cid(999), [cm(601)], false));
        }
      };
      const s = setup(tab);
      const done = await run(s, 'comments', { ...POST, limit: 100, threads: 10 });
      expect(done.summary, how).toMatchObject({ collected: 4, replies: 4, threadsRead: 3, threadsMissed: 0, reopens: 1, stop: 'end' });
      expect(tab.paths()).toEqual([pathOf(1), pathOf(1)]);
      expect(savedComments(s)).toEqual([...ids(101, 104), ...ids(501, 504)].map((id) => [id, pid(1)]));
    }
  });

  it('pausado (TAB_HIDDEN) nas respostas e retomado com a aba em outro post: reabre e termina sem repetir', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies(), other()] });
    tab.hidden = true;
    const s = setup(tab);
    const job = start(s, 'comments', { ...POST, limit: 100, threads: 10 });
    expect(await reaches(s, job, 'paused')).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });
    tab.hidden = false;
    tab.answer('navigate', { url: 'https://www.instagram.com' + pathOf(2) });
    tab.arrive(REPLIES, repliesBody(cid(901), [cm(601)], false));
    resume(s, job);
    const done = await reaches(s, job, 'done');
    expect(done.summary).toMatchObject({ collected: 4, replies: 4, threadsMissed: 0, stop: 'end' });
    expect(resultIds(s, done).sort()).toEqual([...ids(101, 104), ...ids(501, 504)]);
    expect(savedComments(s).every((c) => c[1] === pid(1))).toBe(true);
  });

  it('a página recarrega entre duas páginas de respostas: o resto ainda é lido', async () => {
    const tab = new FakeCommentsTab({ posts: [withReplies({ pages: [[cm(101, { replies: 5 })]], replies: { [cid(101)]: [cms(501, 503), cms(504, 505)] } })] });
    tab.beforeReplies = (n) => {
      if (n === 2) tab.reload();
    };
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100, threads: 5 });
    expect(resultIds(s, done)).toEqual([cid(101), ...ids(501, 505)]);
    expect(done.summary).toMatchObject({ replies: 5, threadsRead: 1, threadsMissed: 0 });
  });
});

describe('job comments: de quem é cada comentário', () => {
  it('a página de outro post, atrasada ou no buffer, nunca é creditada a este', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    // No buffer antes da 1ª rolagem, junto com a página certa da 1ª, e atrasada na espera da 2ª.
    tab.afterNavigate = () => tab.arrive(COMMENTS_NEXT, foreignPage());
    tab.beforeScroll = (n) => (n === 1 ? tab.arrive(COMMENTS_NEXT, foreignPage()) : tab.arriveLate(COMMENTS_NEXT, foreignPage()));
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({ collected: 35, stop: 'end' });
    expect(savedComments(s)).toEqual(ids(101, 135).map((id) => [id, pid(1)]));
    expect(commentedEdges(s)).toEqual(range(101, 135).map((n) => [uid(n), pid(1)]));
    expect(resultIds(s, done)).toEqual(ids(101, 135));
  });

  it('só páginas de outro post chegam: nada delas entra e a lista para (stalled)', async () => {
    const tab = new FakeCommentsTab({ posts: [three({ pages: [cms(101, 115)], endless: true })] });
    tab.beforeScroll = () => tab.arrive(COMMENTS_NEXT, foreignPage());
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({ collected: 15, stop: 'stalled' });
    expect(savedComments(s).map((c) => c[0])).toEqual(ids(101, 115));
  });

  it('página sem o id da mídia não é creditada a ninguém', async () => {
    const tab = new FakeCommentsTab({ posts: [three({ pages: [cms(101, 115)], endless: true })] });
    tab.beforeScroll = () => {
      const j = JSON.parse(commentsBody(postPk(1), cms(916, 925), true));
      delete j.data.comments_media.id;
      tab.arrive(COMMENTS_NEXT, JSON.stringify(j));
    };
    const s = setup(tab);
    expect((await run(s, 'comments', { ...POST, limit: 100 })).summary).toMatchObject({ collected: 15, stop: 'stalled' });
    expect(savedComments(s)).toHaveLength(15);
  });

  it('pausado e retomado depois de a aba ir a outro post (mesmo documento ou do zero): reabre, continua sem repetir e sem os de fora', async () => {
    for (const how of ['spa', 'load'] as const) {
      const tab = new FakeCommentsTab({ posts: [three(), other()] });
      tab.beforeScroll = (n) => {
        tab.hidden = n === 2;
      };
      const s = setup(tab);
      const job = start(s, 'comments', { ...POST, limit: 100 });
      expect(await reaches(s, job, 'paused')).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });
      expect(resultIds(s, job)).toEqual(ids(101, 125));
      if (how === 'spa') tab.goTo(pathOf(2));
      else tab.answer('navigate', { url: 'https://www.instagram.com' + pathOf(2) });
      tab.arrive(COMMENTS_NEXT, foreignPage());
      tab.calls.length = 0;
      resume(s, job);
      const done = await reaches(s, job, 'done');
      expect(tab.paths()).toEqual([pathOf(1)]);
      expect(done.summary, how).toMatchObject({ collected: 35, reopens: 1, stop: 'end' });
      expect(resultIds(s, done)).toEqual(ids(101, 135));
      expect(savedComments(s)).toEqual(ids(101, 135).map((id) => [id, pid(1)]));
    }
  });

  it('dois jobs de posts diferentes na mesma aba, um pausado no meio: cada um só com os seus', async () => {
    const tab = new FakeCommentsTab({ posts: [three(), other()] });
    tab.hidden = true;
    const s = setup(tab);
    const first = start(s, 'comments', { ...POST, limit: 100 });
    await reaches(s, first, 'paused');
    tab.hidden = false;
    const second = await run(s, 'comments', { shortcode: code(2), limit: 100 });
    resume(s, first);
    expect(resultIds(s, await reaches(s, first, 'done'))).toEqual(ids(101, 135));
    expect(resultIds(s, second)).toEqual(ids(901, 925));
    expect(savedComments(s)).toEqual([...ids(101, 135).map((id) => [id, pid(1)]), ...ids(901, 925).map((id) => [id, pid(2)])]);
  });

  it('a página recarrega no meio (pageId novo): reabre e continua sem repetir', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    tab.beforeScroll = (n) => {
      if (n === 2) tab.reload();
    };
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({ collected: 35, reopens: 1, stop: 'end' });
    expect(resultIds(s, done)).toEqual(ids(101, 135));
    expect(s.store.edges('commented', pid(1))).toHaveLength(35);
  });

  it('a aba que nunca fica no post: para (stalled) depois de COMMENTS_MAX_REOPENS, com o que leu', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    tab.afterNavigate = () => tab.goTo('/explore/');
    const s = setup(tab);
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({ collected: 15, scrolls: 0, reopens: COMMENTS_MAX_REOPENS, stop: 'stalled' });
    expect(tab.count('navigate')).toBe(1 + COMMENTS_MAX_REOPENS);
  });
});

describe('job comments: paradas', () => {
  const HOUR = 3_600_000;

  it('orçamento da hora: espera e continua sozinho de onde parou', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    const s = setup(tab);
    tab.refuse['scroll'] = { from: 2, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt: s.clock.now() + 60_000 };
    const job = start(s, 'comments', { ...POST, limit: 100 });
    expect(await reaches(s, job, 'waiting')).toMatchObject({ errorCode: ErrorCode.BUDGET_EXHAUSTED });
    expect(resultIds(s, job)).toEqual(ids(101, 125));
    delete tab.refuse['scroll'];
    await s.clock.advance(61_000);
    const done = await reaches(s, job, 'done');
    expect(done.summary).toMatchObject({ collected: 35, stop: 'end' });
    expect(resultIds(s, done)).toEqual(ids(101, 135));
  });

  it('orçamento do dia sem nada lido: espera com o prazo (LOCAL_CAP pausa), sem um resultado vazio', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    const s = setup(tab);
    const retryAt = s.clock.now() + 5 * HOUR;
    tab.refuse['navigate'] = { from: 1, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt };
    const job = start(s, 'comments', { ...POST, limit: 100 });
    expect(await reaches(s, job, 'waiting')).toMatchObject({ retryAt, summary: null });
    expect(s.store.postLookups([code(1)])).toEqual([]);
    s.q.cancel(job.id);
    tab.refuse['navigate'] = { from: 1, code: ErrorCode.LOCAL_CAP, message: 'x' };
    expect(await reaches(s, start(s, 'comments', { ...POST, limit: 100 }), 'paused')).toMatchObject({ pauseReason: ErrorCode.LOCAL_CAP });
  });

  it('orçamento do dia depois de ler algo: termina com budget, o código e o prazo; as respostas que faltavam contam', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    const s = setup(tab);
    const retryAt = s.clock.now() + 5 * HOUR;
    tab.refuse['scroll'] = { from: 1, code: ErrorCode.BUDGET_EXHAUSTED, message: 'x', retryAt };
    const done = await run(s, 'comments', { ...POST, limit: 100 });
    expect(done.summary).toMatchObject({ collected: 15, stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, retryAt });
    const tab2 = new FakeCommentsTab({ posts: [three({ pages: [[cm(101, { replies: 1 }), cm(102, { replies: 1 })], cms(103, 104)], replies: { [cid(101)]: [[cm(501)]] } })] });
    tab2.refuse['replies_open'] = { from: 2, code: ErrorCode.LOCAL_CAP, message: 'x' };
    const s2 = setup(tab2);
    const cut = await run(s2, 'comments', { ...POST, limit: 100, threads: 10 });
    expect(cut.summary).toMatchObject({ collected: 2, replies: 1, threads: 2, threadsRead: 1, threadsMissed: 1, stop: 'budget', code: ErrorCode.LOCAL_CAP });
    expect(cut.summary).not.toHaveProperty('retryAt');
  });

  it('teto de rolagens: budget sem código', async () => {
    const s = setup(new FakeCommentsTab({ posts: [three()] }));
    const done = await run(s, 'comments', { ...POST, limit: 100, maxScrolls: 1 });
    expect(done.summary).toMatchObject({ collected: 25, scrolls: 1, maxScrolls: 1, stop: 'budget' });
    expect(done.summary).not.toHaveProperty('code');
  });

  it('três rolagens sem página: stalled com a aba visível; com ela escondida, pausa (TAB_HIDDEN)', async () => {
    const tab = new FakeCommentsTab({ posts: [three({ pages: [cms(101, 115)], endless: true })] });
    const s = setup(tab);
    expect((await run(s, 'comments', { ...POST, limit: 100 })).summary).toMatchObject({ collected: 15, scrolls: 3, stop: 'stalled' });
    tab.visible = false;
    expect(await reaches(s, start(s, 'comments', { ...POST, limit: 100 }), 'paused')).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });
  });

  it('comentários desligados, nenhum comentário e a 1ª página que não vem', async () => {
    const tab = new FakeCommentsTab({
      posts: [{ n: 1, pages: [[]], disabled: true, shown: 0 }, { n: 2, pages: [[]] }, { n: 3, pages: [cms(101, 103)], noFirstPage: true }, { n: 4, pages: [[]], noFirstPage: true }],
    });
    const s = setup(tab);
    const of = async (n: number) => (await run(s, 'comments', { shortcode: code(n), limit: 100 })).summary;
    expect(await of(1)).toMatchObject({ collected: 0, stop: 'disabled' });
    expect(await of(2)).toMatchObject({ collected: 0, shown: 0, stop: 'end' });
    expect(await of(3)).toMatchObject({ collected: 0, shown: 3, stop: 'stalled' });
    expect(await of(4)).toMatchObject({ collected: 0, stop: 'end' });
    expect(tab.count('scroll')).toBe(0);
    expect(s.store.postLookups([code(3)])[0]).toMatchObject({ code: null, comments_read: 0 });
  });

  it('post inexistente (NOT_FOUND) e que não abriu (POST_UNAVAILABLE): terminam com o código', async () => {
    const s = setup(new FakeCommentsTab({ posts: [{ n: 1, pages: [[]], gone: 'notice' }, { n: 2, pages: [[]], gone: 'silent' }] }));
    expect((await run(s, 'comments', { ...POST, limit: 100 })).summary).toMatchObject({ collected: 0, shown: null, stop: 'not_found', code: ErrorCode.NOT_FOUND });
    expect((await run(s, 'comments', { shortcode: code(2), limit: 100 })).summary).toMatchObject({ stop: 'unavailable', code: ErrorCode.POST_UNAVAILABLE });
    expect(s.store.postLookups([code(1)])[0]).toMatchObject({ post_id: null, code: ErrorCode.NOT_FOUND, comments_read: 0 });
  });

  it('BLOCKED na navegação, na rolagem ou nas respostas: o job pausa (breaker) com o que já gravou', async () => {
    for (const [method, kept] of [['navigate', 0], ['scroll', 2], ['replies_open', 2]] as const) {
      const tab = new FakeCommentsTab({ posts: [three({ pages: [[cm(101, { replies: method === 'replies_open' ? 1 : 0 }), cm(102)], cms(103, 104)] })] });
      tab.refuse[method] = { from: 1, code: ErrorCode.BLOCKED, message: 'x' };
      const s = setup(tab);
      const job = await reaches(s, start(s, 'comments', { ...POST, limit: 100, threads: 5 }), 'paused');
      expect(job, method).toMatchObject({ pauseReason: 'breaker', errorCode: ErrorCode.BLOCKED });
      expect(resultIds(s, job)).toHaveLength(kept);
      expect(tab.count(method)).toBe(1);
    }
  });
});

describe('job post com a aba já no post', () => {
  it('o buffer ainda tem a mídia: nenhuma outra navegação; não tem mais: carrega de novo, uma vez', async () => {
    const tab = new FakeCommentsTab({ posts: [three()] });
    const s = setup(tab);
    await run(s, 'comments', { ...POST, limit: 100 });
    tab.calls.length = 0;
    const navigations = () => tab.calls.filter((c) => c.method === 'navigate').map((c) => c.params);
    const url = 'https://www.instagram.com' + pathOf(1);
    const kept = await run(s, 'post', { shortcodes: [code(1)] });
    expect(kept.summary).toMatchObject({ read: 1, unavailable: 0, comments: 15 });
    expect(navigations()).toEqual([{ url }]);
    // A leitura longa dos comentários empurrou a mídia para fora do buffer.
    tab.evict();
    tab.calls.length = 0;
    const again = await run(s, 'post', { shortcodes: [code(1)] });
    expect(again.summary).toMatchObject({ read: 1, unavailable: 0, comments: 15 });
    expect(navigations()).toEqual([{ url }, { url, load: true }]);
  });

  it('a carga nova também não traz o post: POST_UNAVAILABLE, sem navegar em laço', async () => {
    const tab = new FakeCommentsTab({ posts: [three({ gone: 'silent' })] });
    tab.goTo(pathOf(1));
    const s = setup(tab);
    expect((await run(s, 'post', { shortcodes: [code(1)] })).summary).toMatchObject({ read: 0, unavailable: 1 });
    expect(tab.count('navigate')).toBe(2);
  });
});

describe('banco: migração 10', () => {
  it('um banco v9 com dados sobe sem perder nada; job_comments some com o job', () => {
    const dir = tempDir();
    const v9 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 9) });
    expect(v9.version).toBe(9);
    v9.sql.exec(`
      INSERT INTO users (id, username, first_seen_at, updated_at) VALUES ('${OWNER_ID}', '${OWNER_HANDLE}', 1, 1), ('${uid(101)}', '${handleOf(101)}', 1, 1);
      INSERT INTO posts (id, shortcode, owner_id, first_seen_at, updated_at) VALUES ('${pid(1)}', '${code(1)}', '${OWNER_ID}', 1, 1);
      INSERT INTO comments (id, post_id, user_id, text, like_count, first_seen_at, updated_at) VALUES ('${cid(101)}', '${pid(1)}', '${uid(101)}', 'Comentário v9', 4, 1, 1);
      INSERT INTO edges (kind, src_id, dst_id, first_seen_at, last_seen_at) VALUES ('commented', '${uid(101)}', '${pid(1)}', 1, 2);
    `);
    new Store(v9, new FakeClock()).insertJob('00000000-0000-4000-8000-000000000001', 'post', { shortcodes: [code(1)] });
    v9.close();
    const db = openDatabase(dir);
    try {
      expect(db.version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
      const s = new Store(db, new FakeClock());
      const job = '00000000-0000-4000-8000-000000000001';
      expect(s.getJob(job)).toMatchObject({ type: 'post', status: 'queued' });
      expect(s.commentsOf(pid(1), 10)).toEqual([expect.objectContaining({ id: cid(101), text: 'Comentário v9', like_count: 4, username: handleOf(101) })]);
      expect(s.edges('commented', pid(1))).toHaveLength(1);
      expect(s.jobComments(job, { limit: 10 })).toEqual([]);
      expect(s.jobCommentTotals(job)).toEqual({ comments: 0, replies: 0, byCreator: 0, commenters: 0 });
      s.addJobComments(job, [cid(101), cid(101)]);
      s.addJobComments(job, [cid(101)]);
      expect(s.jobComments(job, { limit: 10 }).map((c) => c.id)).toEqual([cid(101)]);
      expect(() => s.addJobComments(job, [cid(404)])).toThrow();
      db.sql.prepare('DELETE FROM jobs WHERE id = ?').run(job);
      expect(db.sql.prepare('SELECT COUNT(*) AS n FROM job_comments').get()).toEqual({ n: 0 });
      expect(s.commentsOf(pid(1), 10)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe('pelo daemon: comments_list e replies_open', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });
  const call = async (m: string, p: unknown): Promise<any> => (await rpcCall(td!.port, td!.token, m, p)).json;
  async function finished(type: string, params: Record<string, unknown>): Promise<string> {
    const r = td!.daemon.jobs.start(type, params);
    if (!r.ok) throw new Error(r.code);
    await until(() => td!.daemon.jobs.get(r.job.id)!.status === 'done', () => 'done (está ' + td!.daemon.jobs.get(r.job.id)!.status + ')');
    return r.job.id;
  }

  it('comentários na ordem e pessoas por engajamento, com totais, paginação e o post do cursor', async () => {
    td = await startTestDaemon();
    const tab = new FakeCommentsTab({
      posts: [{
        n: 1, pages: [[cm(101, { likes: 3, replies: 2, at: 1_765_000_500 }), cm(102, { likes: 9 }), cm(103, { by: OWNER })]],
        replies: { [cid(101)]: [[cm(501, { by: 102, likes: 1 }), cm(502, { by: OWNER })]] },
      }],
    });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const jobId = await finished('comments', { ...POST, limit: 50, threads: 5 });
    const all = await call(Method.comments_list, { jobId, list: 'comments' });
    expect(all.result).toMatchObject({
      job: { id: jobId, type: 'comments', status: 'done', params: { ...POST, limit: 50, threads: 5 } }, total: 5,
      totals: { comments: 3, replies: 2, byCreator: 2, commenters: 2 },
      posts: [{ shortcode: code(1), shown: 5, collected: 3, repliesShown: 2, replies: 2, stop: 'end', code: null }], commenters: [],
    });
    expect(all.result.ageMs).toBeGreaterThanOrEqual(0);
    expect(all.result.comments[0]).toEqual({
      id: cid(101), post: code(1), parentId: null, userId: uid(101), username: handleOf(101), text: 'Comentário inventado 101', createdAt: 1_765_000_500, likes: 3, replies: 2,
      byCreator: false,
    });
    expect(all.result.comments.map((c: any) => [c.id, c.parentId, c.replies, c.byCreator])).toEqual([
      [cid(101), null, 2, false], [cid(102), null, 0, false], [cid(103), null, 0, true], [cid(501), cid(101), null, false], [cid(502), cid(101), null, true],
    ]);
    const page = await call(Method.comments_list, { jobId, list: 'comments', offset: 1, limit: 2 });
    expect(page.result.comments.map((c: any) => c.id)).toEqual([cid(102), cid(103)]);
    expect(page.result.total).toBe(5);
    const people = await call(Method.comments_list, { jobId, list: 'commenters' });
    expect(people.result).toMatchObject({ total: 2, comments: [] });
    expect(people.result.commenters).toEqual([
      { id: uid(102), username: handleOf(102), fullName: null, isVerified: false, isPrivate: null, followers: null, posts: 1, comments: 2, likes: 10, postsLiked: null, score: null, lastAt: 1_765_000_501 },
      { id: uid(101), username: handleOf(101), fullName: null, isVerified: false, isPrivate: null, followers: null, posts: 1, comments: 1, likes: 3, postsLiked: null, score: null, lastAt: 1_765_000_500 },
    ]);
    expect((await call(Method.comments_list, { jobId, list: 'commenters', offset: 1, limit: 1 })).result.commenters.map((p: any) => p.id)).toEqual([uid(101)]);
    expect((await call(Method.comments_list, { jobId, list: 'commenters', offset: 9 })).result).toMatchObject({ total: 2, commenters: [] });
  });

  it('job audience: os posts do cursor (lidos e pulados) e as pessoas sem a conta', async () => {
    td = await startTestDaemon();
    const tab = new FakeCommentsTab({
      profile: profileBody({ mediaCount: 2 }), grid: [gridBody([{ n: 2, comments: 0 }, { n: 1, comments: 2 }], false)], posts: [{ n: 1, pages: [[cm(101), cm(102, { by: OWNER })]] }],
    });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const jobId = await finished('audience', { handle: OWNER_HANDLE, posts: 2, perPost: 50 });
    const r = (await call(Method.comments_list, { jobId, list: 'commenters' })).result;
    expect(r).toMatchObject({ total: 1, totals: { comments: 2, byCreator: 1, commenters: 1, likers: null }, weights: null, job: { type: 'audience' } });
    expect(r.posts).toEqual([
      { shortcode: code(2), shown: 0, collected: 0, repliesShown: 0, replies: 0, stop: 'end', code: null, likes: null },
      { shortcode: code(1), shown: 2, collected: 2, repliesShown: 0, replies: 0, stop: 'end', code: null, likes: null },
    ]);
    expect(r.commenters.map((p: any) => p.id)).toEqual([uid(101)]);
  });

  it('job de outro tipo e params inválidos = BAD_REQUEST; job desconhecido = NOT_FOUND', async () => {
    td = await startTestDaemon();
    const tab = new FakeCommentsTab({ posts: [three()] });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const jobId = await finished('post', { shortcodes: [code(1)] });
    expect((await call(Method.comments_list, { jobId, list: 'comments' })).error.code).toBe(ErrorCode.BAD_REQUEST);
    expect((await call(Method.comments_list, { jobId: '00000000-0000-4000-8000-000000000000', list: 'comments' })).error.code).toBe(ErrorCode.NOT_FOUND);
    for (const bad of [{ jobId }, { jobId, list: 'likes' }, { jobId, list: 'comments', limit: 101 }, { jobId, list: 'comments', offset: -1 }, { jobId: 'x', list: 'comments' }]) {
      expect((await call(Method.comments_list, bad)).error.code, JSON.stringify(bad)).toBe(ErrorCode.BAD_REQUEST);
    }
  });

  const PAGE = 'abcdef0123456789abcdef0123456789';
  const OPENED = { pageId: PAGE, visible: true, ms: 900 };
  const PARAMS = { shortcode: 'EXEMPLO77', commentId: '7000000777' };
  const auditRows = () => td!.daemon.db.sql.prepare('SELECT event, class, target, result, code FROM audit ORDER BY id').all() as Record<string, unknown>[];

  it('replies_open: um list_scroll com o alvo comment_replies; o shortcode e o comentário não vão à auditoria nem ao log', async () => {
    td = await startTestDaemon();
    let answer: () => unknown = () => OPENED;
    const ext = await connectFakeExtension(td.port, { token: td.token, handlers: { replies_open: () => answer() } });
    expect(await call(Method.replies_open, PARAMS)).toEqual({ ok: true, result: OPENED });
    expect(ext.requests).toEqual([expect.objectContaining({ method: 'replies_open', params: PARAMS })]);
    const used = td.daemon.governor.limits().classes;
    expect([used.list_scroll.hour.used, used.page_view.hour.used]).toEqual([1, 0]);
    expect(auditRows()).toEqual([
      { event: 'action_granted', class: 'list_scroll', target: 'comment_replies', result: null, code: null },
      { event: 'action_completed', class: 'list_scroll', target: 'comment_replies', result: 'ok', code: null },
    ]);
    answer = () => { throw new FakeExtensionError(ErrorCode.NO_REPLIES, 'sem botão'); };
    expect((await call(Method.replies_open, PARAMS)).error.code).toBe(ErrorCode.NO_REPLIES);
    expect(auditRows().at(-1)).toMatchObject({ event: 'action_completed', code: ErrorCode.NO_REPLIES });
    answer = () => ({ ...OPENED, visible: 'sim' });
    expect((await call(Method.replies_open, PARAMS)).error.code).toBe(ErrorCode.INVALID_RESPONSE);
    const written = JSON.stringify(td.daemon.db.sql.prepare('SELECT * FROM audit').all()) + td.logs.join('\n');
    for (const secret of [PARAMS.shortcode, PARAMS.commentId]) expect(written).not.toContain(secret);
  });

  it('replies_open: params inválidos, sem extensão e disjuntor aberto não chegam à extensão nem gastam orçamento', async () => {
    td = await startTestDaemon();
    expect((await call(Method.replies_open, PARAMS)).error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    const ext = await connectFakeExtension(td.port, { token: td.token, handlers: { replies_open: () => OPENED } });
    for (const bad of [{}, { shortcode: 'EXEMPLO77' }, { ...PARAMS, commentId: 'abc' }, { ...PARAMS, shortcode: '../x' }, { ...PARAMS, timeoutMs: 30_001 }, { ...PARAMS, x: 1 }]) {
      expect((await call(Method.replies_open, bad)).error.code, JSON.stringify(bad)).toBe(ErrorCode.BAD_REQUEST);
    }
    td.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    expect((await call(Method.replies_open, PARAMS)).error.code).toBe(ErrorCode.BLOCKED);
    expect(ext.requests).toHaveLength(0);
    expect(td.daemon.governor.limits().classes.list_scroll.day.used).toBe(0);
  });
});

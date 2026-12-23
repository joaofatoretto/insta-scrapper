// Tool get_likers e engaged_audience com likes (sessão 4.2), com o daemon real, a aba simulada (packages/daemon/test/fake-comments-tab.ts) e um
// cliente MCP de verdade. Handles, ids, shortcodes e números inventados.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { COMMENTS_UNTRUSTED_NOTICE, COMPACT, ErrorCode, LIKERS_CACHE_MAX_AGE_MS, LIKERS_UNTRUSTED_NOTICE } from '@insta/shared';
import { connectFakeExtension, offsetClock, startTestDaemon } from '@insta/daemon/testing';
import type { TestDaemon } from '@insta/daemon/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonClient } from '../src/client';
import { createMcpServer } from '../src/server';
import { FakeCommentsTab, OWNER, OWNER_HANDLE, cm, code, gridBody, handleOf, pathOf, people, range } from '../../daemon/test/fake-comments-tab';
import type { FakeLikes } from '../../daemon/test/fake-comments-tab';
import { profileBody } from '../../daemon/test/fake-ig-tab';

let td: TestDaemon | undefined;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await td?.close();
  td = undefined;
});

async function setup(tab: FakeCommentsTab): Promise<{ td: TestDaemon; mcp: Client; skew: { ms: number } }> {
  const skew = { ms: 0 };
  const clock = offsetClock();
  td = await startTestDaemon({ clock: { now: () => clock.now() + skew.ms, sleep: (ms, signal) => clock.sleep(ms, signal) } });
  await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(new DaemonClient({ port: td.port, configDir: td.configDir }));
  await server.connect(serverSide);
  const mcp = new Client({ name: 'likers', version: '0.0.0' });
  await mcp.connect(clientSide);
  cleanups.push(async () => {
    await mcp.close();
    await server.close();
  });
  return { td, mcp, skew };
}
async function call(mcp: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; body: any }> {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? '';
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { isError: r.isError === true, text, body };
}
const hintsOf = (r: { body: any }): string => (r.body.hints ?? []).join(' ');
const URL_1 = 'https://www.instagram.com' + pathOf(1);
const one = (likes: FakeLikes) => new FakeCommentsTab({ posts: [{ n: 1, pages: [[cm(101)]], likes }] });

describe('get_likers', () => {
  it('lista cortada pelo Instagram: contagens, a parada e a dica; cache de 6 h, refresh e a paginação do mesmo job', async () => {
    const { td, mcp, skew } = await setup(one({ shown: 202, people: [...people(1, 99), OWNER] }));
    const out = await call(mcp, 'get_likers', { url: URL_1, wait_s: 30 });
    expect(out.isError).toBe(false);
    expect(out.text.length).toBeLessThanOrEqual(COMPACT.maxChars);
    expect(Object.keys(out.body)).toEqual(['shortcode', 'counts', 'hiddenByCreator', 'source', 'job', 'likers', 'untrusted', 'hints']);
    expect(out.body).toMatchObject({
      shortcode: code(1), source: 'read', job: { status: 'done', stop: 'cut' }, counts: { shown: 202, collected: 100, truncated: true, byCreator: 1 }, hiddenByCreator: false,
      untrusted: LIKERS_UNTRUSTED_NOTICE,
    });
    expect(out.body.likers[0]).toEqual({ username: handleOf(1), fullName: 'Pessoa Exemplo' });
    expect(hintsOf(out)).toContain('mostra 202 curtidas e o Instagram entregou 100 pessoas');
    expect(out.body.likers.map((p: any) => p.username)).toEqual(range(1, 99).map(handleOf));
    const page = await call(mcp, 'get_likers', { url: URL_1, job_id: out.body.job.id, offset: 60 });
    expect(page.body).toMatchObject({ source: 'cache', truncated: { likers: { shown: 39, of: 99 } } });
    expect(page.body.likers[0].username).toBe(handleOf(61));
    expect((await call(mcp, 'get_likers', { url: code(1) })).body).toMatchObject({ source: 'cache', job: { id: out.body.job.id } });
    expect(td.daemon.jobs.list().map((j) => [j.type, j.params])).toEqual([['likers', { shortcode: code(1), limit: 200 }]]);
    expect((await call(mcp, 'get_likers', { url: URL_1, refresh: true, wait_s: 30 })).body.source).toBe('read');
    skew.ms = LIKERS_CACHE_MAX_AGE_MS + 60_000;
    expect((await call(mcp, 'get_likers', { url: URL_1, wait_s: 30 })).body.source).toBe('read');
    expect(td.daemon.governor.limits().classes.like.day.used).toBe(0);
  });

  it('contagem oculta: diz que o criador a esconde, sem total', async () => {
    const { mcp } = await setup(one({ shown: 3, hidden: true, people: people(1, 5) }));
    const out = await call(mcp, 'get_likers', { url: URL_1, wait_s: 30 });
    expect(out.body).toMatchObject({ counts: { shown: null, collected: 5, truncated: null }, hiddenByCreator: true, job: { stop: 'hidden' } });
    expect(hintsOf(out)).toContain('esconde a contagem');
    expect((await call(mcp, 'get_likers', { url: URL_1 })).body.source).toBe('cache');
  });

  it('sem o controle: NO_LIKES com a dica (vale como cache: é do post, não da leitura)', async () => {
    const { mcp } = await setup(one({ shown: 40 }));
    const out = await call(mcp, 'get_likers', { url: URL_1, wait_s: 30 });
    expect(out.body).toMatchObject({ likers: [], counts: { shown: 40, collected: 0, truncated: true }, job: { stop: 'no_list', code: ErrorCode.NO_LIKES } });
    expect(hintsOf(out)).toContain('NO_LIKES: ');
    expect((await call(mcp, 'get_likers', { url: URL_1, wait_s: 30 })).body.source).toBe('cache');
  });

  it('LIKE_CHANGED: o job falhou, e a dica manda avisar o usuário', async () => {
    const tab = one({ shown: 2, people: people(1, 2) });
    tab.refuse['likes_open'] = { from: 1, code: ErrorCode.LIKE_CHANGED, message: 'x' };
    const { mcp } = await setup(tab);
    const out = await call(mcp, 'get_likers', { url: URL_1, wait_s: 30 });
    expect(out.body).toMatchObject({ source: 'partial', job: { status: 'failed', errorCode: ErrorCode.LIKE_CHANGED } });
    expect(hintsOf(out)).toContain('avise o usuário');
  });

  it('entradas inválidas = BAD_REQUEST, e um job de outra tool também', async () => {
    const { mcp } = await setup(one({ shown: 2, people: people(1, 2) }));
    for (const [args, what] of [[{ url: 'https://www.instagram.com/conta_exemplo/' }, 'url'], [{ limit: 0 }, 'limit'], [{ limit: 201 }, 'limit'], [{ offset: -1 }, 'offset']] as const) {
      expect((await call(mcp, 'get_likers', { url: URL_1, ...args })).text, what).toMatch(new RegExp('^BAD_REQUEST: .*' + what));
    }
    const other = await call(mcp, 'get_comments', { url: URL_1, wait_s: 30 });
    expect((await call(mcp, 'get_likers', { url: URL_1, job_id: other.body.job.id })).text).toMatch(/^BAD_REQUEST/);
  });
});

describe('engaged_audience com likes', () => {
  const tabOf = () => new FakeCommentsTab({
    profile: profileBody({ mediaCount: 2 }), grid: [gridBody([{ n: 2 }, { n: 1 }], false)],
    posts: [
      { n: 2, pages: [[cm(201, { by: 11 })]], likes: { shown: 150, people: people(12, 13) } },
      { n: 1, pages: [[cm(101, { by: 11 }), cm(102, { by: 12 })]], likes: { shown: 3, hidden: true, people: people(12, 12) } },
    ],
  });

  it('a nota de cada pessoa com o que a compõe, os pesos e as curtidas de cada post', async () => {
    const { td, mcp } = await setup(tabOf());
    const out = await call(mcp, 'engaged_audience', { handle: OWNER_HANDLE, posts: 2, likes: true, wait_s: 30 });
    expect(out.body).toMatchObject({
      likesRead: true, weights: { comment: 3, like: 1 }, counts: { people: 3, commenters: 2, likers: 2, comments: 3, posts: 2 }, job: { stop: 'end' }, untrusted: COMMENTS_UNTRUSTED_NOTICE,
    });
    expect(out.body.people.map((p: any) => [p.username, p.score, p.posts, p.postsLiked])).toEqual([[handleOf(11), 6, 2, 0], [handleOf(12), 5, 1, 2], [handleOf(13), 1, 0, 1]]);
    expect(out.body.readPosts.map((p: any) => p.likes)).toEqual([{ shown: 150, collected: 2, stop: 'cut' }, { shown: null, collected: 1, stop: 'hidden', hiddenByCreator: true }]);
    expect(hintsOf(out)).toContain('score = 3 x posts');
    expect(hintsOf(out)).toContain('Em 1 post(s) o Instagram entregou menos pessoas');
    expect(hintsOf(out)).toContain('Em 1 post(s) o criador esconde a contagem');
    expect(td.daemon.jobs.list()[0]!.params).toEqual({ handle: OWNER_HANDLE, posts: 2, perPost: 100, likes: true });
  });

  it('sem job_id, a página seguinte de um job que parou no orçamento sai dele: conta também quem curtiu', async () => {
    const tab = tabOf();
    const { td, mcp } = await setup(tab);
    tab.refuse['likes_open'] = { from: 2, code: ErrorCode.LOCAL_CAP, message: 'x' };
    const args = { handle: OWNER_HANDLE, posts: 2, likes: true };
    const first = await call(mcp, 'engaged_audience', { ...args, wait_s: 30 });
    expect(first.body.job.stop).toBe('budget');
    expect((await call(mcp, 'engaged_audience', { ...args, offset: 3 })).body).toMatchObject({ source: 'cache', job: { id: first.body.job.id } });
    expect(td.daemon.jobs.list()).toHaveLength(1);
  });

  it('sem likes (ou likes: false): o mesmo pedido de sempre, sem clique, e a resposta diz que as curtidas não foram lidas', async () => {
    const tab = tabOf();
    const { td, mcp } = await setup(tab);
    const out = await call(mcp, 'engaged_audience', { handle: OWNER_HANDLE, posts: 2, wait_s: 30 });
    expect(out.body).toMatchObject({ likesRead: false, counts: { people: 2 } });
    expect(out.body).not.toHaveProperty('weights');
    expect(out.body.people[0]).not.toHaveProperty('score');
    expect(tab.count('likes_open')).toBe(0);
    expect((await call(mcp, 'engaged_audience', { handle: OWNER_HANDLE, posts: 2, likes: false })).body).toMatchObject({ source: 'cache', job: { id: out.body.job.id } });
    // Com likes é outro pedido: o cache de um não responde pelo outro.
    expect((await call(mcp, 'engaged_audience', { handle: OWNER_HANDLE, posts: 2, likes: true, wait_s: 30 })).body.source).toBe('read');
    expect(td.daemon.jobs.list()).toHaveLength(2);
    expect((await call(mcp, 'engaged_audience', { handle: OWNER_HANDLE, likes: 'sim' })).isError).toBe(true);
  });
});

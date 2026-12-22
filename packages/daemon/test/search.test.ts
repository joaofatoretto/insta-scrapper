// Busca (sessão 2.4): o job 'search' com a aba simulada (fake-ig-tab.ts, FakeSearchTab: a caixa de busca e a página de
// resultados inventadas), a migração 6, o Store da busca e os métodos search_get e search_list. Textos, ids e números inventados.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, SEARCH_MAX_SCROLLS, SEARCH_QUERY_MAX_CHARS, normalizeSearchQuery, searchCacheable, searchPageUrl } from '@insta/shared';
import {
  AuditLog, Breaker, JobQueue, JobRegistry, MIGRATIONS, SCHEMA_VERSION, Store, defaultSearchScrolls, openDatabase, searchJob,
} from '../src/index';
import { JobInterrupt } from '../src/jobs';
import type { StepContext } from '../src/jobs/types';
import { SEARCH_SUGGEST_SETTLE_MS, VIA_KEYWORD_DIRECT, VIA_QUERY_TOO_LONG } from '../src/jobs/search';
import type { JobRecord, JobStatus } from '../src/index';
import { FakeClock, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';
import { FakeSearchTab, KW_FIRST, KW_NEXT, keywordBody, kwPostId, shortcodeOf, topSearchBody, topUserId } from './fake-ig-tab';
import type { KwItem } from './fake-ig-tab';

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const kw = (ns: number[], type: KwItem['type'] = 'reel'): KwItem[] => ns.map((n) => ({ n, type }));
const QUERY = 'palavra inventada';
const EXPLORE = 'https://www.instagram.com/explore/';
/** Os gestos na ordem (navigate, search_type e search_open com o how). */
const gestures = (tab: FakeSearchTab) =>
  tab.calls.filter((c) => ['navigate', 'search_type', 'search_open'].includes(c.method)).map((c) => (c.method === 'search_open' ? 'search_open:' + c.params.how : c.method));

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'insta-search-test-'));
  dirs.push(dir);
  return dir;
}

function setup(tab: FakeSearchTab) {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(searchJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'),
    log: (m) => logs.push(m), settleTimeoutMs: 50, dispatch: async (m, p) => tab.dispatch(m, p),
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
function startSearch(q: JobQueue, params: Record<string, unknown>): JobRecord {
  const r = q.start('search', params);
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;
async function finished(s: Setup, job: JobRecord): Promise<JobRecord> {
  await until(statusIs(s.q, job.id, 'done'), 'done');
  return s.q.get(job.id)!;
}
const navs = (tab: FakeSearchTab) => tab.calls.filter((c) => c.method === 'navigate').map((c) => c.params.url as string);
const resultRows = (s: Setup, id: string) => s.store.searchResults(id, { limit: 1_000 });
/** Esperas (timeoutMs) dos net_wait pela página seguinte de resultados. */
const nextWaits = (tab: FakeSearchTab) =>
  tab.calls.filter((c) => c.method === 'net_wait' && c.params.filter?.friendlyName === KW_NEXT).map((c) => c.params.timeoutMs);
/** Nada do texto da busca, de handle, id ou shortcode no resumo, no log ou na auditoria. */
function noSecrets(s: Setup, job: JobRecord, secrets: string[]): void {
  const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
  for (const secret of secrets) {
    expect(JSON.stringify(job.summary)).not.toContain(secret);
    expect(s.logs.join('\n')).not.toContain(secret);
    expect(audit).not.toContain(secret);
  }
}

describe('banco: migração 6 e Store da busca', () => {
  it('um banco v5 com dados sobe para a v6 sem perder nada (searches e search_results)', () => {
    const dir = tempDir();
    const v5 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 5) });
    expect(v5.version).toBe(5);
    v5.sql.exec(`INSERT INTO users (id, username, first_seen_at, updated_at) VALUES ('1000000090', 'conta_inventada_v5', 1, 1);`);
    v5.close();
    // Só até a v6 (a v7, das views, tem o próprio teste em post-views.test.ts).
    const v6 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 6) });
    expect(v6.version).toBe(6);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    const cols = (t: string) => (v6.sql.prepare('PRAGMA table_info(' + t + ')').all() as { name: string }[]).map((c) => c.name);
    expect(cols('searches')).toEqual([
      'id', 'type', 'query', 'kind', 'result_limit', 'started_at', 'finished_at', 'code', 'stop', 'seen', 'result_count', 'tag_found', 'read_by',
    ]);
    expect(cols('search_results')).toEqual(['search_id', 'position', 'item_type', 'user_id', 'post_id', 'hashtag', 'media_count', 'followers_approx']);
    const s = new Store(v6, new FakeClock());
    expect(s.getUser('1000000090')).toMatchObject({ username: 'conta_inventada_v5' });
    v6.close();
  });

  it('recordSearch: cria, atualiza (null não apaga tag_found), finished_at uma vez; resultados só com usuário/post gravado; listSearches filtra', async () => {
    const clock = new FakeClock();
    const db = openDatabase(tempDir());
    cleanups.push(() => db.close());
    const s = new Store(db, clock);
    s.upsertUser({ id: '1000000091', username: 'conta_exemplo_91' } as never);
    const id = '00000000-0000-4000-8000-000000000091';
    const base = { id, type: 'accounts' as const, query: 'texto inventado', kind: null, limit: 10, stop: null, code: null, readBy: null };
    s.recordSearch({ ...base, seen: 2, resultCount: 1, tagFound: true, finished: false, results: [
      { position: 1, itemType: 'user', userId: '1000000091', followersApprox: 2_600_000 },
      { position: 2, itemType: 'user', userId: '1000000099' },
      { position: 3, itemType: 'hashtag', hashtag: 'tag_inventada', mediaCount: 10 },
    ] });
    await clock.advance(1_000);
    s.recordSearch({ ...base, seen: 3, resultCount: 2, stop: 'end', tagFound: null, finished: true, results: [] });
    await clock.advance(1_000);
    s.recordSearch({ ...base, seen: 3, resultCount: 2, stop: 'end', tagFound: null, finished: true, results: [] });
    const row = s.getSearch(id)!;
    expect(row).toMatchObject({ type: 'accounts', query: 'texto inventado', kind: null, result_limit: 10, seen: 3, result_count: 2, stop: 'end', tag_found: 1 });
    expect(row.finished_at! - row.started_at).toBe(1_000);
    expect(s.searchResults(id).map((r) => [r.position, r.item_type, r.user_id, r.hashtag, r.followers_approx])).toEqual([
      [1, 'user', '1000000091', null, 2_600_000], [3, 'hashtag', null, 'tag_inventada', null],
    ]);
    expect(s.getUser('1000000091')!.follower_count).toBeNull();
    expect(s.listSearches({ type: 'accounts', query: 'texto inventado' }).map((r) => r.id)).toEqual([id]);
    expect(s.listSearches({ type: 'keyword' })).toEqual([]);
  });
});

describe('job search: accounts (caixa de busca)', () => {
  it('escolhe a resposta que começou por último, não a que chegou por último (o texto completo chega antes de um prefixo da folga)', async () => {
    const tab = new FakeSearchTab({
      top: [
        { body: topSearchBody([{ n: 1 }]), startOffset: 250 },
        { body: topSearchBody([{ n: 91 }]), startOffset: -30 },
      ],
    });
    const s = setup(tab);
    const job = startSearch(s.q, { type: 'accounts', query: QUERY, limit: 10 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ type: 'accounts', results: 1, users: 1, stop: 'end' });
    expect(resultRows(s, job.id).map((r) => r.user_id)).toEqual([topUserId(1)]);
  });

  it('abre /explore/, digita, fica com a resposta do texto completo (a do prefixo, antes da última tecla, fica de fora); usuários em ordem com os seguidores aproximados', async () => {
    const tab = new FakeSearchTab({
      top: [
        { body: topSearchBody([{ n: 90 }]), startOffset: -800 },
        { body: topSearchBody([{ n: 1, context: '12,3 mi seguidores' }, { n: 2, context: 'Seguido por conta_exemplo_9 e mais 1 pessoas', snippet: 'typeahead_mutual_followers' }, { n: 3, context: '381 mil seguidores' }]), startOffset: 250 },
      ],
    });
    const s = setup(tab);
    const job = startSearch(s.q, { type: 'accounts', query: '  ' + QUERY + ' ', limit: 10 });
    expect(job.params).toEqual({ type: 'accounts', query: QUERY, limit: 10 });
    const done = await finished(s, job);
    expect(done.summary).toMatchObject({ type: 'accounts', limit: 10, results: 3, seen: 3, users: 3, hashtags: 0, pages: 1, scrolls: 0, stop: 'end', items: { users: 3, posts: 0, edges: 0 } });
    expect(done.summary).not.toHaveProperty('code');
    expect(done.progress).toEqual({ done: 3, total: 10, unit: 'resultados' });
    expect(navs(tab)).toEqual(['https://www.instagram.com/explore/']);
    expect(tab.calls.find((c) => c.method === 'search_type')!.params).toEqual({ query: QUERY });
    expect(resultRows(s, job.id).map((r) => [r.position, r.item_type, r.user_id, r.followers_approx])).toEqual([
      [1, 'user', topUserId(1), 12_300_000], [2, 'user', topUserId(2), null], [3, 'user', topUserId(3), 381_000],
    ]);
    expect(s.store.getUser(topUserId(90))).toBeNull();
    // A aproximação nunca vai para users.follower_count.
    expect(s.store.getUser(topUserId(1))).toMatchObject({ username: 'conta_exemplo_1', follower_count: null });
    expect(s.store.getSearch(job.id)).toMatchObject({ type: 'accounts', query: QUERY, kind: null, result_limit: 10, seen: 3, result_count: 3, stop: 'end', code: null });
    expect(s.store.getSearch(job.id)!.finished_at).not.toBeNull();
    // O texto de seguidores em comum (nomeia terceiros) não fica em lugar nenhum.
    expect(JSON.stringify(s.db.sql.prepare('SELECT * FROM search_results').all())).not.toContain('Seguido por');
    noSecrets(s, done, [QUERY, 'palavra', 'conta_exemplo_1', topUserId(1)]);
  });

  it('limit corta a lista (stop limit); já em /explore/ não navega; com "#" vêm também as hashtags, em ordem de position', async () => {
    const tab = new FakeSearchTab({
      url: 'https://www.instagram.com/explore/',
      top: [{ body: topSearchBody([{ n: 1, position: 1 }], [{ name: 'palavra_exemplo', mediaCount: 8_200_000, position: 0 }, { name: 'palavra_exemplo_fit', position: 2 }]), startOffset: 200 }],
    });
    const s = setup(tab);
    const job = startSearch(s.q, { type: 'accounts', query: '#palavra', limit: 2 });
    const done = await finished(s, job);
    expect(navs(tab)).toEqual([]);
    expect(done.summary).toMatchObject({ results: 2, seen: 3, users: 1, hashtags: 1, stop: 'limit' });
    expect(resultRows(s, job.id).map((r) => [r.position, r.item_type, r.hashtag ?? r.user_id, r.media_count])).toEqual([
      [1, 'hashtag', 'palavra_exemplo', 8_200_000], [2, 'user', topUserId(1), null],
    ]);
  });

  it('a do prefixo começou na folga antes da última tecla e chegou primeiro: espera e fica com a que começou depois', async () => {
    const tab = new FakeSearchTab({
      url: 'https://www.instagram.com/explore/',
      top: [
        { body: topSearchBody([{ n: 80 }]), startOffset: -100 },
        { body: topSearchBody([{ n: 81 }]), startOffset: 250, late: true },
      ],
    });
    const s = setup(tab);
    const job = startSearch(s.q, { type: 'accounts', query: QUERY, limit: 5 });
    await finished(s, job);
    expect(resultRows(s, job.id).map((r) => r.user_id)).toEqual([topUserId(81)]);
  });

  it('NO_SEARCH_BOX: abre /explore/ e digita de novo; sem caixa também lá = SEARCH_UNAVAILABLE (stalled), sem cache', async () => {
    const tab = new FakeSearchTab({ url: 'https://www.instagram.com/explore/', box: 'never', top: [{ body: topSearchBody([{ n: 1 }]), startOffset: 250 }] });
    let typed = 0;
    const answer = tab.answer.bind(tab);
    tab.answer = (m, p) => {
      if (m === 'search_type' && ++typed === 2) tab.set({ box: 'always' });
      return answer(m, p);
    };
    const s = setup(tab);
    const a = await finished(s, startSearch(s.q, { type: 'accounts', query: QUERY, limit: 5 }));
    expect(tab.calls.map((c) => c.method).filter((m) => m === 'search_type' || m === 'navigate')).toEqual(['search_type', 'navigate', 'search_type']);
    expect(a.summary).toMatchObject({ results: 1, stop: 'end' });

    const never = new FakeSearchTab({ box: 'never' });
    const s2 = setup(never);
    const b = await finished(s2, startSearch(s2.q, { type: 'accounts', query: QUERY, limit: 5 }));
    expect(never.calls.map((c) => c.method).filter((m) => m === 'search_type' || m === 'navigate')).toEqual(['navigate', 'search_type']);
    expect(b.summary).toMatchObject({ results: 0, stop: 'stalled', code: ErrorCode.SEARCH_UNAVAILABLE });
    expect(s2.store.getSearch(b.id)).toMatchObject({ code: ErrorCode.SEARCH_UNAVAILABLE, stop: 'stalled', result_count: 0 });
    expect(searchCacheable({ code: b.summary!.code, stop: b.summary!.stop })).toBe(false);
  });

  it('nenhuma resposta para o texto completo (só a de um prefixo): SEARCH_UNAVAILABLE; aba escondida pausa TAB_HIDDEN; resposta vazia = EMPTY', async () => {
    const tab = new FakeSearchTab({ url: 'https://www.instagram.com/explore/', top: [{ body: topSearchBody([{ n: 1 }]), startOffset: -900 }] });
    const s = setup(tab);
    const a = await finished(s, startSearch(s.q, { type: 'accounts', query: QUERY, limit: 5 }));
    expect(a.summary).toMatchObject({ results: 0, code: ErrorCode.SEARCH_UNAVAILABLE });
    expect(s.store.getUser(topUserId(1))).toBeNull();

    const hidden = new FakeSearchTab({ url: 'https://www.instagram.com/explore/' });
    hidden.visible = false;
    const s2 = setup(hidden);
    const b = startSearch(s2.q, { type: 'accounts', query: QUERY, limit: 5 });
    await until(statusIs(s2.q, b.id, 'paused'), 'paused');
    expect(s2.q.get(b.id)).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });

    const empty = new FakeSearchTab({ url: 'https://www.instagram.com/explore/', top: [{ body: topSearchBody([]), startOffset: 250 }] });
    const s3 = setup(empty);
    const c = await finished(s3, startSearch(s3.q, { type: 'accounts', query: QUERY, limit: 5 }));
    expect(c.summary).toMatchObject({ results: 0, seen: 0, stop: 'end', code: ErrorCode.EMPTY });
    expect(searchCacheable({ code: c.summary!.code, stop: c.summary!.stop })).toBe(true);
  });
});

describe('job search: hashtag e keyword (página de resultados)', () => {
  it('keyword reels: direto pela URL, sem digitar (via url, KEYWORD_DIRECT); filtra por kind sem repetir mídia, rola (search_results, 2 passos) até o limit', async () => {
    const tab = new FakeSearchTab({
      pages: [
        keywordBody([...kw(range(1, 5)), { n: 6, type: 'image' }, { n: 7, type: 'carousel' }, { n: 8, type: 'video' }, { n: 9, noProductType: true, type: 'video' }], true),
        keywordBody([...kw([5, 10, 11]), { n: 12, type: 'image' }], true),
        keywordBody(kw(range(13, 30)), true),
      ],
    });
    const s = setup(tab);
    const job = startSearch(s.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 9 });
    const done = await finished(s, job);
    expect(navs(tab)).toEqual([searchPageUrl('keyword', QUERY)]);
    expect(navs(tab)[0]).toBe('https://www.instagram.com/explore/search/keyword/?q=palavra%20inventada');
    // A caixa não oferece gesto para uma palavra: nada de /explore/, digitação nem contagem de sugestões.
    expect(gestures(tab)).toEqual(['navigate']);
    expect(done.summary).toMatchObject({ via: 'url', viaCode: VIA_KEYWORD_DIRECT });
    expect(tab.calls.filter((c) => c.method === 'scroll').map((c) => c.params)).toEqual([
      { target: 'search_results', steps: 2 }, { target: 'search_results', steps: 2 },
    ]);
    expect(done.summary).toMatchObject({
      type: 'keyword', kind: 'reels', limit: 9, results: 9, reels: 9, carousels: 0, images: 0, seen: 13, pages: 3, scrolls: 2,
      maxScrolls: defaultSearchScrolls(9), stop: 'limit', items: { users: 0, posts: 9 },
    });
    expect(done.summary).not.toHaveProperty('tagFound');
    // Vídeo sem product_type conta como reel; vídeo 'feed' não.
    expect(resultRows(s, job.id).map((r) => r.post_id)).toEqual([1, 2, 3, 4, 5, 9, 10, 11, 13].map(kwPostId));
    expect(s.store.getSearch(job.id)).toMatchObject({ type: 'keyword', query: QUERY, kind: 'reels', seen: 13, result_count: 9, stop: 'limit' });
    expect(s.store.getPost(kwPostId(6))).toBeNull();
    noSecrets(s, done, [QUERY, 'palavra', shortcodeOf(1), kwPostId(1), 'conta_exemplo_5']);
  });

  it('hashtag posts pela caixa: digita #tag, clica no item da hashtag exata; cabeçalho diz que a tag existe; posts = imagens, carrosséis e vídeos que não são clips; fim da lista', async () => {
    const tab = new FakeSearchTab({
      suggest: 'exact',
      header: JSON.stringify({ data: { fetch__XDTTagInfo: { id: '70000000000000001' } } }),
      pages: [keywordBody([...kw([1, 2]), { n: 3, type: 'image' }, { n: 4, type: 'carousel' }], true), keywordBody([{ n: 5, type: 'video' }, ...kw([6])], false)],
    });
    const s = setup(tab);
    const job = startSearch(s.q, { type: 'hashtag', query: '#Palavra_Exemplo', kind: 'posts', limit: 40 });
    expect(job.params).toEqual({ type: 'hashtag', query: 'palavra_exemplo', kind: 'posts', limit: 40 });
    const done = await finished(s, job);
    // Só /explore/ por URL: a página de resultados abriu pelo clique (troca de rota da SPA).
    expect(navs(tab)).toEqual([EXPLORE]);
    expect(gestures(tab)).toEqual(['navigate', 'search_type', 'search_open:inspect', 'search_open:link']);
    expect(tab.calls.filter((c) => c.method === 'search_type' || c.method === 'search_open').map((c) => c.params.query)).toEqual(['#palavra_exemplo', '#palavra_exemplo', '#palavra_exemplo']);
    expect(tab.url).toBe('https://www.instagram.com/explore/search/keyword/?q=%23palavra_exemplo');
    expect(done.summary).toMatchObject({ type: 'hashtag', kind: 'posts', results: 3, images: 1, carousels: 1, reels: 1, seen: 6, stop: 'end', tagFound: true, scrolls: 1, via: 'typed' });
    expect(done.summary).not.toHaveProperty('viaCode');
    expect(resultRows(s, job.id).map((r) => r.post_id)).toEqual([3, 4, 5].map(kwPostId));
    expect(s.store.getSearch(job.id)).toMatchObject({ tag_found: 1, stop: 'end', code: null });
  });

  it('1ª página vazia: EMPTY; numa hashtag sem a tag (cabeçalho null) = HASHTAG_UNAVAILABLE; nada do kind até o fim = EMPTY', async () => {
    const a = new FakeSearchTab({ pages: [keywordBody([], false)] });
    const sa = setup(a);
    const ja = await finished(sa, startSearch(sa.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 }));
    expect(ja.summary).toMatchObject({ results: 0, pages: 1, stop: 'end', code: ErrorCode.EMPTY });

    const b = new FakeSearchTab({ pages: [keywordBody([], false)], header: JSON.stringify({ data: { fetch__XDTTagInfo: null } }) });
    const sb = setup(b);
    const jb = await finished(sb, startSearch(sb.q, { type: 'hashtag', query: 'tag_inexistente', kind: 'reels', limit: 10 }));
    expect(jb.summary).toMatchObject({ results: 0, stop: 'end', code: ErrorCode.HASHTAG_UNAVAILABLE, tagFound: false });
    expect(sb.store.getSearch(jb.id)).toMatchObject({ code: ErrorCode.HASHTAG_UNAVAILABLE, tag_found: 0 });

    const c = new FakeSearchTab({ pages: [keywordBody(kw([1, 2]), false)] });
    const sc = setup(c);
    const jc = await finished(sc, startSearch(sc.q, { type: 'keyword', query: QUERY, kind: 'posts', limit: 10 }));
    expect(jc.summary).toMatchObject({ results: 0, seen: 2, stop: 'end', code: ErrorCode.EMPTY });
  });

  it('sem a 1ª página: SEARCH_UNAVAILABLE (stalled); deslogada pausa com o código', async () => {
    const tab = new FakeSearchTab({ firstPage: false, pages: [keywordBody(kw([1]), false)] });
    const s = setup(tab);
    const job = await finished(s, startSearch(s.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 }));
    expect(job.summary).toMatchObject({ results: 0, stop: 'stalled', code: ErrorCode.SEARCH_UNAVAILABLE });
    expect(tab.count('scroll')).toBe(0);
  });

  it('orçamento: maxScrolls do job; recusa por orçamento do dia termina com budget, o código e retryAt; a do teto por hora espera', async () => {
    const pages = [0, 1, 2, 3].map((k) => keywordBody(kw(range(k * 24 + 1, k * 24 + 24)), true));
    const tab = new FakeSearchTab({ pages });
    const s = setup(tab);
    const a = await finished(s, startSearch(s.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 200, maxScrolls: 1 }));
    expect(a.summary).toMatchObject({ results: 48, scrolls: 1, maxScrolls: 1, stop: 'budget' });
    expect(a.summary).not.toHaveProperty('code');
    expect(searchCacheable({ code: a.summary!.code, stop: a.summary!.stop })).toBe(false);

    const far = new FakeSearchTab({ pages });
    const s2 = setup(far);
    far.scrollError = { code: ErrorCode.BUDGET_EXHAUSTED, message: 'teto do dia', retryAt: s2.clock.now() + 10 * 3_600_000 };
    const b = await finished(s2, startSearch(s2.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 50 }));
    expect(b.summary).toMatchObject({ results: 24, stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, retryAt: far.scrollError.retryAt });
    expect(s2.store.getSearch(b.id)).toMatchObject({ stop: 'budget', code: ErrorCode.BUDGET_EXHAUSTED, result_count: 24 });

    const hour = new FakeSearchTab({ pages });
    const s3 = setup(hour);
    hour.scrollError = { code: ErrorCode.BUDGET_EXHAUSTED, message: 'teto da hora', retryAt: s3.clock.now() + 600_000 };
    const c = startSearch(s3.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 50 });
    await until(statusIs(s3.q, c.id, 'waiting'), 'waiting');
    expect(defaultSearchScrolls(40)).toBe(8);
    expect(defaultSearchScrolls(200)).toBe(22);
    expect(defaultSearchScrolls(10_000)).toBe(SEARCH_MAX_SCROLLS);
  });

  it('três rolagens sem página nova: aba visível = stalled; aba em segundo plano pausa TAB_HIDDEN', async () => {
    const tab = new FakeSearchTab({ pages: [keywordBody(kw(range(1, 3)), true)] });
    const s = setup(tab);
    const a = await finished(s, startSearch(s.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 }));
    expect(a.summary).toMatchObject({ results: 3, scrolls: 3, stop: 'stalled' });
    expect(a.summary).not.toHaveProperty('code');
    // A espera do job posts (sessão 2.9): 3 s, e 10 s só na rolagem que, vazia, declara a lista parada.
    expect(nextWaits(tab)).toEqual([3_000, 3_000, 10_000]);

    const hidden = new FakeSearchTab({ pages: [keywordBody(kw(range(1, 3)), true)] });
    hidden.scrollHidden = true;
    const s2 = setup(hidden);
    const b = startSearch(s2.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 });
    await until(statusIs(s2.q, b.id, 'paused'), 'paused');
    expect(s2.q.get(b.id)).toMatchObject({ pauseReason: ErrorCode.TAB_HIDDEN });
    expect(s2.store.getSearch(b.id)).toMatchObject({ result_count: 3, finished_at: null });
  });

  it('página de resultados que chega depois da espera curta: lida no passo seguinte, sem outra rolagem', async () => {
    const tab = new FakeSearchTab({ pages: [keywordBody(kw(range(1, 3)), true), keywordBody(kw(range(4, 6)), true), keywordBody(kw(range(7, 9)), false)] });
    tab.lateScrolls = new Set([1]);
    const s = setup(tab);
    const done = await finished(s, startSearch(s.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 20 }));
    expect(done.summary).toMatchObject({ results: 9, stop: 'end', pages: 3, scrolls: 2 });
    expect(tab.count('scroll')).toBe(2);
    expect(nextWaits(tab)).toEqual([3_000, 3_000]);
  });

  it('WRONG_PAGE: reabre a página uma vez e segue sem repetir; a página recarregada também; WRONG_PAGE em laço = stalled', async () => {
    const pages = [keywordBody(kw(range(1, 3)), true), keywordBody(kw(range(4, 6)), false)];
    const tab = new FakeSearchTab({ pages });
    tab.beforeScroll = (n) => {
      if (n === 1) tab.url = 'https://www.instagram.com/p/' + shortcodeOf(1) + '/';
    };
    const s = setup(tab);
    const a = await finished(s, startSearch(s.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 }));
    // Palavra-chave: reabre direto pela URL.
    expect(navs(tab)).toEqual([searchPageUrl('keyword', QUERY), searchPageUrl('keyword', QUERY)]);
    expect(tab.count('search_type')).toBe(0);
    expect(a.summary).toMatchObject({ results: 6, stop: 'end' });
    expect(resultRows(s, a.id).map((r) => r.post_id)).toEqual(range(1, 6).map(kwPostId));

    const loop = new FakeSearchTab({ pages });
    loop.alwaysWrongPage = true;
    const s2 = setup(loop);
    const b = await finished(s2, startSearch(s2.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 }));
    expect(b.summary).toMatchObject({ results: 3, stop: 'stalled' });
    expect(navs(loop)).toHaveLength(2);
  });

  it('params: kind obrigatório em hashtag e keyword e proibido em accounts; limits por tipo; hashtag só letras, dígitos e _; texto sem controle', () => {
    const s = setup(new FakeSearchTab());
    const bad: Record<string, unknown>[] = [
      { type: 'accounts', query: QUERY, kind: 'reels', limit: 5 },
      { type: 'keyword', query: QUERY, limit: 5 },
      { type: 'accounts', query: QUERY, limit: 51 },
      { type: 'keyword', query: QUERY, kind: 'reels', limit: 201 },
      { type: 'hashtag', query: 'duas palavras', kind: 'reels', limit: 5 },
      { type: 'hashtag', query: '#', kind: 'reels', limit: 5 },
      { type: 'keyword', query: 'a'.repeat(61), kind: 'reels', limit: 5 },
      { type: 'keyword', query: '   ', kind: 'reels', limit: 5 },
      { type: 'keyword', query: 'linha' + String.fromCharCode(10) + 'outra', kind: 'reels', limit: 5 },
      { type: 'keyword', query: QUERY, kind: 'reels', limit: 5, maxScrolls: SEARCH_MAX_SCROLLS + 1 },
      { type: 'accounts', query: QUERY, limit: 5, maxScrolls: 2 },
      { type: 'stories', query: QUERY, limit: 5 },
      { type: 'keyword', query: QUERY, kind: 'reels', limit: 5, extra: 1 },
    ];
    for (const p of bad) expect(s.q.start('search', p), JSON.stringify(p)).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(normalizeSearchQuery('hashtag', '#Ação_2026')).toBe('ação_2026');
    expect(normalizeSearchQuery('keyword', ' Torta de Exemplo ')).toBe('Torta de Exemplo');
    expect(normalizeSearchQuery('accounts', '#tag')).toBe('#tag');
  });
});

describe('job search: hashtag e keyword pela caixa (sessão 2.7)', () => {
  const PAGES = () => [keywordBody(kw(range(1, 3)), true), keywordBody(kw(range(4, 6)), false)];
  const opens = (tab: FakeSearchTab) => tab.calls.filter((c) => c.method === 'search_open').map((c) => c.params);

  it('hashtag já em /explore/: digita, espera a resposta da caixa, conta e clica no item da hashtag; a 1ª página lida depois do clique; via typed; nada do texto no resumo, log ou auditoria', async () => {
    const tab = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES(), top: [{ body: topSearchBody([{ n: 1 }], [{ name: 'tag_inventada' }]), startOffset: 250 }] });
    const s = setup(tab);
    const done = await finished(s, startSearch(s.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
    expect(gestures(tab)).toEqual(['search_type', 'search_open:inspect', 'search_open:link']);
    expect(navs(tab)).toEqual([]);
    expect(opens(tab)).toEqual([{ query: '#tag_inventada', how: 'inspect' }, { query: '#tag_inventada', how: 'link' }]);
    // A resposta da caixa foi lida antes de contar as sugestões.
    const methods = tab.calls.map((c) => c.method);
    expect(methods.indexOf('net_responses', methods.indexOf('search_type'))).toBeLessThan(methods.indexOf('search_open'));
    expect(done.summary).toMatchObject({ type: 'hashtag', results: 6, pages: 2, stop: 'end', via: 'typed' });
    expect(done.summary).not.toHaveProperty('viaCode');
    expect(resultRows(s, done.id).map((r) => r.post_id)).toEqual(range(1, 6).map(kwPostId));
    // Gestos que contam page_view: só o search_type e o clique (a contagem é de graça).
    expect(tab.count('search_type') + opens(tab).filter((o) => o.how === 'link').length + tab.count('navigate')).toBe(2);
    noSecrets(s, done, ['tag_inventada', 'palavra', kwPostId(1)]);
  });

  it('a sugestão só aparece na 2ª contagem (a lista desenha depois): espera curta, conta de novo e clica', async () => {
    const tab = new FakeSearchTab({ url: EXPLORE, suggest: 'late', pages: PAGES() });
    const s = setup(tab);
    const done = await finished(s, startSearch(s.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
    expect(gestures(tab)).toEqual(['search_type', 'search_open:inspect', 'search_open:inspect', 'search_open:link']);
    expect(done.summary).toMatchObject({ via: 'typed', results: 6 });
  });

  it('hashtag sem a sugestão exata: pela URL com viaCode NO_RESULTS_LINK; keyword, mesmo com o link dos resultados na tela: direto pela URL', async () => {
    const a = new FakeSearchTab({ url: EXPLORE, pages: PAGES() });
    const sa = setup(a);
    const ja = await finished(sa, startSearch(sa.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
    expect(navs(a)).toEqual([searchPageUrl('hashtag', 'tag_inventada')]);
    expect(opens(a).map((o) => o.how)).toEqual(['inspect', 'inspect']);
    expect(ja.summary).toMatchObject({ via: 'url', viaCode: ErrorCode.NO_RESULTS_LINK, results: 6, stop: 'end' });

    const b = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES() });
    const sb = setup(b);
    const jb = await finished(sb, startSearch(sb.q, { type: 'keyword', query: QUERY, kind: 'reels', limit: 10 }));
    expect(navs(b)).toEqual([searchPageUrl('keyword', QUERY)]);
    expect(opens(b)).toEqual([]);
    expect(b.count('search_type')).toBe(0);
    expect(jb.summary).toMatchObject({ via: 'url', viaCode: VIA_KEYWORD_DIRECT, results: 6 });
  });

  it('sem caixa duas vezes (na página e em /explore/): pela URL com viaCode NO_SEARCH_BOX, sem contar sugestões', async () => {
    for (const url of ['https://www.instagram.com/', EXPLORE]) {
      const tab = new FakeSearchTab({ url, box: 'never', pages: PAGES() });
      const s = setup(tab);
      const done = await finished(s, startSearch(s.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
      expect(gestures(tab), url).toEqual(url === EXPLORE
        ? ['search_type', 'navigate', 'search_type', 'navigate']
        : ['navigate', 'search_type', 'navigate']);
      expect(navs(tab).at(-1)).toBe(searchPageUrl('hashtag', 'tag_inventada'));
      expect(done.summary).toMatchObject({ via: 'url', viaCode: ErrorCode.NO_SEARCH_BOX, results: 6 });
    }
  });

  it('o clique não abriu (SEARCH_NOT_OPENED) ou a sugestão sumiu (NO_RESULTS_LINK), ou extensão anterior à 2.7: pela URL com o código; nunca Enter', async () => {
    for (const [opts, code] of [
      [{ openError: ErrorCode.SEARCH_NOT_OPENED }, ErrorCode.SEARCH_NOT_OPENED],
      [{ openError: ErrorCode.NO_RESULTS_LINK }, ErrorCode.NO_RESULTS_LINK],
      [{ noOpen: true }, ErrorCode.UNKNOWN_METHOD],
      [{ openError: ErrorCode.TIMEOUT }, ErrorCode.TIMEOUT],
    ] as const) {
      const tab = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES(), ...opts });
      const s = setup(tab);
      const done = await finished(s, startSearch(s.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
      expect(navs(tab), code).toEqual([searchPageUrl('hashtag', 'tag_inventada')]);
      expect(opens(tab).map((o) => o.how), code).not.toContain('enter');
      expect(done.summary, code).toMatchObject({ via: 'url', viaCode: code, results: 6 });
    }
  });

  it('hashtag no teto de caracteres (com o # passa do teto de search_type): direto pela URL, sem digitar', async () => {
    const tag = 'tag_' + 'x'.repeat(SEARCH_QUERY_MAX_CHARS - 4);
    const tab = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES() });
    const s = setup(tab);
    const done = await finished(s, startSearch(s.q, { type: 'hashtag', query: tag, kind: 'reels', limit: 10 }));
    expect(gestures(tab)).toEqual(['navigate']);
    expect(navs(tab)).toEqual([searchPageUrl('hashtag', tag)]);
    expect(done.summary).toMatchObject({ via: 'url', viaCode: VIA_QUERY_TOO_LONG, results: 6 });
  });

  it('WRONG_PAGE no clique (a aba foi para outra página): para com stalled e WRONG_PAGE, sem volta pela URL', async () => {
    const tab = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES(), openError: ErrorCode.WRONG_PAGE });
    const s = setup(tab);
    const done = await finished(s, startSearch(s.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
    expect(navs(tab)).toEqual([]);
    expect(done.summary).toMatchObject({ results: 0, stop: 'stalled', code: ErrorCode.WRONG_PAGE });
    expect(searchCacheable({ code: done.summary!.code, stop: done.summary!.stop })).toBe(false);
  });

  it('reabertura (WRONG_PAGE da rolagem) passa pela caixa de novo; a que cai na URL marca via url (o pior caso vale)', async () => {
    const tab = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES() });
    tab.beforeScroll = (n) => {
      if (n === 1) tab.url = 'https://www.instagram.com/p/' + shortcodeOf(1) + '/';
    };
    const s = setup(tab);
    const a = await finished(s, startSearch(s.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
    expect(gestures(tab)).toEqual([
      'search_type', 'search_open:inspect', 'search_open:link', 'navigate', 'search_type', 'search_open:inspect', 'search_open:link',
    ]);
    expect(navs(tab)).toEqual([EXPLORE]);
    expect(a.summary).toMatchObject({ results: 6, stop: 'end', via: 'typed' });

    const worse = new FakeSearchTab({ url: EXPLORE, suggest: 'exact', pages: PAGES() });
    worse.beforeScroll = (n) => {
      if (n === 1) {
        worse.url = 'https://www.instagram.com/p/' + shortcodeOf(1) + '/';
        worse.set({ suggest: 'none' });
      }
    };
    const s2 = setup(worse);
    const b = await finished(s2, startSearch(s2.q, { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }));
    expect(b.summary).toMatchObject({ results: 6, via: 'url', viaCode: ErrorCode.NO_RESULTS_LINK });
  });

  it('um cursor salvo pela 2.4 (sem via) ainda retoma, e a reabertura pela caixa marca via typed', async () => {
    const tab = new FakeSearchTab({ url: 'https://www.instagram.com/p/' + shortcodeOf(1) + '/', suggest: 'exact', pages: PAGES() });
    const call = async (m: string, p?: unknown) => {
      const r = tab.dispatch(m, p);
      if (!r.ok) throw new JobInterrupt(r.error.code, r.error.retryAt ?? null);
      return r.result;
    };
    const ctx = { jobId: 'job-2-4', signal: new AbortController().signal, call, rpc: async () => tab.dispatch('ping', {}), read: {}, now: () => Date.now() } as unknown as StepContext;
    const cursor24 = {
      entered: true, pageId: tab.pageId, afterSeq: 0, hasNext: true, scrolls: 1, empty: 0, pages: 1, warnings: 0, results: [{ id: kwPostId(1), t: 'r' }],
      others: [], seen: 1, users: 0, hashtags: 0, tagFound: null, stop: null, code: null, wrongPage: 0, retryAt: null,
    };
    const out = await searchJob.step(ctx, { id: 'job-2-4', params: { type: 'hashtag', query: 'tag_inventada', kind: 'reels', limit: 10 }, cursor: cursor24 });
    expect(out.cursor).toMatchObject({ via: 'typed', viaCode: null, pages: 2 });
    expect((out.cursor as { results: unknown[] }).results).toHaveLength(3);
    expect(gestures(tab)).toEqual(['navigate', 'search_type', 'search_open:inspect', 'search_open:link']);
  });
});

describe('search_get e search_list', () => {
  let td: TestDaemon | undefined;
  afterEach(async () => {
    await td?.close();
    td = undefined;
  });

  it('a busca e os resultados em ordem, do banco (usuários, hashtags, mídias como posts_list); list mais novas primeiro, com filtros; erros', async () => {
    td = await startTestDaemon();
    const tab = new FakeSearchTab({
      url: 'https://www.instagram.com/explore/',
      top: [{ body: topSearchBody([{ n: 1, position: 1 }], [{ name: 'palavra_exemplo', mediaCount: 500, position: 0 }]), startOffset: 250 }],
      pages: [keywordBody([...kw([1]), { n: 2, type: 'image' }, ...kw([3])], false)],
    });
    await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
    const run = async (params: Record<string, unknown>) => {
      const r = td!.daemon.jobs.start('search', params);
      if (!r.ok) throw new Error(r.code);
      for (let i = 0; i < 1_000 && td!.daemon.jobs.get(r.job.id)!.status !== 'done'; i++) await realSleep(5);
      expect(td!.daemon.jobs.get(r.job.id)!.status).toBe('done');
      return r.job.id;
    };
    const acc = await run({ type: 'accounts', query: '#palavra', limit: 10 });
    const got = (await rpcCall(td.port, td.token, Method.search_get, { id: acc })).json;
    expect(got.ok).toBe(true);
    expect(got.result.search).toMatchObject({ id: acc, type: 'accounts', query: '#palavra', kind: null, limit: 10, resultCount: 2, seen: 2, stop: 'end', code: null, tagFound: null });
    expect(got.result.search.ageMs).toEqual(expect.any(Number));
    expect(got.result.job).toMatchObject({ id: acc, type: 'search', status: 'done' });
    expect(got.result.total).toBe(2);
    expect(got.result.results).toEqual([
      { position: 1, itemType: 'hashtag', hashtag: { name: 'palavra_exemplo', mediaCount: 500 } },
      {
        position: 2, itemType: 'user',
        user: { id: topUserId(1), username: 'conta_exemplo_1', fullName: 'Conta Exemplo 1', isVerified: true, isPrivate: null, followers: null, followersApprox: 2_600_000 },
      },
    ]);
    // Seguidores exatos (de uma leitura do perfil) aparecem junto da aproximação.
    td.daemon.store.upsertUser({ id: topUserId(1), followerCount: 1_412_345 } as never);
    const again = (await rpcCall(td.port, td.token, Method.search_get, { id: acc, offset: 1, limit: 1 })).json.result;
    expect(again.results).toEqual([expect.objectContaining({ position: 2, user: expect.objectContaining({ followers: 1_412_345, followersApprox: 2_600_000 }) })]);

    const media = await run({ type: 'keyword', query: QUERY, kind: 'reels', limit: 10 });
    const m = (await rpcCall(td.port, td.token, Method.search_get, { id: media })).json.result;
    expect(m.search).toMatchObject({ type: 'keyword', kind: 'reels', resultCount: 2, seen: 3 });
    expect(m.results.map((x: any) => [x.position, x.itemType, x.post.shortcode, x.post.type, x.post.ownerUsername, x.post.productType])).toEqual([
      [1, 'post', shortcodeOf(1), 'reel', 'conta_exemplo_5', 'clips'], [2, 'post', shortcodeOf(3), 'reel', 'conta_exemplo_5', 'clips'],
    ]);
    expect(m.results[0].post.views).toBeNull();

    const list = (await rpcCall(td.port, td.token, Method.search_list, {})).json.result.searches;
    expect(list.map((x: any) => x.id)).toEqual([media, acc]);
    const filtered = (await rpcCall(td.port, td.token, Method.search_list, { type: 'keyword', query: '  ' + QUERY, kind: 'reels' })).json.result.searches;
    expect(filtered.map((x: any) => x.id)).toEqual([media]);
    expect((await rpcCall(td.port, td.token, Method.search_list, { type: 'keyword', kind: 'posts' })).json.result.searches).toEqual([]);
    // Inexistente: NOT_FOUND; params inválidos: BAD_REQUEST.
    expect((await rpcCall(td.port, td.token, Method.search_get, { id: '00000000-0000-4000-8000-000000000001' })).json.error.code).toBe(ErrorCode.NOT_FOUND);
    for (const bad of [{}, { id: 'x' }, { id: acc, limit: 101 }, { id: acc, offset: -1 }, { id: acc, extra: 1 }]) {
      expect((await rpcCall(td.port, td.token, Method.search_get, bad)).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
    for (const bad of [{ limit: 51 }, { type: 'hashtag', query: 'duas palavras' }, { kind: 'all' }]) {
      expect((await rpcCall(td.port, td.token, Method.search_list, bad)).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
  });
});

// Chamada direta (sessão 2.6): o método direct_call do daemon (licença, auditoria, NO_TEMPLATE sem licença, disjuntor com
// respostas simuladas) e o uso no job 'post' (chamada direta para posts já no banco, volta para a tela por código, BLOCKED
// pausa). Extensão e aba simuladas; shortcodes, ids, corpos e textos inventados. Nada toca no Instagram.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DIRECT_CALL_MARGIN_MS, DIRECT_CALL_TIMEOUT_MS, ErrorCode, Method, classifyDirectResponse, rpcErr, rpcOk } from '@insta/shared';
import type { DirectAnswer, RpcResponse } from '@insta/shared';
import { parseMediaInfo } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import { AuditLog, Breaker, JobQueue, JobRegistry, Store, openDatabase, postJob, resolveGovernorConfig } from '../src/index';
import type { JobRecord, JobStatus } from '../src/index';
import { DIRECT_STATUS_TIMEOUT_MS } from '../src/methods';
import {
  FakeClock, FakeExtensionError, TEST_EPOCH, connectFakeExtension, fakeIgStatusResult, fakeTabStatus, rpcCall, startTestDaemon, testGovernorConfig,
} from '../src/testing';
import type { TestDaemon } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
const fixtureText = (name: string): string => readFileSync(new URL(name + '.json', FIXTURES), 'utf8');
const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };

/** O vídeo de media-info (EXEMPLO04, 3 comentários) e a primeira página de comentários dele (REST). */
const VIDEO_SC = 'EXEMPLO04';
const VIDEO_ID = '3000000000000000004_1000000001';
const videoPost = (): Post => parseMediaInfo(JSON.parse(fixtureText('media-info'))).value!;
/** O mesmo corpo com outro shortcode e outro id (um segundo post inventado no banco). */
const OTHER_SC = 'EXEMPLO14';
const OTHER_ID = '3000000000000000014_1000000001';
function otherBody(): string {
  return fixtureText('media-info').replaceAll('EXEMPLO04', OTHER_SC).replaceAll('3000000000000000004', '3000000000000000014');
}
const otherPost = (): Post => parseMediaInfo(JSON.parse(otherBody())).value!;
const OK_BODY = JSON.stringify({ data: { inventado: true }, status: 'ok' });

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start(opts: Parameters<typeof startTestDaemon>[0] = {}): Promise<TestDaemon> {
  const td = await startTestDaemon(opts);
  cleanups.push(() => td.close());
  return td;
}

const auditRows = (s: TestDaemon) =>
  s.daemon.db.sql.prepare('SELECT event, class, target, result, code, source FROM audit ORDER BY id').all() as Record<string, unknown>[];

/** Como o service worker responde a uma resposta crua da página (o mesmo classificador): ok, blocked ou failed. */
function swOutcome(kind: string, a: DirectAnswer): unknown {
  const v = classifyDirectResponse(a);
  if (v.outcome === 'ok') return { outcome: 'ok', kind, status: 200, body: a.body };
  if (v.outcome === 'blocked') return { outcome: 'blocked', kind, status: a.status, block: v.block };
  return { outcome: 'failed', kind, status: a.status, reason: v.reason };
}
const raw = (status: number, body: string, extra: Partial<DirectAnswer> = {}): DirectAnswer => ({
  status, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json', body, ...extra,
});

interface ExtOpts {
  /** direct_status: o que responde; 'unknown' = extensão anterior à 2.6; 'invalid' = fora do formato. */
  ready?: { post_shortcode: boolean; media_comments: boolean } | 'unknown' | 'invalid';
  /** direct_call: o resultado (ou lança FakeExtensionError). */
  call?: (params: any) => unknown;
}
async function connectDirect(s: TestDaemon, o: ExtOpts = {}) {
  const ready = o.ready ?? { post_shortcode: true, media_comments: true };
  const handlers: Record<string, (p: unknown) => unknown> = {
    ig_status: () => fakeTabStatus(),
    navigate: () => ({ method: 'click', ms: 300, totalMs: 900, pageId: 'abcdef0123456789abcdef0123456789' }),
    direct_call: (p) => (o.call ?? ((q: any) => ({ outcome: 'ok', kind: q.kind, status: 200, body: OK_BODY })))(p),
  };
  if (ready !== 'unknown') handlers.direct_status = () => (ready === 'invalid' ? { ready: { post_shortcode: 'sim' } } : { ready });
  return connectFakeExtension(s.port, { token: s.token, handlers });
}

describe('direct_call (método do daemon)', () => {
  it('ok: pergunta direct_status, pede uma licença direct_call (alvo = o kind), encaminha e devolve kind, status e corpo', async () => {
    const s = await start();
    const ext = await connectDirect(s);
    const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, result: { kind: 'post_shortcode', status: 200, body: OK_BODY } });
    expect(ext.requests.map((q) => [q.method, q.params])).toEqual([
      ['direct_status', {}],
      ['direct_call', { kind: 'post_shortcode', target: 'EXEMPLO04' }],
    ]);
    // Uma licença por chamada; page_view e direct_call somam (o que sobra de page_view já desconta a chamada).
    const l = s.daemon.governor.limits().classes;
    expect(l.direct_call.hour.used).toBe(1);
    expect(l.page_view.hour.used).toBe(0);
    expect(l.page_view.hour.remaining).toBe(l.page_view.hour.limit - 1);
    const r2 = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'media_comments', target: VIDEO_ID });
    expect(r2.json.ok).toBe(true);
    expect(s.daemon.governor.limits().classes.direct_call.hour.used).toBe(2);
    // Auditoria: o kind como alvo, nunca o shortcode nem o id.
    expect(auditRows(s)).toEqual([
      { event: 'action_granted', class: 'direct_call', target: 'post_shortcode', result: null, code: null, source: null },
      { event: 'action_completed', class: 'direct_call', target: 'post_shortcode', result: 'ok', code: null, source: null },
      { event: 'action_granted', class: 'direct_call', target: 'media_comments', result: null, code: null, source: null },
      { event: 'action_completed', class: 'direct_call', target: 'media_comments', result: 'ok', code: null, source: null },
    ]);
    const all = JSON.stringify(s.daemon.db.sql.prepare('SELECT * FROM audit').all()) + s.logs.join('\n');
    for (const secret of ['EXEMPLO04', VIDEO_ID, 'inventado']) expect(all).not.toContain(secret);
  });

  it('prazos: direct_status curto; direct_call DIRECT_CALL_TIMEOUT_MS + 2 x margem (a extensão muda = TIMEOUT, licença completada)', async () => {
    expect(DIRECT_STATUS_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    const s = await start({ requestTimeoutMs: 50 });
    let slow = false;
    await connectDirect(s, { call: async (q) => { if (slow) await realSleep(400); return { outcome: 'ok', kind: q.kind, status: 200, body: OK_BODY }; } });
    // O prazo padrão da ligação (50 ms) não vale para direct_call: a resposta de 400 ms chega.
    slow = true;
    const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
    expect(r.json.ok).toBe(true);
    expect(DIRECT_CALL_TIMEOUT_MS + 2 * DIRECT_CALL_MARGIN_MS).toBe(30_000);
  });

  it('NO_TEMPLATE sem gastar licença: sem modelo, extensão anterior à 2.6, status fora do formato ou modelo só do outro kind', async () => {
    for (const ready of [
      { post_shortcode: false, media_comments: false },
      'unknown' as const,
      'invalid' as const,
      { post_shortcode: false, media_comments: true },
    ]) {
      const s = await start();
      const ext = await connectDirect(s, { ready });
      const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
      expect(r.status, JSON.stringify(ready)).toBe(200);
      expect(r.json.error.code).toBe(ErrorCode.NO_TEMPLATE);
      expect(ext.requests.map((q) => q.method)).toEqual(['direct_status']);
      expect(s.daemon.governor.limits().classes.direct_call.day.used).toBe(0);
      expect(auditRows(s)).toEqual([]);
      await s.close();
    }
  });

  it('params inválidos (kind desconhecido, alvo fora do padrão do kind, extras): 400 sem chegar à extensão; sem extensão = EXTENSION_NOT_CONNECTED', async () => {
    const s = await start();
    expect((await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' })).json.error.code).toBe(ErrorCode.EXTENSION_NOT_CONNECTED);
    const ext = await connectDirect(s);
    for (const params of [
      {},
      { kind: 'media_info', target: '3000000000000000004' },
      { kind: 'post_shortcode', target: 'https://www.instagram.com/p/EXEMPLO04/' },
      { kind: 'media_comments', target: 'EXEMPLO04' },
      { kind: 'media_comments', target: VIDEO_ID, extra: 1 },
    ]) {
      const r = await rpcCall(s.port, s.token, Method.direct_call, params);
      expect(r.status, JSON.stringify(params)).toBe(400);
      expect(r.json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
    expect(ext.requests).toHaveLength(0);
    expect(s.daemon.governor.limits().classes.direct_call.day.used).toBe(0);
  });

  it('recusa do governador (soma com page_view esgotada, pausa humana longa demais) volta com retryAt e nunca chega ao direct_call da extensão', async () => {
    const s = await start({
      governorConfig: resolveGovernorConfig({ classes: { page_view: { perHour: 2, perDay: 100 } } }, testGovernorConfig()),
    });
    const ext = await connectDirect(s);
    for (let i = 0; i < 2; i++) expect((await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/' })).json.ok).toBe(true);
    const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
    expect(r.json.error.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    // A soma da hora (2 páginas) libera 1 h depois da primeira (o relógio do daemon de teste começa em TEST_EPOCH).
    expect(r.json.error.retryAt).toBeGreaterThanOrEqual(TEST_EPOCH + 3_600_000);
    expect(r.json.error.retryAt).toBeLessThan(TEST_EPOCH + 2 * 3_600_000);
    expect(ext.requests.filter((q) => q.method === 'direct_call')).toHaveLength(0);
    expect(auditRows(s).at(-1)).toMatchObject({ event: 'action_denied', class: 'direct_call', target: 'post_shortcode', code: ErrorCode.BUDGET_EXHAUSTED });

    const fixed = (ms: number) => ({ medianMs: ms, sigma: 0, minMs: ms, maxMs: ms });
    const p = await start({ governorConfig: resolveGovernorConfig({ classes: { direct_call: { pause: fixed(120_000) } } }, testGovernorConfig()) });
    const ext2 = await connectDirect(p);
    expect((await rpcCall(p.port, p.token, Method.navigate, { url: 'https://www.instagram.com/' })).json.ok).toBe(true);
    const r2 = await rpcCall(p.port, p.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
    expect(r2.json.error.code).toBe(ErrorCode.PACING);
    expect(typeof r2.json.error.retryAt).toBe('number');
    expect(ext2.requests.filter((q) => q.method === 'direct_call')).toHaveLength(0);
  });

  // Respostas cruas simuladas, classificadas como o service worker classifica; o daemon abre o disjuntor na hora.
  const SIGNALS: [string, DirectAnswer][] = [
    ['401', raw(401, '')],
    ['403', raw(403, JSON.stringify({ message: 'inventado' }))],
    ['429', raw(429, '')],
    ['checkpoint_required', raw(400, JSON.stringify({ message: 'checkpoint_required', checkpoint_url: '/challenge/inventado/', status: 'fail' }))],
    ['login_required', raw(200, JSON.stringify({ message: 'login_required', status: 'fail' }))],
    ['feedback_required', raw(400, JSON.stringify({ message: 'feedback_required', status: 'fail' }))],
    ['challenge (corpo)', raw(400, JSON.stringify({ message: 'challenge_required', challenge: { url: '/challenge/inventado/' }, status: 'fail' }))],
    ['challenge (redirecionamento)', raw(200, '<html>inventado</html>', { finalPath: '/challenge/inventado/', contentType: 'text/html' })],
    ['corpo HTML', raw(200, '<!DOCTYPE html><html><body>inventado</body></html>', { contentType: 'text/html; charset=utf-8' })],
    ['redirecionamento para o login', raw(200, '<html>inventado</html>', { finalPath: '/accounts/login/', contentType: 'text/html' })],
  ];
  for (const [name, answer] of SIGNALS) {
    it('sinal ' + name + ': disjuntor aberto na hora (network), BLOCKED, e nenhuma chamada nova chega à extensão', async () => {
      const verdict = classifyDirectResponse(answer);
      expect(verdict.outcome).toBe('blocked');
      const expected = verdict.outcome === 'blocked' ? verdict.block : null;
      const s = await start();
      const ext = await connectDirect(s, { call: (q) => swOutcome(q.kind, answer) });
      const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
      expect(r.status).toBe(200);
      expect(r.json.error.code).toBe(ErrorCode.BLOCKED);
      const b = s.daemon.breaker.snapshot();
      expect(b).toMatchObject({ open: true, code: expected, source: 'network' });
      expect(r.json.error.retryAt).toBe(b.closesAt);
      expect(auditRows(s).filter((a) => a.event !== 'action_granted')).toEqual([
        { event: 'breaker_opened', class: null, target: null, result: null, code: expected, source: 'network' },
        { event: 'action_completed', class: 'direct_call', target: 'post_shortcode', result: 'error', code: ErrorCode.BLOCKED, source: null },
      ]);
      const before = ext.requests.length;
      for (const kind of ['post_shortcode', 'media_comments']) {
        const again = await rpcCall(s.port, s.token, Method.direct_call, { kind, target: kind === 'post_shortcode' ? 'EXEMPLO05' : VIDEO_ID });
        expect(again.json.error.code).toBe(ErrorCode.BLOCKED);
      }
      // A navegação também para (o governador recusa tudo com o disjuntor aberto).
      expect((await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/' })).json.error.code).toBe(ErrorCode.BLOCKED);
      expect(ext.requests).toHaveLength(before);
      expect(s.daemon.governor.limits().classes.direct_call.day.used).toBe(1);
    });
  }

  for (const [name, body] of [
    ['checkpoint', JSON.stringify({ message: 'checkpoint_required', checkpoint_url: '/challenge/inventado/' })],
    ['HTML', '<html>inventado</html>'],
    ['vazio', ''],
  ] as const) {
    it('a extensão diz ok mas o corpo é suspeito (' + name + '): o daemon confere de novo e abre o disjuntor', async () => {
      const s = await start();
      await connectDirect(s, { call: (q) => ({ outcome: 'ok', kind: q.kind, status: 200, body }) });
      const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'media_comments', target: VIDEO_ID });
      expect(r.json.error.code).toBe(ErrorCode.BLOCKED);
      expect(s.daemon.breaker.snapshot()).toMatchObject({ open: true, source: 'network' });
    });
  }

  it('404, 500, JSON de erro e corpo grande demais: DIRECT_CALL_FAILED sem abrir o disjuntor; licença completada com o código', async () => {
    const s = await start();
    let answer: unknown = null;
    const ext = await connectDirect(s, { call: () => answer });
    const cases: unknown[] = [
      swOutcome('post_shortcode', raw(404, JSON.stringify({ message: 'inventado', status: 'fail' }))),
      swOutcome('post_shortcode', raw(500, JSON.stringify({ message: 'inventado', status: 'fail' }))),
      swOutcome('post_shortcode', raw(200, JSON.stringify({ status: 'fail', message: 'inventado' }))),
      { outcome: 'failed', kind: 'post_shortcode', status: 200, reason: 'too_large' },
    ];
    for (const c of cases) {
      answer = c;
      const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
      expect(r.status).toBe(200);
      expect(r.json.error.code).toBe(ErrorCode.DIRECT_CALL_FAILED);
      expect(r.json.error.message).not.toContain('inventado');
    }
    expect(s.daemon.breaker.snapshot().open).toBe(false);
    const completed = auditRows(s).filter((a) => a.event === 'action_completed');
    expect(completed.map((a) => a.code)).toEqual(Array(4).fill(ErrorCode.DIRECT_CALL_FAILED));
    expect(ext.requests.filter((q) => q.method === 'direct_call')).toHaveLength(4);
  });

  it('failed com status 0 (o pedido saiu e não voltou): TIMEOUT, sem abrir o disjuntor e sem nova chamada', async () => {
    const s = await start();
    const ext = await connectDirect(s, { call: () => ({ outcome: 'failed', kind: 'post_shortcode', status: 0, reason: 'status' }) });
    const r = await rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
    expect(r.json.error.code).toBe(ErrorCode.TIMEOUT);
    expect(s.daemon.breaker.snapshot().open).toBe(false);
    expect(ext.requests.filter((q) => q.method === 'direct_call')).toHaveLength(1);
  });

  it('erros da extensão (BUSY, TIMEOUT, NO_TEMPLATE depois da licença) chegam ao chamador; fora do formato ou kind trocado = INVALID_RESPONSE', async () => {
    const s = await start();
    let answer: (q: any) => unknown = () => { throw new FakeExtensionError(ErrorCode.BUSY, 'outra chamada em andamento'); };
    await connectDirect(s, { call: (q) => answer(q) });
    const call = () => rpcCall(s.port, s.token, Method.direct_call, { kind: 'post_shortcode', target: 'EXEMPLO04' });
    expect((await call()).json.error.code).toBe(ErrorCode.BUSY);
    answer = () => { throw new FakeExtensionError(ErrorCode.TIMEOUT, 'prazo'); };
    expect((await call()).status).toBe(504);
    answer = () => { throw new FakeExtensionError(ErrorCode.NO_TEMPLATE, 'modelo venceu'); };
    expect((await call()).json.error.code).toBe(ErrorCode.NO_TEMPLATE);
    answer = () => ({ outcome: 'ok', kind: 'media_comments', status: 200, body: OK_BODY });
    expect((await call()).status).toBe(502);
    answer = () => ({ outcome: 'ok', kind: 'post_shortcode', status: 201, body: OK_BODY });
    expect((await call()).status).toBe(502);
    answer = () => ({ outcome: 'blocked', kind: 'post_shortcode', status: 401, block: 'INVENTADO' });
    expect((await call()).status).toBe(502);
    expect(s.daemon.breaker.snapshot().open).toBe(false);
    expect(auditRows(s).filter((a) => a.event === 'action_completed').map((a) => a.code)).toEqual([
      'BUSY', 'TIMEOUT', 'NO_TEMPLATE', 'INVALID_RESPONSE', 'INVALID_RESPONSE', 'INVALID_RESPONSE',
    ]);
  });

  it('direct_status pelo /rpc: encaminha e valida (sem licença)', async () => {
    const s = await start();
    await connectDirect(s, { ready: { post_shortcode: true, media_comments: false } });
    const r = await rpcCall(s.port, s.token, Method.direct_status);
    expect(r.json).toEqual({ ok: true, result: { ready: { post_shortcode: true, media_comments: false } } });
    expect((await rpcCall(s.port, s.token, Method.direct_status, { x: 1 })).status).toBe(400);
    expect(s.daemon.governor.limits().classes.direct_call.day.used).toBe(0);
  });
});

// Job 'post' --------------------------------------------------------------------------------------------------------------

type Entry = Record<string, unknown> & { seq: number };
const network = (seq: number, url: string, body: string, friendlyName?: string): Entry => ({
  seq, kind: 'xhr', method: friendlyName ? 'POST' : 'GET', url, status: 200, ...(friendlyName ? { friendlyName } : {}),
  startedAt: Date.now(), endedAt: Date.now(), body,
});
const GQL = 'https://www.instagram.com/graphql/query';
const LOAD_Q = 'PolarisPostActionLoadPostQueryShortcodeQuery';
/** O que a tela traz ao abrir /p/<sc>/ (o post pela SPA e os comentários pelo REST). */
const SCREEN: Record<string, Entry[]> = {
  [VIDEO_SC]: [network(1, GQL, fixtureText('media-info'), LOAD_Q), network(2, 'https://www.instagram.com/api/v1/media/3000000000000000004/comments/?can_support_threading=true', fixtureText('comments'))],
  [OTHER_SC]: [network(1, GQL, otherBody(), LOAD_Q)],
};

type DirectReply = RpcResponse | ((params: any) => RpcResponse);
const okDirect = (kind: string, body: string): RpcResponse => rpcOk({ kind, status: 200, body });
/** Corpo certo para cada chamada direta (o post pelo shortcode; os comentários do vídeo). */
const goodDirect = (p: any): RpcResponse => {
  if (p.kind === 'post_shortcode') return okDirect('post_shortcode', p.target === VIDEO_SC ? fixtureText('media-info') : otherBody());
  return okDirect('media_comments', fixtureText('comments'));
};

/** Aba simulada da fila (dispatch falso): navigate abre a página do shortcode; direct_call responde por direct. */
function fakeTab(direct: DirectReply = goodDirect) {
  const calls: { method: string; params: any }[] = [];
  let current: { pageId: string; entries: Entry[] } = { pageId: '0'.repeat(32), entries: [] };
  let n = 0;
  const dispatch = (method: string, params: any): RpcResponse => {
    calls.push({ method, params });
    if (method === 'direct_call') return typeof direct === 'function' ? direct(params) : direct;
    if (method === 'net_responses') {
      const after = params.pageId !== undefined && params.pageId !== current.pageId ? 0 : (params.afterSeq ?? 0);
      const nextSeq = current.entries.reduce((m, e) => Math.max(m, e.seq), 0);
      return rpcOk({ pageId: current.pageId, entries: current.entries.filter((e) => e.seq > after), nextSeq, truncated: false, missed: 0, stats: STATS });
    }
    if (method === 'navigate') {
      const sc = new URL(params.url).pathname.split('/').filter((s) => s !== '')[1] ?? '';
      current = { pageId: (++n).toString(16).padStart(32, 'a'), entries: SCREEN[sc] ?? [] };
      return rpcOk({ method: 'location', ms: 900, totalMs: 1_500, pageId: current.pageId });
    }
    if (method === 'net_wait') return rpcErr(ErrorCode.TIMEOUT, 'nada novo');
    return rpcErr(ErrorCode.UNKNOWN_METHOD, 'x');
  };
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { dispatch, calls, of };
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-direct-test-'));
  dirs.push(d);
  return d;
}

function setup(dispatch: (m: string, p: any) => RpcResponse, known: Post[] = [videoPost(), otherPost()]) {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  for (const p of known) store.upsertPost(p);
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const q = new JobQueue({
    store, registry: new JobRegistry().register(postJob), breaker, clock, audit, resultsDir: join(dir, 'jobs'), log: (m) => logs.push(m),
    settleTimeoutMs: 50,
    dispatch: async (m, p) => (m === 'ig_status' ? rpcOk(fakeIgStatusResult()) : dispatch(m, p)),
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
  });
  q.startRunner();
  return { q, store, db, clock, logs };
}

async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
const statusIs = (q: JobQueue, id: string, s: JobStatus) => () => q.get(id)?.status === s;
function startPost(q: JobQueue, shortcodes: string[]): JobRecord {
  const r = q.start('post', { shortcodes });
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
const navigated = (tab: ReturnType<typeof fakeTab>) => tab.of('navigate').map((c) => new URL(c.params.url).pathname);

describe('job post: chamada direta para posts já no banco', () => {
  it('post no banco: lido pela chamada direta (post e comentários), sem navegar; resumo com as contagens', async () => {
    const tab = fakeTab();
    const s = setup(tab.dispatch, [videoPost()]);
    const job = startPost(s.q, [VIDEO_SC]);
    await until(statusIs(s.q, job.id, 'done'), 'done');
    const done = s.q.get(job.id)!;
    expect(tab.of('direct_call').map((c) => c.params)).toEqual([
      { kind: 'post_shortcode', target: VIDEO_SC },
      { kind: 'media_comments', target: VIDEO_ID },
    ]);
    expect(tab.of('navigate')).toEqual([]);
    expect(done.summary).toMatchObject({
      read: 1, reels: 1, embedded: 0, network: 0, direct: 1, directComments: 1, directFallbacks: 0, directOff: null,
    });
    expect(s.store.commentsOf(VIDEO_ID, 10).length).toBeGreaterThan(0);
    expect(done.summary).toMatchObject({ comments: s.store.commentsOf(VIDEO_ID, 100).length });
    expect(s.store.postLookups([VIDEO_SC])[0]).toMatchObject({ post_id: VIDEO_ID, code: null, comments_read: 1, job_id: job.id });
    const audit = JSON.stringify(s.db.sql.prepare('SELECT * FROM audit').all());
    for (const secret of ['EXEMPLO', 'conta_exemplo', 'inventad']) {
      expect(s.logs.join('\n')).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(JSON.stringify(done.summary)).not.toContain(secret);
    }
  });

  it('post fora do banco: pela tela, sem chamada direta (como antes)', async () => {
    const tab = fakeTab();
    const s = setup(tab.dispatch, []);
    const job = startPost(s.q, [VIDEO_SC]);
    await until(statusIs(s.q, job.id, 'done'), 'done');
    expect(tab.of('direct_call')).toEqual([]);
    expect(navigated(tab)).toEqual(['/p/EXEMPLO04/']);
    expect(s.q.get(job.id)!.summary).toMatchObject({ read: 1, network: 1, direct: 0, directFallbacks: 0, directOff: null });
  });

  it('post sem comentários: só a chamada do post (nenhuma de comentários)', async () => {
    const noComments = fixtureText('media-info').replace('"comment_count": 3', '"comment_count": 0');
    const tab = fakeTab((p) => okDirect(p.kind, noComments));
    const s = setup(tab.dispatch, [videoPost()]);
    const job = startPost(s.q, [VIDEO_SC]);
    await until(statusIs(s.q, job.id, 'done'), 'done');
    expect(tab.of('direct_call').map((c) => c.params.kind)).toEqual(['post_shortcode']);
    expect(s.q.get(job.id)!.summary).toMatchObject({ direct: 1, directComments: 0 });
    expect(s.store.postLookups([VIDEO_SC])[0]).toMatchObject({ comments_read: 0 });
  });

  for (const code of [ErrorCode.NO_TEMPLATE, ErrorCode.BUDGET_EXHAUSTED, ErrorCode.LOCAL_CAP]) {
    it(code + ': esse post vai pela tela e o próximo tenta a chamada direta de novo', async () => {
      const tab = fakeTab(rpcErr(code, 'x', code === ErrorCode.BUDGET_EXHAUSTED ? { retryAt: Date.now() + 3_600_000 } : {}));
      const s = setup(tab.dispatch);
      const job = startPost(s.q, [VIDEO_SC, OTHER_SC]);
      await until(statusIs(s.q, job.id, 'done'), 'done');
      expect(tab.of('direct_call').map((c) => c.params.target)).toEqual([VIDEO_SC, OTHER_SC]);
      expect(navigated(tab)).toEqual(['/p/EXEMPLO04/', '/p/EXEMPLO14/']);
      expect(s.q.get(job.id)!.summary).toMatchObject({ read: 2, direct: 0, directFallbacks: 2, directOff: null });
    });
  }

  // Resultado desconhecido (o pedido pode ter saído sem resposta legível): o post não vai à tela neste passo (POST_UNAVAILABLE),
  // a chamada direta desliga e o próximo post vai pela tela (revisão da sessão 2.6).
  const UNKNOWN: [string, DirectReply][] = [
    [ErrorCode.TIMEOUT, rpcErr(ErrorCode.TIMEOUT, 'x')],
    [ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, rpcErr(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'x')],
    [ErrorCode.INVALID_RESPONSE, rpcErr(ErrorCode.INVALID_RESPONSE, 'x')],
    [ErrorCode.INVALID_RESPONSE, rpcOk({ kind: 'post_shortcode', status: 200 })],
    [ErrorCode.INVALID_RESPONSE, (p: any) => okDirect(p.kind === 'post_shortcode' ? 'media_comments' : 'post_shortcode', fixtureText('media-info'))],
  ];
  for (const [code, reply] of UNKNOWN) {
    it('resultado desconhecido ' + code + ' (' + (typeof reply === 'function' ? 'corpo' : 'erro') + '): nem tela para esse post, e a chamada direta desliga', async () => {
      const tab = fakeTab(reply);
      const s = setup(tab.dispatch);
      const job = startPost(s.q, [VIDEO_SC, OTHER_SC]);
      await until(statusIs(s.q, job.id, 'done'), 'done');
      expect(tab.of('direct_call').map((c) => c.params.target)).toEqual([VIDEO_SC]);
      expect(navigated(tab)).toEqual(['/p/EXEMPLO14/']);
      expect(s.q.get(job.id)!.summary).toMatchObject({ read: 1, unavailable: 1, direct: 0, directFallbacks: 0, directOff: code });
      expect(s.store.postLookups([VIDEO_SC])[0]).toMatchObject({ code: ErrorCode.POST_UNAVAILABLE });
    });
  }

  const OFF: [string, DirectReply][] = [
    [ErrorCode.DIRECT_CALL_FAILED, rpcErr(ErrorCode.DIRECT_CALL_FAILED, 'x')],
    [ErrorCode.BUSY, rpcErr(ErrorCode.BUSY, 'x')],
    // Corpo sem o post pedido (outro post, ou nenhum).
    [ErrorCode.POST_UNAVAILABLE, (p: any) => okDirect(p.kind, p.target === VIDEO_SC ? otherBody() : fixtureText('media-info'))],
    [ErrorCode.POST_UNAVAILABLE, (p: any) => okDirect(p.kind, JSON.stringify({ data: { inventado: null } }))],
  ];
  for (const [code, reply] of OFF) {
    it('falha ' + code + ' (' + (typeof reply === 'function' ? 'corpo' : 'erro') + '): pela tela, e a chamada direta desliga até o fim do job', async () => {
      const tab = fakeTab(reply);
      const s = setup(tab.dispatch);
      const job = startPost(s.q, [VIDEO_SC, OTHER_SC]);
      await until(statusIs(s.q, job.id, 'done'), 'done');
      expect(tab.of('direct_call').map((c) => c.params.target)).toEqual([VIDEO_SC]);
      expect(navigated(tab)).toEqual(['/p/EXEMPLO04/', '/p/EXEMPLO14/']);
      expect(s.q.get(job.id)!.summary).toMatchObject({ read: 2, direct: 0, directFallbacks: 1, directOff: code });
    });
  }

  it('BLOCKED (o daemon já abriu o disjuntor): o job pausa pelo disjuntor, sem navegar', async () => {
    const tab = fakeTab(rpcErr(ErrorCode.BLOCKED, 'x', { retryAt: Date.now() + 86_400_000 }));
    const s = setup(tab.dispatch);
    const job = startPost(s.q, [VIDEO_SC, OTHER_SC]);
    await until(statusIs(s.q, job.id, 'paused'), 'paused');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: 'breaker', errorCode: ErrorCode.BLOCKED });
    expect(tab.of('direct_call')).toHaveLength(1);
    expect(tab.of('navigate')).toEqual([]);
    expect(s.store.postLookups([VIDEO_SC])).toEqual([]);
  });

  it('BLOCKED nos comentários também pausa o job (o passo é descartado)', async () => {
    const tab = fakeTab((p) => (p.kind === 'post_shortcode' ? goodDirect(p) : rpcErr(ErrorCode.BLOCKED, 'x')));
    const s = setup(tab.dispatch, [videoPost()]);
    const job = startPost(s.q, [VIDEO_SC]);
    await until(statusIs(s.q, job.id, 'paused'), 'paused');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: 'breaker' });
    expect(tab.of('navigate')).toEqual([]);
  });

  for (const code of [ErrorCode.PACING, ErrorCode.RESTING, ErrorCode.OUTSIDE_ACTIVE_HOURS]) {
    it(code + ': o job espera até o retryAt e o mesmo passo tenta a chamada direta de novo', async () => {
      let n = 0;
      const retryAt = TEST_EPOCH + 60_000;
      const tab = fakeTab((p) => (n++ === 0 ? rpcErr(code, 'x', { retryAt }) : goodDirect(p)));
      const s = setup(tab.dispatch, [videoPost()]);
      const job = startPost(s.q, [VIDEO_SC]);
      await until(statusIs(s.q, job.id, 'waiting'), 'waiting');
      expect(s.q.get(job.id)).toMatchObject({ errorCode: code, retryAt });
      expect(tab.of('navigate')).toEqual([]);
      await s.clock.advance(60_000);
      await until(statusIs(s.q, job.id, 'done'), 'done');
      expect(tab.of('direct_call').map((c) => c.params.kind)).toEqual(['post_shortcode', 'post_shortcode', 'media_comments']);
      expect(s.q.get(job.id)!.summary).toMatchObject({ direct: 1, directFallbacks: 0, directOff: null });
    });
  }

  it('comentários: sem modelo = commentsRead false (sem tela); falha = commentsRead false e a chamada direta desliga', async () => {
    let comments: RpcResponse = rpcErr(ErrorCode.NO_TEMPLATE, 'x');
    const tab = fakeTab((p) => (p.kind === 'post_shortcode' ? goodDirect(p) : comments));
    const s = setup(tab.dispatch);
    const a = startPost(s.q, [VIDEO_SC, OTHER_SC]);
    await until(statusIs(s.q, a.id, 'done'), 'done');
    expect(tab.of('navigate')).toEqual([]);
    expect(s.q.get(a.id)!.summary).toMatchObject({ read: 2, direct: 2, directComments: 0, directFallbacks: 0, directOff: null });
    expect(s.store.postLookups([VIDEO_SC, OTHER_SC]).map((l) => l.comments_read)).toEqual([0, 0]);

    comments = rpcErr(ErrorCode.DIRECT_CALL_FAILED, 'x');
    tab.calls.length = 0;
    const b = startPost(s.q, [VIDEO_SC, OTHER_SC]);
    await until(statusIs(s.q, b.id, 'done'), 'done');
    // O 1º post foi lido pela chamada direta (sem comentários); o 2º já vai pela tela.
    expect(tab.of('direct_call').map((c) => c.params.kind)).toEqual(['post_shortcode', 'media_comments']);
    expect(navigated(tab)).toEqual(['/p/EXEMPLO14/']);
    expect(s.q.get(b.id)!.summary).toMatchObject({ read: 2, direct: 1, directComments: 0, directFallbacks: 0, directOff: ErrorCode.DIRECT_CALL_FAILED });
  });

  it('sem extensão ou deslogada na chamada direta: o job pausa com o código (não navega)', async () => {
    const tab = fakeTab(rpcErr(ErrorCode.NOT_LOGGED_IN, 'x'));
    const s = setup(tab.dispatch);
    const job = startPost(s.q, [VIDEO_SC]);
    await until(statusIs(s.q, job.id, 'paused'), 'paused');
    expect(s.q.get(job.id)).toMatchObject({ pauseReason: ErrorCode.NOT_LOGGED_IN });
    expect(tab.of('navigate')).toEqual([]);
  });

  it('cursor gravado antes da 2.6 (sem os campos da chamada direta) continua valendo', async () => {
    const tab = fakeTab();
    const ctx = {
      jobId: '00000000-0000-4000-8000-000000000001',
      signal: new AbortController().signal,
      rpc: async (m: string, p?: unknown) => tab.dispatch(m, p),
      call: async (m: string, p?: unknown) => {
        const r = tab.dispatch(m, p);
        if (!r.ok) throw new Error(r.error.code);
        return r.result;
      },
      read: { postsByShortcodes: () => [] } as any,
      now: () => Date.now(),
    };
    const old = { i: 0, read: 0, notFound: 0, unavailable: 0, reels: 0, carousels: 0, images: 0, comments: 0, embedded: 0, network: 0, warnings: 0 };
    const r = await postJob.step(ctx, { id: ctx.jobId, params: { shortcodes: [VIDEO_SC] }, cursor: old });
    expect(r.done).toMatchObject({ read: 1, direct: 0, directComments: 0, directFallbacks: 0, directOff: null });
  });
});

describe('job post com o daemon de teste (método direct_call de verdade)', () => {
  async function rig(call: (q: any) => unknown) {
    const s = await start();
    s.daemon.store.upsertPost(videoPost());
    const ext = await connectFakeExtension(s.port, {
      token: s.token,
      handlers: {
        ig_status: () => fakeTabStatus(),
        direct_status: () => ({ ready: { post_shortcode: true, media_comments: true } }),
        direct_call: (p) => call(p),
      },
    });
    return { s, ext };
  }

  it('lido pela chamada direta: duas licenças direct_call do job (alvo = kind), nenhuma page_view', async () => {
    const { s, ext } = await rig((q) => ({ outcome: 'ok', kind: q.kind, status: 200, body: q.kind === 'post_shortcode' ? fixtureText('media-info') : fixtureText('comments') }));
    const r = s.daemon.jobs.start('post', { shortcodes: [VIDEO_SC] });
    if (!r.ok) throw new Error(r.code);
    await until(() => s.daemon.jobs.get(r.job.id)?.status === 'done', 'done');
    expect(s.daemon.jobs.get(r.job.id)!.summary).toMatchObject({ direct: 1, directComments: 1, directOff: null });
    expect(ext.requests.map((q) => q.method).filter((m) => m !== 'ig_status')).toEqual(['direct_status', 'direct_call', 'direct_status', 'direct_call']);
    const l = s.daemon.governor.limits().classes;
    expect([l.direct_call.day.used, l.page_view.day.used]).toEqual([2, 0]);
    const audit = s.daemon.store.auditOfJob(r.job.id).filter((a) => a.class !== undefined);
    expect(audit.map((a) => [a.event, a.class, a.target])).toEqual([
      ['action_granted', 'direct_call', 'post_shortcode'], ['action_completed', 'direct_call', 'post_shortcode'],
      ['action_granted', 'direct_call', 'media_comments'], ['action_completed', 'direct_call', 'media_comments'],
    ]);
  });

  it('401 na chamada direta: disjuntor aberto, job pausado pelo disjuntor, nada navegado', async () => {
    const { s, ext } = await rig((q) => swOutcome(q.kind, raw(401, '')));
    const r = s.daemon.jobs.start('post', { shortcodes: [VIDEO_SC, 'EXEMPLO05'] });
    if (!r.ok) throw new Error(r.code);
    await until(() => s.daemon.jobs.get(r.job.id)?.status === 'paused', 'paused');
    expect(s.daemon.jobs.get(r.job.id)).toMatchObject({ pauseReason: 'breaker', errorCode: 'HTTP_401' });
    expect(s.daemon.breaker.snapshot()).toMatchObject({ open: true, code: 'HTTP_401', source: 'network' });
    expect(ext.requests.map((q) => q.method)).not.toContain('navigate');
    expect(ext.requests.filter((q) => q.method === 'direct_call')).toHaveLength(1);
  });
});

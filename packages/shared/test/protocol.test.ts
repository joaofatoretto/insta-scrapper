import { describe, expect, it } from 'vitest';
import {
  CLOSE_AUTH_FAILED, CLOSE_REPLACED, CLOSE_VERSION_MISMATCH, DEFAULT_PORT, EXTENSION_ID, EXTENSION_ID_PATTERN, ErrorCode,
  Method, PROTOCOL_VERSION, WS_PATH, healthResponseSchema, igStatusResultSchema, igTabStatusSchema, isErrorCode,
  isMethodName, noParamsSchema, parseDaemonMessage, scrollParamsSchema, scrollResultSchema, SCROLL_TARGETS, SEARCH_QUERY_MAX_CHARS, searchTypeParamsSchema,
  searchTypeResultSchema, searchOpenParamsSchema, searchOpenResultSchema, SEARCH_OPEN_ARRIVE_MS, SEARCH_OPEN_DEFAULT_TIMEOUT_MS,
  SEARCH_OPEN_MAX_TIMEOUT_MS, SEARCH_RESULTS_TARGET, parseExtensionMessage, pingResultSchema, reloadExtensionResultSchema,
  rpcErr, rpcOk, rpcRequestSchema, rpcResponseSchema,
  AUDIENCE_WEIGHTS, COMPACT, IG_COMMENT_ID_PATTERN, LIKES_MAX_TIMEOUT_MS, REPLIES_MAX_TIMEOUT_MS, audienceWeightsSchema, likesOpenParamsSchema, postLikesSchema, commentsListParamsSchema, navigateParamsSchema, repliesOpenParamsSchema, repliesOpenResultSchema,
} from '../src/index';

describe('constantes', () => {
  it('têm os valores decididos', () => {
    expect(DEFAULT_PORT).toBe(47822);
    expect(WS_PATH).toBe('/ext');
    expect(CLOSE_AUTH_FAILED).toBe(4001);
    expect(CLOSE_REPLACED).toBe(4002);
    expect(CLOSE_VERSION_MISMATCH).toBe(4003);
    expect(EXTENSION_ID).toMatch(EXTENSION_ID_PATTERN);
  });
});

describe('códigos de erro e métodos', () => {
  it('cada código é igual ao próprio nome e os obrigatórios existem', () => {
    for (const [k, v] of Object.entries(ErrorCode)) expect(v).toBe(k);
    for (const c of ['NO_IG_TAB', 'NOT_LOGGED_IN', 'BUSY', 'BLOCKED', 'TIMEOUT', 'EXTENSION_NOT_CONNECTED', 'EXTENSION_DISCONNECTED',
      'UNAUTHORIZED', 'FORBIDDEN', 'BAD_REQUEST', 'UNKNOWN_METHOD', 'NOT_FOUND', 'METHOD_NOT_ALLOWED', 'PAYLOAD_TOO_LARGE',
      'INTERNAL', 'DAEMON_DOWN', 'NO_TOKEN']) {
      expect(isErrorCode(c)).toBe(true);
    }
    expect(isErrorCode('toString')).toBe(false);
  });
  it('métodos num lugar só, com nomes válidos para o /rpc', () => {
    expect(Method.ig_status).toBe('ig_status');
    expect(Method.reload_extension).toBe('reload_extension');
    for (const [k, v] of Object.entries(Method)) {
      expect(v).toBe(k);
      expect(rpcRequestSchema.safeParse({ method: v }).success).toBe(true);
    }
    expect(isMethodName('ig_status')).toBe(true);
    expect(isMethodName('constructor')).toBe(false);
  });
});

describe('mensagens da extensão', () => {
  it('aceita auth, keepalive e response', () => {
    expect(parseExtensionMessage(JSON.stringify({ type: 'auth', token: 't', version: PROTOCOL_VERSION })).success).toBe(true);
    expect(parseExtensionMessage({ type: 'keepalive' }).success).toBe(true);
    expect(parseExtensionMessage({ type: 'response', id: '1', ok: true, result: { a: 1 } }).success).toBe(true);
    expect(parseExtensionMessage({ type: 'response', id: '1', ok: true }).success).toBe(true);
    expect(parseExtensionMessage({ type: 'response', id: '1', ok: false, error: { code: 'NO_IG_TAB', message: 'm' } }).success).toBe(true);
  });
  it('recusa mensagens inválidas', () => {
    expect(parseExtensionMessage('{nope').success).toBe(false);
    expect(parseExtensionMessage({ type: 'auth', version: '1' }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'auth', token: 't' }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'auth', token: '', version: '1' }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'response', id: '1', ok: false }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'response', id: '1', ok: false, error: { code: '', message: 'm' } }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'response', ok: true }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'request', id: '1', method: 'ig_status' }).success).toBe(false);
    expect(parseExtensionMessage({ type: 'auth_ok', version: '1' }).success).toBe(false);
    expect(parseExtensionMessage(42).success).toBe(false);
    expect(parseExtensionMessage(null).success).toBe(false);
  });
  it('o erro de parse não vaza o conteúdo', () => {
    const r = parseExtensionMessage({ type: 'auth', token: 123456789, version: '1' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).not.toContain('123456789');
    const j = parseExtensionMessage('{"segredo": ');
    if (!j.success) expect(j.error).not.toContain('segredo');
  });
});

describe('mensagens do daemon', () => {
  it('aceita auth_ok e request', () => {
    expect(parseDaemonMessage({ type: 'auth_ok', version: PROTOCOL_VERSION }).success).toBe(true);
    expect(parseDaemonMessage({ type: 'request', id: 'a', method: 'ig_status' }).success).toBe(true);
    expect(parseDaemonMessage({ type: 'request', id: 'a', method: 'ig_status', params: { x: 1 } }).success).toBe(true);
  });
  it('recusa request sem id ou método, e mensagens da extensão', () => {
    expect(parseDaemonMessage({ type: 'request', method: 'ig_status' }).success).toBe(false);
    expect(parseDaemonMessage({ type: 'request', id: 'a' }).success).toBe(false);
    expect(parseDaemonMessage({ type: 'keepalive' }).success).toBe(false);
    expect(parseDaemonMessage({ type: 'auth_ok' }).success).toBe(false);
  });
});

describe('/rpc e /health', () => {
  it('valida o corpo do /rpc', () => {
    expect(rpcRequestSchema.safeParse({ method: 'ig_status' }).success).toBe(true);
    expect(rpcRequestSchema.safeParse({ method: 'ig_status', params: {} }).success).toBe(true);
    expect(rpcRequestSchema.safeParse({ method: '' }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({ method: 'IG STATUS' }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({ method: 'a'.repeat(65) }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({}).success).toBe(false);
  });
  it('valida a resposta do /rpc e os construtores', () => {
    expect(rpcResponseSchema.safeParse(rpcOk({ a: 1 })).success).toBe(true);
    expect(rpcResponseSchema.safeParse(rpcErr(ErrorCode.TIMEOUT, 'x')).success).toBe(true);
    expect(rpcErr(ErrorCode.TIMEOUT, 'x')).toEqual({ ok: false, error: { code: 'TIMEOUT', message: 'x' } });
    expect(rpcResponseSchema.safeParse({ ok: false }).success).toBe(false);
    expect(rpcResponseSchema.safeParse({ ok: 'sim', result: 1 }).success).toBe(false);
  });
  it('health só tem ok e extensionConnected', () => {
    expect(healthResponseSchema.parse({ ok: true, extensionConnected: false, extra: 'x' })).toEqual({ ok: true, extensionConnected: false });
    expect(healthResponseSchema.safeParse({ ok: true }).success).toBe(false);
  });
});

describe('métodos', () => {
  it('ping', () => {
    expect(pingResultSchema.safeParse({ pong: true, protocolVersion: '1', extensionConnected: false }).success).toBe(true);
    expect(pingResultSchema.safeParse({ pong: false, protocolVersion: '1', extensionConnected: false }).success).toBe(false);
  });
  it('sem parâmetros: só objeto vazio', () => {
    expect(noParamsSchema.safeParse({}).success).toBe(true);
    expect(noParamsSchema.safeParse({ x: 1 }).success).toBe(false);
  });
  it('ig_status: aceita só URL do instagram.com e descarta campos desconhecidos', () => {
    const tab = { tabOpen: true, loggedIn: true, url: 'https://www.instagram.com/explore/', visible: true };
    expect(igTabStatusSchema.parse({ ...tab, title: 'conteúdo da página' })).toEqual(tab);
    expect(igTabStatusSchema.safeParse({ ...tab, url: 'https://instagram.com/' }).success).toBe(true);
    expect(igTabStatusSchema.safeParse({ ...tab, url: 'https://www.instagram.com' }).success).toBe(true);
    expect(igTabStatusSchema.safeParse({ ...tab, url: null, tabOpen: false }).success).toBe(true);
    for (const bad of ['https://www.instagram.com.evil.example/', 'http://www.instagram.com/', 'https://evil.example/?u=https://www.instagram.com/', 'chrome://newtab']) {
      expect(igTabStatusSchema.safeParse({ ...tab, url: bad }).success).toBe(false);
    }
    expect(igTabStatusSchema.safeParse({ ...tab, loggedIn: 'sim' }).success).toBe(false);
    expect(igStatusResultSchema.safeParse({ ...tab, extensionConnected: true, breaker: { open: false } }).success).toBe(true);
    // O disjuntor é obrigatório no resultado (o daemon sempre o calcula).
    expect(igStatusResultSchema.safeParse({ ...tab, extensionConnected: true }).success).toBe(false);
    expect(igStatusResultSchema.safeParse(tab).success).toBe(false);
    // block: só código e origem conhecidos; o resultado para o MCP não o leva.
    expect(igTabStatusSchema.parse({ ...tab, block: { code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen' } }).block).toEqual({ code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen' });
    expect(igTabStatusSchema.safeParse({ ...tab, block: { code: 'QUALQUER', source: 'screen' } }).success).toBe(false);
  });
  it('scroll: alvo é o tipo de lista (nunca URL), 1 a 3 passos, prazo até 30 s; resultado com pageId e números', () => {
    expect(Method.scroll).toBe('scroll');
    expect([...SCROLL_TARGETS]).toEqual(['profile_grid', 'profile_reels', 'search_results', 'profile_tagged', 'post_comments', 'post_likers', 'profile_followers', 'profile_following']);
    expect(scrollParamsSchema.parse({ target: 'post_comments' })).toEqual({ target: 'post_comments' });
    expect(scrollParamsSchema.parse({ target: 'search_results' })).toEqual({ target: 'search_results' });
    expect(scrollParamsSchema.parse({ target: 'profile_grid' })).toEqual({ target: 'profile_grid' });
    expect(scrollParamsSchema.safeParse({ target: 'profile_reels', steps: 3, timeoutMs: 30_000 }).success).toBe(true);
    for (const bad of [
      {}, { target: 'feed' }, { target: 'https://www.instagram.com/conta_exemplo/' }, { target: 'profile_grid', steps: 0 },
      { target: 'profile_grid', steps: 4 }, { target: 'profile_grid', steps: 2.5 }, { target: 'profile_grid', timeoutMs: 0 },
      { target: 'profile_grid', timeoutMs: 30_001 }, { target: 'profile_grid', extra: 1 },
    ]) {
      expect(scrollParamsSchema.safeParse(bad).success).toBe(false);
    }
    const ok = { pageId: 'a'.repeat(32), moved: 840, atBottom: false, visible: true, steps: 1, ms: 1_200 };
    expect(scrollResultSchema.parse({ ...ok, extra: 'x' })).toEqual(ok);
    expect(scrollResultSchema.safeParse({ ...ok, moved: -120 }).success).toBe(true);
    for (const bad of [
      { ...ok, pageId: 'x' }, { ...ok, moved: 1.5 }, { ...ok, atBottom: 'sim' }, { ...ok, visible: undefined }, { ...ok, steps: 4 },
      { ...ok, steps: -1 }, { ...ok, ms: -1 },
    ]) {
      expect(scrollResultSchema.safeParse(bad).success).toBe(false);
    }
  });
  it('search_type: texto de 1 a 60 caracteres sem as pontas, sem controle nem quebra de linha; prazo até 60 s', () => {
    expect(Method.search_type).toBe('search_type');
    expect(isMethodName('search_type')).toBe(true);
    expect(searchTypeParamsSchema.parse({ query: 'conta_exemplo' })).toEqual({ query: 'conta_exemplo' });
    // Espaços das pontas saem; os do meio ficam.
    expect(searchTypeParamsSchema.parse({ query: '  torta de exemplo ', timeoutMs: 60_000 })).toEqual({ query: 'torta de exemplo', timeoutMs: 60_000 });
    expect(searchTypeParamsSchema.parse({ query: '#palavra' }).query).toBe('#palavra');
    expect(searchTypeParamsSchema.parse({ query: ' ' + 'a'.repeat(SEARCH_QUERY_MAX_CHARS) + ' ' }).query).toHaveLength(60);
    expect(searchTypeParamsSchema.safeParse({ query: 'café ☕' }).success).toBe(true);
    const ctl = (n: number) => String.fromCharCode(n);
    for (const bad of [
      {}, { query: '' }, { query: '   ' }, { query: 'a'.repeat(61) }, { query: 'abc' + ctl(10) }, { query: ctl(10) + 'abc' },
      { query: 'a' + ctl(13) + 'b' }, { query: 'a' + ctl(9) + 'b' }, { query: 'a' + ctl(0) + 'b' }, { query: 'a' + ctl(0x7f) }, { query: 'a' + ctl(0x85) },
      { query: 'a' + ctl(0x2028) + 'b' }, { query: 1 }, { query: 'abc', timeoutMs: 0 }, { query: 'abc', timeoutMs: 60_001 },
      { query: 'abc', timeoutMs: 1.5 }, { query: 'abc', extra: 1 },
    ]) {
      expect(searchTypeParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const diag = {
      candidates: 1, visibleCandidates: 1, pointHit: true, clickedCover: true, pointForeign: false, focusedByClick: true, focusCalled: false,
      activeMatched: true, inputSwapped: false,
    };
    const ok = { pageId: 'a'.repeat(32), typed: 5, lastKeyAt: 1_700_000_000_000, focused: true, visible: true, cleared: false, ms: 2_400 };
    expect(searchTypeResultSchema.parse({ ...ok, extra: 'x' })).toEqual(ok);
    expect(searchTypeResultSchema.parse({ ...ok, diag })).toEqual({ ...ok, diag });
    for (const bad of [
      { ...ok, pageId: 'x' }, { ...ok, typed: 61 }, { ...ok, typed: -1 }, { ...ok, typed: 1.5 }, { ...ok, lastKeyAt: -1 }, { ...ok, focused: 'sim' },
      { ...ok, cleared: undefined }, { ...ok, ms: -1 }, { ...ok, diag: { ...diag, candidates: -1 } }, { ...ok, diag: { ...diag, pointHit: 1 } },
      { ...ok, diag: { candidates: 1 } },
    ]) {
      expect(searchTypeResultSchema.safeParse(bad).success).toBe(false);
    }
  });
  it('search_open (sessão 2.7): texto como o do search_type, how inspect/link/enter/auto, prazo até 40 s; resultado só com contagens', () => {
    expect(Method.search_open).toBe('search_open');
    expect(isMethodName('search_open')).toBe(true);
    expect(isErrorCode('NO_RESULTS_LINK')).toBe(true);
    expect(isErrorCode('SEARCH_NOT_OPENED')).toBe(true);
    expect(SEARCH_RESULTS_TARGET).toBe('search_results');
    expect(SEARCH_OPEN_DEFAULT_TIMEOUT_MS).toBe(20_000);
    expect(SEARCH_OPEN_MAX_TIMEOUT_MS).toBe(40_000);
    expect(SEARCH_OPEN_ARRIVE_MS).toBe(8_000);
    expect(searchOpenParamsSchema.parse({ query: ' #tag_inventada ', how: 'link' })).toEqual({ query: '#tag_inventada', how: 'link' });
    for (const how of ['inspect', 'link', 'enter', 'auto']) expect(searchOpenParamsSchema.safeParse({ query: 'a', how }).success).toBe(true);
    expect(searchOpenParamsSchema.parse({ query: 'palavras inventadas', how: 'enter', timeoutMs: 40_000 }).timeoutMs).toBe(40_000);
    for (const bad of [
      {}, { query: 'a' }, { how: 'link' }, { query: '', how: 'link' }, { query: 'a'.repeat(61), how: 'link' }, { query: 'a' + String.fromCharCode(10), how: 'link' },
      { query: 'a', how: 'click' }, { query: 'a', how: 'location' }, { query: 'a', how: 'link', timeoutMs: 0 }, { query: 'a', how: 'link', timeoutMs: 40_001 },
      { query: 'a', how: 'link', url: 'https://www.instagram.com/' },
    ]) {
      expect(searchOpenParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const diag = {
      inputs: 1, visibleInputs: 1, valueMatches: true, inputFocused: true, links: 9, resultsExact: 1, resultsOther: 0, tagExact: 1, tagOther: 2,
      profile: 3, post: 0, location: 1, other: 1, seeAll: 0, seeAllLinks: 0, seeAllLinkClass: 'none',
      target: { kind: 'results', tag: 'a', role: 'link', containerRole: 'none', inDialog: false, nearInput: 7 }, focusCalled: false,
      queryTextExact: 1, queryTextContains: 2, nearClickables: 7, nearNoHref: 5, inputInForm: true, formHasSubmit: false, willSubmit: true,
      queryRow: { kind: 'exact', clickable: true, tag: 'div', role: 'button', hrefClass: 'none', hasTabindex: true, inDialog: false, nearInput: 4, siblingRows: 6 },
    };
    const ok = { pageId: 'a'.repeat(32), method: 'link', arrived: true, at: 'results', ms: 900, totalMs: 3_000, diag };
    expect(searchOpenResultSchema.parse(ok)).toEqual(ok);
    expect(searchOpenResultSchema.parse({ ...ok, method: 'none', arrived: false, at: 'explore', diag: { ...diag, target: null, queryRow: null } }).diag.target).toBeNull();
    expect(searchOpenResultSchema.safeParse({ ...ok, method: 'row' }).success).toBe(false);
    expect(searchOpenParamsSchema.safeParse({ query: 'a', how: 'row' }).success).toBe(false);
    for (const bad of [
      { ...ok, method: 'click' }, { ...ok, at: 'https://www.instagram.com/' }, { ...ok, ms: -1 }, { ...ok, diag: undefined },
      { ...ok, diag: { ...diag, links: 1_001 } }, { ...ok, diag: { ...diag, seeAllLinkClass: 'perfil' } },
      { ...ok, diag: { ...diag, target: { ...diag.target, nearInput: 13 } } }, { ...ok, diag: { ...diag, target: { ...diag.target, role: 'texto' } } },
      { ...ok, diag: { ...diag, focusCalled: 'sim' } }, { ...ok, diag: { ...diag, willSubmit: undefined } }, { ...ok, diag: { ...diag, nearNoHref: -1 } },
      { ...ok, diag: { ...diag, queryRow: { ...diag.queryRow, tag: 'section' } } }, { ...ok, diag: { ...diag, queryRow: { ...diag.queryRow, kind: 'quase' } } },
      { ...ok, diag: { ...diag, queryRow: undefined } },
    ]) {
      expect(searchOpenResultSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('replies_open (sessão 4.1): shortcode do post e id numérico do comentário, prazo até 30 s; resultado só com pageId e números', () => {
    expect(Method.replies_open).toBe('replies_open');
    expect(isMethodName('replies_open')).toBe(true);
    expect(isErrorCode('NO_REPLIES')).toBe(true);
    const ok = { shortcode: 'EXEMPLO01', commentId: '7000000101' };
    expect(repliesOpenParamsSchema.parse(ok)).toEqual(ok);
    expect(repliesOpenParamsSchema.safeParse({ ...ok, timeoutMs: REPLIES_MAX_TIMEOUT_MS }).success).toBe(true);
    expect(IG_COMMENT_ID_PATTERN.test('1'.repeat(32))).toBe(true);
    for (const bad of [
      {}, { shortcode: 'EXEMPLO01' }, { commentId: '7000000101' }, { ...ok, shortcode: '' }, { ...ok, shortcode: 'EXEMPLO01/c' },
      { ...ok, shortcode: 'https://www.instagram.com/p/EXEMPLO01/' }, { ...ok, shortcode: 'a'.repeat(65) }, { ...ok, commentId: '' },
      { ...ok, commentId: 'abc' }, { ...ok, commentId: '70000001a1' }, { ...ok, commentId: '1'.repeat(33) }, { ...ok, commentId: 7000000101 },
      { ...ok, timeoutMs: 0 }, { ...ok, timeoutMs: REPLIES_MAX_TIMEOUT_MS + 1 }, { ...ok, extra: 1 },
    ]) {
      expect(repliesOpenParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const out = { pageId: 'a'.repeat(32), visible: true, ms: 1_200 };
    expect(repliesOpenResultSchema.parse({ ...out, extra: 'x' })).toEqual(out);
    for (const bad of [{ ...out, pageId: 'x' }, { ...out, visible: 'sim' }, { ...out, ms: -1 }]) {
      expect(repliesOpenResultSchema.safeParse(bad).success).toBe(false);
    }
  });
  it('likes_open (sessão 4.2): só o shortcode do post e o prazo; likers_list e postLikesSchema; pesos com like abaixo de comment', () => {
    expect(Method.likes_open).toBe('likes_open');
    expect([isErrorCode('NO_LIKES'), isErrorCode('LIKE_CHANGED')]).toEqual([true, true]);
    const ok = { shortcode: 'EXEMPLO01' };
    expect(likesOpenParamsSchema.parse({ ...ok, timeoutMs: LIKES_MAX_TIMEOUT_MS })).toEqual({ ...ok, timeoutMs: LIKES_MAX_TIMEOUT_MS });
    for (const bad of [{}, { shortcode: 'EXEMPLO01/c' }, { ...ok, timeoutMs: LIKES_MAX_TIMEOUT_MS + 1 }, { ...ok, commentId: '1' }]) {
      expect(likesOpenParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const likes = { shown: null, hidden: true, collected: 3, byCreator: 0, truncated: null, stop: 'hidden', code: null };
    expect(postLikesSchema.parse(likes)).toEqual(likes);
    expect(audienceWeightsSchema.parse({})).toEqual(AUDIENCE_WEIGHTS);
    expect(audienceWeightsSchema.parse({ like: 0.5 })).toEqual({ comment: 3, like: 0.5 });
    for (const bad of [{ like: 3 }, { comment: 1 }, { like: 0 }, { like: -1 }, { comment: '3' }, { share: 1 }]) expect(audienceWeightsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it('navigate com load (sessão 4.1): só o literal true', () => {
    const url = 'https://www.instagram.com/p/EXEMPLO01/';
    expect(navigateParamsSchema.parse({ url, load: true })).toEqual({ url, load: true });
    expect(navigateParamsSchema.parse({ url })).toEqual({ url });
    for (const load of [false, 'true', 1, null]) {
      expect(navigateParamsSchema.safeParse({ url, load }).success, String(load)).toBe(false);
    }
  });
  it('comments_list (sessão 4.1): jobId, a lista pedida e a paginação', () => {
    expect(Method.comments_list).toBe('comments_list');
    expect(isMethodName('comments_list')).toBe(true);
    const jobId = '00000000-0000-4000-8000-000000000001';
    for (const list of ['comments', 'commenters']) expect(commentsListParamsSchema.parse({ jobId, list })).toEqual({ jobId, list });
    expect(commentsListParamsSchema.safeParse({ jobId, list: 'comments', offset: 0, limit: COMPACT.maxLimit }).success).toBe(true);
    for (const bad of [
      {}, { jobId }, { list: 'comments' }, { jobId: 'x', list: 'comments' }, { jobId, list: 'replies' }, { jobId, list: 'comments', offset: -1 },
      { jobId, list: 'comments', offset: 1_000_001 }, { jobId, list: 'comments', offset: 1.5 }, { jobId, list: 'comments', limit: 0 },
      { jobId, list: 'comments', limit: COMPACT.maxLimit + 1 }, { jobId, list: 'comments', extra: 1 },
    ]) {
      expect(commentsListParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('reload_extension', () => {
    expect(reloadExtensionResultSchema.safeParse({ reloading: true }).success).toBe(true);
    expect(reloadExtensionResultSchema.safeParse({ reloading: false }).success).toBe(false);
  });
});

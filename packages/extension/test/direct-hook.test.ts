// Chamada direta no hook (sessão 2.6): o XMLHttpRequest do jsdom, de verdade, contra um servidor HTTP local em 127.0.0.1
// que registra cada pedido (cabeçalhos crus, na ordem, e corpo). Confere que o modelo só vale depois de um 200 da página, que
// o pedido refeito é igual ao da página com só o alvo trocado, que nada de valor sai do hook e que o hook não captura o
// próprio pedido. Tokens, shortcodes e ids inventados. Nada sai da máquina.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DIRECT_POST_QUERY, DIRECT_TEMPLATE_MAX_AGE_MS } from '@insta/shared/constants';
import { DirectClient, answerDirect } from '../src/content-direct';
import { DIRECT_GO, DIRECT_STATUS } from '../src/messages';
import { directJson, startContentChannel, startHookChannel } from '../src/net-channel';
import type { ContentChannel } from '../src/net-channel';
import { installNetHook } from '../src/net-hook';
import type { HookWindow, NetHookHandle } from '../src/net-hook';
import type { CapturedResponse, DirectReply, DirectRequest } from '../src/net-validate';

interface Seen {
  method: string;
  url: string;
  headers: [string, string][];
  body: string;
}

const SECRETS = ['SEGREDO_CSRF_INVENTADO', 'SEGREDO_DTSG_INVENTADO', 'SEGREDO_LSD_INVENTADO', 'SEGREDO_CLAIM_INVENTADO'];
const POST_JSON = (sc: string) => JSON.stringify({ data: { xdt_api__v1__media__shortcode__web_info: { items: [{ code: sc, like_count: 1 }] } }, status: 'ok' });

let server: http.Server;
let base = '';
const seen: Seen[] = [];
/** Como o servidor responde POST /api/graphql: status, content-type, corpo e atraso. */
let graphql: { status: number; type: string; body?: string; delayMs: number; hang?: boolean } = { status: 200, type: 'application/json; charset=utf-8', delayMs: 0 };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const pairs: [string, string][] = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) pairs.push([req.rawHeaders[i]!, req.rawHeaders[i + 1]!]);
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: pairs, body });
      const path = (req.url ?? '/').split('?')[0]!;
      const send = (status: number, type: string, text: string) => {
        res.writeHead(status, { 'Content-Type': type, 'Content-Length': String(Buffer.byteLength(text)) });
        res.end(text);
      };
      if (path === '/api/graphql' || path === '/graphql/query') {
        const g = graphql;
        if (g.hang) return;
        const vars = new URLSearchParams(body).get('variables');
        const sc = vars ? (JSON.parse(vars) as { shortcode?: string }).shortcode ?? '' : '';
        setTimeout(() => send(g.status, g.type, g.body ?? POST_JSON(sc)), g.delayMs);
        return;
      }
      const m = /^\/api\/v1\/media\/([0-9_]+)\/comments\/$/.exec(path);
      if (m) return send(200, 'application/json', JSON.stringify({ comments: [], media: m[1], status: 'ok' }));
      if (path === '/api/v1/fail') return void req.socket.destroy();
      if (path === '/accounts/login/') return send(200, 'text/html; charset=utf-8', '<!doctype html><html>login inventado</html>');
      if (path === '/api/v1/to-login/') {
        res.writeHead(302, { Location: '/accounts/login/' });
        return void res.end();
      }
      send(404, 'text/plain', 'não');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

type Win = Window & typeof globalThis;
let handles: NetHookHandle[] = [];
let clock = 0;
beforeEach(() => {
  seen.length = 0;
  graphql = { status: 200, type: 'application/json; charset=utf-8', delayMs: 0 };
  clock = 1_800_000_000_000;
});
afterEach(() => {
  for (const h of handles.splice(0)) h.uninstall();
});

function setup(opts: { maxBodyChars?: number; timeoutMs?: number } = {}) {
  const win = new JSDOM('<!doctype html><html><body></body></html>', { url: base + '/perfil_inventado/' }).window as unknown as Win;
  if (opts.timeoutMs !== undefined) {
    // Prazo curto só no teste: o hook usa o setTimeout do window capturado na instalação.
    const real = win.setTimeout.bind(win);
    (win as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void) => real(fn, opts.timeoutMs);
  }
  const captured: CapturedResponse[] = [];
  const h = installNetHook(win as unknown as HookWindow, {
    origin: base,
    onResponse: (r) => captured.push(r),
    now: () => clock,
    ...(opts.maxBodyChars ? { maxBodyChars: opts.maxBodyChars } : {}),
  });
  handles.push(h);
  let n = 0;
  const ask = (req: Omit<DirectRequest, 'id'>): Promise<DirectReply> =>
    new Promise((resolve) => h.direct({ ...req, id: 'q' + ++n }, resolve));
  const status = async () => (await ask({ op: 'status' })).ready;
  const call = (kind: 'post_shortcode' | 'media_comments', target: string) => ask({ op: 'call', kind, target });
  return { win, h, captured, ask, status, call };
}

/** Hook num window já criado (para pôr o fetch do Node antes da instalação). */
function setupOn(win: Win) {
  const captured: CapturedResponse[] = [];
  const h = installNetHook(win as unknown as HookWindow, { origin: base, onResponse: (r) => captured.push(r), now: () => clock });
  handles.push(h);
  let n = 0;
  const ask = (req: Omit<DirectRequest, 'id'>): Promise<DirectReply> => new Promise((resolve) => h.direct({ ...req, id: 'w' + ++n }, resolve));
  return { h, captured, ask };
}

interface PageXhr {
  method?: string;
  url: string;
  headers?: [string, string][];
  body?: string | null;
  async?: boolean;
}
/** Um XHR como a página faz; resolve no loadend com o status. */
function pageXhr(win: Win, o: PageXhr): Promise<number> {
  return new Promise((resolve) => {
    const x = new win.XMLHttpRequest();
    x.addEventListener('loadend', () => resolve(x.status));
    if (o.async === undefined) x.open(o.method ?? 'GET', o.url);
    else x.open(o.method ?? 'GET', o.url, o.async);
    for (const [k, v] of o.headers ?? []) x.setRequestHeader(k, v);
    x.send(o.body ?? null);
  });
}

const PAGE_HEADERS: [string, string][] = [
  ['X-FB-Friendly-Name', DIRECT_POST_QUERY],
  ['X-CSRFToken', 'SEGREDO_CSRF_INVENTADO'],
  ['X-IG-App-ID', '1000000000000001'],
  ['X-FB-LSD', 'SEGREDO_LSD_INVENTADO'],
  ['X-ASBD-ID', '100001'],
  ['Content-Type', 'application/x-www-form-urlencoded'],
];
const postBody = (sc: string, extraVars: Record<string, unknown> = {}, extra: Record<string, string> = {}) =>
  new URLSearchParams({
    av: '17841400000000001',
    __req: '1a',
    fb_dtsg: 'SEGREDO_DTSG_INVENTADO',
    lsd: 'SEGREDO_LSD_INVENTADO',
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: DIRECT_POST_QUERY,
    variables: JSON.stringify({ shortcode: sc, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null, ...extraVars }),
    server_timestamps: 'true',
    doc_id: '1000000000000002',
    ...extra,
  }).toString();
const postTemplate = (win: Win, sc = 'EXEMPLO01', o: Partial<PageXhr> = {}) =>
  pageXhr(win, { method: 'POST', url: '/api/graphql', headers: PAGE_HEADERS, body: postBody(sc), ...o });

const COMMENT_HEADERS: [string, string][] = [
  ['X-CSRFToken', 'SEGREDO_CSRF_INVENTADO'],
  ['X-IG-App-ID', '1000000000000001'],
  ['X-IG-WWW-Claim', 'SEGREDO_CLAIM_INVENTADO'],
  ['X-Requested-With', 'XMLHttpRequest'],
];
const commentsTemplate = (win: Win, seg = '3000000000000000001_1000000001', query = '?can_support_threading=true&permalink_enabled=false') =>
  pageXhr(win, { url: '/api/v1/media/' + seg + '/comments/' + query, headers: COMMENT_HEADERS });

const noLength = (h: [string, string][]) => h.filter(([k]) => k.toLowerCase() !== 'content-length');
const leaks = (r: DirectReply) => {
  const json = directJson(r);
  return SECRETS.filter((s) => json.includes(s)).concat(json.includes(base) ? ['url'] : []);
};

describe('modelo da chamada direta: só depois do 200 da página', () => {
  it('sem modelo: status tudo falso e call NO_TEMPLATE sem nenhum pedido', async () => {
    const { status, call } = setup();
    expect(await status()).toEqual({ post_shortcode: false, media_comments: false });
    expect(await call('post_shortcode', 'OUTRO02')).toEqual({ id: expect.any(String), error: 'NO_TEMPLATE' });
    expect(seen).toEqual([]);
  });

  it('em andamento não vale; 500 não vale; o 200 seguinte vale', async () => {
    const { win, status } = setup();
    graphql = { ...graphql, delayMs: 150 };
    const p = postTemplate(win);
    await new Promise((r) => setTimeout(r, 50));
    expect((await status())!.post_shortcode).toBe(false);
    expect(await p).toBe(200);
    expect(await status()).toEqual({ post_shortcode: true, media_comments: false });

    const { win: w2, status: s2 } = setup();
    graphql = { ...graphql, status: 500, delayMs: 0 };
    expect(await postTemplate(w2)).toBe(500);
    expect((await s2())!.post_shortcode).toBe(false);
    graphql = { ...graphql, status: 200 };
    expect(await postTemplate(w2)).toBe(200);
    expect((await s2())!.post_shortcode).toBe(true);
  });

  it('vence depois de DIRECT_TEMPLATE_MAX_AGE_MS (relógio do hook)', async () => {
    const { win, status, call } = setup();
    await postTemplate(win);
    clock += DIRECT_TEMPLATE_MAX_AGE_MS;
    expect((await status())!.post_shortcode).toBe(true);
    clock += 1;
    expect((await status())!.post_shortcode).toBe(false);
    const before = seen.length;
    expect(await call('post_shortcode', 'OUTRO02')).toMatchObject({ error: 'NO_TEMPLATE' });
    expect(seen.length).toBe(before);
  });

  // XHR síncrono: no Chromium (hook-browser.test.ts); o XHR síncrono do jsdom trava com o servidor no mesmo processo.
  it('não viram modelo: outro friendly name, shortcode repetido no segmento variables, dois campos variables, corpo grande, fetch', async () => {
    const { win, status } = setup();
    const H = PAGE_HEADERS.map(([k, v]): [string, string] => (k === 'X-FB-Friendly-Name' ? [k, 'OutraConsultaQuery'] : [k, v]));
    await postTemplate(win, 'EXEMPLO01', { headers: H, body: postBody('EXEMPLO01', {}, { fb_api_req_friendly_name: 'OutraConsultaQuery' }) });
    await postTemplate(win, 'EXEMPLO01', { body: postBody('EXEMPLO01', { child: 'EXEMPLO01' }) });
    // Shortcode que também aparece dentro de outra chave (sobreposição conta).
    await postTemplate(win, 'shortcod', { body: postBody('shortcod') });
    await postTemplate(win, 'EXEMPLO01', { body: postBody('EXEMPLO01') + '&variables=%7B%7D' });
    await postTemplate(win, 'EXEMPLO01', { body: postBody('EXEMPLO01', { pad: 'x'.repeat(70_000) }) });
    // fetch: nunca vira modelo (mesmo pedido, mesmo 200).
    const f = await new Promise<number>((resolve) => {
      void globalThis.fetch(base + '/api/graphql', { method: 'POST', headers: PAGE_HEADERS, body: postBody('EXEMPLO01') }).then((r) => resolve(r.status));
    });
    expect(f).toBe(200);
    expect((await status())!.post_shortcode).toBe(false);
  });

  it('comentários: só a 1ª página (query com exatamente os nomes da página), GET sem corpo', async () => {
    const { win, status } = setup();
    await commentsTemplate(win, '3000000000000000001', '?can_support_threading=true&permalink_enabled=false&min_id=abc');
    await commentsTemplate(win, '3000000000000000001', '?can_support_threading=true');
    await commentsTemplate(win, '3000000000000000001', '?can_support_threading=true&can_support_threading=true');
    await commentsTemplate(win, '3000000000000000001', '');
    await pageXhr(win, { url: '/api/v1/media/3000000000000000001/comments/1/child_comments/?can_support_threading=true&permalink_enabled=false' });
    expect((await status())!.media_comments).toBe(false);
    await commentsTemplate(win, '3000000000000000001', '?permalink_enabled=false&can_support_threading=true');
    expect((await status())!.media_comments).toBe(true);
  });
});

describe('a chamada: o mesmo pedido da página, só o alvo trocado', () => {
  it('post_shortcode: mesmos cabeçalhos (nomes, valores, ordem), mesmo corpo com o shortcode trocado; resposta sem nada do pedido', async () => {
    const { win, call, captured } = setup();
    await postTemplate(win);
    const page = seen.at(-1)!;
    const capturedBefore = captured.length;
    const r = await call('post_shortcode', 'OUTRO_02-x');
    const replay = seen.at(-1)!;
    expect(seen).toHaveLength(2);
    expect(replay.method).toBe('POST');
    expect(replay.url).toBe(page.url);
    expect(noLength(replay.headers)).toEqual(noLength(page.headers));
    expect(replay.body).toBe(page.body.replace('EXEMPLO01', 'OUTRO_02-x'));
    expect(new URLSearchParams(replay.body).get('fb_dtsg')).toBe('SEGREDO_DTSG_INVENTADO');
    expect(JSON.parse(new URLSearchParams(replay.body).get('variables')!)).toEqual({
      shortcode: 'OUTRO_02-x', fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null,
    });
    expect(r).toEqual({
      id: expect.any(String), status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json; charset=utf-8', body: POST_JSON('OUTRO_02-x'),
    });
    expect(Object.getPrototypeOf(r)).toBeNull();
    expect(leaks(r)).toEqual([]);
    // O hook não captura o próprio pedido.
    await new Promise((res) => setTimeout(res, 30));
    expect(captured.length).toBe(capturedBefore);
  });

  it('o mesmo alvo do modelo e alvo de tamanho igual: corpo idêntico ou só o shortcode diferente (Content-Length igual)', async () => {
    const { win, call } = setup();
    await postTemplate(win);
    const page = seen.at(-1)!;
    await call('post_shortcode', 'EXEMPLO01');
    expect(seen.at(-1)!.body).toBe(page.body);
    expect(seen.at(-1)!.headers).toEqual(page.headers);
    await call('post_shortcode', 'OUTRO0002');
    expect(seen.at(-1)!.headers).toEqual(page.headers);
  });

  it('media_comments com <pk>_<dono>: só o segmento da mídia muda, query intacta; alvo sem _ recusado sem pedido', async () => {
    const { win, call } = setup();
    await commentsTemplate(win);
    const page = seen.at(-1)!;
    const r = await call('media_comments', '3000000000000000009_1000000009');
    const replay = seen.at(-1)!;
    expect(replay.url).toBe('/api/v1/media/3000000000000000009_1000000009/comments/?can_support_threading=true&permalink_enabled=false');
    expect(replay.method).toBe('GET');
    expect(replay.headers).toEqual(page.headers);
    expect(r).toMatchObject({ status: 200, finalPath: '/api/v1/media/3000000000000000009_1000000009/comments/', sameOrigin: true });
    expect(leaks(r)).toEqual([]);
    const n = seen.length;
    expect(await call('media_comments', '3000000000000000009')).toMatchObject({ error: 'BAD_REQUEST' });
    expect(seen.length).toBe(n);
  });

  it('media_comments com só o pk: usa só o pk do alvo', async () => {
    const { win, call } = setup();
    await commentsTemplate(win, '3000000000000000001');
    await call('media_comments', '3000000000000000009_1000000009');
    expect(seen.at(-1)!.url).toBe('/api/v1/media/3000000000000000009/comments/?can_support_threading=true&permalink_enabled=false');
  });

  it('alvo fora do formato: BAD_REQUEST sem pedido', async () => {
    const { win, call } = setup();
    await postTemplate(win);
    await commentsTemplate(win);
    const n = seen.length;
    expect(await call('post_shortcode', 'com espaço')).toMatchObject({ error: 'BAD_REQUEST' });
    expect(await call('post_shortcode', 'a%22b')).toMatchObject({ error: 'BAD_REQUEST' });
    expect(await call('media_comments', '../x')).toMatchObject({ error: 'BAD_REQUEST' });
    expect(seen.length).toBe(n);
  });

  it('o mais recente substitui o anterior (outros cabeçalhos valem a partir dele)', async () => {
    const { win, call } = setup();
    await postTemplate(win);
    const H2: [string, string][] = [...PAGE_HEADERS, ['X-IG-WWW-Claim', 'SEGREDO_CLAIM_INVENTADO']];
    await postTemplate(win, 'EXEMPLO03', { headers: H2 });
    const page = seen.at(-1)!;
    await call('post_shortcode', 'OUTRO0004');
    expect(noLength(seen.at(-1)!.headers)).toEqual(noLength(page.headers));
  });

  it('wrappers que a página põe depois do hook não veem o pedido refeito', async () => {
    const { win, call } = setup();
    const proto = win.XMLHttpRequest.prototype;
    const log: string[] = [];
    for (const k of ['open', 'setRequestHeader', 'send'] as const) {
      const f = proto[k] as (...a: unknown[]) => unknown;
      (proto as unknown as Record<string, unknown>)[k] = function (this: XMLHttpRequest, ...a: unknown[]) {
        log.push(k + ':' + a.map(String).join('|'));
        return f.apply(this, a);
      };
    }
    await postTemplate(win);
    const pageCalls = log.length;
    await call('post_shortcode', 'OUTRO0002');
    expect(log.length).toBe(pageCalls);
    expect(seen).toHaveLength(2);
  });
});

describe('um por vez, prazo e respostas', () => {
  it('BUSY com uma chamada em andamento; depois dela, livre de novo', async () => {
    const { win, call } = setup();
    await postTemplate(win);
    graphql = { ...graphql, delayMs: 150 };
    const first = call('post_shortcode', 'OUTRO0002');
    const second = await call('post_shortcode', 'OUTRO0003');
    expect(second).toMatchObject({ error: 'BUSY' });
    expect(await first).toMatchObject({ status: 200 });
    expect(seen).toHaveLength(2);
    expect(await call('post_shortcode', 'OUTRO0003')).toMatchObject({ status: 200 });
  });

  it('TIMEOUT: o hook aborta no prazo e responde uma vez só; a página fica livre', async () => {
    const { win, call } = setup({ timeoutMs: 80 });
    await postTemplate(win);
    graphql = { ...graphql, hang: true };
    const replies: DirectReply[] = [];
    await new Promise<void>((resolve) => {
      const { h } = { h: handles.at(-1)! };
      h.direct({ op: 'call', id: 't1', kind: 'post_shortcode', target: 'OUTRO0002' }, (r) => {
        replies.push(r);
        resolve();
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(replies).toEqual([{ id: 't1', error: 'TIMEOUT' }]);
    graphql = { ...graphql, hang: false };
    expect(await call('post_shortcode', 'OUTRO0003')).toMatchObject({ status: 200 });
  });

  it('respostas suspeitas voltam cruas (status, caminho, origem, content-type, corpo) para o service worker classificar', async () => {
    const { win, call } = setup();
    await postTemplate(win);
    graphql = { ...graphql, status: 429, type: 'text/html', body: '<html>muitos pedidos (inventado)</html>' };
    expect(await call('post_shortcode', 'OUTRO0002')).toMatchObject({ status: 429, contentType: 'text/html', body: '<html>muitos pedidos (inventado)</html>' });
    graphql = { ...graphql, status: 200, type: 'application/json', body: JSON.stringify({ message: 'checkpoint_required', status: 'fail' }) };
    expect(await call('post_shortcode', 'OUTRO0002')).toMatchObject({ status: 200, body: expect.stringContaining('checkpoint_required') });
  });

  it('corpo acima do teto: TOO_LARGE sem corpo (com status, caminho e content-type)', async () => {
    const { win, call } = setup({ maxBodyChars: 50 });
    await postTemplate(win);
    expect(await call('post_shortcode', 'OUTRO0002')).toEqual({
      id: expect.any(String), error: 'TOO_LARGE', status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json; charset=utf-8',
    });
  });

  it('pedido malformado: BAD_REQUEST; op desconhecida não chama nada', async () => {
    const { win, ask } = setup();
    await postTemplate(win);
    const n = seen.length;
    expect(await ask({ op: 'call' } as never)).toMatchObject({ error: 'BAD_REQUEST' });
    expect(await ask({ op: 'outra' } as never)).toMatchObject({ error: 'BAD_REQUEST' });
    expect(seen.length).toBe(n);
  });
});

describe('nomes do pedido nas capturas de XHR (T1: só nomes)', () => {
  it('cabeçalhos em minúsculas e ordenados, campos do corpo na ordem, chaves de variables; nenhum valor', async () => {
    const { win, captured } = setup();
    await postTemplate(win);
    await commentsTemplate(win);
    expect(captured.map((c) => c.request)).toEqual([
      {
        headers: ['content-type', 'x-asbd-id', 'x-csrftoken', 'x-fb-friendly-name', 'x-fb-lsd', 'x-ig-app-id'],
        fields: ['av', '__req', 'fb_dtsg', 'lsd', 'fb_api_caller_class', 'fb_api_req_friendly_name', 'variables', 'server_timestamps', 'doc_id'],
        variables: ['shortcode', 'fetch_tagged_user_count', 'hoisted_comment_id', 'hoisted_reply_id'],
      },
      { headers: ['x-csrftoken', 'x-ig-app-id', 'x-ig-www-claim', 'x-requested-with'] },
    ]);
    const json = JSON.stringify(captured.map((c) => c.request));
    for (const s of SECRETS) expect(json).not.toContain(s);
  });

  it('targetId (sessão 4.4): o id da conta só nas consultas da lista; nenhum outro valor', async () => {
    const { win, captured } = setup();
    const send = (name: string, variables: Record<string, unknown>) =>
      pageXhr(win, {
        method: 'POST', url: '/api/graphql', headers: [['Content-Type', 'application/x-www-form-urlencoded'], ['X-FB-Friendly-Name', name]],
        body: new URLSearchParams({ fb_dtsg: 'SEGREDO_DTSG_INVENTADO', variables: JSON.stringify(variables), doc_id: '1' }).toString(),
      });
    await send('PolarisProfileSuggestedUsersWithPreloadableQuery', { module: 'profile', target_id: '1000000001' });
    await send('PolarisProfileTaggedTabContentQuery_connection', { after: 'cursor_inventado', user_id: '1000000002' });
    await send('PolarisProfilePageContentQuery', { id: '1000000003' });
    expect(captured.map((c) => c.targetId)).toEqual(['1000000001', '1000000002', undefined]);
    const json = JSON.stringify(captured.map(({ body: _body, ...c }) => c));
    for (const s of ['SEGREDO_DTSG_INVENTADO', 'cursor_inventado', '1000000003']) expect(json).not.toContain(s);
  });

  it('nomes fora do padrão ficam de fora; repetidos uma vez só; teto de nomes', async () => {
    const { win, captured } = setup();
    const many: [string, string][] = Array.from({ length: 70 }, (_, i) => ['x-inventado-' + i, 'v']);
    await pageXhr(win, {
      method: 'POST', url: '/api/v1/fail',
      headers: [['X-Dup', '1'], ['x-dup', '2'], ...many],
      body: 'a=1&a=2&b%20c=3&ok_1=4&' + Array.from({ length: 70 }, (_, i) => 'f' + i + '=1').join('&'),
    });
    await pageXhr(win, { method: 'POST', url: '/api/v1/data', headers: [['X-Dup', '1'], ['x-dup', '2']], body: 'a=1&a=2&b%20c=3&ok_1=4' });
    const r = captured.at(-1)!.request!;
    expect(r.headers).toEqual(['x-dup']);
    expect(r.fields).toEqual(['a', 'ok_1']);
    expect(r.variables).toBeUndefined();
  });
});

describe('caminho inteiro no jsdom: content script -> canal -> hook -> XHR -> canal -> content script', () => {
  it('DIRECT_STATUS e DIRECT_GO pelo canal com nonce, como o content.ts liga', async () => {
    const win = new JSDOM('<!doctype html><html><body></body></html>', { url: base + '/perfil_inventado/' }).window as unknown as Win;
    const hookCh = startHookChannel(win);
    const captured: CapturedResponse[] = [];
    const h = installNetHook(win as unknown as HookWindow, { origin: base, onResponse: (r) => { captured.push(r); hookCh.send(r); }, now: () => clock });
    handles.push(h);
    hookCh.setDirect(h.direct);
    let channel: ContentChannel | undefined;
    const client = new DirectClient((req) => channel?.sendDirect(req));
    const got: CapturedResponse[] = [];
    channel = startContentChannel(win, {
      nonce: '0123456789abcdef0123456789abcdef', origin: base, onResponse: (r) => got.push(r), onSkipped: () => {}, onInvalid: () => {}, onTooLarge: () => {},
      onDirect: (r) => client.onReply(r),
    });
    expect(await answerDirect(client, { type: DIRECT_STATUS })).toEqual({ ready: { post_shortcode: false, media_comments: false }, reasons: { post_shortcode: 'none', media_comments: 'none' } });
    expect(await answerDirect(client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'OUTRO02' })).toEqual({ error: 'NO_TEMPLATE' });
    expect(seen).toEqual([]);
    await postTemplate(win);
    expect(await answerDirect(client, { type: DIRECT_STATUS })).toEqual({ ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'none' } });
    const answer = await answerDirect(client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'OUTRO02' });
    expect(answer).toEqual({ status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json; charset=utf-8', body: POST_JSON('OUTRO02') });
    expect(seen).toHaveLength(2);
    // A captura (com os nomes do pedido) chegou ao content script; o pedido refeito, não.
    await new Promise((r) => setTimeout(r, 30));
    expect(got).toHaveLength(1);
    expect(got[0]!.request!.headers).toContain('x-csrftoken');
    expect(JSON.stringify(got)).not.toContain('SEGREDO_CSRF_INVENTADO');
    expect(client.pending).toBe(0);
  });
});

describe('trava do nonce: cabeçalho com nonce no nome só é refeito se a página o repetiu igual', () => {
  const NONCE_H = (v: string): [string, string][] => [...PAGE_HEADERS, ['X-FB-Entry-Nonce', v]];
  const reasons = async (ask: ReturnType<typeof setup>['ask']) => (await ask({ op: 'status' })).reasons;

  it('visto em 2+ pedidos com o mesmo valor: pronto, e o pedido refeito leva o mesmo valor', async () => {
    const { win, ask, call } = setup();
    await postTemplate(win, 'EXEMPLO01', { headers: NONCE_H('NONCE_INVENTADO_A') });
    expect(await reasons(ask)).toEqual({ post_shortcode: 'nonce_unseen', media_comments: 'none' });
    const n = seen.length;
    expect(await call('post_shortcode', 'OUTRO0002')).toMatchObject({ error: 'NO_TEMPLATE' });
    expect(seen.length).toBe(n);
    // Outro pedido de interesse da página (outra consulta) com o mesmo valor.
    await pageXhr(win, { method: 'POST', url: '/api/graphql', headers: [['X-FB-Friendly-Name', 'OutraConsultaQuery'], ['X-FB-Entry-Nonce', 'NONCE_INVENTADO_A']], body: 'doc_id=1' });
    expect(await reasons(ask)).toEqual({ post_shortcode: 'ok', media_comments: 'none' });
    const r = await call('post_shortcode', 'OUTRO0002');
    expect(r).toMatchObject({ status: 200 });
    expect(seen.at(-1)!.headers).toContainEqual(['X-FB-Entry-Nonce', 'NONCE_INVENTADO_A']);
    // Nada do valor sai do hook: nem no status, nem na resposta, nem nas capturas.
    expect(directJson(await ask({ op: 'status' }))).not.toContain('NONCE_INVENTADO');
    expect(directJson(r)).not.toContain('NONCE_INVENTADO');
  });

  it('valor diferente em qualquer pedido de interesse (XHR ou fetch): nonce_varies, nada é chamado', async () => {
    for (const via of ['xhr', 'fetch'] as const) {
      const win = new JSDOM('<!doctype html><html><body></body></html>', { url: base + '/perfil_inventado/' }).window as unknown as Win;
      // fetch do Node no window antes da instalação (o jsdom não tem fetch).
      if (via === 'fetch') Object.defineProperty(win, 'fetch', { configurable: true, writable: true, value: globalThis.fetch });
      const again = setupOn(win);
      await postTemplate(win, 'EXEMPLO01', { headers: NONCE_H('NONCE_INVENTADO_A') });
      await pageXhr(win, { url: '/api/v1/data/', headers: [['X-FB-Entry-Nonce', 'NONCE_INVENTADO_A']] });
      expect((await again.ask({ op: 'status' })).reasons!.post_shortcode).toBe('ok');
      if (via === 'xhr') await pageXhr(win, { url: '/api/v1/data/', headers: [['x-fb-entry-nonce', 'NONCE_INVENTADO_B']] });
      else await (win as unknown as { fetch: typeof fetch }).fetch(base + '/api/v1/data/', { headers: { 'X-FB-Entry-Nonce': 'NONCE_INVENTADO_B' } });
      expect((await again.ask({ op: 'status' })).reasons!.post_shortcode).toBe('nonce_varies');
      const n = seen.length;
      expect(await again.ask({ op: 'call', kind: 'post_shortcode', target: 'OUTRO0002' })).toMatchObject({ error: 'NO_TEMPLATE' });
      expect(seen.length).toBe(n);
      // Um modelo novo não limpa a variação (o nonce já mudou neste documento).
      await postTemplate(win, 'EXEMPLO01', { headers: NONCE_H('NONCE_INVENTADO_B') });
      expect((await again.ask({ op: 'status' })).reasons!.post_shortcode).toBe('nonce_varies');
      expect(JSON.stringify(again.captured)).not.toContain('NONCE_INVENTADO');
      expect(again.captured.some((c) => c.request?.headers.includes('x-fb-entry-nonce'))).toBe(true);
    }
  });

  it('vale para os dois kinds; outros cabeçalhos não passam pela trava', async () => {
    const { win, ask } = setup();
    await pageXhr(win, { url: '/api/v1/media/3000000000000000001/comments/?can_support_threading=true&permalink_enabled=false', headers: [...COMMENT_HEADERS, ['X-Request-Nonce', 'N1']] });
    expect((await ask({ op: 'status' })).reasons!.media_comments).toBe('nonce_unseen');
    await commentsTemplate(win);
    // O modelo mais recente não tem nonce: pronto (a variação de X-IG-WWW-Claim etc. não importa).
    expect((await ask({ op: 'status' })).reasons!.media_comments).toBe('ok');
  });
});

describe('regressão: a 1ª página de comentários como a página real a pede', () => {
  // Forma vista ao vivo (só nomes): accept, x-asbd-id, x-csrftoken, x-ig-app-id, x-ig-max-touch-points, x-ig-www-claim,
  // x-requested-with, x-web-session-id; valores inventados. A página passa o número de toques como número e manda send('').
  const REAL: [string, unknown][] = [
    ['Accept', '*/*'],
    ['X-ASBD-ID', '100001'],
    ['X-CSRFToken', 'SEGREDO_CSRF_INVENTADO'],
    ['X-IG-App-ID', '1000000000000001'],
    ['X-IG-Max-Touch-Points', 0],
    ['X-IG-WWW-Claim', 'SEGREDO_CLAIM_INVENTADO'],
    ['X-Requested-With', 'XMLHttpRequest'],
    ['X-Web-Session-ID', 'aaaaaa:bbbbbb:cccccc'],
  ];
  const real = (win: Win, body: unknown = '', headers = REAL) =>
    new Promise<number>((resolve) => {
      const x = new win.XMLHttpRequest();
      x.addEventListener('loadend', () => resolve(x.status));
      x.open('GET', '/api/v1/media/3000000000000000001_1000000001/comments/?can_support_threading=true&permalink_enabled=false', true);
      for (const [k, v] of headers) x.setRequestHeader(k, v as string);
      x.send(body as string);
    });

  it('cabeçalho numérico e send(\'\'): vira modelo; o pedido refeito manda os mesmos cabeçalhos', async () => {
    const { win, ask, call } = setup();
    expect(await real(win)).toBe(200);
    expect((await ask({ op: 'status' })).reasons).toEqual({ post_shortcode: 'none', media_comments: 'ok' });
    const page = seen.at(-1)!;
    expect(page.headers).toContainEqual(['X-IG-Max-Touch-Points', '0']);
    expect(await call('media_comments', '3000000000000000009_1000000009')).toMatchObject({ status: 200 });
    expect(seen.at(-1)!.headers).toEqual(page.headers);
    expect(seen.at(-1)!.url).toBe('/api/v1/media/3000000000000000009_1000000009/comments/?can_support_threading=true&permalink_enabled=false');
  });

  it('sem afrouxar: corpo não vazio, valor objeto, XHR de outro caminho ou com outra query continuam fora (com o motivo)', async () => {
    const { win, ask } = setup();
    await real(win, 'a=1');
    expect((await ask({ op: 'status' })).reasons!.media_comments).toBe('rejected_body');
    await real(win, '', [...REAL, ['X-Objeto', { toString: () => 'x' }]]);
    expect((await ask({ op: 'status' })).reasons!.media_comments).toBe('rejected_header');
    await commentsTemplate(win, '3000000000000000001', '?can_support_threading=true&permalink_enabled=false&min_id=1');
    expect((await ask({ op: 'status' })).reasons!.media_comments).toBe('rejected_query');
    graphql = { ...graphql };
    // Um 404 da página também não vira modelo.
    await pageXhr(win, { url: '/api/v1/media/3000000000000000001/comments/x/?can_support_threading=true&permalink_enabled=false' });
    expect((await ask({ op: 'status' })).ready!.media_comments).toBe(false);
  });
});

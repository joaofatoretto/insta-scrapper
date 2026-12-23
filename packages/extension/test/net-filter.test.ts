import { describe, expect, it } from 'vitest';
import { CAPTURE_PATH_PREFIXES, captureNatives, examineFetchArgs, examineRequest, isCaptureUrl } from '../src/net-hook';

const ORIGIN = 'https://www.instagram.com';
const BASE = ORIGIN + '/perfil_inventado/';
const n = captureNatives(globalThis as never);

describe('isCaptureUrl (filtro por URL, decidido antes de clonar)', () => {
  it('a lista de caminhos de interesse', () => {
    expect([...CAPTURE_PATH_PREFIXES]).toEqual(['/graphql/query', '/api/graphql', '/api/v1/']);
  });
  it.each([
    ['/graphql/query', true],
    ['/graphql/query/', true],
    ['/graphql/query/?query_hash=abc', true],
    ['/api/graphql', true],
    ['/api/graphql/', true],
    ['/api/v1/users/web_profile_info/?username=x', true],
    ['/api/v1/', true],
    ['/api/v1', false],
    ['/graphql/queryx', false],
    ['/api/graphqlx', false],
    ['/graphql', false],
    ['/static/bundle.js', false],
    ['/', false],
    ['/perfil_inventado/', false],
    ['/ajax/bz', false],
  ])('%s -> %s', (path, expected) => {
    expect(isCaptureUrl(ORIGIN + path, ORIGIN)).toBe(expected);
  });
  it('outras origens nunca (mesmo com o caminho certo)', () => {
    for (const url of [
      'https://instagram.com/api/v1/x/',
      'http://www.instagram.com/api/v1/x/',
      'https://www.instagram.com:444/api/v1/x/',
      'https://i.instagram.com/api/v1/x/',
      'https://www.instagram.com.evil.example/api/v1/x/',
      'https://evil.example/api/v1/x/?u=https://www.instagram.com/api/v1/',
      'https://scontent.cdninstagram.com/api/v1/x.jpg',
      'nao e url',
    ]) {
      expect(isCaptureUrl(url, ORIGIN), url).toBe(false);
    }
  });
});

describe('examineFetchArgs: URL, método, doc_id e friendly_name sem consumir nada', () => {
  const ex = (...args: unknown[]) => examineFetchArgs(args, BASE, ORIGIN, n);

  it('URL como string relativa, absoluta, objeto URL ou Request', () => {
    const none = { headers: [] };
    expect(ex('/api/v1/a/')).toEqual({ url: ORIGIN + '/api/v1/a/', method: 'GET', request: none });
    expect(ex('api/v1/a/')).toBeNull(); // relativa ao caminho da página: /perfil_inventado/api/v1/a/
    expect(ex(ORIGIN + '/api/v1/a/')).toEqual({ url: ORIGIN + '/api/v1/a/', method: 'GET', request: none });
    expect(ex(new URL(ORIGIN + '/api/v1/a/'))).toEqual({ url: ORIGIN + '/api/v1/a/', method: 'GET', request: none });
    expect(ex(new Request(ORIGIN + '/api/v1/a/', { method: 'PUT' }))).toEqual({ url: ORIGIN + '/api/v1/a/', method: 'PUT', request: none });
  });

  it('fora do filtro, ou entrada que não é string/URL/Request: null (sem chamar toString da página)', () => {
    let called = 0;
    const tricky = { toString: () => { called++; return '/api/v1/a/'; } };
    expect(ex('/static/x.js')).toBeNull();
    expect(ex('https://evil.example/api/v1/a/')).toBeNull();
    expect(ex(tricky)).toBeNull();
    expect(ex(undefined)).toBeNull();
    expect(called).toBe(0);
  });

  it('método do init (minúsculo vira maiúsculo); init com getter não é lido', () => {
    expect(ex('/api/v1/a/', { method: 'post' })).toMatchObject({ method: 'POST' });
    let read = 0;
    const init = { get method() { read++; return 'DELETE'; } };
    expect(ex('/api/v1/a/', init)).toMatchObject({ method: 'GET' });
    expect(read).toBe(0);
  });

  it('friendly name do header em objeto, array de pares ou Headers (qualquer caixa), e de Request.headers', () => {
    const H = 'X-FB-Friendly-Name';
    expect(ex('/graphql/query', { headers: { [H]: 'ObjetoQuery' } })).toMatchObject({ friendlyName: 'ObjetoQuery' });
    expect(ex('/graphql/query', { headers: [['x-fb-friendly-name', 'ArrayQuery']] })).toMatchObject({ friendlyName: 'ArrayQuery' });
    expect(ex('/graphql/query', { headers: new Headers({ [H]: 'HeadersQuery' }) })).toMatchObject({ friendlyName: 'HeadersQuery' });
    expect(ex(new Request(ORIGIN + '/graphql/query', { headers: { [H]: 'RequestQuery' } }))).toMatchObject({ friendlyName: 'RequestQuery' });
    // init.headers substitui os do Request (como no fetch).
    expect(ex(new Request(ORIGIN + '/graphql/query', { headers: { [H]: 'A' } }), { headers: { [H]: 'B' } })).toMatchObject({ friendlyName: 'B' });
  });

  it('doc_id e friendly name do corpo: string urlencoded, JSON, URLSearchParams e FormData', () => {
    expect(ex('/graphql/query', { method: 'POST', body: 'doc_id=111&fb_api_req_friendly_name=StringQuery&variables=%7B%7D' })).toEqual({
      url: ORIGIN + '/graphql/query', method: 'POST', docId: '111', friendlyName: 'StringQuery',
      request: { headers: [], fields: ['doc_id', 'fb_api_req_friendly_name', 'variables'], variables: [] },
    });
    expect(ex('/graphql/query', { method: 'POST', body: JSON.stringify({ doc_id: 222, fb_api_req_friendly_name: 'JsonQuery' }) })).toMatchObject({ docId: '222', friendlyName: 'JsonQuery' });
    expect(ex('/graphql/query', { method: 'POST', body: new URLSearchParams({ doc_id: '333', fb_api_req_friendly_name: 'UspQuery' }) })).toMatchObject({ docId: '333', friendlyName: 'UspQuery' });
    const fd = new FormData();
    fd.set('doc_id', '444');
    fd.set('fb_api_req_friendly_name', 'FormQuery');
    expect(ex('/graphql/query', { method: 'POST', body: fd })).toMatchObject({ docId: '444', friendlyName: 'FormQuery' });
  });

  it('da query string; prioridade: header > corpo > query', () => {
    expect(ex('/graphql/query/?doc_id=555&fb_api_req_friendly_name=QsQuery')).toMatchObject({ docId: '555', friendlyName: 'QsQuery' });
    expect(
      ex('/graphql/query/?doc_id=1&fb_api_req_friendly_name=Q1', {
        method: 'POST',
        headers: { 'x-fb-friendly-name': 'HeaderVence' },
        body: 'doc_id=2&fb_api_req_friendly_name=CorpoPerde',
      }),
    ).toMatchObject({ docId: '2', friendlyName: 'HeaderVence' });
    expect(ex('/graphql/query/?doc_id=1&fb_api_req_friendly_name=Q1', { method: 'POST', body: 'doc_id=2&fb_api_req_friendly_name=CorpoVence' })).toMatchObject({
      docId: '2', friendlyName: 'CorpoVence',
    });
  });

  it('valores fora do formato são omitidos (e não sobrescrevem um válido de menor prioridade)', () => {
    expect(ex('/graphql/query/?doc_id=9', { method: 'POST', body: 'doc_id=ab%20cd&fb_api_req_friendly_name=%3Cscript%3E' })).toEqual({
      url: ORIGIN + '/graphql/query/?doc_id=9', method: 'POST', docId: '9',
      request: { headers: [], fields: ['doc_id', 'fb_api_req_friendly_name'] },
    });
  });

  it('Request com corpo: o corpo nunca é lido (fica sem doc_id) e o Request continua utilizável', async () => {
    const req = new Request(ORIGIN + '/graphql/query', { method: 'POST', body: 'doc_id=777' });
    // Os nomes dos cabeçalhos do Request (o content-type que o próprio Request pôs), nunca os campos do corpo dele.
    expect(ex(req)).toEqual({ url: ORIGIN + '/graphql/query', method: 'POST', request: { headers: ['content-type'] } });
    expect(req.bodyUsed).toBe(false);
    expect(await req.text()).toBe('doc_id=777');
  });

  it('URL longa demais ou método estranho: skip (de interesse, mas não guardável)', () => {
    expect(ex('/api/v1/a/?q=' + 'x'.repeat(20_000))).toBe('skip');
    expect(ex('/api/v1/a/', { method: 'M-SEARCH' })).toBe('skip');
  });

  it('examineRequest (XHR): método e URL do open', () => {
    expect(examineRequest({ url: '/api/v1/a/?doc_id=5', method: 'get', headers: undefined, body: undefined }, BASE, ORIGIN, n)).toEqual({ url: ORIGIN + '/api/v1/a/?doc_id=5', method: 'GET', docId: '5', request: { headers: [] } });
    expect(examineRequest({ url: 42, method: 'GET', headers: undefined, body: undefined }, BASE, ORIGIN, n)).toBeNull();
  });
});

describe('nomes do pedido no fetch (sessão 2.6: só nomes, nunca valores)', () => {
  const ex = (...args: unknown[]) => examineFetchArgs(args, BASE, ORIGIN, n) as { request: unknown } | null;
  const SECRET = 'SEGREDO_INVENTADO';

  it('cabeçalhos de objeto, array de pares, Headers e Request: minúsculas, ordenados, sem repetidos', () => {
    const want = { headers: ['x-csrftoken', 'x-fb-friendly-name', 'x-ig-app-id'] };
    const obj = { 'X-IG-App-ID': '1', 'X-CSRFToken': SECRET, 'X-FB-Friendly-Name': 'Q' };
    expect(ex('/api/v1/a/', { headers: obj })!.request).toEqual(want);
    expect(ex('/api/v1/a/', { headers: Object.entries(obj) })!.request).toEqual(want);
    expect(ex('/api/v1/a/', { headers: new Headers(obj) })!.request).toEqual(want);
    expect(ex(new Request(ORIGIN + '/api/v1/a/', { headers: obj }))!.request).toEqual(want);
    expect(ex('/api/v1/a/', { headers: [['X-A', '1'], ['x-a', '2']] })!.request).toEqual({ headers: ['x-a'] });
    expect(JSON.stringify(ex('/api/v1/a/', { headers: obj }))).not.toContain(SECRET);
  });

  it('cabeçalho com getter não é lido; nomes fora do padrão ficam de fora', () => {
    let read = 0;
    const headers = { get 'x-getter'() { read++; return 'v'; }, 'x_sublinhado': '1', 'x-ok': '1' };
    expect(ex('/api/v1/a/', { headers })!.request).toEqual({ headers: ['x-ok'] });
    expect(read).toBe(0);
  });

  it('campos do corpo (string urlencoded, URLSearchParams, FormData) na ordem e chaves de variables; JSON só variables', () => {
    const vars = JSON.stringify({ shortcode: 'EXEMPLO01', first: 12 });
    const want = { headers: [], fields: ['av', 'fb_dtsg', 'variables', 'doc_id'], variables: ['shortcode', 'first'] };
    const body = new URLSearchParams({ av: '1', fb_dtsg: SECRET, variables: vars, doc_id: '2' });
    expect(ex('/api/graphql', { method: 'POST', body: body.toString() })!.request).toEqual(want);
    expect(ex('/api/graphql', { method: 'POST', body })!.request).toEqual(want);
    const fd = new FormData();
    for (const [k, v] of body) fd.append(k, v);
    expect(ex('/api/graphql', { method: 'POST', body: fd })!.request).toEqual(want);
    expect(ex('/api/graphql', { method: 'POST', body: JSON.stringify({ doc_id: '2', variables: { a: 1, b: 2 } }) })!.request).toEqual({ headers: [], variables: ['a', 'b'] });
    expect(JSON.stringify(ex('/api/graphql', { method: 'POST', body }))).not.toContain(SECRET);
  });

  it('variables da query string num GET; variables que não é objeto JSON fica de fora', () => {
    expect(ex('/graphql/query/?doc_id=1&variables=' + encodeURIComponent('{"id":"1","first":12}'))!.request).toEqual({ headers: [], variables: ['id', 'first'] });
    expect(ex('/api/graphql', { method: 'POST', body: 'variables=%5B1%5D' })!.request).toEqual({ headers: [], fields: ['variables'] });
    expect(ex('/api/graphql', { method: 'POST', body: 'variables=nao-json' })!.request).toEqual({ headers: [], fields: ['variables'] });
  });

  it('targetId (sessão 4.4): só o id numérico, só da variável e das consultas da lista', () => {
    const post = (name: string, variables: unknown) =>
      ex('/api/graphql', { method: 'POST', headers: { 'X-FB-Friendly-Name': name }, body: new URLSearchParams({ fb_dtsg: SECRET, variables: JSON.stringify(variables) }) }) as { targetId?: string };
    expect(post('PolarisProfileSuggestedUsersWithPreloadableQuery', { module: 'profile', target_id: '1000000001' }).targetId).toBe('1000000001');
    expect(post('PolarisProfileTaggedTabContentQuery', { count: 12, user_id: '1000000001' }).targetId).toBe('1000000001');
    expect(post('PolarisProfileTaggedTabContentQuery_connection', { after: 'cursor', user_id: '1000000002' }).targetId).toBe('1000000002');
    // Outra consulta, a variável de outra consulta, ou um valor que não é só dígitos: nada.
    expect(post('PolarisProfilePageContentQuery', { id: '1000000001', user_id: '1000000001', target_id: '1000000001' })).not.toHaveProperty('targetId');
    expect(post('PolarisProfileSuggestedUsersWithPreloadableQuery', { user_id: '1000000001' })).not.toHaveProperty('targetId');
    for (const bad of ['conta_exemplo', '12 3', '', 1000000001, null, { a: 1 }, '1'.repeat(33)]) {
      expect(post('PolarisProfileTaggedTabContentQuery', { user_id: bad }), JSON.stringify(bad)).not.toHaveProperty('targetId');
    }
    expect(post('constructor', { user_id: '1' })).not.toHaveProperty('targetId');
    expect(ex('/api/graphql', { method: 'POST', headers: { 'X-FB-Friendly-Name': 'PolarisProfileTaggedTabContentQuery' }, body: 'variables=nao-json' })).not.toHaveProperty('targetId');
  });

  it('teto de nomes por lista', () => {
    const headers = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['x-h' + String(i).padStart(2, '0'), '1']));
    const body = Array.from({ length: 80 }, (_, i) => 'f' + i + '=1').join('&');
    const r = ex('/api/graphql', { method: 'POST', headers, body })!.request as { headers: string[]; fields: string[] };
    expect(r.headers).toHaveLength(64);
    expect(r.fields).toHaveLength(64);
    expect(r.fields[0]).toBe('f0');
  });
});

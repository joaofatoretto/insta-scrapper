import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ENDPOINT_WORDS, NAVIGATE_BLOCKED_PATHS, bodyShape, endpointOf, isBlockedPath, isFieldName, mergeShapes, navigableUrl,
  parseCapturedBody, sameDestination, shapeOf,
} from '../src/index';
import { canonicalPath, isPathWithin } from '../src/node';

// Payload inventado: cada valor é marcado com VALOR_ para provar que nenhum aparece na forma.
const PAYLOAD = {
  data: {
    user: {
      username: 'VALOR_handle_inventado',
      full_name: 'VALOR_Nome Inventado',
      biography: 'VALOR_bio com e-mail valor.inventado@example.com e https://valor.example/link',
      follower_count: 987654321,
      ratio: 0.123456789,
      is_private: true,
      profile_pic_url: 'https://valor.example/VALOR_foto.jpg',
      edges: [
        { node: { id: '31415926535', caption: 'VALOR_legenda 1', like_count: 11 } },
        { node: { id: '27182818284', caption: 'VALOR_legenda 2', like_count: 22, extra_field: null } },
      ],
      by_id: { '123456789': { name: 'VALOR_a' }, '987654321': { name: 'VALOR_b' } },
      'VALOR_chave com espaço': 1,
      user_31415926: 'VALOR_x',
    },
  },
  status: 'VALOR_ok',
};

const VALUE_MARKERS = ['VALOR', 'inventado', 'example', '987654321', '0.123', '31415926535', '27182818284', '123456789', 'true'];

describe('shapeOf: só forma, nunca valores', () => {
  it('troca cada valor por tipo e tamanho; chaves ordenadas; nenhum valor aparece', () => {
    const s = shapeOf(PAYLOAD);
    const json = JSON.stringify(s);
    for (const v of VALUE_MARKERS) expect(json, v).not.toContain(v);
    expect(s).toMatchObject({ type: 'object', keys: { data: { type: 'object' }, status: { type: 'string', length: 8 } } });
    const user = (s as any).keys.data.keys.user;
    expect(Object.keys(user.keys)).toEqual([...Object.keys(user.keys)].sort());
    expect(user.keys.follower_count).toEqual({ type: 'integer' });
    expect(user.keys.ratio).toEqual({ type: 'number' });
    expect(user.keys.is_private).toEqual({ type: 'boolean' });
    expect(user.keys.username).toEqual({ type: 'string', length: 'VALOR_handle_inventado'.length });
    // Lista: tamanho e a forma mesclada dos itens; campo que falta num item fica em optional.
    expect(user.keys.edges).toMatchObject({ type: 'array', length: 2, items: { type: 'object', keys: { node: { type: 'object', optional: ['extra_field'] } } } });
    expect(user.keys.edges.items.keys.node.keys.caption).toEqual({ type: 'string', length: 15 });
    // Chaves que parecem dado (ids, com espaço, com sequência longa de dígitos) viram um marcador com contagem e forma mesclada.
    expect(user.keys.by_id).toEqual({ type: 'object', keys: {}, dataKeys: { count: 2, value: { type: 'object', keys: { name: { type: 'string', length: 7 } } } } });
    expect(user.dataKeys.count).toBe(2);
    expect(Object.keys(user.keys)).not.toContain('user_31415926');
  });

  it('isFieldName: identificador simples até 64, sem sequência longa de dígitos', () => {
    for (const k of ['id', 'edge_owner_to_timeline_media', 'image_versions2', '__typename', 'v1']) expect(isFieldName(k), k).toBe(true);
    for (const k of ['123', '1abc', 'a b', 'a-b', 'x'.repeat(65), 'user_1234', 'perfil.inventado', '']) expect(isFieldName(k), k).toBe(false);
  });

  it('mescla: integer+number = number; tipos diferentes = union; faixas de tamanho', () => {
    expect(shapeOf([1, 2.5])).toEqual({ type: 'array', length: 2, items: { type: 'number' } });
    expect(shapeOf(['ab', 'abcd'])).toEqual({ type: 'array', length: 2, items: { type: 'string', length: { min: 2, max: 4 } } });
    expect(shapeOf([1, 'a', null, 'abc'])).toEqual({
      type: 'array',
      length: 4,
      items: { type: 'union', of: [{ type: 'integer' }, { type: 'null' }, { type: 'string', length: { min: 1, max: 3 } }] },
    });
    expect(shapeOf([[], [1, 2]])).toEqual({ type: 'array', length: 2, items: { type: 'array', length: { min: 0, max: 2 }, items: { type: 'integer' } } });
    expect(mergeShapes({ type: 'truncated', reason: 'depth' }, { type: 'integer' })).toEqual({
      type: 'union', of: [{ type: 'integer' }, { type: 'truncated', reason: 'depth' }],
    });
  });

  it('tetos: amostra de itens, profundidade, campos por objeto e nós no total', () => {
    const long = Array.from({ length: 1_000 }, (_, i) => ({ ['k' + (i % 3)]: 'VALOR_' + i }));
    const s = shapeOf(long, { arraySample: 5 }) as any;
    expect(s).toMatchObject({ type: 'array', length: 1_000, sampled: 5 });
    let deep: unknown = 'VALOR_fundo';
    for (let i = 0; i < 50; i++) deep = { a: deep };
    expect(JSON.stringify(shapeOf(deep, { maxDepth: 5 }))).toContain('"reason":"depth"');
    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['campo_' + i, i]));
    const w = shapeOf(wide, { maxKeys: 10 }) as any;
    expect(Object.keys(w.keys)).toHaveLength(10);
    expect(w.omittedKeys).toBe(290);
    const big = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['c' + i, Array.from({ length: 50 }, () => ({ x: [1, { y: 'VALOR' }] }))]));
    const t = JSON.stringify(shapeOf(big, { maxNodes: 200 }));
    expect(t).toContain('"reason":"size"');
    expect(t.length).toBeLessThan(40_000);
    expect(t).not.toContain('VALOR');
  });
});

describe('parseCapturedBody e bodyShape', () => {
  it('JSON comum, com prefixo for (;;);, NDJSON (GraphQL em partes) e ilegível', () => {
    expect(parseCapturedBody('{"a":1}')).toEqual({ format: 'json', prefixed: false, value: { a: 1 } });
    expect(parseCapturedBody('for (;;);{"a":1}')).toEqual({ format: 'json', prefixed: true, value: { a: 1 } });
    expect(parseCapturedBody('  for(;;);  [1]')).toMatchObject({ format: 'json', prefixed: true });
    expect(parseCapturedBody('{"data":{"x":"VALOR_1"}}\n{"label":"VALOR_2","data":{}}\r\n')).toMatchObject({ format: 'ndjson', parts: [{}, {}] });
    expect(parseCapturedBody('<html>VALOR</html>')).toEqual({ format: 'unparsable', prefixed: false, length: 18 });
    expect(parseCapturedBody('{"a":1}\nnão json')).toMatchObject({ format: 'unparsable' });
  });
  it('bodyShape não leva valores, em nenhum formato', () => {
    const nd = 'for (;;);' + JSON.stringify(PAYLOAD) + '\n' + JSON.stringify({ path: ['VALOR_p'], data: { email: 'valor.inventado@example.com' } });
    for (const text of [JSON.stringify(PAYLOAD), 'for (;;);' + JSON.stringify(PAYLOAD), nd, 'VALOR_texto ilegível']) {
      // A forma não leva valores (o prefixed: true é metadado do corpo, não valor).
      const json = JSON.stringify(bodyShape(text).shape ?? null);
      for (const v of VALUE_MARKERS) expect(json, v).not.toContain(v);
    }
    expect(bodyShape(nd)).toMatchObject({ format: 'ndjson', prefixed: true, shape: { type: 'array', length: 2 } });
    expect(bodyShape('VALOR')).toEqual({ format: 'unparsable', prefixed: false });
  });
});

describe('endpointOf: caminho redigido e só nomes da query', () => {
  it.each([
    ['https://www.instagram.com/api/v1/users/web_profile_info/?username=perfil_inventado', '/api/v1/users/web_profile_info/?username'],
    ['https://www.instagram.com/api/v1/feed/user/31415926535/?count=12&max_id=QVFAbc', '/api/v1/feed/user/:id/?count&max_id'],
    ['https://www.instagram.com/api/v1/media/27182818284_1234/comments/?can_support_threading=true', '/api/v1/media/:seg/comments/?can_support_threading'],
    ['https://www.instagram.com/perfil_inventado/', '/:seg/'],
    ['https://www.instagram.com/api/v1/users/perfil.inventado/usernameinfo/', '/api/v1/users/:seg/usernameinfo/'],
    ['https://www.instagram.com/graphql/query', '/graphql/query'],
    ['https://www.instagram.com/api/graphql?doc_id=1&variables=%7B%22u%22%3A%22x%22%7D', '/api/graphql?doc_id&variables'],
    ['https://www.instagram.com/api/v1/x/?a=1&a=2&nome%20estranho=3&valor.inventado@example.com=4', '/api/v1/:seg/?:param&a'],
    ['nao e url', ':url'],
    // Palavras vistas na sondagem da sessão 1.3.
    ['https://www.instagram.com/api/v1/web/fxcal/ig_sso_users/', '/api/v1/web/fxcal/ig_sso_users/'],
    [
      'https://www.instagram.com/api/v1/discover/topical_explore/?is_nonpersonalized_explore=true&is_prefetch=false&module=explore_popular',
      '/api/v1/discover/topical_explore/?is_nonpersonalized_explore&is_prefetch&module',
    ],
    ['https://www.instagram.com/api/v1/media/3000000000000000001/comments/7000000001/child_comments/?min_id=x&paging_direction=y', '/api/v1/media/:id/comments/:id/child_comments/?min_id&paging_direction'],
    ['https://www.instagram.com/api/v1/friendships/1000000001/following/?count=12&max_id=12', '/api/v1/friendships/:id/following/?count&max_id'],
    ['https://www.instagram.com/api/v1/friendships/show_many/', '/api/v1/friendships/show_many/'],
  ])('%s -> %s', (url, expected) => {
    expect(endpointOf(url)).toBe(expected);
  });
  it('a lista de palavras é só de palavras simples', () => {
    for (const w of ENDPOINT_WORDS) expect(w).toMatch(/^[a-z0-9_]+$/);
  });
});

describe('navegação: URLs permitidas e destino', () => {
  it('navigableUrl: só https://www.instagram.com, sem credenciais nem porta, fora dos bloqueados', () => {
    expect(navigableUrl('https://www.instagram.com/perfil_inventado/')).toBe('https://www.instagram.com/perfil_inventado/');
    expect(navigableUrl('https://www.instagram.com/explore/?x=1')).toBe('https://www.instagram.com/explore/?x=1');
    for (const bad of [
      'http://www.instagram.com/',
      'https://instagram.com/',
      'https://www.instagram.com:444/',
      'https://user:pw@www.instagram.com/',
      'https://www.instagram.com.evil.example/',
      'https://evil.example/https://www.instagram.com/',
      'javascript:alert(1)',
      'https://www.instagram.com/accounts/logout/',
      'https://www.instagram.com/accounts/logout',
      'https://www.instagram.com/ACCOUNTS/LOGOUT/',
      'https://www.instagram.com/accounts/%6Cogout/',
      'https://www.instagram.com//accounts//logout/',
      'https://www.instagram.com/accounts/remove/request/permanent/',
      'https://www.instagram.com/accounts/password/change/',
      'https://www.instagram.com/challenge/',
      'https://www.instagram.com/%E0%A4%A/',
      'x'.repeat(3_000),
      // Casos do revisor: redirecionamento na query, ? codificado, barra invertida, codificação dupla.
      'https://www.instagram.com/accounts/login/?next=%2Faccounts%2Flogout%2F',
      'https://www.instagram.com/accounts/logout%3F',
      'https://www.instagram.com/accounts%5Clogout',
      'https://www.instagram.com/accounts/%256Cogout',
      'https://www.instagram.com/accounts/%25256Cogout/',
      'https://www.instagram.com/accounts/logout.',
      'https://www.instagram.com/accounts/logout;x',
      'https://www.instagram.com/x/%2e%2e/accounts/logout',
      'https://www.instagram.com/accounts%2Flogout',
      'https://www.instagram.com/explore/?u=https%3A%2F%2Fwww.instagram.com%2Faccounts%2Flogout%2F',
      'https://www.instagram.com/explore/?qualquer=%2Fchallenge%2Faction%2F',
      'https://www.instagram.com/explore/?next=accounts/logout',
      'https://www.instagram.com/explore/?next=%2Fexplore%2F%3Fnext%3D%252Faccounts%252Flogout',
      'https://www.instagram.com/%25%25%25%25%25%25%25%25%25%25/',
    ]) {
      expect(navigableUrl(bad), bad).toBeNull();
    }
    expect(NAVIGATE_BLOCKED_PATHS).toContain('/accounts/logout');
    expect(isBlockedPath('/accounts/logoutx')).toBe(false);
    // Continuam permitidas: login com next inofensivo, query com valores comuns, caminhos parecidos.
    for (const ok of [
      'https://www.instagram.com/accounts/login/?next=%2Fexplore%2F',
      'https://www.instagram.com/explore/search/?q=logout',
      'https://www.instagram.com/accounts/logout_inventado/',
      'https://www.instagram.com/challenges_inventados/',
      'https://www.instagram.com/explore/?u=https%3A%2F%2Fwww.instagram.com%2Fexplore%2F',
    ]) {
      expect(navigableUrl(ok), ok).not.toBeNull();
    }
  });
  it('sameDestination: barra final indiferente; query só conta se o destino tiver; fragmento não conta', () => {
    const IG = 'https://www.instagram.com';
    expect(sameDestination(IG + '/perfil_inventado', IG + '/perfil_inventado/')).toBe(true);
    expect(sameDestination(IG + '/perfil_inventado/?igsh=x', IG + '/perfil_inventado/')).toBe(true);
    expect(sameDestination(IG + '/explore/search/?q=a&b=2', IG + '/explore/search/?b=2&q=a')).toBe(true);
    expect(sameDestination(IG + '/explore/search/?q=a', IG + '/explore/search/?q=b')).toBe(false);
    expect(sameDestination(IG + '/explore/search/', IG + '/explore/search/?q=b')).toBe(false);
    expect(sameDestination(IG + '/a/#x', IG + '/a/')).toBe(true);
    expect(sameDestination(IG + '/a/b/', IG + '/a/')).toBe(false);
    expect(sameDestination('https://evil.example/a/', IG + '/a/')).toBe(false);
    expect(sameDestination(IG + '/', IG)).toBe(true);
  });
});

describe('isPathWithin e canonicalPath', () => {
  it('dentro, igual, fora e com link simbólico', () => {
    expect(isPathWithin('/a/b', '/a')).toBe(true);
    expect(isPathWithin('/a', '/a/')).toBe(true);
    expect(isPathWithin('/ab', '/a')).toBe(false);
    expect(isPathWithin('/x', '/')).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'insta-path-'));
    try {
      symlinkSync(dir, join(dir, 'link'));
      expect(canonicalPath(join(dir, 'link', 'nao', 'existe'))).toBe(join(canonicalPath(dir), 'nao', 'existe'));
      expect(isPathWithin(canonicalPath(join(dir, 'link', 'x')), canonicalPath(dir))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

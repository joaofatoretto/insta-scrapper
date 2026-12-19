import { describe, expect, it } from 'vitest';
import { netEntrySchema, netFilterSchema } from '@insta/shared';
import { compileFilter, parseNetFilter, validateCapturedResponse } from '../src/net-validate';
import { parseNetListRequest, parseNetWaitRequest, NET_LIST, NET_WAIT } from '../src/messages';

const ORIGIN = 'https://www.instagram.com';
// Entrada inventada.
const GOOD = {
  kind: 'xhr' as const,
  method: 'POST',
  url: ORIGIN + '/graphql/query',
  status: 200,
  docId: '1234567890',
  friendlyName: 'InventadaQuery',
  startedAt: 10,
  endedAt: 20,
  body: '{"data":{}}',
};

describe('validateCapturedResponse (validador estrito do content script)', () => {
  it('aceita a entrada certa e devolve só os campos conhecidos', () => {
    expect(validateCapturedResponse(GOOD, ORIGIN)).toEqual(GOOD);
    const { docId: _d, friendlyName: _f, ...minimal } = GOOD;
    expect(validateCapturedResponse(minimal, ORIGIN)).toEqual(minimal);
  });

  const bad: [string, unknown][] = [
    ['não objeto', 'x'],
    ['null', null],
    ['array', [GOOD]],
    ['chave desconhecida', { ...GOOD, extra: 1 }],
    ['kind', { ...GOOD, kind: 'ws' }],
    ['método minúsculo', { ...GOOD, method: 'post' }],
    ['método longo', { ...GOOD, method: 'A'.repeat(17) }],
    ['outra origem', { ...GOOD, url: 'https://evil.example/graphql/query' }],
    ['origem parecida', { ...GOOD, url: ORIGIN + '.evil.example/x' }],
    ['URL longa', { ...GOOD, url: ORIGIN + '/' + 'a'.repeat(20_000) }],
    ['status texto', { ...GOOD, status: '200' }],
    ['status fora', { ...GOOD, status: 1_000 }],
    ['status fracionário', { ...GOOD, status: 200.5 }],
    ['docId com espaço', { ...GOOD, docId: '12 34' }],
    ['docId número', { ...GOOD, docId: 1234 }],
    ['friendlyName com <', { ...GOOD, friendlyName: '<script>' }],
    ['tempo negativo', { ...GOOD, startedAt: -1 }],
    ['fim antes do início', { ...GOOD, endedAt: 5 }],
    ['tempo NaN', { ...GOOD, endedAt: Number.NaN }],
    ['corpo não texto', { ...GOOD, body: { a: 1 } }],
    ['corpo grande', { ...GOOD, body: 'x'.repeat(2 * 1024 * 1024 + 1) }],
    ['sem corpo', { ...GOOD, body: undefined }],
    // O main world nunca pode criar uma entrada embedded (só o content script lê o HTML).
    ['kind embedded vindo do main world', { ...GOOD, kind: 'embedded' }],
  ];
  it.each(bad)('recusa: %s', (_name, raw) => {
    expect(validateCapturedResponse(raw, ORIGIN)).toBeNull();
  });

  it('concorda com o netEntrySchema do protocolo (o que o daemon confere)', () => {
    expect(netEntrySchema.safeParse({ seq: 1, ...GOOD }).success).toBe(true);
    for (const [name, raw] of bad) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      // Chave desconhecida: o schema do daemon só a descarta; o validador do content script recusa.
      if (name === 'chave desconhecida') continue;
      // embedded é válido no protocolo (o content script o cria); só o canal do main world o recusa.
      if (name === 'kind embedded vindo do main world') {
        expect(netEntrySchema.safeParse({ seq: 1, ...raw }).success).toBe(true);
        continue;
      }
      expect(netEntrySchema.safeParse({ seq: 1, ...raw }).success, name).toBe(false);
    }
  });
});

describe('parseNetFilter', () => {
  const ok: unknown[] = [
    {},
    { path: '/api/v1/' },
    { pathRegex: '^/graphql/query$' },
    { docId: '123' },
    { friendlyName: 'Q', method: 'post', kind: 'fetch' },
    { kind: 'embedded' },
    { kind: 'embedded', path: '/p/' },
  ];
  const bad: unknown[] = [
    null,
    'x',
    { path: 'api/v1' },
    { path: '' },
    { path: '/' + 'a'.repeat(300) },
    { pathRegex: '(' },
    { pathRegex: 'a'.repeat(300) },
    { docId: 'a b' },
    { friendlyName: 1 },
    { method: 'GET1' },
    { kind: 'ws' },
    { kind: 'EMBEDDED' },
    { kind: 1 },
    { outro: 1 },
  ];
  it('aceita e rejeita os mesmos filtros que o netFilterSchema; method em maiúsculas', () => {
    for (const f of ok) {
      expect(parseNetFilter(f)).toEqual(netFilterSchema.parse(f));
    }
    expect(parseNetFilter({ method: 'post' })).toEqual({ method: 'POST' });
    for (const f of bad) {
      expect(parseNetFilter(f)).toBeNull();
      expect(netFilterSchema.safeParse(f).success).toBe(false);
    }
  });

  it('compileFilter: todos os campos presentes precisam casar; filtro vazio casa com tudo', () => {
    const e = { seq: 1, ...GOOD, url: ORIGIN + '/graphql/query?x=1' };
    expect(compileFilter({})(e)).toBe(true);
    expect(compileFilter({ path: '/graphql/' })(e)).toBe(true);
    expect(compileFilter({ path: '/graphql/query', docId: '1234567890', friendlyName: 'InventadaQuery', method: 'POST', kind: 'xhr' })(e)).toBe(true);
    expect(compileFilter({ path: '/graphql/query', kind: 'fetch' })(e)).toBe(false);
    expect(compileFilter({ kind: 'embedded' })(e)).toBe(false);
    expect(compileFilter({ kind: 'embedded', path: '/p/' })({ ...e, kind: 'embedded', url: ORIGIN + '/p/EXEMPLO05/' })).toBe(true);
    expect(compileFilter({ docId: '1' })(e)).toBe(false);
    // A regex testa só o pathname (a query string não conta).
    expect(compileFilter({ pathRegex: '^/graphql/query$' })(e)).toBe(true);
    expect(compileFilter({ pathRegex: 'x=1' })(e)).toBe(false);
  });
});

describe('pedidos do service worker ao content script', () => {
  it('NET_LIST e NET_WAIT validados', () => {
    expect(parseNetListRequest({ type: NET_LIST })).toEqual({ type: NET_LIST });
    expect(parseNetListRequest({ type: NET_LIST, afterSeq: 3, pageId: 'a'.repeat(32), limit: 5, maxBytes: 100 })).toEqual({
      type: NET_LIST, afterSeq: 3, pageId: 'a'.repeat(32), limit: 5, maxBytes: 100,
    });
    expect(parseNetListRequest({ type: NET_WAIT })).toBeNull();
    expect(parseNetWaitRequest({ type: NET_WAIT, filter: { method: 'get' }, timeoutMs: 100 })).toEqual({ type: NET_WAIT, filter: { method: 'GET' }, timeoutMs: 100 });
    expect(parseNetWaitRequest({ type: NET_WAIT, filter: {}, timeoutMs: 0 })).toBeNull();
    expect(parseNetWaitRequest({ type: NET_WAIT, filter: {}, timeoutMs: 100, afterSeq: 1.5 })).toBeNull();
    expect(parseNetWaitRequest({ type: NET_WAIT, timeoutMs: 100 })).toBeNull();
  });
});

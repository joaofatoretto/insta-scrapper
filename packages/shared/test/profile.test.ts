// Perfil de uma conta (sessão 2.1): normalização do handle, schemas de profile_get e a entrada da tool get_profile.
// Handles e ids inventados.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ErrorCode, MCP_PROFILE_TOOL_INPUT, Method, PROFILE_FIELDS, PROFILE_MAX_HANDLES, PROFILE_RESERVED_SEGMENTS, PROFILE_UNTRUSTED_NOTICE, UNTRUSTED_NOTICE, isErrorCode, profileGetParamsSchema, profileGetResultSchema,
  profileHandle, profileHandleFromInput, profileHandlesSchema,
} from '../src/index';

describe('perfil: handle', () => {
  it('profileHandle: forma de handle e rota de perfil; sai em minúsculas', () => {
    expect(profileHandle('conta_exemplo')).toBe('conta_exemplo');
    expect(profileHandle('Conta.Exemplo_2')).toBe('conta.exemplo_2');
    expect(profileHandle('a'.repeat(30))).toBe('a'.repeat(30));
    for (const bad of ['', 'a'.repeat(31), 'conta-exemplo', 'conta exemplo', 'cônta', '@conta', 'conta/', '.', '..']) {
      expect(profileHandle(bad), bad).toBeNull();
    }
  });

  it('profileHandle: rotas do Instagram (PROFILE_RESERVED_SEGMENTS, sem diferença de caixa) não são handles; só pontos também não', () => {
    for (const route of PROFILE_RESERVED_SEGMENTS) {
      expect(profileHandle(route), route).toBeNull();
      expect(profileHandle(route.toUpperCase()), route).toBeNull();
      expect(profileHandleFromInput('@' + route), route).toBeNull();
      expect(profileHandleFromInput('https://www.instagram.com/' + route + '/'), route).toBeNull();
    }
    expect(PROFILE_RESERVED_SEGMENTS).toEqual([
      'about', 'api', 'graphql', 'legal', 'developer', 'web', 'emails', 'session', 'oauth', 'privacy', 'directory', 'create', 'accounts',
      'challenge', 'explore', 'direct', 'stories', 'reels', 'reel', 'p', 'tv', 'ar', 'lite', 'your_activity', 'nametag', 'ajax', 'static',
      'download', 'logging',
    ]);
    for (const dots of ['.', '..', '...', '.'.repeat(30)]) expect(profileHandle(dots), dots).toBeNull();
    // Nomes parecidos com rotas, mas fora da lista, podem ser contas reais.
    for (const ok of ['about_me', 'legal.br', 'p1', 'explorer', 'help', 'settings', '.conta', 'conta.']) expect(profileHandle(ok), ok).toBe(ok);
  });

  it('profileHandleFromInput: @handle, handle e URL do perfil (com ou sem www e esquema, query, abas do perfil)', () => {
    const ok: [string, string][] = [
      ['@Conta_Exemplo', 'conta_exemplo'],
      ['conta.exemplo', 'conta.exemplo'],
      ['  conta_exemplo  ', 'conta_exemplo'],
      ['https://www.instagram.com/conta_exemplo/', 'conta_exemplo'],
      ['https://www.instagram.com/conta_exemplo', 'conta_exemplo'],
      ['https://instagram.com/Conta_Exemplo/', 'conta_exemplo'],
      ['instagram.com/conta_exemplo', 'conta_exemplo'],
      ['www.instagram.com/conta_exemplo/?igsh=inventado123', 'conta_exemplo'],
      ['https://www.instagram.com/conta_exemplo?hl=pt-br', 'conta_exemplo'],
      ['http://www.instagram.com/conta_exemplo/reels/', 'conta_exemplo'],
      ['https://www.instagram.com/conta_exemplo/tagged/#x', 'conta_exemplo'],
    ];
    for (const [input, handle] of ok) expect(profileHandleFromInput(input), input).toBe(handle);
  });

  it('profileHandleFromInput: post, outra rota, outro site, porta, usuário na URL e caracteres inválidos = null', () => {
    for (const bad of [
      '', '   ', '@', '@@conta', 'conta exemplo', 'conta-exemplo', 'https://www.instagram.com/', 'https://www.instagram.com/p/EXEMPLO01/',
      'https://www.instagram.com/reel/EXEMPLO01/', 'https://www.instagram.com/conta_exemplo/p/EXEMPLO01/', 'https://www.instagram.com/explore/',
      'https://www.instagram.com/accounts/login/', 'https://www.instagram.com/challenge/', 'https://evil.example/conta_exemplo/',
      'https://www.instagram.com.evil.example/conta_exemplo/', 'https://www.instagram.com:8443/conta_exemplo/',
      'https://usuario:senha@www.instagram.com/conta_exemplo/', 'https://www.instagram.com/conta%2Fexemplo/', 'ftp://www.instagram.com/conta_exemplo/',
      'x'.repeat(3_000),
    ]) {
      expect(profileHandleFromInput(bad), bad.slice(0, 60)).toBeNull();
    }
  });
});

describe('perfil: schemas', () => {
  it('lista de handles: minúsculas, sem repetição e na ordem; 1 a 50; handle inválido recusado', () => {
    expect(profileHandlesSchema.parse(['Conta_B', 'conta_a', 'conta_b'])).toEqual(['conta_b', 'conta_a']);
    expect(profileHandlesSchema.safeParse([]).success).toBe(false);
    expect(profileHandlesSchema.safeParse(Array.from({ length: PROFILE_MAX_HANDLES + 1 }, (_, i) => 'conta_' + i)).success).toBe(false);
    expect(profileHandlesSchema.safeParse(Array.from({ length: PROFILE_MAX_HANDLES }, (_, i) => 'conta_' + i)).success).toBe(true);
    for (const bad of [['@conta'], ['p'], ['explore'], ['conta exemplo'], [1]]) expect(profileHandlesSchema.safeParse(bad).success).toBe(false);
  });

  it('profile_get: params estritos, maxAgeMs opcional; o resultado com estados e o usuário', () => {
    expect(Method.profile_get).toBe('profile_get');
    expect(profileGetParamsSchema.parse({ handles: ['Conta_Exemplo'], maxAgeMs: 1_000 })).toEqual({ handles: ['conta_exemplo'], maxAgeMs: 1_000 });
    expect(profileGetParamsSchema.safeParse({ handles: ['conta_exemplo'], extra: 1 }).success).toBe(false);
    expect(profileGetParamsSchema.safeParse({ handles: ['conta_exemplo'], maxAgeMs: -1 }).success).toBe(false);
    const user = {
      id: '1000000001', username: 'conta_exemplo', fullName: 'Conta Exemplo', biography: 'Bio inventada', followerCount: 12345, followingCount: 321,
      mediaCount: 42, category: null, externalUrl: null, isBusiness: false, isVerified: true, isPrivate: false, profileReadAt: 1, latestPosts: ['EXEMPLO01'],
    };
    const r = profileGetResultSchema.parse({
      profiles: [
        { handle: 'conta_exemplo', state: 'fresh', code: null, readAt: 1, user },
        { handle: 'conta_inexistente', state: 'stale', code: 'NOT_FOUND', readAt: 1, user: null },
        { handle: 'nunca_vista', state: 'missing', code: null, readAt: null, user: null },
      ],
    });
    expect(r.profiles.map((p) => p.state)).toEqual(['fresh', 'stale', 'missing']);
    expect(profileGetResultSchema.safeParse({ profiles: [{ handle: 'x', state: 'velho', code: null, readAt: null, user: null }] }).success).toBe(false);
  });

  it('get_profile: entrada larga (um ou uma lista; o MCP valida) e os campos; códigos PRIVATE e PROFILE_UNAVAILABLE', () => {
    const input = z.object(MCP_PROFILE_TOOL_INPUT);
    expect(input.safeParse({ handles: '@conta_exemplo' }).success).toBe(true);
    expect(input.safeParse({ handles: ['conta_a', 'https://www.instagram.com/conta_b/'], refresh: true, fields: ['followers'], wait_s: 0 }).success).toBe(true);
    // Fora do formato larga = erro do SDK; o resto (lista vazia, 51 handles, fields e wait_s fora) é o MCP que recusa com BAD_REQUEST.
    expect(input.safeParse({ handles: 5 }).success).toBe(false);
    expect(input.safeParse({ handles: [] }).success).toBe(true);
    expect(PROFILE_FIELDS).toContain('biography');
    expect(PROFILE_FIELDS).not.toContain('handle');
    for (const f of ['handle', 'fullName', 'biography', 'category', 'externalUrl']) expect(PROFILE_UNTRUSTED_NOTICE).toContain(f);
    expect(PROFILE_UNTRUSTED_NOTICE).not.toBe(UNTRUSTED_NOTICE);
    for (const c of [ErrorCode.PRIVATE, ErrorCode.PROFILE_UNAVAILABLE, ErrorCode.NOT_FOUND, ErrorCode.NOT_LOGGED_IN]) expect(isErrorCode(c)).toBe(true);
  });
});

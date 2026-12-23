// Seguidores e seguindo (sessão 4.3): a classe de cada rolagem, o que navigate recusa, os parâmetros do connections_open e os números.
import { describe, expect, it } from 'vitest';
import {
  CONNECTION_KINDS, CONNECTION_TARGETS, Method, SCROLL_TARGETS, connectionsOpenParamsSchema, connectionsOpenResultSchema, isMethodName,
  navigableUrl, profileHandleFromInput, scrollClassOf,
} from '../src/index';
import { CONNECTIONS_MAX_TIMEOUT_MS } from '../src/constants';
import { CONNECTIONS_MAX_LIMIT, CONNECTIONS_PER_DAY, GOVERNOR_CLASS_DEFAULTS, LOCAL_HARD_CAPS } from '../src/limits';

const IG = 'https://www.instagram.com';

describe('scrollClassOf', () => {
  it('connections_scroll só nas duas listas; list_scroll em todos os outros alvos', () => {
    const own: string[] = ['profile_followers', 'profile_following'];
    for (const target of SCROLL_TARGETS) expect(scrollClassOf(target), target).toBe(own.includes(target) ? 'connections_scroll' : 'list_scroll');
    expect([...CONNECTION_KINDS]).toEqual(['followers', 'following']);
    expect(CONNECTION_TARGETS).toEqual({ followers: 'profile_followers', following: 'profile_following' });
  });
});

describe('navigate nunca vai para as listas', () => {
  it('navigableUrl recusa /<handle>/followers e /following, em qualquer escrita', () => {
    for (const path of [
      '/conta_exemplo/followers/', '/conta_exemplo/following/', '/conta_exemplo/followers', '/Conta_Exemplo/Followers/', '/conta_exemplo/FOLLOWING/',
      '/conta_exemplo/%66ollowers/', '/conta_exemplo/%2566ollowers/', '/conta_exemplo%2Ffollowing/', '/conta_exemplo//followers/', '/conta_exemplo\\followers/',
      '/conta_exemplo/followers/mutualOnly', '/conta_exemplo/following/hashtags/', '/conta_exemplo/reels/../followers/',
      '/explore/?next=/conta_exemplo/followers/', '/?next=' + encodeURIComponent(IG + '/conta_exemplo/following/'), '/conta_exemplo/?u=conta_exemplo/followers',
      '/?next=' + encodeURIComponent('/explore/?next=/conta_exemplo/followers/'),
    ]) {
      expect(navigableUrl(IG + path), path).toBeNull();
    }
  });

  it('o perfil, as abas dele e o explore continuam navegáveis', () => {
    for (const path of ['/conta_exemplo/', '/conta_exemplo/reels/', '/conta_exemplo/tagged/', '/explore/', '/followers/', '/following/', '/conta_exemplo/followers_x/', '/explore/?next=/conta_exemplo/']) {
      expect(navigableUrl(IG + path), path).not.toBeNull();
    }
  });

  it('a URL da lista ainda serve para dizer de que conta se trata', () => {
    for (const list of CONNECTION_KINDS) expect(profileHandleFromInput(IG + '/conta_exemplo/' + list + '/')).toBe('conta_exemplo');
  });
});

describe('connections_open', () => {
  const ok = { handle: 'conta_exemplo', list: 'followers', count: 31_305 };

  it('handle em minúsculas, lista, contagem e prazo', () => {
    expect(Method.connections_open).toBe('connections_open');
    expect(Method.connections_list).toBe('connections_list');
    expect(isMethodName('connections_open')).toBe(true);
    expect(connectionsOpenParamsSchema.parse({ ...ok, handle: 'Conta_Exemplo' })).toEqual(ok);
    expect(connectionsOpenParamsSchema.parse({ ...ok, list: 'following', count: 0, timeoutMs: CONNECTIONS_MAX_TIMEOUT_MS })).toMatchObject({ list: 'following', count: 0 });
  });

  it('o resto é recusado, também campos a mais', () => {
    for (const bad of [
      {}, { ...ok, handle: 'a/b' }, { ...ok, handle: '@conta_exemplo' }, { ...ok, handle: '' }, { ...ok, list: 'likers' }, { ...ok, count: -1 }, { ...ok, count: 1.5 },
      { ...ok, count: '1' }, { handle: ok.handle, list: ok.list }, { ...ok, timeoutMs: 0 }, { ...ok, timeoutMs: CONNECTIONS_MAX_TIMEOUT_MS + 1 }, { ...ok, url: IG }, { ...ok, force: true },
    ]) {
      expect(connectionsOpenParamsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('o resultado só tem pageId, visible e ms', () => {
    const out = { pageId: 'a'.repeat(32), visible: true, ms: 1_200 };
    expect(connectionsOpenResultSchema.parse({ ...out, extra: 'x' })).toEqual(out);
    expect(connectionsOpenResultSchema.safeParse({ ...out, pageId: 'x' }).success).toBe(false);
  });
});

describe('os números de connections_scroll', () => {
  it('padrões 30/h e 60/dia, tetos absolutos 60 e 120, mais calmo que list_scroll', () => {
    const d = GOVERNOR_CLASS_DEFAULTS.connections_scroll;
    expect([d.perHour, d.perDay]).toEqual([30, 60]);
    expect(LOCAL_HARD_CAPS.connections_scroll).toEqual({ perHour: 60, perDay: 120 });
    expect(d.pause.medianMs).toBeGreaterThan(GOVERNOR_CLASS_DEFAULTS.list_scroll.pause.medianMs);
    expect([CONNECTIONS_PER_DAY, CONNECTIONS_MAX_LIMIT]).toEqual([500, 200]);
  });
});

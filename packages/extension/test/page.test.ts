import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { CONTENT_GUARD_KEY, answerStatus, detectLoggedIn, hasCookie, shouldRegister } from '../src/page';
import { LOGGED_IN_COOKIE, SELECTORS } from '../src/selectors';
import { parseContentStatus } from '../src/messages';
import { connectionsDialog, profilePage, unfollowDialog } from './connections-dom';

// Páginas inventadas: só a estrutura que a checagem olha, nenhum dado real do Instagram.
const LOGIN_PAGE = `<main><form id="loginForm"><input name="username" type="text"><input name="password" type="password"><button type="submit">Entrar</button></form></main>`;
const HOME_PAGE = `<div><nav><a href="/">Início</a><a href="/explore/">Explorar</a><a href="/direct/inbox/">Mensagens</a></nav><main><article>Post inventado</article></main></div>`;
const PUBLIC_PAGE_LOGGED_OUT = `<div><nav><a href="/accounts/login/">Entrar</a></nav><main><h2>perfil_inventado</h2></main></div>`;
const PASSWORD_CHANGE = `<form><input name="old_password" type="password"><input name="password" type="password"></form>`;

function page(html: string, cookies: string[] = [], visibility = 'visible') {
  const dom = new JSDOM(html, { url: 'https://www.instagram.com/' });
  for (const c of cookies) dom.window.document.cookie = c;
  const doc = dom.window.document;
  return { querySelector: (s: string) => doc.querySelector(s), cookie: doc.cookie, visibilityState: visibility };
}

describe('hasCookie', () => {
  it('só confere a existência do nome com valor não vazio', () => {
    expect(hasCookie('a=1; ds_user_id=123; b=2', 'ds_user_id')).toBe(true);
    expect(hasCookie('ds_user_id=123', 'ds_user_id')).toBe(true);
    expect(hasCookie('ds_user_id=', 'ds_user_id')).toBe(false);
    expect(hasCookie('x_ds_user_id=1; ds_user_idx=2', 'ds_user_id')).toBe(false);
    expect(hasCookie('', 'ds_user_id')).toBe(false);
    expect(hasCookie('lixo;;=;', 'ds_user_id')).toBe(false);
  });
});

describe('detectLoggedIn', () => {
  it('tela de login: não logado, mesmo com cookie velho', () => {
    expect(detectLoggedIn(page(LOGIN_PAGE))).toBe(false);
    expect(detectLoggedIn(page(LOGIN_PAGE, [LOGGED_IN_COOKIE + '=999']))).toBe(false);
  });
  it('navegação de logado: logado (com ou sem o cookie)', () => {
    expect(detectLoggedIn(page(HOME_PAGE))).toBe(true);
    expect(detectLoggedIn(page(HOME_PAGE, [LOGGED_IN_COOKIE + '=999']))).toBe(true);
  });
  it('cookie de sessão sem a navegação carregada: logado', () => {
    expect(detectLoggedIn(page('<div></div>', [LOGGED_IN_COOKIE + '=999']))).toBe(true);
  });
  it('página pública deslogada: não logado', () => {
    expect(detectLoggedIn(page(PUBLIC_PAGE_LOGGED_OUT))).toBe(false);
    expect(detectLoggedIn(page(PUBLIC_PAGE_LOGGED_OUT, ['outro=1']))).toBe(false);
  });
  it('troca de senha (campo password sem username) não conta como tela de login', () => {
    expect(detectLoggedIn(page(PASSWORD_CHANGE + HOME_PAGE))).toBe(true);
  });
});

describe('answerStatus', () => {
  it('devolve loggedIn, visibility e a conta ativa (id do cookie), sem conteúdo da página nem o nome do cookie', () => {
    const s = answerStatus(page(HOME_PAGE, [LOGGED_IN_COOKIE + '=987654321']));
    // Sem querySelectorAll (o PageLike mínimo) o link Perfil não é procurado: handle null.
    expect(s).toEqual({
      loggedIn: true,
      visibility: 'visible',
      account: { id: '987654321', handle: null, viewerChecked: false },
      accountReason: 'no_profile_link',
    });
    const json = JSON.stringify(s);
    for (const leak of ['Post inventado', 'Mensagens', 'ds_user_id']) expect(json).not.toContain(leak);
  });
  it('página em segundo plano: hidden (prerender e afins também)', () => {
    expect(answerStatus(page(HOME_PAGE, [], 'hidden')).visibility).toBe('hidden');
    expect(answerStatus(page(HOME_PAGE, [], 'prerender')).visibility).toBe('hidden');
  });
});

describe('listOpen (sessão 4.3)', () => {
  const status = (html: string) => {
    const doc = new JSDOM(html, { url: 'https://www.instagram.com/conta_exemplo/' }).window.document;
    return answerStatus({ querySelector: (s: string) => doc.querySelector(s), querySelectorAll: (s: string) => doc.querySelectorAll(s), cookie: '', visibilityState: 'visible' } as Parameters<typeof answerStatus>[0]);
  };

  it('só com o diálogo de uma das listas aberto', () => {
    expect(status(profilePage() + connectionsDialog()).listOpen).toBe(true);
    expect(status(profilePage() + connectionsDialog('Seguindo')).listOpen).toBe(true);
    for (const html of [profilePage(), profilePage() + unfollowDialog, profilePage() + connectionsDialog('Curtidas'), profilePage() + connectionsDialog() + unfollowDialog]) {
      expect(status(html)).not.toHaveProperty('listOpen');
    }
  });

  it('parseContentStatus mantém listOpen, só quando é true', () => {
    const base = { loggedIn: true, visibility: 'visible' };
    expect(parseContentStatus(status(profilePage() + connectionsDialog()))?.listOpen).toBe(true);
    expect(parseContentStatus({ ...base, listOpen: true })).toEqual({ ...base, listOpen: true });
    for (const listOpen of [false, 'true', 1, null]) expect(parseContentStatus({ ...base, listOpen })).toEqual(base);
  });
});

describe('selectors', () => {
  it('são seletores CSS válidos', () => {
    const doc = new JSDOM('').window.document;
    for (const sel of Object.values(SELECTORS)) expect(() => doc.querySelector(sel)).not.toThrow();
  });
});

describe('guarda contra injeção dupla', () => {
  it('registra uma vez por página; a segunda cópia (reinjeção depois de resposta lenta) não registra', () => {
    const scope: Record<string, unknown> = {};
    const runtime = { id: 'extensao' };
    expect(shouldRegister(scope, runtime)).toBe(true);
    expect(shouldRegister(scope, runtime)).toBe(false);
    expect(shouldRegister(scope, { id: 'extensao' })).toBe(false);
    expect(scope[CONTENT_GUARD_KEY]).toBeDefined();
  });
  it('cópia órfã (extensão recarregada: o runtime antigo perde o id) não impede a nova', () => {
    const scope: Record<string, unknown> = {};
    const old: { id?: string } = { id: 'extensao' };
    expect(shouldRegister(scope, old)).toBe(true);
    delete old.id;
    expect(shouldRegister(scope, { id: 'extensao' })).toBe(true);
    expect(shouldRegister(scope, { id: 'extensao' })).toBe(false);
  });
  it('runtime que lança ao ler o id conta como órfão; guarda corrompida é ignorada', () => {
    const scope: Record<string, unknown> = {};
    const broken = { get id(): string { throw new Error('Extension context invalidated.'); } };
    expect(shouldRegister(scope, broken)).toBe(true);
    expect(shouldRegister(scope, { id: 'x' })).toBe(true);
    scope[CONTENT_GUARD_KEY] = 'lixo';
    expect(shouldRegister(scope, { id: 'x' })).toBe(true);
  });
});

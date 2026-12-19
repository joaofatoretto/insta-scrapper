// Conta ativa na tela (sessão 1.6): cookie ds_user_id, link Perfil da barra lateral e o data.viewer desta página.
// Páginas inventadas no formato observado em 2026-12-18 (docs/dom-map.md): handles e ids inventados.
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { igTabStatusSchema } from '@insta/shared';
import { viewerIdOfBody } from '@insta/shared/ig/viewer';
import { igStatus } from '../src/logic';
import type { BrowserApi } from '../src/logic';
import { CONTENT_STATUS, parseAccountFields, parseContentStatus } from '../src/messages';
import { ViewerTracker, answerStatus, cookieAccountId, cookieValue, readActiveAccount } from '../src/page';
import { CONTROL_MAP, findProfileHandle, handleFromPictureAlt, handleFromProfileHref } from '../src/selectors';

const ID = '1000000042';
const OTHER_ID = '1000000077';

/** Link Perfil da barra lateral recolhida: o texto fica num span (no DOM, mesmo sem aparecer). */
const profileLink = (handle: string, alt = 'Foto do perfil de ' + handle, label = 'Perfil') =>
  '<a role="link" href="/' + handle + '/" tabindex="0"><div><span><img alt="' + alt + '" src="data:,"></span></div>' +
  '<div><span style="display:none">' + label + '</span></div></a>';

const SIDEBAR = (link: string) =>
  '<div><div><a role="link" href="/"><svg aria-label="Página inicial"><title>Página inicial</title></svg><span>Página inicial</span></a>' +
  '<a role="link" href="/explore/"><svg aria-label="Pesquisa"></svg><span>Pesquisa</span></a>' +
  '<a role="link" href="/reels/"><span>Reels</span></a><a role="link" href="/direct/inbox/"><span>Mensagens</span></a>' +
  link + '</div></div>';

/** Perfil de terceiro aberto: o avatar do cabeçalho NÃO é link. */
const VISITED_PROFILE = '<main><header><div><span><img alt="Foto do perfil de perfil_visitado" src="data:,"></span></div>' +
  '<section><h2>perfil_visitado</h2><button type="button">Seguir</button></section></header></main>';

function page(html: string, cookies: string[] = ['ds_user_id=' + ID, 'csrftoken=tokeninventado']) {
  const dom = new JSDOM('<!doctype html><body>' + html + '</body>', { url: 'https://www.instagram.com/perfil_visitado/' });
  const doc = dom.window.document;
  for (const c of cookies) doc.cookie = c;
  return Object.assign(doc, {});
}

describe('conta ativa: link Perfil (selectors.ts)', () => {
  it('conta ativa: o handle vem do href do link Perfil, conferido pelo alt da foto', () => {
    expect(findProfileHandle(page(SIDEBAR(profileLink('conta_inventada')) + VISITED_PROFILE))).toBe('conta_inventada');
    // Interface em inglês (hipótese).
    expect(findProfileHandle(page(SIDEBAR(profileLink('conta.inventada', "conta.inventada's profile picture", 'Profile'))))).toBe('conta.inventada');
    // Sem foto, ou foto com alt que não nomeia ninguém: o href basta.
    expect(findProfileHandle(page(SIDEBAR('<a role="link" href="/conta_inventada/"><span>Perfil</span></a>')))).toBe('conta_inventada');
    expect(findProfileHandle(page(SIDEBAR(profileLink('conta_inventada', 'avatar'))))).toBe('conta_inventada');
    expect(CONTROL_MAP.navProfile.status).toBe('observado');
  });

  it('conta ativa: link Perfil cuja foto nomeia outra conta é ignorado', () => {
    expect(findProfileHandle(page(SIDEBAR(profileLink('conta_inventada', 'Foto do perfil de outra_conta'))))).toBeNull();
    // Com um link coerente ao lado, vale o coerente.
    const two = profileLink('conta_inventada', 'Foto do perfil de outra_conta') + profileLink('conta_certa');
    expect(findProfileHandle(page(SIDEBAR(two)))).toBe('conta_certa');
    // Dois links coerentes que discordam entre si: ambíguo.
    expect(findProfileHandle(page(SIDEBAR(profileLink('conta_a') + profileLink('conta_b'))))).toBeNull();
    expect(findProfileHandle(page(SIDEBAR(profileLink('conta_a') + profileLink('Conta_A'))))).toBe('conta_a');
  });

  it('conta ativa: o avatar do perfil visitado (não é link) e links de outras rotas não contam', () => {
    expect(findProfileHandle(page(VISITED_PROFILE))).toBeNull();
    // Texto "Perfil" em link de rota reservada, de dois segmentos ou com query: não é o link do perfil.
    for (const href of ['/explore/', '/reels/', '/p/EXEMPLO05/', '/conta/tagged/', '/conta/?x=1', '/', 'https://www.instagram.com/conta/', '/conta com espaço/']) {
      expect(findProfileHandle(page('<a role="link" href="' + href + '"><span>Perfil</span></a>')), href).toBeNull();
    }
    // Link para um perfil sem o texto Perfil (ex.: autor de um post): não conta.
    expect(findProfileHandle(page('<a role="link" href="/autor_inventado/"><img alt="Foto do perfil de autor_inventado"><span>autor_inventado</span></a>'))).toBeNull();
    expect(handleFromProfileHref('/conta_inventada')).toBe('conta_inventada');
    expect(handleFromProfileHref('/' + 'a'.repeat(31) + '/')).toBeNull();
    expect(handleFromProfileHref(null)).toBeNull();
    expect(handleFromPictureAlt('Foto do perfil de  conta_x ')).toBe('conta_x');
    expect(handleFromPictureAlt('foto')).toBeNull();
  });
});

describe('conta ativa: leitura no content script (page.ts)', () => {
  it('conta ativa: cookie com id e link Perfil = conta completa, sem motivo', () => {
    const s = answerStatus(page(SIDEBAR(profileLink('conta_inventada')) + VISITED_PROFILE));
    expect(s.account).toEqual({ id: ID, handle: 'conta_inventada', viewerChecked: false });
    expect(s.accountReason).toBeUndefined();
    expect(igTabStatusSchema.safeParse({ tabOpen: true, loggedIn: true, url: 'https://www.instagram.com/', visible: true, account: s.account }).success).toBe(true);
  });

  it('conta ativa: sem o link Perfil = só o id, handle null e no_profile_link', () => {
    const s = answerStatus(page(SIDEBAR('') + VISITED_PROFILE));
    expect(s).toMatchObject({ loggedIn: true, account: { id: ID, handle: null, viewerChecked: false }, accountReason: 'no_profile_link' });
  });

  it('conta ativa: logado sem o cookie ds_user_id (ou com valor fora do padrão) = null e no_id', () => {
    expect(answerStatus(page(SIDEBAR(profileLink('conta_inventada')), []))).toMatchObject({ loggedIn: true, account: null, accountReason: 'no_id' });
    expect(answerStatus(page(SIDEBAR(profileLink('conta_inventada')), ['ds_user_id=abc']))).toMatchObject({ loggedIn: true, account: null, accountReason: 'no_id' });
  });

  it('conta ativa: tela de login = null e not_logged_in', () => {
    const login = '<form><input name="username"><input name="password" type="password"></form>';
    expect(answerStatus(page(login))).toMatchObject({ loggedIn: false, account: null, accountReason: 'not_logged_in' });
  });

  it('conta ativa: data.viewer com o mesmo id e o mesmo cookie = viewerChecked', () => {
    const viewers = new ViewerTracker();
    const doc = page(SIDEBAR(profileLink('conta_inventada')));
    viewers.note(viewerIdOfBody(JSON.stringify({ data: { viewer: { user: { id: ID, pk: ID } } } })), cookieAccountId(doc.cookie));
    expect(answerStatus(doc, '/', viewers.last).account).toEqual({ id: ID, handle: 'conta_inventada', viewerChecked: true });
  });

  it('conta ativa: data.viewer de outra conta com o mesmo cookie = null e viewer_mismatch', () => {
    const viewers = new ViewerTracker();
    viewers.note(OTHER_ID, ID);
    expect(answerStatus(page(SIDEBAR(profileLink('conta_inventada'))), '/', viewers.last)).toMatchObject({ account: null, accountReason: 'viewer_mismatch' });
  });

  it('conta ativa: data.viewer anotado com outro cookie (a conta mudou depois) é ignorado', () => {
    const viewers = new ViewerTracker();
    viewers.note(OTHER_ID, OTHER_ID);
    const s = answerStatus(page(SIDEBAR(profileLink('conta_inventada'))), '/', viewers.last);
    expect(s.account).toEqual({ id: ID, handle: 'conta_inventada', viewerChecked: false });
    viewers.note(OTHER_ID, null);
    expect(answerStatus(page(SIDEBAR('')), '/', viewers.last)).toMatchObject({ account: { id: ID, viewerChecked: false } });
    // null ou id fora do padrão não mudam o último viewer.
    viewers.note(null, ID);
    viewers.note('abc', ID);
    expect(viewers.last).toEqual({ viewerId: OTHER_ID, cookieId: null });
  });

  it('conta ativa: nada fica em cache entre páginas (cada pergunta lê o DOM e o cookie de agora)', () => {
    const viewers = new ViewerTracker();
    const a = page(SIDEBAR(profileLink('conta_a')));
    expect(answerStatus(a, '/', viewers.last).account).toMatchObject({ handle: 'conta_a' });
    // A mesma página muda (troca de conta pelo menu, SPA): o link e o cookie novos valem na hora.
    a.body.innerHTML = SIDEBAR(profileLink('conta_b'));
    a.cookie = 'ds_user_id=' + OTHER_ID;
    expect(answerStatus(a, '/', viewers.last).account).toEqual({ id: OTHER_ID, handle: 'conta_b', viewerChecked: false });
    a.body.innerHTML = SIDEBAR('');
    expect(answerStatus(a, '/', viewers.last).account).toEqual({ id: OTHER_ID, handle: null, viewerChecked: false });
    // Uma carga nova é um content script novo: nenhum viewer herdado.
    expect(new ViewerTracker().last).toBeNull();
    expect(readActiveAccount(page(SIDEBAR('')), true).account).toEqual({ id: ID, handle: null, viewerChecked: false });
  });

  it('conta ativa: cookieValue lê só o nome exato', () => {
    expect(cookieValue('a=1; ds_user_id=42; b=2', 'ds_user_id')).toBe('42');
    expect(cookieValue('x_ds_user_id=1; ds_user_id=', 'ds_user_id')).toBeNull();
    expect(cookieAccountId('ds_user_id=12a')).toBeNull();
  });
});

describe('conta ativa: mensagem ao service worker e ig_status', () => {
  it('conta ativa: parseContentStatus valida a conta; valor ruim vira null e motivo desconhecido some', () => {
    const base = { loggedIn: true, visibility: 'visible' };
    const ok = { id: ID, handle: 'conta_inventada', viewerChecked: true };
    expect(parseContentStatus({ ...base, account: ok })).toEqual({ ...base, account: ok });
    expect(parseContentStatus({ ...base, account: { ...ok, extra: 'x' } })).toEqual({ ...base, account: ok });
    expect(parseContentStatus({ ...base, account: null, accountReason: 'no_id' })).toEqual({ ...base, account: null, accountReason: 'no_id' });
    expect(parseContentStatus({ ...base, account: { id: ID, handle: null, viewerChecked: false }, accountReason: 'no_profile_link' })).toMatchObject({ accountReason: 'no_profile_link' });
    for (const bad of [{ ...ok, id: 'abc' }, { ...ok, id: 42 }, { ...ok, handle: 'com espaço' }, { ...ok, handle: 'a'.repeat(31) }, { ...ok, viewerChecked: 'sim' }, 'x', 1]) {
      expect(parseContentStatus({ ...base, account: bad })).toEqual({ ...base, account: null });
    }
    expect(parseContentStatus({ ...base, account: null, accountReason: 'outro' })).toEqual({ ...base, account: null });
    // Sem account (content script anterior à 1.6): continua sem; motivo sozinho é descartado.
    expect(parseContentStatus({ ...base, accountReason: 'no_id' })).toEqual(base);
    expect(parseAccountFields(null)).toBeNull();
  });

  it('conta ativa: ig_status repassa conta e motivo ao daemon, sem nada no log do service worker', async () => {
    const log = vi.fn();
    const status = { loggedIn: true, visibility: 'visible', account: { id: ID, handle: 'conta_inventada', viewerChecked: true } };
    const api: BrowserApi = {
      queryTabs: async () => [{ id: 1, windowId: 1, url: 'https://www.instagram.com/', active: true }],
      getWindow: async () => ({ state: 'normal', type: 'normal', focused: true }),
      getTab: async () => undefined,
      sendMessage: async (_tab, msg) => {
        expect(msg).toEqual({ type: CONTENT_STATUS });
        return status;
      },
      injectContentScript: async () => {},
      scheduleReload: () => {},
      log,
    };
    expect(await igStatus(api)).toEqual({
      ok: true,
      result: { tabOpen: true, loggedIn: true, url: 'https://www.instagram.com/', visible: true, account: status.account },
    });
    const noLink = { ...status, account: { id: ID, handle: null, viewerChecked: false }, accountReason: 'no_profile_link' };
    api.sendMessage = async () => noLink;
    expect(await igStatus(api)).toMatchObject({ ok: true, result: { account: { id: ID, handle: null }, accountReason: 'no_profile_link' } });
    api.sendMessage = async () => ({ loggedIn: true, visibility: 'visible', account: null, accountReason: 'viewer_mismatch' });
    expect(await igStatus(api)).toMatchObject({ ok: true, result: { account: null, accountReason: 'viewer_mismatch' } });
    // Extensão sem leitura de conta (content script antigo): o campo fica ausente.
    api.sendMessage = async () => ({ loggedIn: true, visibility: 'visible' });
    const old = await igStatus(api);
    expect(old.ok && 'account' in old.result).toBe(false);
    for (const call of log.mock.calls) for (const leak of [ID, 'conta_inventada']) expect(String(call[0])).not.toContain(leak);
  });
});

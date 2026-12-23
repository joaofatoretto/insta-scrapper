// Abrir a lista de seguidores ou de seguindo (sessão 4.3): qual link é achado (findConnectionsLink) e o gesto (performConnections), sobre o
// jsdom com a estrutura observada ao vivo. O que importa: nenhuma entrada faz o código devolver ou clicar um botão (o de seguir fica ao lado).
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { CONNECTIONS_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import type { ConnectionKind } from '@insta/shared/constants';
import {
  CONNECTIONS_APPEAR_MS, CONNECTIONS_CHECK_MS, CONNECTIONS_DIALOG_MS, createConnectionsOpener, domConnectionsPage, parseConnectionsRequest, performConnections,
} from '../src/connections-page';
import type { ConnectionsPage, ConnectionsRequest } from '../src/connections-page';
import { domNavigatePage } from '../src/navigate-page';
import type { Measure } from '../src/navigate-page';
import { domSearchOpenPage } from '../src/search-open-page';
import { domSearchPage } from '../src/search-type-page';
import { connectionsDialogState, connectionsListOpen, findConnectionsDialog, findConnectionsLink, profileFollowLabel } from '../src/selectors';
import { HANDLE, ME, connectionsDialog, profileHeader, profilePage, sidebar, unfollowDialog } from './connections-dom';
import type { ProfileSpec } from './connections-dom';

const doc = (html: string) => new JSDOM('<!doctype html><body>' + html + '</body>').window.document;
const LISTS = ['followers', 'following'] as const;
const ID = { followers: 'seguidores', following: 'seguindo' } as const;
const BUTTONS = 'button, [role="button"], input';

const COUNT = { followers: 31_305, following: 770 } as const;

/** O id do link achado; o que voltar tem de ser um <a>, fora de um botão e sem um dentro. */
function found(d: Document, list: ConnectionKind, handle = HANDLE): string | null {
  const el = findConnectionsLink(d, handle, list, COUNT[list]) as Element | null;
  if (el !== null) {
    expect(el.tagName).toBe('A');
    expect(el.closest(BUTTONS)).toBeNull();
    expect(el.querySelector(BUTTONS)).toBeNull();
  }
  return el?.id ?? null;
}

/** A página do perfil com uma mudança: os dois contadores têm de recusar. */
function refused(change: (d: Document) => void, what: string, spec: ProfileSpec = {}): void {
  const d = doc(profilePage(spec));
  change(d);
  for (const list of LISTS) expect(found(d, list), what + ' ' + list).toBeNull();
}

const byId = (d: Document, id: string) => d.getElementById(id)!;
const cell = (d: Document, id: string) => byId(d, id).parentElement!;
const wrap = (el: Element, html: string) => {
  const holder = el.ownerDocument.createElement('div');
  holder.innerHTML = html;
  const box = holder.firstElementChild!;
  el.replaceWith(box);
  box.append(el);
};

const STATES: [string, ProfileSpec, string, string][] = [
  ['não seguido', {}, 'seguir', HANDLE],
  ['já seguido', { follow: 'Seguindo' }, 'seguindo', HANDLE],
  ['já seguido, com ícone', { follow: 'Seguindo', followIcon: true }, 'seguindo', HANDLE],
  ['solicitado', { follow: 'Solicitado' }, 'solicitado', HANDLE],
  ['seguir de volta', { follow: 'Seguir de volta' }, 'seguir de volta', HANDLE],
  ['com seguidores em comum', { follow: 'Seguindo', mutual: true }, 'seguindo', HANDLE],
  ['o da própria conta', { handle: ME, follow: null }, 'own', ME],
];

describe('findConnectionsLink', () => {
  it('em cada estado do perfil, o <a> do contador pedido, nunca um botão', () => {
    for (const [what, spec, , handle] of STATES) {
      const d = doc(profilePage(spec));
      for (const list of LISTS) expect(found(d, list, handle), what + ' ' + list).toBe(ID[list]);
    }
  });

  it('conta comercial: o cabeçalho também tem um h1 (o endereço), que não atrapalha', () => {
    const d = doc(profilePage({ follow: 'Seguindo', followIcon: true }));
    byId(d, 'bio').insertAdjacentHTML('afterend', '<h1 dir="auto">Rua Exemplo, 10</h1>');
    for (const list of LISTS) expect(found(d, list)).toBe(ID[list]);
    expect(profileFollowLabel(d, HANDLE)).toBe('seguindo');
  });

  it('botões com texto de contador não mudam o link achado', () => {
    for (const id of ['seguir', 'mensagem', 'semelhantes', 'bio', 'mais', 'link-da-bio', 'opcoes']) {
      const d = doc(profilePage({ follow: 'Seguindo' }));
      byId(d, id).textContent = '770 seguindo';
      expect(found(d, 'following'), id).toBe('seguindo');
      byId(d, id).textContent = '31.305 seguidores';
      expect(found(d, 'followers'), id).toBe('seguidores');
    }
  });

  it('um segundo link com texto de contador no cabeçalho (um destaque): dúvida, null', () => {
    const d = doc(profilePage());
    byId(d, 'destaque').textContent = '770 seguindo';
    expect(found(d, 'following')).toBeNull();
  });

  it('um diálogo aberto (modal de post com cabeçalho próprio, a própria lista ou qualquer outro): null', () => {
    const modal = '<div role="dialog"><article><header><h2>' + HANDLE + '</h2><button type="button">Seguir</button></header></article></div>';
    for (const html of [modal, connectionsDialog(), connectionsDialog('Seguindo'), unfollowDialog, '<div role="dialog"></div>']) {
      refused((d) => d.body.insertAdjacentHTML('beforeend', html), html.slice(0, 60));
    }
  });

  it('cabeçalho de outra conta, dois cabeçalhos, dois títulos ou nenhum cabeçalho: null', () => {
    const d = doc(profilePage());
    for (const list of LISTS) expect(found(d, list, 'outra_conta')).toBeNull();
    refused((x) => x.querySelector('h2 span')!.textContent = 'outra_conta', 'título de outra conta');
    refused((x) => x.body.insertAdjacentHTML('beforeend', profileHeader()), 'dois cabeçalhos');
    refused((x) => x.querySelector('header')!.insertAdjacentHTML('beforeend', '<h2>' + HANDLE + '</h2>'), 'dois títulos');
    refused((x) => x.querySelector('header')!.replaceWith(...Array.from(x.querySelector('header')!.childNodes)), 'sem header');
  });

  it('contadores noutra ordem, ou fileira com duas ou quatro células: null', () => {
    refused((d) => byId(d, 'fileira').append(cell(d, 'seguidores')), 'seguidores no fim');
    refused((d) => byId(d, 'fileira').append(byId(d, 'fileira').firstElementChild!), 'publicações no fim');
    refused((d) => byId(d, 'fileira').firstElementChild!.remove(), 'duas células');
    refused((d) => byId(d, 'fileira').insertAdjacentHTML('beforeend', '<div></div>'), 'quatro células');
    refused((d) => byId(d, 'fileira').insertAdjacentHTML('beforeend', '<div><button type="button">Seguindo</button></div>'), 'botão na fileira');
  });

  it('célula com algo a mais, ou a primeira sem ser a de publicações: null', () => {
    for (const id of ['seguidores', 'seguindo']) {
      refused((d) => cell(d, id).insertAdjacentHTML('beforeend', '<span></span>'), 'elemento na célula ' + id);
      refused((d) => cell(d, id).append(' novo'), 'texto na célula ' + id);
    }
    refused((d) => byId(d, 'fileira').firstElementChild!.textContent = 'Seguir', 'Seguir no lugar das publicações');
    refused((d) => byId(d, 'fileira').firstElementChild!.insertAdjacentHTML('beforeend', '<button type="button"></button>'), 'botão nas publicações');
  });

  it('botão, ícone, imagem, campo ou link dentro de um contador: null', () => {
    for (const html of [
      '<button type="button"></button>', '<div role="button"></div>', '<svg aria-label="x"></svg>', '<img alt="">', '<a href="/p/x/"></a>',
      '<span role="link"></span>', '<input>', '<textarea></textarea>',
    ]) {
      for (const id of ['seguidores', 'seguindo']) refused((d) => byId(d, id).insertAdjacentHTML('beforeend', html), html + ' em ' + id);
    }
  });

  it('contador, célula ou fileira dentro de um botão ou de um link: null', () => {
    for (const box of ['<button type="button"></button>', '<div role="button"></div>', '<a href="/p/x/"></a>', '<div role="link"></div>']) {
      for (const id of ['seguidores', 'seguindo']) {
        refused((d) => wrap(byId(d, id), box), 'contador em ' + box);
        refused((d) => wrap(cell(d, id), box), 'célula em ' + box);
      }
      refused((d) => wrap(byId(d, 'fileira'), box), 'fileira em ' + box);
    }
  });

  it('o contador virou um botão, ou um link sem o papel de link: null', () => {
    for (const id of ['seguidores', 'seguindo']) {
      for (const tag of ['<button type="button" id="x">', '<button type="button" role="link" id="x">', '<div role="button" id="x">', '<a href="#" role="button" id="x">', '<a href="#" id="x">']) {
        refused((d) => {
          const name = tag.slice(1, tag.indexOf(' '));
          byId(d, id).outerHTML = tag + byId(d, id).innerHTML + '</' + name + '>';
        }, tag + ' ' + id);
      }
    }
  });

  it('desabilitado ou com rótulo próprio: null', () => {
    for (const [attr, value] of [['aria-disabled', 'true'], ['disabled', ''], ['aria-label', 'Seguindo']] as const) {
      for (const id of ['seguidores', 'seguindo']) refused((d) => byId(d, id).setAttribute(attr, value), attr + ' ' + id);
    }
  });

  it('href que não é "#" nem o da própria lista deste perfil: null', () => {
    for (const href of ['/p/x/', '/outra_conta/followers/', '/outra_conta/following/', '/' + HANDLE + '/', '/' + HANDLE + '/followers', 'https://www.instagram.com/' + HANDLE + '/followers/', '']) {
      for (const id of ['seguidores', 'seguindo']) refused((d) => byId(d, id).setAttribute('href', href), href + ' ' + id);
    }
    refused((d) => byId(d, 'seguidores').setAttribute('href', '/' + HANDLE + '/following/'), 'href da outra lista');
    refused((d) => byId(d, 'seguindo').removeAttribute('href'), 'sem href');
  });

  it('href /<handle>/<lista>/ é aceito', () => {
    const d = doc(profilePage({ followersHref: '/' + HANDLE + '/followers/', followingHref: '/' + HANDLE + '/following/' }));
    for (const list of LISTS) expect(found(d, list)).toBe(ID[list]);
  });

  it('texto sem número, com palavras a mais ou com a palavra da outra lista: null', () => {
    for (const text of ['Seguindo', 'seguidores', 'Seguir', 'Seguir de volta', '83 seguindo agora', 'Seguido(a) por 3 seguidores', 'ver 3 seguidores', 'mil seguidores', '3 seguidores e mais', '']) {
      for (const id of ['seguidores', 'seguindo']) refused((d) => byId(d, id).textContent = text, text + ' em ' + id);
    }
    refused((d) => byId(d, 'seguidores').textContent = '770 seguindo', 'seguidores dizendo seguindo');
    refused((d) => byId(d, 'seguindo').textContent = '31.305 seguidores', 'seguindo dizendo seguidores');
    refused((d) => byId(d, 'seguindo').textContent = '770 seguindo ' + 'x'.repeat(80), 'texto comprido');
  });

  it('número inteiro diferente da contagem: null; abreviado vale com qualquer contagem', () => {
    const d = doc(profilePage());
    expect(findConnectionsLink(d, HANDLE, 'following', 771)).toBeNull();
    expect(findConnectionsLink(d, HANDLE, 'following', 77)).toBeNull();
    for (const text of ['31,3 mil', '12K', '1,2 mi', '3.4M', '2 bi']) {
      const x = doc(profilePage({ followers: text + ' seguidores' }));
      for (const count of [0, 5, 31_305]) expect((findConnectionsLink(x, HANDLE, 'followers', count) as Element | null)?.id, text + ' ' + count).toBe('seguidores');
    }
  });

  it('singular, inglês e separadores de milhar', () => {
    const cases: [ProfileSpec, ConnectionKind, number][] = [
      [{ followers: '1 seguidor' }, 'followers', 1],
      [{ posts: '1 post', followers: '1 follower', following: '770 following' }, 'followers', 1],
      [{ posts: '1.234 publicações', followers: '31,3K followers', following: '770 following' }, 'following', 770],
      [{ posts: '1 publicação', followers: '1.234 seguidores' }, 'followers', 1_234],
      [{ followers: '1,234 followers' }, 'followers', 1_234],
      [{ following: '7.500 seguindo' }, 'following', 7_500],
    ];
    for (const [spec, list, count] of cases) {
      expect((findConnectionsLink(doc(profilePage(spec)), HANDLE, list, count) as Element | null)?.id, JSON.stringify(spec)).toBe(ID[list]);
    }
  });
});

describe('profileFollowLabel', () => {
  it('o rótulo em cada estado; "own" só no perfil da conta ativa sem botão de seguir', () => {
    for (const [what, spec, label, handle] of STATES) expect(profileFollowLabel(doc(profilePage(spec)), handle), what).toBe(label);
  });

  it('sem botão no perfil de outra conta, dois botões, outro cabeçalho ou sem o link Perfil: null', () => {
    expect(profileFollowLabel(doc(profilePage({ follow: null })), HANDLE)).toBeNull();
    expect(profileFollowLabel(doc(profilePage({ follow: 'Desbloquear' })), HANDLE)).toBeNull();
    const two = doc(profilePage({ follow: 'Seguindo' }));
    byId(two, 'destaque').textContent = 'Seguir';
    expect(profileFollowLabel(two, HANDLE)).toBeNull();
    expect(profileFollowLabel(doc(profilePage()), 'outra_conta')).toBeNull();
    expect(profileFollowLabel(doc('<main>' + profileHeader({ handle: ME, follow: null }) + '</main>'), ME)).toBeNull();
    expect(profileFollowLabel(doc(sidebar()), HANDLE)).toBeNull();
  });

  it('os botões das linhas da lista aberta não contam', () => {
    expect(profileFollowLabel(doc(profilePage({ follow: 'Seguindo' }) + connectionsDialog()), HANDLE)).toBe('seguindo');
  });
});

describe('findConnectionsDialog e connectionsDialogState', () => {
  const state = (html: string, list: ConnectionKind = 'followers') => connectionsDialogState(doc(profilePage() + html), list);
  const dialogId = (html: string, list: ConnectionKind = 'followers') => (findConnectionsDialog(doc(profilePage() + html), list) as Element | null)?.id ?? null;

  it('a lista pedida, com o título em h1, h2 ou role=heading, em português ou inglês', () => {
    for (const heading of ['h1', 'h2', 'role']) {
      expect(state(connectionsDialog('Seguidores', 3, heading)), heading).toBe('list');
      expect(dialogId(connectionsDialog('Seguindo', 3, heading), 'following'), heading).toBe('dialogo');
    }
    expect(state(connectionsDialog('Followers'))).toBe('list');
    expect(state(connectionsDialog('Following'), 'following')).toBe('list');
    // Um diálogo dentro do outro conta uma vez.
    expect(state(connectionsDialog().replace('<div id="linhas">', '<div role="dialog"></div><div id="linhas">'))).toBe('list');
  });

  it('outro: confirmação de deixar de seguir, a outra lista, curtidas, sem título ou dois diálogos', () => {
    for (const html of [
      unfollowDialog, connectionsDialog('Seguindo'), connectionsDialog('Curtidas'), connectionsDialog('Seguidores em comum'), '<div role="dialog">Seguidores</div>',
      connectionsDialog() + unfollowDialog, connectionsDialog() + connectionsDialog('Seguindo'),
    ]) {
      expect(state(html), html.slice(0, 80)).toBe('other');
      expect(dialogId(html), html.slice(0, 80)).toBeNull();
    }
  });

  it('nenhum; connectionsListOpen só com o diálogo de uma das listas', () => {
    expect(state('')).toBe('none');
    expect(dialogId('')).toBeNull();
    expect(connectionsListOpen(doc(profilePage()))).toBe(false);
    expect(connectionsListOpen(doc(profilePage() + unfollowDialog))).toBe(false);
    expect(connectionsListOpen(doc(profilePage() + connectionsDialog()))).toBe(true);
    expect(connectionsListOpen(doc(profilePage() + connectionsDialog('Seguindo')))).toBe(true);
  });
});

describe('fora do diálogo', () => {
  it('navigate não acha links dentro de um diálogo, e a busca não usa a caixa das listas de pessoas', () => {
    const input = '<input aria-label="Entrada da pesquisa" id="caixa-do-dialogo">';
    for (const title of ['Seguidores', 'Seguindo', 'Curtidas']) {
      const html = profilePage() + connectionsDialog(title).replace('<div id="linhas">', input + '<div id="linhas">');
      const win = new JSDOM('<!doctype html><body>' + html + '</body>', { url: 'https://www.instagram.com/' + HANDLE + '/' }).window as unknown as Window & typeof globalThis;
      const inDialog = win.document.querySelectorAll('[role="dialog"] a[href]').length;
      expect(inDialog).toBeGreaterThan(0);
      expect(domNavigatePage(win).links()).toHaveLength(win.document.querySelectorAll('a[href]').length - inDialog);
      expect(domSearchPage(win).inputs(), title).toEqual([]);
      expect(domSearchOpenPage(win).inputs(), title).toEqual([]);
      win.document.body.insertAdjacentHTML('afterbegin', '<input aria-label="Entrada da pesquisa" id="caixa">');
      expect(domSearchPage(win).inputs().map((el) => el.id)).toEqual(['caixa']);
    }
  });
});

const VIEW = { width: 1_280, height: 800 };
const at = (top: number): Measure => ({ rect: { top, left: 100, width: 80, height: 18 }, display: 'block', visibility: 'visible', viewport: VIEW });
const REQ: ConnectionsRequest = { handle: HANDLE, list: 'followers', count: 31_305, budgetMs: 10_000 };
const FOLLOWING: ConnectionsRequest = { ...REQ, list: 'following', count: 770 };
const GESTURE = ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown', 'keyup', 'submit', 'focusin'];

interface OpenOpts {
  html?: string;
  path?: string;
  /** A tela muda na n-ésima pausa. */
  onSleep?: (n: number, d: Document) => void;
  /** O que o clique faz; padrão: abre a lista pedida. */
  onClick?: (d: Document) => void;
  list?: ConnectionKind;
  measure?: Measure;
  lag?: number;
}

/** A página de verdade (domConnectionsPage) com medição, relógio e pausas injetados. */
function open(o: OpenOpts = {}) {
  const dom = new JSDOM('<!doctype html><body>' + (o.html ?? profilePage()) + '</body>', { url: 'https://www.instagram.com' + (o.path ?? '/' + HANDLE + '/') });
  const win = dom.window as unknown as Window & typeof globalThis;
  const d = win.document;
  const events: [string, string][] = [];
  for (const t of GESTURE) d.addEventListener(t, (e) => events.push([t, (e.target as Element).id]), true);
  const add = (html: string) => d.body.insertAdjacentHTML('beforeend', html);
  d.addEventListener('click', () => (o.onClick ?? (() => add(connectionsDialog(o.list === 'following' ? 'Seguindo' : 'Seguidores'))))(d));
  let clock = 1_000;
  let sleeps = 0;
  const page: ConnectionsPage<Element> = {
    ...domConnectionsPage(win),
    measure: () => o.measure ?? at(400),
    scrollIntoView: () => {},
    sleep: async (ms) => {
      clock += ms + (o.lag ?? 0);
      o.onSleep?.(++sleeps, d);
    },
    delay: () => 300,
    now: () => clock,
  };
  return {
    page, events, d, add,
    targets: () => [...new Set(events.map(([, id]) => id))],
    clicks: () => events.filter(([t]) => t === 'click'),
    elapsed: () => clock - 1_000,
  };
}

const OK = { visible: expect.any(Boolean) };

describe('performConnections', () => {
  it('em cada estado do perfil: um clique, e todos os eventos só no contador pedido', async () => {
    for (const [what, spec, , handle] of STATES) {
      for (const req of [REQ, FOLLOWING]) {
        const r = open({ html: profilePage(spec), path: '/' + handle + '/', list: req.list });
        expect(await performConnections(r.page, { ...req, handle }), what + ' ' + req.list).toEqual(OK);
        expect(r.targets(), what + ' ' + req.list).toEqual([ID[req.list]]);
        expect(r.clicks()).toEqual([['click', ID[req.list]]]);
      }
    }
  });

  it('o caminho em maiúsculas é o mesmo perfil; o diálogo que demora a abrir é esperado', async () => {
    const r = open({ path: '/Conta_Exemplo/', onClick: () => {}, onSleep: (n, d) => { if (n === 8) d.body.insertAdjacentHTML('beforeend', connectionsDialog()); } });
    expect(await performConnections(r.page, REQ)).toEqual(OK);
    expect(r.clicks()).toHaveLength(1);
  });

  it('o cabeçalho ainda não foi desenhado: espera por ele um pouco', async () => {
    const r = open({ html: sidebar(), onSleep: (n, d) => { if (n === 3) d.body.innerHTML = profilePage(); } });
    expect(await performConnections(r.page, REQ)).toEqual(OK);
    expect(r.targets()).toEqual(['seguidores']);
  });

  it('sem o contador, com um diálogo aberto ou com a contagem errada: NO_LIST sem nenhum evento', async () => {
    for (const o of [
      { html: sidebar() }, { html: profilePage({ followers: 'Seguindo' }) }, { html: profilePage() + unfollowDialog }, { html: profilePage() + connectionsDialog() },
      { html: profilePage({ followers: '12 seguidores' }) }, { measure: at(3_000) }, { measure: { ...at(1), display: 'none' } },
    ]) {
      const r = open(o);
      expect(await performConnections(r.page, REQ), JSON.stringify(o).slice(0, 80)).toEqual({ error: 'NO_LIST' });
      expect(r.events).toEqual([]);
    }
  });

  it('o contador virou um botão: NO_LIST e nenhum botão recebe evento', async () => {
    const r = open({ html: profilePage({ follow: 'Seguindo' }).replace(/<a href="#" role="link" tabindex="0" id="seguindo">(.*?)<\/a>/, '<button type="button" id="seguindo">$1</button>') });
    expect(r.d.getElementById('seguindo')!.tagName).toBe('BUTTON');
    expect(await performConnections(r.page, FOLLOWING)).toEqual({ error: 'NO_LIST' });
    expect(r.events).toEqual([]);
  });

  it('sem reconhecer o botão de seguir antes: NO_LIST sem clicar', async () => {
    const two = profilePage({ follow: 'Seguindo' }).replace('<span>Destaque</span>', '<span>Seguir</span>');
    for (const html of [profilePage({ follow: null }), profilePage({ follow: 'Desbloquear' }), two]) {
      const r = open({ html });
      expect(await performConnections(r.page, REQ)).toEqual({ error: 'NO_LIST' });
      expect(r.events).toEqual([]);
      expect(r.elapsed()).toBeLessThanOrEqual(CONNECTIONS_APPEAR_MS);
    }
  });

  it('o cabeçalho muda durante as pausas: acha de novo e, na dúvida, não clica', async () => {
    const changes: [string, (d: Document) => void, string][] = [
      ['contador vira botão', (d) => byId(d, 'seguidores').outerHTML = '<button type="button" id="seguidores">31.305 seguidores</button>', 'NO_LIST'],
      ['botão de seguir some', (d) => byId(d, 'seguir').remove(), 'NO_LIST'],
      ['abre um diálogo', (d) => d.body.insertAdjacentHTML('beforeend', unfollowDialog), 'NO_LIST'],
      ['outro perfil', (d) => d.querySelector('h2 span')!.textContent = 'outra_conta', 'NO_LIST'],
      ['outra página', (d) => d.defaultView!.history.pushState(null, '', '/p/EXEMPLO01/'), 'WRONG_PAGE'],
    ];
    for (const [what, change, error] of changes) {
      const r = open({ onSleep: (n, d) => { if (n === 2) change(d); } });
      expect(await performConnections(r.page, REQ), what).toEqual({ error });
      expect(r.events, what).toEqual([]);
    }
    // Redesenhado igual: clica no elemento novo.
    const redrawn = open({ onSleep: (n, d) => { if (n === 1) byId(d, 'seguidores').outerHTML = '<a href="#" role="link" tabindex="0" id="seguidores-novo">31.305 seguidores</a>'; } });
    expect(await performConnections(redrawn.page, REQ)).toEqual(OK);
    expect(redrawn.targets()).toEqual(['seguidores-novo']);
  });

  it('o botão de seguir mudou depois do clique: FOLLOW_CHANGED, com ou sem a lista aberta', async () => {
    const cases: [ProfileSpec, (d: Document) => void, string][] = [
      [{}, (d) => byId(d, 'seguir').textContent = 'Seguindo', HANDLE],
      [{}, (d) => byId(d, 'seguir').textContent = 'Solicitado', HANDLE],
      [{ follow: 'Seguindo' }, (d) => byId(d, 'seguir').textContent = 'Seguir', HANDLE],
      [{}, (d) => byId(d, 'seguir').textContent = 'Outro texto', HANDLE],
      [{}, (d) => byId(d, 'seguir').remove(), HANDLE],
      [{ handle: ME, follow: null }, (d) => byId(d, 'acoes').insertAdjacentHTML('beforeend', '<button type="button">Seguir</button>'), ME],
    ];
    for (const [spec, change, handle] of cases) {
      for (const dialog of [connectionsDialog(), unfollowDialog, '']) {
        const r = open({ html: profilePage(spec), path: '/' + handle + '/', onClick: (d) => { change(d); d.body.insertAdjacentHTML('beforeend', dialog); } });
        expect(await performConnections(r.page, { ...REQ, handle })).toEqual({ error: 'FOLLOW_CHANGED' });
        expect(r.targets()).toEqual(['seguidores']);
      }
    }
  });

  it('abriu outro diálogo: UNEXPECTED_DIALOG e nada nele recebe evento, nem para fechar', async () => {
    for (const html of [unfollowDialog, connectionsDialog('Seguindo'), connectionsDialog() + unfollowDialog, '<div role="dialog"><button type="button" id="ok">OK</button></div>']) {
      const r = open({ html: profilePage({ follow: 'Seguindo' }), onClick: (d) => d.body.insertAdjacentHTML('beforeend', html) });
      expect(await performConnections(r.page, REQ), html.slice(0, 60)).toEqual({ error: 'UNEXPECTED_DIALOG' });
      expect(r.targets()).toEqual(['seguidores']);
      expect(r.clicks()).toHaveLength(1);
      expect(r.events.filter(([t]) => t === 'keydown' || t === 'keyup')).toEqual([]);
    }
  });

  it('o diálogo não abriu: TIMEOUT com um clique só, dentro do prazo', async () => {
    const r = open({ onClick: () => {} });
    expect(await performConnections(r.page, REQ)).toEqual({ error: 'TIMEOUT' });
    expect(r.clicks()).toHaveLength(1);
    expect(r.targets()).toEqual(['seguidores']);
    expect(r.elapsed()).toBeGreaterThanOrEqual(CONNECTIONS_DIALOG_MS);
    expect(r.elapsed()).toBeLessThanOrEqual(REQ.budgetMs);
  });

  it('outra página ou outro perfil: WRONG_PAGE sem nenhum evento', async () => {
    for (const path of ['/outra_conta/', '/p/EXEMPLO01/', '/' + HANDLE + '/followers/', '/' + HANDLE + '/reels/', '/', '/explore/']) {
      const r = open({ path });
      expect(await performConnections(r.page, REQ), path).toEqual({ error: 'WRONG_PAGE' });
      expect(r.events).toEqual([]);
    }
  });

  it('prazo que não cabe o clique e a espera pelo diálogo, ou pausas atrasadas: TIMEOUT sem clicar', async () => {
    const short = open();
    expect(await performConnections(short.page, { ...REQ, budgetMs: CONNECTIONS_DIALOG_MS + CONNECTIONS_CHECK_MS })).toEqual({ error: 'TIMEOUT' });
    const late = open({ lag: 3_000 });
    expect(await performConnections(late.page, REQ)).toEqual({ error: 'TIMEOUT' });
    expect([...short.events, ...late.events]).toEqual([]);
  });

  it('um pedido por vez: o segundo responde BUSY sem agir', async () => {
    const r = open();
    const opener = createConnectionsOpener(r.page);
    const [a, b] = await Promise.all([opener(REQ), opener(FOLLOWING)]);
    expect(a).toEqual(OK);
    expect(b).toEqual({ error: 'BUSY' });
    expect(r.clicks()).toEqual([['click', 'seguidores']]);
  });
});

describe('parseConnectionsRequest', () => {
  it('aceita { handle em minúsculas, list, count, budgetMs 1..30 s }', () => {
    expect(parseConnectionsRequest({ type: 'insta:connections', ...REQ })).toEqual(REQ);
    const edge = { handle: 'pessoa.1', list: 'following', count: 0, budgetMs: CONNECTIONS_MAX_TIMEOUT_MS };
    expect(parseConnectionsRequest(edge)).toEqual(edge);
  });

  it('o resto é null', () => {
    for (const bad of [
      null, 'x', {}, { ...REQ, handle: 'Conta_Exemplo' }, { ...REQ, handle: 'a/b' }, { ...REQ, handle: '' }, { ...REQ, handle: 1 },
      { ...REQ, list: 'likers' }, { ...REQ, list: 'constructor' }, { ...REQ, list: undefined }, { ...REQ, count: -1 }, { ...REQ, count: 1.5 }, { ...REQ, count: '1' },
      { ...REQ, count: undefined }, { ...REQ, budgetMs: 0 }, { ...REQ, budgetMs: 1.5 }, { ...REQ, budgetMs: CONNECTIONS_MAX_TIMEOUT_MS + 1 }, { handle: HANDLE, list: 'followers', count: 1 },
    ]) {
      expect(parseConnectionsRequest(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

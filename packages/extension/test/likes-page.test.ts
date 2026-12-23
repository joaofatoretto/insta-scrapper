// Abrir a lista de quem curtiu um post (sessão 4.2): qual controle é achado (findLikesControl) e o gesto (performLikes), sobre o jsdom com a
// estrutura observada ao vivo. O que importa: o coração, seguir e o resto da página nunca recebem um evento. Só dados inventados.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { LIKES_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import { LIKES_APPEAR_MS, LIKES_CHECK_MS, createLikesOpener, domLikesPage, parseLikesRequest, performLikes } from '../src/likes-page';
import type { LikesPage } from '../src/likes-page';
import type { Measure } from '../src/navigate-page';
import { findLikesControl, postHeartChanged, postHeartLabel } from '../src/selectors';
import { OTHER_SC, SC } from './comments-dom';
import { actionsRow, likersDialog, likesPage } from './likes-dom';
import type { ActionsSpec } from './likes-dom';

const doc = (html: string) => new JSDOM('<!doctype html><body>' + html + '</body>').window.document;
const found = (html: string, sc = SC): string | null => findLikesControl(doc(html), sc)?.id ?? null;

describe('findLikesControl', () => {
  it('a contagem entre o coração e o Comentar, em qualquer escrita de número', () => {
    for (const likes of ['87', '1', '1.234', '1,234', '12,3 mil', '1,2 mi', '381K', '2.1M']) expect(found(likesPage({ likes })), likes).toBe('contagem');
    expect(found(likesPage({ heart: 'Descurtir' }))).toBe('contagem');
    expect(found(likesPage({ heart: 'Like' }))).toBe('contagem');
  });

  it('contagem oculta: o link "outras pessoas" deste post, nunca a contagem de comentários nem a pessoa citada', () => {
    for (const others of ['outras pessoas', 'outras 87 pessoas', '87 curtidas', '1 curtida', 'others', '87 others']) {
      expect(found(likesPage({ likes: null, others })), others).toBe('outras');
    }
    expect(found(likesPage({ likes: '87', others: 'outras 86 pessoas' }))).toBe('contagem');
  });

  it('sem contagem nem link: null (com ou sem a contagem de comentários)', () => {
    expect(found(likesPage({ likes: null }))).toBeNull();
    expect(found(likesPage({ likes: null, comments: null }))).toBeNull();
  });

  it('link de outro post, com outro caminho ou com outro texto: null', () => {
    const link = (o: ActionsSpec) => found(likesPage({ likes: null, others: 'outras pessoas', ...o }));
    expect(link({ href: '/p/' + OTHER_SC + '/liked_by/' })).toBeNull();
    expect(link({ href: '/pessoa_exemplo/liked_by/' })).toBeNull();
    expect(link({ others: 'Seguir' })).toBeNull();
    expect(link({ others: 'Curtir' })).toBeNull();
    expect(link({ others: 'pessoa_exemplo e outras pessoas' })).toBeNull();
    expect(found(likesPage({ likes: null, others: 'outras pessoas' }), OTHER_SC)).toBeNull();
  });

  it('texto que não é só uma contagem: null', () => {
    for (const likes of ['Curtir', 'Seguir', '87 seguidores', 'ver 87', '', '87!', 'mil', '8'.repeat(60)]) expect(found(likesPage({ likes })), likes).toBeNull();
  });

  it('ícone, link ou botão dentro ou em volta, desabilitado, com rótulo próprio ou sem papel de botão: null', () => {
    for (const countHtml of [
      '<span role="button" id="x"><svg aria-label="Curtir" height="24"></svg><span>87</span></span>',
      '<span role="button" id="x"><button>87</button></span>',
      '<span role="button" id="x"><a href="/p/x/">87</a></span>',
      '<span role="button" id="x" aria-disabled="true">87</span>',
      '<span role="button" id="x" aria-label="Curtir">87</span>',
      '<span id="x">87</span>',
      '<a href="/p/x/" id="x">87</a>',
      '<span><span role="button" id="x">87</span></span>',
    ]) expect(found(likesPage({ countHtml })), countHtml).toBeNull();
    // A fila inteira dentro de um botão.
    expect(found('<main><div role="button">' + actionsRow() + '</div></main>')).toBeNull();
  });

  it('a ordem da fila mudou, ou há algo a mais entre o coração e o Comentar: null', () => {
    expect(found(likesPage({ between: '<span role="button" id="extra">5</span>' }))).toBeNull();
    expect(found(likesPage({ between: '<div role="button" id="extra">Seguir</div>' }))).toBeNull();
    const d = doc(likesPage());
    const heart = d.getElementById('coracao')!.parentElement!;
    heart.parentElement!.append(heart);
    expect(findLikesControl(d, SC)).toBeNull();
    // A contagem no mesmo bloco do coração: não é irmã dele.
    const inside = doc(likesPage());
    inside.getElementById('coracao')!.parentElement!.append(inside.getElementById('contagem')!);
    expect(findLikesControl(inside, SC)).toBeNull();
  });

  it('dois corações de post na página, nenhum, ou sem tamanho: null (dúvida)', () => {
    expect(found(likesPage({}, actionsRow()))).toBeNull();
    expect(found(likesPage({ heart: 'Outra coisa' }))).toBeNull();
    const d = doc(likesPage());
    for (const s of Array.from(d.querySelectorAll('svg'))) s.removeAttribute('height'), s.removeAttribute('width');
    expect(findLikesControl(d, SC)).toBeNull();
  });

  it('um post aberto num diálogo não conta; com a lista já aberta por cima, o controle é o mesmo', () => {
    expect(found('<div role="dialog">' + likesPage() + '</div>')).toBeNull();
    expect(found('<div role="dialog">' + likesPage({ likes: null, others: 'outras pessoas' }) + '</div>')).toBeNull();
    expect(found(likesPage({}, likersDialog()))).toBe('contagem');
  });

  it('postHeartLabel e postHeartChanged: só o coração do post, nunca o de um comentário; qualquer rótulo novo conta como mudança', () => {
    expect(postHeartLabel(doc(likesPage()))).toBe('Curtir');
    expect(postHeartLabel(doc(likesPage({ heart: 'Descurtir' })))).toBe('Descurtir');
    expect(postHeartLabel(doc('<main></main>'))).toBeNull();
    expect(postHeartLabel(doc(likesPage({}, actionsRow({ heart: 'Descurtir' }))))).toBeNull();
    expect(postHeartChanged(doc(likesPage()), 'Curtir')).toBe(false);
    for (const heart of ['Descurtir', 'Curtiu', 'Remover curtida', 'Unlike']) expect(postHeartChanged(doc(likesPage({ heart })), 'Curtir'), heart).toBe(true);
    // Sem a fila de ações na tela não há o que comparar.
    expect(postHeartChanged(doc('<main></main>'), 'Curtir')).toBe(false);
  });
});

const VIEW = { width: 1_280, height: 800 };
const at = (top: number): Measure => ({ rect: { top, left: 100, width: 20, height: 18 }, display: 'block', visibility: 'visible', viewport: VIEW });
const REQ = { shortcode: SC, budgetMs: 10_000 };
const GESTURE = ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown', 'submit', 'focusin'];

/** A página de verdade (domLikesPage) com medição, relógio e pausas injetados. onSleep: a tela muda na n-ésima pausa. */
function open(o: { html?: string; path?: string; onSleep?: (n: number, d: Document) => void; onClick?: (d: Document) => void; measure?: Measure; lag?: number } = {}) {
  const dom = new JSDOM('<!doctype html><body>' + (o.html ?? likesPage()) + '</body>', { url: 'https://www.instagram.com' + (o.path ?? '/p/' + SC + '/') });
  const win = dom.window as unknown as Window & typeof globalThis;
  const d = win.document;
  const events: [string, string][] = [];
  for (const t of GESTURE) d.addEventListener(t, (e) => events.push([t, (e.target as Element).id]), true);
  d.addEventListener('click', () => o.onClick?.(d));
  let clock = 1_000;
  let sleeps = 0;
  const page: LikesPage<Element> = {
    ...domLikesPage(win),
    measure: () => o.measure ?? at(400),
    scrollIntoView: () => {},
    sleep: async (ms) => {
      clock += ms + (o.lag ?? 0);
      o.onSleep?.(++sleeps, d);
    },
    delay: () => 300,
    now: () => clock,
  };
  return { page, events, d, targets: () => [...new Set(events.map(([, id]) => id))], elapsed: () => clock - 1_000 };
}

describe('performLikes', () => {
  it('todos os eventos caem só na contagem: um clique, nenhum no coração, no Seguir ou noutro lugar', async () => {
    const r = open();
    expect(await performLikes(r.page, REQ)).toEqual({ visible: expect.any(Boolean) });
    expect(r.targets()).toEqual(['contagem']);
    expect(r.events.filter(([t]) => t === 'click')).toEqual([['click', 'contagem']]);
  });

  it('contagem oculta: só o link "outras pessoas"', async () => {
    const r = open({ html: likesPage({ likes: null, others: 'outras pessoas' }) });
    expect(await performLikes(r.page, REQ)).toEqual({ visible: expect.any(Boolean) });
    expect(r.targets()).toEqual(['outras']);
  });

  it('nada a clicar, outra página ou controle fora da tela: recusa sem nenhum evento', async () => {
    for (const [o, error] of [
      [{ html: likesPage({ likes: null }) }, 'NO_LIKES'], [{ html: likesPage({ heart: 'Outra coisa' }) }, 'NO_LIKES'], [{ path: '/p/' + OTHER_SC + '/' }, 'WRONG_PAGE'],
      [{ path: '/pessoa_exemplo/' }, 'WRONG_PAGE'], [{ measure: at(3_000) }, 'NO_LIKES'], [{ measure: { ...at(1), display: 'none' } }, 'NO_LIKES'],
    ] as const) {
      const r = open(o);
      expect(await performLikes(r.page, REQ)).toEqual({ error });
      expect(r.events).toEqual([]);
    }
  });

  it('a fila muda durante as pausas: acha de novo e, na dúvida, não clica', async () => {
    const r = open({ onSleep: (n, d) => { if (n === 2) d.getElementById('contagem')!.outerHTML = '<div role="button" id="contagem"><svg aria-label="Curtir" height="24"></svg></div>'; } });
    expect(await performLikes(r.page, REQ)).toEqual({ error: 'NO_LIKES' });
    expect(r.events).toEqual([]);
    const redrawn = open({ onSleep: (n, d) => { if (n === 1) d.getElementById('contagem')!.outerHTML = '<span role="button" id="contagem-nova">88</span>'; } });
    expect(await performLikes(redrawn.page, REQ)).toEqual({ visible: expect.any(Boolean) });
    expect(redrawn.targets()).toEqual(['contagem-nova']);
  });

  it('o coração mudou depois do clique, também para um rótulo desconhecido: LIKE_CHANGED; igual, ou a fila saiu da tela, segue', async () => {
    const heart = (d: Document) => d.querySelector('#coracao svg')!;
    const changed = open({ onClick: (d) => heart(d).setAttribute('aria-label', 'Descurtir') });
    expect(await performLikes(changed.page, REQ)).toEqual({ error: 'LIKE_CHANGED' });
    const unknown = open({ onClick: (d) => heart(d).setAttribute('aria-label', 'Remover curtida') });
    expect(await performLikes(unknown.page, REQ)).toEqual({ error: 'LIKE_CHANGED' });
    const undone = open({ html: likesPage({ heart: 'Descurtir' }), onClick: (d) => heart(d).setAttribute('aria-label', 'Curtir') });
    expect(await performLikes(undone.page, REQ)).toEqual({ error: 'LIKE_CHANGED' });
    const gone = open({ onClick: (d) => d.getElementById('acoes')!.remove() });
    expect(await performLikes(gone.page, REQ)).toEqual({ visible: expect.any(Boolean) });
    const already = open({ html: likesPage({ heart: 'Descurtir' }) });
    expect(await performLikes(already.page, REQ)).toEqual({ visible: expect.any(Boolean) });
  });

  it('prazo curto ou pausas atrasadas: TIMEOUT sem clicar, e nunca passa do prazo', async () => {
    const short = open();
    expect(await performLikes(short.page, { ...REQ, budgetMs: LIKES_CHECK_MS + 600 })).toEqual({ error: 'TIMEOUT' });
    const late = open({ lag: 2_000 });
    expect(await performLikes(late.page, { ...REQ, budgetMs: 2_000 })).toEqual({ error: 'TIMEOUT' });
    expect([...short.events, ...late.events]).toEqual([]);
    const fits = open();
    expect(await performLikes(fits.page, { ...REQ, budgetMs: 1_100 })).toEqual({ visible: expect.any(Boolean) });
    expect(fits.elapsed()).toBeLessThanOrEqual(1_100);
  });

  it('a fila de ações ainda não foi desenhada: espera por ela um pouco; não apareceu = NO_LIKES sem nenhum evento', async () => {
    const slow = open({ html: '<main></main>', onSleep: (n, d) => { if (n === 3) d.body.innerHTML = likesPage(); } });
    expect(await performLikes(slow.page, REQ)).toEqual({ visible: expect.any(Boolean) });
    expect(slow.targets()).toEqual(['contagem']);
    const never = open({ html: '<main></main>' });
    expect(await performLikes(never.page, REQ)).toEqual({ error: 'NO_LIKES' });
    expect(never.elapsed()).toBeLessThanOrEqual(LIKES_APPEAR_MS);
    expect(never.events).toEqual([]);
  });

  it('um pedido por vez: o segundo responde BUSY sem agir', async () => {
    const r = open();
    const likes = createLikesOpener(r.page);
    const [a, b] = await Promise.all([likes(REQ), likes(REQ)]);
    expect(a).toEqual({ visible: expect.any(Boolean) });
    expect(b).toEqual({ error: 'BUSY' });
    expect(r.events.filter(([t]) => t === 'click')).toHaveLength(1);
  });
});

describe('parseLikesRequest', () => {
  it('aceita { shortcode, budgetMs 1..30 s }; o resto é null', () => {
    expect(parseLikesRequest({ type: 'insta:likes', ...REQ })).toEqual(REQ);
    for (const bad of [null, 'x', {}, { ...REQ, shortcode: 'a/b' }, { ...REQ, shortcode: 1 }, { ...REQ, budgetMs: 0 }, { ...REQ, budgetMs: 1.5 }, { ...REQ, budgetMs: LIKES_MAX_TIMEOUT_MS + 1 }, { shortcode: SC }]) {
      expect(parseLikesRequest(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

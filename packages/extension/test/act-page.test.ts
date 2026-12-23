// Escrever e agir na tela (sessão 6.1): achar a conversa certa, digitar sem enviar, enviar uma vez e só o que está na caixa, abrir pelo perfil e pelo
// Nova mensagem, seguir e curtir. Sobre o jsdom com a estrutura observada ao vivo (act-dom.ts). Dados inventados.
import { describe, expect, it } from 'vitest';
import { graphemes } from '@insta/shared/text';
import { createActor, editorText, parseActRequest, performFollow, performLike, performOpen, performSubmit, performType } from '../src/act-page';
import type { ActRequest } from '../src/messages';
import { findFollowControl, findHeart, findRecipientOption, findStartChat, findThread, findUnfollowConfirm, shownInThread, threadState } from '../src/selectors';
import { ACCOUNT, HANDLE, SC, act, bubble, followingDialog, inbox, option, picker, post, profilePage, suggestions, tabs, thread, threadPage } from './act-dom';
import type { Stage } from './act-dom';

const P = '/' + HANDLE + '/';
const T = '/direct/t/7000000000001/';
const TYPING = { speed: 1, typoChance: 0 };
const BOX = { thread: HANDLE };
const type = (s: Stage, text: string, over: Partial<Extract<ActRequest, { op: 'type' }>> = {}) => performType(s.page, { op: 'type', box: BOX, text, typing: TYPING, budgetMs: 170_000, ...over });
const submit = (s: Stage, text: string, over: Partial<Extract<ActRequest, { op: 'submit' }>> = {}) => performSubmit(s.page, { op: 'submit', box: BOX, text, accountId: ACCOUNT, budgetMs: 28_000, ...over });
const open = (s: Stage, via: 'profile' | 'new_message') => performOpen(s.page, { op: 'open', handle: HANDLE, via, budgetMs: 44_000 });
const withTab = (o = {}) => act(profilePage({ follow: 'Seguindo', followIcon: true }) + tabs(thread(o)), P);
const boxText = (s: Stage) => editorText(s.el('conversa-caixa'));

describe('findThread', () => {
  it('a conversa da pessoa, na janela sobre o perfil e na página dela, com o compositor certo', () => {
    for (const s of [withTab(), act(threadPage(), T)]) {
      const t = findThread(s.doc, HANDLE)!;
      expect((t.composer as Element).id).toBe('conversa-caixa');
      expect(threadState(t)).toBe('ready');
      expect(findThread(s.doc, 'outra_pessoa')).toBeNull();
    }
  });

  it('duas janelas abertas: cada uma com a sua caixa; duas da mesma pessoa = dúvida, null', () => {
    const two = act(profilePage() + tabs(thread(), thread({ handle: 'outra_pessoa', id: 'dois' })), P);
    expect((findThread(two.doc, HANDLE)!.composer as Element).id).toBe('conversa-caixa');
    expect((findThread(two.doc, 'outra_pessoa')!.composer as Element).id).toBe('dois-caixa');
    expect(findThread(act(tabs(thread(), thread({ id: 'dois' })), P).doc, HANDLE)).toBeNull();
  });

  it('a conversa sem compositor nunca pega emprestado o da janela ao lado', () => {
    const s = act(profilePage() + tabs(thread({ composer: false }), thread({ handle: 'outra_pessoa', id: 'dois' })), P);
    expect(findThread(s.doc, HANDLE)!.composer).toBeNull();
  });

  it('o nome da pessoa não engana: quem decide é o href do link do topo', () => {
    const s = act(tabs(thread({ handle: 'golpista', name: HANDLE })), P);
    expect(findThread(s.doc, HANDLE)).toBeNull();
    s.el('conversa-topo').setAttribute('aria-label', 'Abrir a página de perfil de ' + HANDLE);
    expect(findThread(s.doc, HANDLE)).toBeNull();
  });

  it('por que não dá para escrever; um aviso escrito numa mensagem não conta', () => {
    const state = (o: object) => threadState(findThread(act(tabs(thread(o)), P).doc, HANDLE)!);
    expect(state({ composer: false })).toBe('closed');
    expect(state({ composer: false, extra: '<div role="button">Bloquear</div><div role="button">Aceitar</div>' })).toBe('request');
    expect(state({ composer: false, extra: '<span>Convite enviado</span>' })).toBe('limited');
    const notice = 'Você não pode enviar mensagens no momento';
    expect(state({ composer: false, extra: '<span>' + notice + '</span>' })).toBe('restricted');
    expect(state({ messages: [notice, 'Convite enviado'] })).toBe('ready');
    // Nem o nome da pessoa, no topo.
    expect(state({ name: notice })).toBe('ready');
    expect(state({ name: 'Convite enviado', composer: false })).toBe('closed');
  });
});

describe('digitar', () => {
  it('deixa a caixa com o texto exato, com quebras de linha, acentos e emoji, sem nenhum Enter e sem clicar em enviar', async () => {
    const s = withTab();
    const text = 'Oi! Tudo bem?\n\nVi seu trabalho: ação 👩‍👩‍👧 & <b>';
    expect(await type(s, text)).toMatchObject({ typed: graphemes(text).length });
    expect(boxText(s)).toBe(text);
    expect(s.keys).not.toContain('Enter');
    expect(s.clicks).toEqual(['conversa-caixa']);
    expect(s.el('conversa-mensagens').textContent).not.toContain('Vi seu trabalho');
  });

  it('continua um trecho anterior; já com o texto inteiro, nada a fazer; com outro texto, não toca', async () => {
    const s = withTab();
    await type(s, 'Primeira ');
    expect(await type(s, 'Primeira parte')).toMatchObject({ typed: 5 });
    expect(await type(s, 'Primeira parte')).toMatchObject({ typed: 0 });
    expect(await type(s, 'Outra coisa')).toEqual({ error: 'BOX_NOT_EMPTY' });
    expect(boxText(s)).toBe('Primeira parte');
  });

  it('o usuário mexe na caixa no meio: para, sem apagar nada', async () => {
    const s = withTab();
    const { page } = s;
    let n = 0;
    const typeKey = page.type;
    page.type = (el, k) => {
      typeKey(el, k);
      if (++n === 3) s.setEditor(s.el('conversa-caixa'), 'texto do usuário');
    };
    expect(await type(s, 'Mensagem comprida')).toEqual({ error: 'BOX_MISMATCH' });
    expect(n).toBe(3);
  });

  it('erros de digitação corrigidos: o texto final é o pedido', async () => {
    const s = withTab();
    s.page.random = () => 0.05;
    expect(await type(s, 'olá mundo', { typing: { speed: 1, typoChance: 0.1 } })).toMatchObject({ typed: 9 });
    expect(boxText(s)).toBe('olá mundo');
    expect(s.keys.filter((k) => k === 'Backspace').length).toBeGreaterThan(3);
  });

  it('o ritmo varia, segue a velocidade, e um prazo curto demais recusa antes da primeira tecla', async () => {
    const time = async (speed: number) => {
      const s = withTab();
      const t0 = s.page.now();
      await type(s, 'Uma frase. Outra frase, com vírgula.', { typing: { speed, typoChance: 0 } });
      return s.page.now() - t0;
    };
    const [slow, fast] = [await time(1), await time(2)];
    expect(slow).toBeGreaterThan(36 * 130);
    expect(fast).toBeLessThan(slow * 0.75);
    const s = withTab();
    expect(await type(s, 'a'.repeat(100), { budgetMs: 10_000 })).toEqual({ error: 'TIMEOUT' });
    expect(boxText(s)).toBe('');
  });

  it('sem a conversa da pessoa na tela, NO_CONTROL', async () => {
    expect(await type(act(tabs(thread({ handle: 'outra_pessoa' })), P), 'Oi')).toEqual({ error: 'NO_CONTROL' });
  });
});

describe('enviar', () => {
  /** O que a página faz com o clique em enviar. */
  function deliver(s: Stage, text: string, o: { clear?: boolean; show?: boolean } = {}): void {
    s.onClick = (id) => {
      if (id !== 'conversa-enviar') return;
      if (o.clear !== false) s.setEditor(s.el('conversa-caixa'), '');
      if (o.show !== false) s.el('conversa-mensagens').insertAdjacentHTML('beforeend', bubble(text));
    };
  }

  it('um clique em Enviar, com a caixa igual ao texto; vê a caixa vazia e a mensagem na conversa', async () => {
    const s = withTab({ messages: ['Oi!'] });
    const text = 'Oi!\nPosso mandar uma ideia, com ação 🙂 e mais?';
    await type(s, text);
    s.clicks.length = 0;
    deliver(s, text);
    expect(await submit(s, text)).toEqual({ clicked: true, cleared: true, shown: true, visible: true, afterSeq: 7 });
    expect(s.clicks).toEqual(['conversa-enviar']);
  });

  it('o mesmo texto já aparecia: só conta como na tela se aparecer mais uma vez', async () => {
    const s = withTab({ messages: ['Oi!'] });
    expect(shownInThread(findThread(s.doc, HANDLE)!, 'Oi!')).toBe(1);
    await type(s, 'Oi!');
    deliver(s, 'Oi!', { show: false });
    expect(await submit(s, 'Oi!')).toMatchObject({ clicked: true, cleared: true, shown: false });
  });

  it('nada é clicado: caixa com outro texto, outra conta, sem conversa, sem tempo', async () => {
    const s = withTab();
    await type(s, 'Texto aprovado');
    s.clicks.length = 0;
    expect(await submit(s, 'Outro texto')).toEqual({ refused: 'BOX_MISMATCH' });
    expect(await submit(s, 'Texto aprovado', { accountId: '9000000002' })).toEqual({ refused: 'ACCOUNT_CHANGED' });
    expect(await submit(s, 'Texto aprovado', { box: { thread: 'outra_pessoa' } })).toEqual({ refused: 'NO_CONTROL' });
    expect(await submit(s, 'Texto aprovado', { budgetMs: 5_000 })).toEqual({ refused: 'TIMEOUT' });
    // Mudou durante a pausa de antes do clique.
    const { sleep } = s.page;
    s.page.sleep = async (ms) => {
      await sleep(ms);
      s.setEditor(s.el('conversa-caixa'), 'Texto aprovado e mais um pouco');
    };
    expect(await submit(s, 'Texto aprovado')).toEqual({ refused: 'BOX_MISMATCH' });
    expect(s.clicks).toEqual([]);
  });

  it('depois do clique, um erro nunca vira recusa', async () => {
    const s = withTab();
    await type(s, 'Oi');
    s.onClick = () => {
      s.page.read = () => {
        throw new Error('a página sumiu');
      };
    };
    expect(await submit(s, 'Oi')).toMatchObject({ clicked: true, cleared: false, shown: false });
  });

  it('comentário: digita na caixa do post (que troca de elemento) e clica no Postar dela, nunca no da navegação', async () => {
    const s = act(post({ comments: ['Primeiro!'] }), '/p/' + SC + '/');
    const box = { post: SC };
    expect(await type(s, 'Ficou ótimo!\nParabéns', { box })).toMatchObject({ typed: 21 });
    expect((s.el('comentario') as HTMLTextAreaElement).value).toBe('Ficou ótimo!\nParabéns');
    s.clicks.length = 0;
    expect(await submit(s, 'Ficou ótimo!\nParabéns', { box })).toMatchObject({ clicked: true });
    expect(s.clicks).toEqual(['postar']);
    expect(await type(s, 'x', { box: { post: 'OUTRO' } })).toEqual({ error: 'NO_CONTROL' });
  });
});

describe('abrir a conversa', () => {
  it('pelo perfil: um clique em Enviar mensagem, e espera a janela', async () => {
    const s = act(profilePage({ follow: 'Seguindo' }) + '<div id="lugar"></div>', P);
    s.onClick = (id) => void (id === 'mensagem' && (s.el('lugar').innerHTML = tabs(thread())));
    expect(await open(s, 'profile')).toEqual({ state: 'ready', visible: true });
    expect(s.clicks).toEqual(['mensagem']);
  });

  it('sem o botão, com outro perfil na aba ou com um diálogo por cima: nada é clicado', async () => {
    const none = act(profilePage(), P);
    none.el('mensagem').remove();
    expect(await open(none, 'profile')).toEqual({ error: 'NO_CONTROL' });
    expect(await open(act(profilePage(), '/outra_conta/'), 'profile')).toEqual({ error: 'WRONG_PAGE' });
    const covered = act(profilePage() + '<div role="dialog">Aviso</div>', P);
    expect(await open(covered, 'profile')).toEqual({ error: 'NO_CONTROL' });
    expect([...none.clicks, ...covered.clicks]).toEqual([]);
  });

  it('pelo Nova mensagem: digita o handle, escolhe a pessoa do handle (não a do nome parecido) e abre', async () => {
    const s = act(inbox() + '<div id="lugar"></div>', '/direct/inbox/');
    const people = (sel: boolean) => option('a', HANDLE, 'golpista') + option('b', 'Conta Exemplo', HANDLE, sel);
    s.onClick = (id) => {
      if (id === 'nova') s.el('lugar').innerHTML = picker(people(false));
      if (id === 'b') s.el('lugar').innerHTML = picker(people(true), true);
      if (id === 'conversar') s.el('lugar').innerHTML = thread();
    };
    expect(await open(s, 'new_message')).toEqual({ state: 'ready', visible: true });
    expect(s.clicks).toEqual(['nova', 'b', 'conversar']);
  });

  it('Nova mensagem: a lista se refaz entre achar a pessoa e clicar', async () => {
    const s = act(inbox() + '<div id="lugar"></div>', '/direct/inbox/');
    s.onClick = (id) => {
      if (id === 'nova') s.el('lugar').innerHTML = picker(option('b', 'Conta Exemplo', HANDLE));
      if (id === 'b') s.el('lugar').innerHTML = picker(option('b', 'Conta Exemplo', HANDLE, true), true);
      if (id === 'conversar') s.el('lugar').innerHTML = thread();
    };
    const { scrollIntoView, sleep, measure } = s.page;
    let away = false;
    // Escondida enquanto a busca carrega.
    let hidden = 6;
    s.page.measure = (el) => ({ ...measure(el), ...(el.id === 'b' && hidden-- > 0 ? { display: 'none' } : {}) });
    s.page.scrollIntoView = (el) => {
      scrollIntoView(el);
      if (el.id !== 'b' || away) return;
      away = true;
      const list = el.parentElement!;
      el.remove();
      let n = 0;
      s.page.sleep = async (ms) => {
        await sleep(ms);
        if (++n === 4) list.append(el);
      };
    };
    expect(await open(s, 'new_message')).toEqual({ state: 'ready', visible: true });
    expect(away).toBe(true);
    expect(s.clicks).toEqual(['nova', 'b', 'conversar']);
  });

  it('Nova mensagem: ninguém com o handle, dois com ele, ou mais alguém escolhido = não abre', () => {
    const at = (html: string) => act(inbox() + html, '/direct/inbox/').doc;
    expect(findRecipientOption(at(picker(option('a', HANDLE, 'golpista'))), HANDLE)).toBeNull();
    expect(findRecipientOption(at(picker(option('a', 'x', HANDLE) + option('b', 'y', HANDLE))), HANDLE)).toBeNull();
    const chosen = option('b', 'Conta Exemplo', HANDLE, true);
    expect((findStartChat(at(picker(chosen, true)), HANDLE) as Element).id).toBe('conversar');
    expect(findStartChat(at(picker(chosen)), HANDLE)).toBeNull();
    expect(findStartChat(at(picker(chosen + option('c', 'Outra', 'outra_pessoa', true), true)), HANDLE)).toBeNull();
    expect(findStartChat(at(picker(option('c', 'Outra', 'outra_pessoa', true), true)), HANDLE)).toBeNull();
  });
});

describe('seguir e curtir', () => {
  const follow = (s: Stage, action: 'follow' | 'unfollow') => performFollow(s.page, { op: 'follow', handle: HANDLE, action, budgetMs: 28_000 });
  const label = (s: Stage, text: string) => (s.el('seguir').querySelector('[dir="auto"]')!.textContent = text);

  it('segue: um clique no botão do perfil, mesmo com a fila de sugestões abrindo depois', async () => {
    const s = act(profilePage({ follow: 'Seguir de volta' }), P);
    s.onClick = (id) => {
      if (id !== 'seguir') return;
      label(s, 'Seguindo');
      s.doc.querySelector('header')!.insertAdjacentHTML('beforeend', suggestions);
    };
    expect(await follow(s, 'follow')).toEqual({ before: 'follow_back', after: 'following', visible: true });
    expect(s.clicks).toEqual(['seguir']);
  });

  it('já como pedido: nada é clicado', async () => {
    const s = act(profilePage({ follow: 'Seguindo' }), P);
    expect(await follow(s, 'follow')).toMatchObject({ before: 'following', after: 'following' });
    const asked = act(profilePage({ follow: 'Solicitado' }), P);
    expect(await follow(asked, 'follow')).toMatchObject({ after: 'requested' });
    const out = act(profilePage({ follow: 'Seguir' }), P);
    expect(await follow(out, 'unfollow')).toMatchObject({ after: 'follow' });
    expect([...s.clicks, ...asked.clicks, ...out.clicks]).toEqual([]);
  });

  it('deixa de seguir: o botão e o "Deixar de seguir" do diálogo desta pessoa, e mais nada dele', async () => {
    const s = act(profilePage({ follow: 'Seguindo' }) + '<div id="lugar"></div>', P);
    s.onClick = (id) => {
      if (id === 'seguir') s.el('lugar').innerHTML = followingDialog();
      if (id !== 'item-4') return;
      s.el('lugar').innerHTML = '';
      label(s, 'Seguir de volta');
    };
    expect(await follow(s, 'unfollow')).toEqual({ before: 'following', after: 'follow_back', visible: true });
    expect(s.clicks).toEqual(['seguir', 'item-4']);
    expect(findUnfollowConfirm(act(followingDialog('outra_pessoa'), P).doc, HANDLE)).toBeNull();
  });

  it('o botão não mudou: NOT_CHANGED, com um clique só', async () => {
    const s = act(profilePage({ follow: 'Seguir' }), P);
    expect(await follow(s, 'follow')).toEqual({ error: 'NOT_CHANGED' });
    expect(s.clicks).toEqual(['seguir']);
    expect(findFollowControl(act(profilePage({ follow: null }), P).doc, HANDLE)).toBeNull();
  });

  it('curte e descurte o post, nunca um comentário; outro post = WRONG_PAGE', async () => {
    const s = act(post({ comments: ['Oi'] }), '/p/' + SC + '/');
    const like = (action: 'like' | 'unlike', shortcode = SC) => performLike(s.page, { op: 'like', shortcode, action, budgetMs: 28_000 });
    const heart = (on: boolean) => s.el('coracao').querySelector('svg')!.setAttribute('aria-label', on ? 'Descurtir' : 'Curtir');
    s.onClick = (id) => void (id === 'coracao' && heart(!findHeart(s.doc)!.liked));
    expect(await like('unlike')).toMatchObject({ before: false, after: false });
    expect(s.clicks).toEqual([]);
    expect(await like('like')).toMatchObject({ before: false, after: true });
    expect(await like('unlike')).toMatchObject({ before: true, after: false });
    expect(s.clicks).toEqual(['coracao', 'coracao']);
    expect(await like('like', 'OUTRO')).toEqual({ error: 'WRONG_PAGE' });
  });
});

describe('o pedido', () => {
  it('só o formato exato passa', () => {
    const ok: unknown[] = [
      { op: 'open', handle: HANDLE, via: 'profile', budgetMs: 1_000 },
      { op: 'type', box: BOX, text: 'Oi ', typing: TYPING, budgetMs: 1_000 },
      { op: 'submit', box: { post: SC }, text: 'Oi', accountId: ACCOUNT, budgetMs: 1_000 },
      { op: 'follow', handle: HANDLE, action: 'unfollow', budgetMs: 1_000 },
      { op: 'like', shortcode: SC, action: 'like', budgetMs: 1_000 },
    ];
    for (const r of ok) expect(parseActRequest(r)).toEqual(r);
    const bad: unknown[] = [
      null, {}, { op: 'open', handle: 'Maiusculas', via: 'profile', budgetMs: 1 }, { op: 'open', handle: HANDLE, via: 'outro', budgetMs: 1 }, { op: 'open', handle: HANDLE, via: 'profile', budgetMs: 1e9 },
      { op: 'type', box: BOX, text: '', typing: TYPING, budgetMs: 1 }, { op: 'type', box: BOX, text: 'a'.repeat(1_001), typing: TYPING, budgetMs: 1 }, { op: 'type', box: BOX, text: 'a', typing: { speed: 9, typoChance: 0 }, budgetMs: 1 },
      { op: 'type', box: { thread: HANDLE, post: SC }, text: 'a', typing: TYPING, budgetMs: 1 }, { op: 'submit', box: BOX, text: ' Oi', accountId: ACCOUNT, budgetMs: 1 }, { op: 'submit', box: BOX, text: 'Oi', accountId: 'x', budgetMs: 1 },
      { op: 'follow', handle: HANDLE, action: 'block', budgetMs: 1 }, { op: 'like', shortcode: 'a/b', action: 'like', budgetMs: 1 },
    ];
    for (const r of bad) expect(parseActRequest(r), JSON.stringify(r)?.slice(0, 80)).toBeNull();
  });

  it('um gesto por vez: o segundo não age, e um envio ocupado é uma recusa', async () => {
    const s = withTab();
    const run = createActor(s.page);
    const a = run({ op: 'type', box: BOX, text: 'Oi', typing: TYPING, budgetMs: 60_000 });
    expect(await run({ op: 'type', box: BOX, text: 'Oi', typing: TYPING, budgetMs: 60_000 })).toEqual({ error: 'BUSY' });
    expect(await run({ op: 'submit', box: BOX, text: 'Oi', accountId: ACCOUNT, budgetMs: 20_000 })).toEqual({ refused: 'BUSY' });
    await a;
    expect(s.clicks).not.toContain('conversa-enviar');
  });
});

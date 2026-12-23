// A tela de escrever e agir na estrutura observada ao vivo em 2026-12-23 (sessão 6.1): o perfil com a janela de conversa por cima, a página
// /direct/t/<id>/, o diálogo Nova mensagem, o de deixar de seguir e a página de um post com a caixa de comentário. O jsdom não tem layout nem
// execCommand: act() põe um retângulo em tudo e um editor que redesenha como o da página (assíncrono, com o botão Enviar só com texto).
// Só dados inventados.
import { JSDOM } from 'jsdom';
import { domActPage } from '../src/act-page';
import type { ActPage } from '../src/act-page';
import { HANDLE, profilePage, sidebar } from './connections-dom';

export { HANDLE };
export const SC = 'EXEMPLO01';
export const ACCOUNT = '9000000001';
const icon = (label: string, size = 24) => '<svg aria-label="' + label + '" height="' + size + '" width="' + size + '"><title>' + label + '</title></svg>';
const button = (id: string, inner: string, attrs = '') => '<div role="button" tabindex="0" id="' + id + '"' + attrs + '>' + inner + '</div>';

export interface ThreadSpec {
  handle?: string;
  name?: string;
  /** Mensagens já na conversa. */
  messages?: string[];
  /** false = sem onde escrever. */
  composer?: boolean;
  /** Mais alguma coisa no lugar do compositor. */
  extra?: string;
  id?: string;
}
/** Uma mensagem: um article com o texto, em que cada emoji é uma imagem e a quebra de linha fica no texto; ao lado, as ações dela. */
export const bubble = (text: string) =>
  '<div role="group"><div role="article" aria-roledescription="message" tabindex="0"><div role="presentation"><span dir="auto"><div dir="auto">' +
  text.replace(/\p{Extended_Pictographic}/gu, (e) => '<span><img alt="' + e + '" height="16" width="16"></span>') + '</div></span></div></div>' +
  '<div role="group" aria-label="Message actions">' + button('acao', icon('Responda à mensagem de conta_teste', 16)) + '</div></div>';

function composer(id: string): string {
  return '<div class="barra">' + button(id + '-emoji', icon('Escolha um emoji')) +
    '<div><div contenteditable="true" role="textbox" spellcheck="false" tabindex="0" aria-placeholder="Mensagem..." data-lexical-editor="true" id="' + id + '-caixa"><p dir="auto"><br data-lexical-managed-linebreak="true"></p></div>' +
    '<div aria-hidden="true"><div>Mensagem...</div></div></div><div class="enviar">' + button(id + '-voz', icon('Clipe de voz')) + '</div></div>';
}

/** Uma conversa: o topo com o link do perfil, as mensagens e o compositor. */
export function thread(o: ThreadSpec = {}): string {
  const handle = o.handle ?? HANDLE;
  const id = o.id ?? 'conversa';
  const name = o.name ?? 'Conta Exemplo';
  return '<div id="' + id + '"><div><div>' + button(id + '-voltar', icon('Voltar', 20)) +
    '<a aria-label="Abrir a página de perfil de ' + handle + '" href="/' + handle + '/" role="link" tabindex="0" id="' + id + '-topo"><h2 dir="auto"><span title="' + name + '">' + name + '</span></h2></a>' +
    button(id + '-fechar', icon('Fechar', 20)) + '</div></div>' +
    '<div aria-label="' + name + '"><div data-mw-file-dropzone="true"><div><div data-pagelet="IGDMessagesList" id="' + id + '-mensagens"><a href="/' + handle + '/" role="link" id="' + id + '-ver">Ver perfil</a>' +
    (o.messages ?? []).map(bubble).join('') + '</div></div><div>' + (o.composer === false ? '' : composer(id)) + (o.extra ?? '') + '</div></div></div></div>';
}
export const tabs = (...threads: string[]) => '<div data-pagelet="IGDChatTabsRootContentOffMsys">' + button('abas', icon('Mensagens') + '<span>Mensagens</span>') + threads.join('') + '</div>';

/** /direct/t/<id>/: a lista de conversas ao lado, com outra pessoa. */
export const threadPage = (o: ThreadSpec = {}) =>
  sidebar() + '<main role="main"><div role="navigation" aria-label="Lista de tópicos">' + button('outra-conversa', '<span>Outra Pessoa</span><span>Oi, tudo bem?</span>') + '</div>' + thread(o) + '</main>';

/** /direct/inbox/ com o diálogo Nova mensagem fechado; options: [nome, handle] das pessoas que a busca traz. */
export const inbox = () => sidebar() + '<main role="main"><div role="navigation" aria-label="Lista de tópicos">' + button('nova', icon('Nova mensagem')) + button('outra-conversa', '<span>Outra Pessoa</span>') + '</div></main>';
export const option = (id: string, name: string, handle: string, selected = false) =>
  '<div aria-selected="' + selected + '" role="option" tabindex="0" id="' + id + '"><div><div><img alt="Avatar do usuário"></div><div><div><span dir="auto"><span>' + name + '</span></span></div><span dir="auto"><span>' + handle +
  '</span></span></div><label><input type="checkbox" name="IGDRecipientContactSearchResultCheckbox" aria-label="' + name + '"></label></div></div>';
export const picker = (options: string, enabled = false) =>
  '<div role="dialog" id="dialogo"><h1>Nova mensagem</h1><div><label>Para:</label><input type="text" name="queryBox" placeholder="Pesquisar..." id="busca"></div><div role="listbox">' + options + '</div>' +
  '<div role="button" tabindex="' + (enabled ? 0 : -1) + '"' + (enabled ? '' : ' aria-disabled="true"') + ' id="conversar"><span>Conversa</span></div></div>';

/** O diálogo que o botão "Seguindo" abre. */
export const followingDialog = (handle = HANDLE) =>
  '<div aria-modal="true" role="dialog" id="seguindo-dialogo"><div>' + button('fechar-dialogo', icon('Fechar', 18)) + '<span dir="auto">' + handle + '</span>' +
  ['Adicionar à lista Amigos Próximos', 'Adicionar aos Favoritos', 'Silenciar', 'Restringir', 'Deixar de seguir'].map((t, i) => button('item-' + i, '<span dir="auto"><span>' + t + '</span></span>')).join('') + '</div></div>';
/** A fila de contas sugeridas que o cabeçalho abre depois de seguir: cada uma com um "Seguir" que é um div. */
export const suggestions = '<section id="sugestoes"><ul>' + [1, 2, 3].map((n) => '<li><a role="link" href="/pessoa_' + n + '/">pessoa_' + n + '</a>' + button('sugerida-' + n, 'Seguir') + '</li>').join('') + '</ul></section>';

export const post = (o: { liked?: boolean; comments?: string[] } = {}) =>
  sidebar() + button('criar', 'Postar') + '<main role="main"><div><ul>' + (o.comments ?? []).map((c) => '<li><span dir="auto">' + c + '</span>' + button('curtir-comentario', icon('Curtir', 16)) + '</li>').join('') + '</ul>' +
  '<section id="acoes-post"><span><div>' + button('coracao', icon(o.liked ? 'Descurtir' : 'Curtir')) + '</div></span><span role="button" tabindex="0" id="contagem">1</span><span><div>' + button('comentar', icon('Comentar')) + '</div></span></section>' +
  '<section><form method="POST" id="form"><div>' + button('emoji', icon('Emoji')) + '<textarea aria-label="Adicione um comentário..." placeholder="Adicione um comentário..." id="comentario"></textarea></div></form></section></div></main>';

export interface Stage {
  win: Window & typeof globalThis;
  doc: Document;
  page: ActPage<Element>;
  /** Tudo o que recebeu um clique, pelo id. */
  clicks: string[];
  /** Teclas (key de cada keydown). */
  keys: string[];
  el(id: string): Element;
  /** Chamado a cada clique, com o id. */
  onClick: (id: string) => void;
  /** Muda o texto da caixa de mensagem (o editor redesenha). */
  setEditor(caixa: Element, text: string): void;
}

/** Relógio falso: sleep anda na hora, e o editor redesenha no próximo sleep, como na página. */
export function act(html: string, path: string, opts: { cookie?: string } = {}): Stage {
  const dom = new JSDOM('<!doctype html><body>' + html + '</body>', { url: 'https://www.instagram.com' + path, pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;
  doc.cookie = opts.cookie ?? 'ds_user_id=' + ACCOUNT;
  win.Element.prototype.getBoundingClientRect = () => ({ top: 100, left: 100, width: 40, height: 20, right: 140, bottom: 120, x: 100, y: 100, toJSON: () => ({}) }) as DOMRect;
  win.Element.prototype.scrollIntoView = () => {};
  const model = new Map<Element, string>();
  let redraw: (() => void)[] = [];
  const render = (caixa: Element) => {
    const text = model.get(caixa) ?? '';
    const lines = text.split('\n');
    caixa.innerHTML = '<p dir="auto">' + lines.map((l) => (l === '' ? '' : '<span data-lexical-text="true">' + l.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</span>')).join('<br>') +
      (lines.at(-1) === '' ? '<br data-lexical-managed-linebreak="true">' : '') + '</p>';
    const bar = caixa.closest('.barra')!.querySelector('.enviar')!;
    const id = caixa.id.replace('-caixa', '');
    bar.innerHTML = text === '' ? button(id + '-voz', icon('Clipe de voz')) : button(id + '-enviar', icon('Send', 18), ' aria-label="Enviar"');
  };
  const change = (caixa: Element, f: (t: string) => string) => {
    model.set(caixa, f(model.get(caixa) ?? ''));
    redraw.push(() => render(caixa));
  };
  for (const caixa of Array.from(doc.querySelectorAll('[data-lexical-editor="true"]'))) {
    caixa.addEventListener('beforeinput', (e) => {
      if ((e as InputEvent).inputType !== 'insertLineBreak') return;
      e.preventDefault();
      change(caixa, (t) => t + '\n');
    });
    caixa.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key !== 'Backspace') return;
      e.preventDefault();
      change(caixa, (t) => Array.from(t).slice(0, -1).join(''));
    });
  }
  const s: Stage = {
    win, doc, clicks: [], keys: [], onClick: () => {}, el: (id) => doc.getElementById(id)!, page: null as unknown as ActPage<Element>,
    setEditor(caixa, text) {
      model.set(caixa, text);
      render(caixa);
    },
  };
  Object.defineProperty(doc, 'execCommand', {
    value: (cmd: string, _ui: boolean, text = '') => {
      const el = doc.activeElement!;
      if (el instanceof win.HTMLTextAreaElement || el instanceof win.HTMLInputElement) {
        const was = el.value;
        el.value = cmd === 'delete' ? Array.from(was).slice(0, -1).join('') : was + text;
        // A caixa de comentário troca de elemento quando deixa de estar vazia, e o botão Postar aparece.
        if (el instanceof win.HTMLTextAreaElement && (was === '') !== (el.value === '')) {
          const twin = el.cloneNode() as HTMLTextAreaElement;
          twin.value = el.value;
          el.replaceWith(twin);
          s.el('form').querySelector('#postar')?.remove();
          if (twin.value !== '') twin.insertAdjacentHTML('afterend', '<div>' + button('postar', 'Postar') + '</div>');
        }
        return true;
      }
      if (cmd === 'insertText' && el.getAttribute('data-lexical-editor') === 'true') change(el, (t) => t + text);
      return true;
    },
  });
  doc.addEventListener('keydown', (e) => void s.keys.push(e.key), true);
  doc.addEventListener('click', (e) => {
    const id = (e.target as Element).closest('[id]')?.id ?? '?';
    s.clicks.push(id);
    s.onClick(id);
  }, true);
  let t = 1_000;
  s.page = {
    ...domActPage(win, () => 7),
    now: () => t,
    delay: (spec) => spec.medianMs,
    random: () => 0.5,
    sleep: async (ms) => {
      t += Math.max(1, ms);
      const todo = redraw;
      redraw = [];
      for (const f of todo) f();
    },
  };
  return s;
}
export { profilePage };

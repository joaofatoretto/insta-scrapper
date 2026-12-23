// Seletores do Instagram Web: o único lugar da extensão que conhece o DOM da página.
// Mapa completo, com o que foi observado e como conferir quando a interface mudar: docs/dom-map.md.
//
// Regras (T6 da sessão 1.3):
//  - por rótulo e papel antes de qualquer outra coisa; atributos estáveis (href, name, role, aria-label, data-lexical-editor,
//    aria-selected, type); as classes do Instagram são atômicas e ofuscadas e NUNCA entram aqui;
//  - o rótulo muda de idioma (a interface observada é pt-BR com alguns rótulos em inglês), então todo rótulo é uma lista:
//    "observed" é o texto visto na tela em 2026-12-18; "hypothesis" é o que se espera em outro idioma ou estado, ainda não visto;
//  - cada controle diz se foi "observado", "parcial" (visto, mas faltou um detalhe, descrito em "what") ou "hipotese";
//  - aqui só se ACHA o elemento: clicar, digitar e esperar são das sessões de ação, e passam pelo governador.

import { detectBlockInPath } from '@insta/shared/block';
import { CONNECTION_KINDS, IG_HANDLE_PATTERN, SEARCH_TARGET_ROLES } from '@insta/shared/constants';
import type { ConnectionKind, SearchLinkClass, SearchOpenAt, SearchTargetRole, ThreadState } from '@insta/shared/constants';
import { pageRouteOf } from '@insta/shared/navigation';

// ---------------------------------------------------------------------------------------------------------------------
// Tipos mínimos do DOM (como PageLike em page.ts): este arquivo é importado por pacotes sem a lib DOM (o typecheck do mcp
// inclui os testes que usam a extensão), então não nomeia Element nem ParentNode; Element e Document do DOM satisfazem os dois.

/** Nó do DOM, só o necessário para juntar o texto visível. */
export interface NodeLike {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string | null;
  readonly childNodes: ArrayLike<NodeLike>;
}

/** O pedaço de um elemento que as funções de busca usam. */
export interface ElementLike {
  readonly id: string;
  readonly tagName: string;
  readonly textContent: string | null;
  readonly nodeType: number;
  readonly nodeName: string;
  readonly childNodes: ArrayLike<NodeLike>;
  readonly parentElement: ElementLike | null;
  readonly children: ArrayLike<ElementLike>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  closest(selector: string): ElementLike | null;
  querySelector(selector: string): ElementLike | null;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
  getBoundingClientRect(): { readonly height: number };
}

/** Onde se busca: um document ou um elemento. */
export interface RootLike {
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rótulos

/** Lista de rótulos aceitos: o que foi visto (pt-BR e en misturados) e o que é só hipótese a conferir. */
export interface Labels {
  readonly observed: readonly string[];
  readonly hypothesis: readonly string[];
  /** observed + hypothesis. */
  readonly all: readonly string[];
}

function L(observed: readonly string[], hypothesis: readonly string[] = []): Labels {
  return { observed, hypothesis, all: [...observed, ...hypothesis] };
}

/**
 * Rótulos da interface por nome. Rótulo em inglês só está em "observed" onde o Instagram o mostrou assim na conta
 * observada (abas "Primary" e "General", botão "Accept"); o resto do inglês é hipótese.
 */
export const LABELS = {
  // navegação lateral
  navHome: L(['Página inicial'], ['Home']),
  navReels: L(['Reels']),
  navMessages: L(['Mensagens'], ['Messages']),
  navSearch: L(['Pesquisa'], ['Search']),
  navProfile: L(['Perfil'], ['Profile']),
  /**
   * alt da foto do perfil (modelos: {handle} é o handle). Só serve para conferir que a foto dentro do link Perfil é da
   * mesma conta do href; alt que não casa com nenhum modelo não diz nada (não recusa o link).
   */
  profilePictureAlt: L(['Foto do perfil de {handle}'], ["{handle}'s profile picture", '{handle}’s profile picture', 'Foto de perfil de {handle}']),
  // inbox
  threadList: L(['Lista de tópicos'], ['Thread list', 'Chats']),
  newMessage: L(['Nova mensagem'], ['New message']),
  accountSwitcher: L(['Ícone de seta para baixo']),
  inboxSearchPlaceholder: L(['Pesquisar'], ['Search']),
  tabRequests: L(['Pedidos'], ['Requests']),
  tabPrimary: L(['Primary'], ['Principal']),
  tabGeneral: L(['General'], ['Geral']),
  unread: L(['Não lido'], ['Unread']),
  // conversa
  threadInfo: L(['Informações da conversa'], ['Conversation information', 'Chat info']),
  threadSend: L(['Enviar'], ['Send']),
  /** aria-label do link com a foto e o nome no topo de uma conversa ({handle}): diz de quem ela é. */
  threadProfile: L(['Abrir a página de perfil de {handle}'], ['Open the profile page of {handle}']),
  /** A conta está impedida de mandar mensagens. O texto é o do próprio código do Instagram (2026-12-23); na tela, nunca visto. */
  threadRestricted: L([], ['Você não pode enviar mensagens no momento', "You can't send messages right now", "You can't send messages for now"]),
  /** A conversa em que o Instagram espera a pessoa aceitar o convite (nunca vista). */
  threadLimited: L([], ['Convite enviado', 'Solicitação enviada', 'Aguardando aprovação', 'Invite sent', 'Request sent']),
  // diálogo Nova mensagem
  newMessageConfirm: L(['Conversa'], ['Chat']),
  close: L(['Fechar'], ['Close']),
  back: L(['Voltar'], ['Back']),
  // solicitações
  requestsHeading: L(['Pedidos de contato'], ['Message requests']),
  requestsHidden: L(['Solicitações ocultas'], ['Hidden requests']),
  requestsSeeAll: L(['Ver todos'], ['See all']),
  requestsDeleteAll: L(['Delete all'], ['Excluir tudo', 'Excluir todas', 'Excluir todos']),
  requestBlock: L(['Bloquear'], ['Block']),
  requestDelete: L(['Excluir'], ['Delete']),
  requestAccept: L(['Accept'], ['Aceitar', 'Permitir', 'Allow']),
  // perfil
  follow: L(['Seguir'], ['Follow']),
  following: L(['Seguindo'], ['Following']),
  requested: L([], ['Solicitado', 'Requested']),
  /** O item do diálogo que o botão "Seguindo" abre. */
  unfollowConfirm: L(['Deixar de seguir'], ['Unfollow']),
  followBack: L([], ['Seguir de volta', 'Follow back']),
  profileMessage: L(['Enviar mensagem'], ['Message']),
  profileOptions: L(['Opções'], ['Options']),
  /** Título do diálogo de cada lista (sessão 4.3). */
  followersHeading: L(['Seguidores'], ['Followers']),
  followingHeading: L(['Seguindo'], ['Following']),
  followersCounter: L(['seguidores'], ['followers']),
  followingCounter: L(['seguindo'], ['following']),
  // post
  like: L(['Curtir'], ['Like']),
  unlike: L(['Descurtir'], ['Unlike']),
  comment: L(['Comentar'], ['Comment']),
  share: L(['Compartilhar', 'Compartilhar post'], ['Share', 'Share post']),
  save: L(['Salvar'], ['Save']),
  commentBox: L(['Adicione um comentário...'], ['Add a comment...', 'Add a comment…', 'Adicione um comentário…']),
  commentSubmit: L(['Postar'], ['Post']),
  loadMoreComments: L(['Carregar mais comentários'], ['Load more comments']),
  /** Título do diálogo de quem curtiu (sessão 4.2). */
  likersHeading: L(['Curtidas'], ['Likes']),
  // Contado ("Ver 3 respostas", "Ver 1 resposta"): quem compara é isRepliesLabel; aqui só o texto sem número.
  viewReplies: L(['Ver respostas'], ['View replies', 'View all replies']),
  // busca
  searchInput: L(['Entrada da pesquisa'], ['Search input']),
  // Item "ver todos os resultados" das sugestões da caixa (sessão 2.7): nenhum visto ainda; a sondagem conta quantos aparecem.
  searchSeeAll: L([], ['Ver todos os resultados', 'See all results']),
  // página indisponível (perfil inexistente; sessão 2.1). "observed" aqui = detectado ao vivo: em 2026-12-19 o detector achou o
  // aviso numa interface pt-BR (pageNotice "unavailable"), sem registrar qual rótulo pt-BR casou nem o elemento que o leva.
  pageUnavailable: L(['Esta página não está disponível.'], ['Esta página não está disponível', "Sorry, this page isn't available.", 'Sorry, this page isn’t available.', "Sorry, this page isn't available"]),
  // Linha de baixo do aviso: só documentação (o detector não a usa); textos não conferidos letra a letra.
  pageUnavailableDetail: L([], [
    'O link em que você clicou pode não estar funcionando, ou a página pode ter sido removida.',
    'The link you followed may be broken, or the page may have been removed.',
  ]),
  // avisos de bloqueio (nenhum observado)
  blockNotice: L([], ['Tente novamente mais tarde', 'Try again later']),
  restrictionNotice: L([], [
    'Restringimos determinadas atividades',
    'Restringimos algumas atividades',
    'We restrict certain activity',
    'Sua conta foi restringida',
    'Your account has been restricted',
    'Sua conta está restrita',
    'Your account is restricted',
  ]),
} as const satisfies Record<string, Labels>;

// ---------------------------------------------------------------------------------------------------------------------
// Funções puras que montam e aplicam seletores (sem lógica de ação)

/** Texto comparável: sem acento, minúsculo, reticências unicode como "...", espaços colapsados. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Texto que a pessoa vê num elemento: os nós de texto, sem o que está dentro de svg (os ícones do Instagram trazem um
 * <title>, que entra no textContent e atrapalha a comparação). Elementos vizinhos são separados por espaço.
 */
export function visibleText(el: NodeLike): string {
  const parts: string[] = [];
  const walk = (node: NodeLike): void => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child === undefined) continue;
      if (child.nodeType === 3) parts.push(child.textContent ?? '');
      else if (child.nodeType === 1 && child.nodeName.toLowerCase() !== 'svg') walk(child);
    }
  };
  walk(el);
  return parts.join(' ');
}

/**
 * Como visibleText, mas desiste (null) assim que o texto juntado passa de max caracteres, sem visitar o resto da árvore.
 */
export function visibleTextUpTo(el: NodeLike, max: number): string | null {
  const parts: string[] = [];
  let length = 0;
  const walk = (node: NodeLike): boolean => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child === undefined) continue;
      if (child.nodeType === 3) {
        const t = child.textContent ?? '';
        parts.push(t);
        length += t.length + 1;
        if (length > max) return false;
      } else if (child.nodeType === 1 && child.nodeName.toLowerCase() !== 'svg' && !walk(child)) return false;
    }
    return true;
  };
  return walk(el) ? parts.join(' ') : null;
}

/** O texto é igual (normalizado) a algum dos rótulos? */
export function labelMatches(text: string, labels: readonly string[]): boolean {
  const t = normalizeText(text);
  return t !== '' && labels.some((l) => normalizeText(l) === t);
}

/** O texto contém (normalizado) algum dos rótulos? */
export function labelContained(text: string, labels: readonly string[]): boolean {
  const t = normalizeText(text);
  return t !== '' && labels.some((l) => t.includes(normalizeText(l)));
}

/** Literal de string CSS entre aspas duplas. */
export function cssString(value: string): string {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Seletor "base[attr=rótulo]" para cada rótulo (uma lista separada por vírgula), opcionalmente dentro de um ou mais escopos.
 * Ex.: labelSelector('svg', 'aria-label', ['Curtir', 'Like']) -> svg[aria-label="Curtir"], svg[aria-label="Like"]
 */
export function labelSelector(base: string, attr: string, labels: readonly string[], scope?: string | readonly string[]): string {
  const scopes = scope === undefined ? [''] : typeof scope === 'string' ? [scope] : scope;
  const out: string[] = [];
  for (const s of scopes) for (const l of labels) out.push((s ? s + ' ' : '') + base + '[' + attr + '=' + cssString(l) + ']');
  return out.join(', ');
}

/** svg com aria-label igual a um dos rótulos (os ícones de ação do Instagram são svg com aria-label). */
export function svgLabelSelector(labels: readonly string[], scope?: string | readonly string[]): string {
  return labelSelector('svg', 'aria-label', labels, scope);
}

/** Seletor de href: a[href^=...] / a[href$=...] / a[href=...]. */
export function hrefSelector(op: '=' | '^=' | '$=', value: string): string {
  return 'a[href' + op + cssString(value) + ']';
}

// ---------------------------------------------------------------------------------------------------------------------
// Controles

export type Status = 'observado' | 'parcial' | 'hipotese';

export interface Control {
  /** Seletor CSS dos candidatos (já inclui o escopo e, nos controles por aria-label, os rótulos). */
  readonly css: string;
  /** Como o rótulo entra: 'aria' já está no css; 'text' compara o texto do candidato (exato); 'contains' compara por trecho. */
  readonly via: 'aria' | 'text' | 'contains' | 'none';
  /** Rótulos aceitos (pt-BR e en); ausente quando o controle não depende de texto. */
  readonly labels?: Labels;
  /** Papel do elemento clicável/alvo. */
  readonly role: string;
  /** Quando o candidato é um ícone (svg), o ancestral que recebe o clique: use clickTarget. */
  readonly clickable?: string;
  readonly status: Status;
  /** O que o seletor acha, em uma linha. */
  readonly what: string;
}

/** Ancestral que recebe o clique de um ícone: o botão (div[role=button] ou button) ou o link em volta do svg. */
const CLICKABLE = '[role="button"], button, a[href], [role="link"]';

const ROLE_BUTTON = '[role="button"], button';

/**
 * Link permanente de um comentário (a data dele): /p/<shortcode>/c/<id>/ (visto ao vivo em 2026-12-23, um por comentário de
 * primeiro nível). Diz de que post e de que comentário é cada item da lista.
 */
export const COMMENT_LINK = 'a[href^="/p/"][href*="/c/"]';

/** Onde o item "ver todos os resultados" pode estar (sessão 2.7, hipótese): links, botões, itens de lista e texto. */
export const SEARCH_SEE_ALL_CANDIDATES = 'a[href], [role="link"], [role="button"], button, [role="option"], [role="menuitem"], span, div';
/** Texto máximo de um candidato a "ver todos os resultados" (um bloco maior nem é juntado inteiro). */
const SEARCH_SEE_ALL_MAX_CHARS = 80;

/** Onde o título de página indisponível pode estar (sessão 2.1): títulos e spans de texto. */
export const PAGE_UNAVAILABLE_CANDIDATES = 'h1, h2, h3, [role="heading"], span';
/** Dentro destes, um texto igual ao aviso é conteúdo de alguém (comentário, legenda), não o aviso da página. */
const PAGE_UNAVAILABLE_EXCLUDED = '[role="dialog"], article';
/** Texto máximo de um candidato (o título é curto; um bloco maior nem é juntado inteiro). */
const PAGE_UNAVAILABLE_MAX_CHARS = 120;

const CONTROLS = {
  // ---- Navegação lateral (todas as páginas; observado) ----
  navHome: { css: 'a[role="link"][href="/"]', via: 'none', labels: LABELS.navHome, role: 'link', status: 'observado', what: 'Link "Página inicial" da navegação lateral.' },
  navReels: { css: hrefSelector('^=', '/reels/'), via: 'none', labels: LABELS.navReels, role: 'link', status: 'observado', what: 'Link "Reels" (/reels/).' },
  navMessages: { css: hrefSelector('^=', '/direct/inbox'), via: 'none', labels: LABELS.navMessages, role: 'link', status: 'observado', what: 'Link "Mensagens" (/direct/inbox/); é o mesmo de loggedInNav.' },
  navSearch: { css: hrefSelector('=', '/explore/'), via: 'none', labels: LABELS.navSearch, role: 'link', status: 'observado', what: 'Link "Pesquisa" da navegação (/explore/, a grade do explorar; a caixa de busca é searchInput).' },
  navProfile: {
    css: hrefSelector('^=', '/'),
    via: 'text',
    labels: LABELS.navProfile,
    role: 'link',
    status: 'observado',
    what: 'Link "Perfil" da barra lateral (a[role=link] href="/<handle>/" com a foto "Foto do perfil de <handle>" e o texto "Perfil", que fica no DOM com a barra recolhida). Dá o handle da conta ativa: use findProfileHandle (confere o href e o alt da foto). Só leitura, nunca clicar.',
  },

  // ---- Inbox (/direct/inbox/) ----
  inboxThreadList: {
    css: labelSelector('nav', 'aria-label', LABELS.threadList.all) + ', ' + labelSelector('[role="navigation"]', 'aria-label', LABELS.threadList.all),
    via: 'none',
    labels: LABELS.threadList,
    role: 'navigation',
    status: 'observado',
    what: 'Coluna da lista de conversas (navigation com aria-label "Lista de tópicos").',
  },
  inboxThreadItem: {
    css: '[role="navigation"] div[role="button"][tabindex="0"]',
    via: 'none',
    role: 'button',
    status: 'parcial',
    what: 'Candidatos a conversa da lista: div[role=button][tabindex=0] sem link nem href (o id da conversa não está no DOM). Também casa o botão Nova mensagem e o de trocar de conta: use findThreadItems.',
  },
  inboxAccountSwitcher: { css: svgLabelSelector(LABELS.accountSwitcher.all), via: 'aria', labels: LABELS.accountSwitcher, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone ao lado do handle no cabeçalho do inbox (troca de conta): nunca clicar; só existe para ser excluído dos itens de conversa.' },
  inboxTab: { css: '[role="tab"]', via: 'none', role: 'tab', status: 'observado', what: 'Abas do inbox ("Primary", "General", "Pedidos"); aria-selected diz a ativa.' },
  inboxTabSelected: { css: '[role="tab"][aria-selected="true"]', via: 'none', role: 'tab', status: 'observado', what: 'A aba ativa do inbox.' },
  inboxTabRequests: { css: '[role="tab"]', via: 'text', labels: LABELS.tabRequests, role: 'tab', status: 'observado', what: 'Aba "Pedidos" (leva a /direct/requests/).' },
  inboxNewMessage: {
    css: svgLabelSelector(LABELS.newMessage.all),
    via: 'aria',
    labels: LABELS.newMessage,
    role: 'button',
    clickable: CLICKABLE,
    status: 'observado',
    what: 'Ícone "Nova mensagem" (clicar abre o diálogo de nova mensagem).',
  },
  inboxSearch: {
    css: labelSelector('input', 'placeholder', LABELS.inboxSearchPlaceholder.all),
    via: 'none',
    labels: LABELS.inboxSearchPlaceholder,
    role: 'textbox',
    status: 'observado',
    what: 'Campo "Pesquisar" do inbox (placeholder; a busca do explorar usa searchInput, por aria-label).',
  },
  inboxUnreadMarker: { css: 'span, div', via: 'text', labels: LABELS.unread, role: 'text', status: 'parcial', what: 'Texto "Não lido" dentro de uma conversa (visto nas solicitações; na aba Primary só o negrito foi notado). Use hasUnreadMarker.' },

  // ---- Conversa (/direct/t/<id>/) ----
  threadComposer: {
    css: 'div[role="textbox"][contenteditable="true"][data-lexical-editor="true"]',
    via: 'none',
    role: 'textbox',
    status: 'observado',
    what: 'Compositor de mensagem (editor Lexical, aria-placeholder "Mensagem..."). Não existe em solicitações ainda não aceitas.',
  },
  threadInfo: { css: svgLabelSelector(LABELS.threadInfo.all), via: 'aria', labels: LABELS.threadInfo, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Informações da conversa" (também existe em solicitações).' },
  threadSend: { css: labelSelector('[role="button"]', 'aria-label', LABELS.threadSend.all), via: 'aria', labels: LABELS.threadSend, role: 'button', status: 'observado', what: 'Botão "Enviar" do compositor (div[role=button] com aria-label; o svg de dentro diz "Send"): só existe com texto na caixa. Use findThreadSend, que parte do compositor.' },
  threadMessages: { css: '[data-pagelet="IGDMessagesList"]', via: 'none', role: 'list', status: 'observado', what: 'As mensagens da conversa aberta.' },
  threadProfileLink: { css: 'a[role="link"][aria-label][href^="/"]', via: 'none', labels: LABELS.threadProfile, role: 'link', status: 'observado', what: 'Candidatos ao link do topo da conversa ("Abrir a página de perfil de <handle>"). Use findThread, que confere o rótulo e o href.' },

  // ---- Diálogo Nova mensagem ----
  newMessageQuery: { css: 'input[name="queryBox"]', via: 'none', role: 'textbox', status: 'observado', what: 'Campo de busca do diálogo Nova mensagem (placeholder "Pesquisar...").' },
  newMessageRecipient: {
    css: 'input[type="checkbox"][name="IGDRecipientContactSearchResultCheckbox"]',
    via: 'none',
    role: 'checkbox',
    status: 'observado',
    what: 'Checkbox de cada contato sugerido; o aria-label é o nome do contato (use recipientCheckboxSelector).',
  },
  newMessageOption: { css: '[role="dialog"] [role="listbox"] [role="option"]', via: 'none', role: 'option', status: 'observado', what: 'Cada pessoa da busca do diálogo Nova mensagem: o nome e, por último, o handle; aria-selected diz se está escolhida. Use findRecipientOption (o nome pode imitar o handle de outra pessoa).' },
  newMessageConfirm: { css: '[role="dialog"] [role="button"]', via: 'text', labels: LABELS.newMessageConfirm, role: 'button', status: 'observado', what: 'Botão "Conversa" do diálogo; vem com aria-disabled="true" até haver destinatário.' },

  // ---- Diálogos genéricos ----
  dialog: { css: '[role="dialog"]', via: 'none', role: 'dialog', status: 'observado', what: 'Qualquer diálogo (Nova mensagem, curtidas, seguidores, seguindo).' },
  dialogClose: { css: svgLabelSelector(LABELS.close.all, '[role="dialog"]'), via: 'aria', labels: LABELS.close, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Fechar" dentro de um diálogo.' },
  postModalClose: { css: svgLabelSelector(LABELS.close.all), via: 'aria', labels: LABELS.close, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Fechar" do modal de post: fica FORA do [role=dialog] (observado ao vivo). O jeito observado de fechar o modal é a tecla Escape.' },
  dialogFollow: { css: '[role="dialog"] button', via: 'text', labels: LABELS.follow, role: 'button', status: 'observado', what: 'Botão "Seguir" de cada linha das listas em diálogo (curtidas, seguidores, seguindo). Ler a lista nunca deve clicar nele.' },

  // ---- Solicitações (/direct/requests/) ----
  requestsHeading: { css: 'h1, h2, [role="heading"]', via: 'text', labels: LABELS.requestsHeading, role: 'heading', status: 'observado', what: 'Título "Pedidos de contato".' },
  requestsHidden: { css: ROLE_BUTTON, via: 'text', labels: LABELS.requestsHidden, role: 'button', status: 'observado', what: 'Botão "Solicitações ocultas" (leva às ocultas).' },
  requestsSeeAll: { css: ROLE_BUTTON, via: 'text', labels: LABELS.requestsSeeAll, role: 'button', status: 'observado', what: 'Botão "Ver todos" da lista de solicitações (a visão padrão mostra só os últimos 30 dias; ele expande os antigos).' },
  // PERIGO: apaga TODAS as solicitações. Reconhecido só para ser evitado; nunca clicar sem decisão explícita do usuário.
  requestsDeleteAll: { css: ROLE_BUTTON, via: 'contains', labels: LABELS.requestsDeleteAll, role: 'button', status: 'parcial', what: 'Botão "Delete all <N>" da lista expandida (em inglês; "Excluir tudo/todas" é hipótese): APAGA TODAS as solicitações. NUNCA clicar sem decisão do usuário; existe só para ser reconhecido e excluído dos itens.' },
  requestsItem: {
    css: '[role="navigation"] :is(button, [role="button"])',
    via: 'none',
    role: 'button',
    status: 'parcial',
    what: 'Cada solicitação é um botão dentro da navigation (nome, prévia, tempo, "Não lido"); a sondagem não guardou se é button ou div[role=button].',
  },
  requestAccept: { css: ROLE_BUTTON, via: 'text', labels: LABELS.requestAccept, role: 'button', status: 'parcial', what: 'Botão "Accept" da solicitação aberta (em inglês na conta observada; "Aceitar" é hipótese). Presença dele sem compositor identifica uma solicitação.' },
  requestBlock: { css: ROLE_BUTTON, via: 'text', labels: LABELS.requestBlock, role: 'button', status: 'observado', what: 'Botão "Bloquear" da solicitação aberta.' },
  requestDelete: { css: ROLE_BUTTON, via: 'text', labels: LABELS.requestDelete, role: 'button', status: 'observado', what: 'Botão "Excluir" da solicitação aberta.' },

  // ---- Perfil (/<handle>/) ----
  profileHeader: { css: 'header', via: 'none', role: 'banner', status: 'observado', what: 'Cabeçalho do perfil: tudo que é do perfil fica dentro dele.' },
  profileFollow: { css: 'header button[type="button"]', via: 'text', labels: LABELS.follow, role: 'button', status: 'observado', what: 'Botão "Seguir" do cabeçalho (button de verdade; num modal de post, o header do autor tem outro igual, então chame na página do perfil). Os outros estados (Seguindo, Solicitado, Seguir de volta) são hipóteses: ver followState.' },
  profileMessage: { css: 'header [role="button"]', via: 'text', labels: LABELS.profileMessage, role: 'button', status: 'observado', what: 'Botão "Enviar mensagem" do cabeçalho (div[role=button]).' },
  profileOptions: { css: svgLabelSelector(LABELS.profileOptions.all, 'header'), via: 'aria', labels: LABELS.profileOptions, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Opções" do cabeçalho (menu com bloquear, denunciar...).' },
  profileFollowersLink: { css: 'header a[role="link"][href="#"]', via: 'contains', labels: LABELS.followersCounter, role: 'link', status: 'observado', what: 'Contador "N seguidores" (a[role=link] com href="#"; abre diálogo, sem mudar a URL).' },
  profileFollowingLink: { css: 'header a[role="link"][href="#"]', via: 'contains', labels: LABELS.followingCounter, role: 'link', status: 'observado', what: 'Contador "N seguindo" (mesma forma do de seguidores).' },

  // ---- Post (/p/<sc>/, modal ou página) ----
  postActions: { css: 'section', via: 'none', role: 'group', status: 'observado', what: 'A section com os botões de ação do post (curtir, comentar, compartilhar, salvar...).' },
  postLike: {
    css: svgLabelSelector(LABELS.like.all, 'section'),
    via: 'aria',
    labels: LABELS.like,
    role: 'button',
    clickable: CLICKABLE,
    status: 'observado',
    what: 'Ícone "Curtir" da section de ações (altura 24). O "Curtir" de comentário tem altura 16: use findPostLike, que separa os dois.',
  },
  postUnlike: { css: svgLabelSelector(LABELS.unlike.all, 'section'), via: 'aria', labels: LABELS.unlike, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Descurtir" (estado curtido), no mesmo lugar do "Curtir".' },
  postComment: { css: svgLabelSelector(LABELS.comment.all, 'section'), via: 'aria', labels: LABELS.comment, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Comentar" da section de ações.' },
  postShare: { css: svgLabelSelector(LABELS.share.all, 'section'), via: 'aria', labels: LABELS.share, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Compartilhar" (na página do post) ou "Compartilhar post" (no modal).' },
  postSave: { css: svgLabelSelector(LABELS.save.all, 'section'), via: 'aria', labels: LABELS.save, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Salvar" da section de ações.' },
  postCommentBox: { css: labelSelector('textarea', 'aria-label', LABELS.commentBox.all), via: 'aria', labels: LABELS.commentBox, role: 'textbox', status: 'observado', what: 'Caixa de comentário (textarea "Adicione um comentário...").' },
  postCommentSubmit: { css: ROLE_BUTTON, via: 'text', labels: LABELS.commentSubmit, role: 'button', status: 'parcial', what: 'Botão "Postar" ao lado da caixa (desabilitado com ela vazia). A navegação lateral também tem um "Postar" (criar post): use findCommentSubmit, que parte da caixa.' },
  postLikedByLink: { css: hrefSelector('$=', '/liked_by/'), via: 'none', role: 'link', status: 'observado', what: 'Link "N curtidas" (href termina em /liked_by/): abre o diálogo de curtidas.' },
  commentsLoadMore: { css: svgLabelSelector(LABELS.loadMoreComments.all), via: 'aria', labels: LABELS.loadMoreComments, role: 'button', clickable: CLICKABLE, status: 'observado', what: 'Ícone "Carregar mais comentários" (cada clique baixa a próxima página de comentários).' },
  commentsRepliesToggle: { css: ROLE_BUTTON, via: 'contains', labels: LABELS.viewReplies, role: 'button', status: 'parcial', what: 'Botão "Ver respostas (N)" de um comentário (o texto foi visto; a tag do elemento não foi guardada).' },

  // ---- Busca ----
  searchInput: { css: labelSelector('input', 'aria-label', LABELS.searchInput.all), via: 'aria', labels: LABELS.searchInput, role: 'searchbox', status: 'parcial', what: 'Caixa de busca do topo (aria-label "Entrada da pesquisa", placeholder "Pesquisar"). Um div[role=button] a cobre e recebe o clique: o alvo certo é o elemento que está no ponto do input (elementFromPoint), não um seletor.' },
  searchSeeAll: { css: SEARCH_SEE_ALL_CANDIDATES, via: 'text', labels: LABELS.searchSeeAll, role: 'link', status: 'hipotese', what: 'Item "Ver todos os resultados" das sugestões da caixa (sessão 2.7): nunca visto; só contado pelo search_open (inspect). Use findSearchSeeAll (texto curto e exato, o elemento mais interno). As sugestões que levam aos resultados são achadas pelo href: classifySearchHref.' },

  // ---- Página indisponível (sessão 2.1) ----
  pageUnavailable: { css: PAGE_UNAVAILABLE_CANDIDATES, via: 'text', labels: LABELS.pageUnavailable, role: 'heading', status: 'parcial', what: 'Título "Esta página não está disponível." da página de um perfil inexistente. Detectado ao vivo em 2026-12-19 numa interface pt-BR (pageNotice "unavailable"), sem registrar qual rótulo casou nem o elemento que o leva: procura em títulos e spans, texto exato, fora de diálogos e posts, só em página de perfil. Use findPageUnavailable.' },

  // ---- Bloqueio e checkpoint (nenhum observado: hipóteses conservadoras) ----
  blockNotice: { css: '[role="dialog"], [role="alert"]', via: 'contains', labels: LABELS.blockNotice, role: 'dialog', status: 'hipotese', what: 'Diálogo ou alerta com o aviso "Tente novamente mais tarde" (sinal SCREEN_TRY_AGAIN_LATER). Nunca visto. Use findBlockNotice.' },
  restrictionNotice: { css: '[role="dialog"], [role="alert"]', via: 'contains', labels: LABELS.restrictionNotice, role: 'dialog', status: 'hipotese', what: 'Diálogo ou alerta de restrição de atividade ("Restringimos determinadas atividades"; sinal SCREEN_RESTRICTED). Nunca visto. Use findRestrictionNotice.' },
} as const satisfies Record<string, Control>;

export type ControlName = keyof typeof CONTROLS;

/** Todos os controles, com rótulos, papel e status (usado pelo teste e pelo docs/dom-map.md). */
export const CONTROL_MAP: Readonly<Record<ControlName, Control>> = CONTROLS;

/** Só o seletor CSS de cada controle, por nome: é o que as sessões de ação usam. */
const CONTROL_CSS = Object.fromEntries(Object.entries(CONTROLS).map(([name, c]) => [name, c.css])) as { readonly [K in ControlName]: string };

/**
 * Seletores por nome. Nos controles com via 'text' ou 'contains' (ver CONTROL_MAP), o seletor só lista CANDIDATOS e o texto
 * decide: sempre passe por findAll/findOne (ou pelas funções find*), nunca pelo primeiro querySelector.
 */
export const SELECTORS = {
  /** Campos do formulário de login: os dois juntos só existem na tela de login (a troca de senha não tem username). */
  loginUsername: 'input[name="username"]',
  loginPassword: 'input[name="password"]',
  /** Link para a caixa de DMs: só aparece na navegação de quem está logado. */
  loggedInNav: 'a[href^="/direct/inbox"]',
  /** Links candidatos da navegação humana (navigate): qualquer link com href; o destino é conferido pelo href resolvido. */
  link: 'a[href]',
  ...CONTROL_CSS,
} as const;

/**
 * Cookie sem HttpOnly que o Instagram define só com sessão aberta. detectLoggedIn só confere a existência; desde a sessão
 * 1.6 o valor (id numérico da conta ativa) vai no account.id do ig_status (page.ts, cookieAccountId) e nunca para log.
 */
export const LOGGED_IN_COOKIE = 'ds_user_id';

/** Caminhos das telas (a URL é a fonte mais estável de "onde estou"). */
export const PATHS = {
  inbox: '/direct/inbox/',
  requests: '/direct/requests/',
  threadPrefix: '/direct/t/',
  explore: '/explore/',
  /** Checkpoint/desafio de conta: abre o disjuntor (hipótese: não observado nesta sondagem). */
  challenge: '/challenge/',
  login: '/accounts/login/',
  /** Página de resultados por palavra ou hashtag (sessão 2.4): ?q=<texto>. */
  searchResults: '/explore/search/keyword/',
  /** Página de uma hashtag: /explore/tags/<tag>/ (redireciona para searchResults com q=#<tag>). */
  tagPrefix: '/explore/tags/',
  /** Páginas de local: /explore/locations/<id>/... */
  locationPrefix: '/explore/locations/',
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// Achar elementos

/** Elementos que um controle acha dentro de root (css, e o texto quando o controle compara texto). */
export function findAll(root: RootLike, name: ControlName): ElementLike[] {
  const c: Control = CONTROLS[name];
  const found = Array.from(root.querySelectorAll(c.css));
  if (c.via === 'text') return found.filter((el) => labelMatches(visibleText(el), c.labels?.all ?? []));
  if (c.via === 'contains') return found.filter((el) => labelContained(visibleText(el), c.labels?.all ?? []));
  return found;
}

/** Primeiro elemento de um controle, ou null. */
export function findOne(root: RootLike, name: ControlName): ElementLike | null {
  return findAll(root, name)[0] ?? null;
}

/** Elemento que recebe o clique: para ícone (svg), o ancestral botão ou link; para os demais, o próprio elemento. */
export function clickTarget(el: ElementLike, name: ControlName): ElementLike {
  const c: Control = CONTROLS[name];
  return (c.clickable !== undefined ? el.closest(c.clickable) : null) ?? el;
}

/** Tamanho do ícone: atributo height (ou width) do svg, senão a altura medida; NaN se nada disso existir. */
export function iconSize(el: ElementLike): number {
  const attr = Number.parseFloat(el.getAttribute('height') ?? el.getAttribute('width') ?? '');
  if (Number.isFinite(attr)) return attr;
  const h = el.getBoundingClientRect().height;
  return h > 0 ? h : Number.NaN;
}

/** Ícones de ação do post têm 24 de altura; o "Curtir" de comentário tem 16. */
const POST_ICON_MIN_SIZE = 20;

/**
 * O ícone "Curtir" do post (ou, com state 'liked', o "Descurtir"): o que está na section de ações e tem o tamanho de
 * ícone de post. O de comentário (altura 16) fica de fora. Sem nenhuma medida disponível, devolve o primeiro da section.
 */
export function findPostLike(root: RootLike, state: 'unliked' | 'liked' = 'unliked'): ElementLike | null {
  const all = findAll(root, state === 'unliked' ? 'postLike' : 'postUnlike');
  const sized = all.filter((el) => iconSize(el) >= POST_ICON_MIN_SIZE);
  if (sized.length > 0) return sized[0] ?? null;
  const unmeasured = all.filter((el) => Number.isNaN(iconSize(el)));
  return unmeasured[0] ?? null;
}

/** Estado do botão de seguir pelo texto: 'follow' é observado; os demais são hipóteses de rótulo. */
export function followState(text: string): 'follow' | 'following' | 'requested' | 'follow_back' | null {
  if (labelMatches(text, LABELS.follow.all)) return 'follow';
  if (labelMatches(text, LABELS.followBack.all)) return 'follow_back';
  if (labelMatches(text, LABELS.requested.all)) return 'requested';
  if (labelMatches(text, LABELS.following.all)) return 'following';
  return null;
}

/** O botão de seguir do cabeçalho do perfil, em qualquer estado conhecido (o "Seguir" observado ou as hipóteses). */
export function findProfileFollowButton(root: RootLike): { el: ElementLike; state: NonNullable<ReturnType<typeof followState>> } | null {
  for (const el of Array.from(root.querySelectorAll(CONTROLS.profileFollow.css))) {
    const state = followState(visibleText(el));
    if (state !== null) return { el, state };
  }
  return null;
}

/** Itens da lista de conversas: os candidatos de inboxThreadItem sem o botão Nova mensagem nem o de trocar de conta. */
export function findThreadItems(root: RootLike): ElementLike[] {
  const out: ElementLike[] = [];
  for (const el of Array.from(root.querySelectorAll(CONTROLS.inboxThreadItem.css))) {
    if (el.querySelector(CONTROLS.inboxNewMessage.css) !== null) continue;
    if (el.querySelector(CONTROLS.inboxAccountSwitcher.css) !== null) continue;
    if (el.closest('[role="tab"]') !== null) continue;
    out.push(el);
  }
  return out;
}

/** A conversa (item da lista ou solicitação) tem o texto "Não lido"? */
export function hasUnreadMarker(thread: ElementLike): boolean {
  for (const el of Array.from(thread.querySelectorAll('span, div'))) {
    if (el.children.length === 0 && labelMatches(visibleText(el), LABELS.unread.all)) return true;
  }
  return false;
}

/**
 * As solicitações da lista: os candidatos de requestsItem sem o Voltar, as "Solicitações ocultas", o "Ver todos" e o
 * "Delete all" (que também são botões da mesma navigation).
 */
export function findRequestItems(root: RootLike): ElementLike[] {
  const out: ElementLike[] = [];
  for (const el of Array.from(root.querySelectorAll(CONTROLS.requestsItem.css))) {
    const text = visibleText(el);
    if (labelMatches(text, LABELS.requestsHidden.all) || labelMatches(text, LABELS.requestsSeeAll.all)) continue;
    const t = normalizeText(text);
    if (LABELS.requestsDeleteAll.all.some((l) => t.startsWith(normalizeText(l)))) continue;
    if (el.querySelector(svgLabelSelector(LABELS.back.all)) !== null) continue;
    out.push(el);
  }
  return out;
}

/** Botão de uma solicitação aberta ('accept' | 'block' | 'delete') por rótulo; nunca clicar sem decisão do usuário. */
export function findRequestButton(root: RootLike, which: 'accept' | 'block' | 'delete'): ElementLike | null {
  return findOne(root, which === 'accept' ? 'requestAccept' : which === 'block' ? 'requestBlock' : 'requestDelete');
}

/** Conversa aberta que é uma solicitação ainda não aceita: tem Accept e Bloquear e não tem compositor. */
export function looksLikeRequestThread(root: RootLike): boolean {
  return findOne(root, 'threadComposer') === null && findOne(root, 'requestAccept') !== null && findOne(root, 'requestBlock') !== null;
}

/** Seletor do checkbox de um destinatário pelo nome que aparece no aria-label (o nome vem do Instagram: só em memória). */
export function recipientCheckboxSelector(displayName: string): string {
  return 'input[type="checkbox"][name="IGDRecipientContactSearchResultCheckbox"][aria-label=' + cssString(displayName) + ']';
}

/** O botão (ex.: "Conversa" do diálogo) está desabilitado (sem destinatário escolhido)? */
export function isDisabled(el: ElementLike): boolean {
  return el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled');
}

/** Primeiro ancestral-ou-vizinho, a partir do elemento, que contém um botão de texto igual ao rótulo (até alguns níveis). */
function nearbyButton(start: ElementLike, css: string, labels: readonly string[]): ElementLike | null {
  let scope: ElementLike | null = start.parentElement;
  for (let depth = 0; scope !== null && depth < 6; depth++, scope = scope.parentElement) {
    const hit = Array.from(scope.querySelectorAll(css)).find((el) => labelMatches(visibleText(el), labels));
    if (hit !== undefined) return hit;
  }
  return null;
}

/**
 * O botão "Postar" do comentário: parte da caixa de comentário e sobe até achar um botão com o rótulo (ou desiste depois
 * de alguns níveis), para não confundir com o "Postar" da navegação lateral, que cria um post.
 */
export function findCommentSubmit(root: RootLike): ElementLike | null {
  const box = findOne(root, 'postCommentBox');
  return box === null ? null : nearbyButton(box, CONTROLS.postCommentSubmit.css, LABELS.commentSubmit.all);
}

/** O botão "Enviar" do compositor: sobe dele até achar um só botão com o rótulo; mais de um, ou desabilitado = null. */
export function findThreadSend(root: RootLike): ElementLike | null {
  const box = findOne(root, 'threadComposer');
  for (let scope = box?.parentElement ?? null, depth = 0; scope !== null && depth < 8; depth++, scope = scope.parentElement) {
    const hits = Array.from(scope.querySelectorAll(CONTROLS.threadSend.css));
    if (hits.length > 0) return hits.length === 1 && !isDisabled(hits[0]!) ? hits[0]! : null;
  }
  return null;
}

/** Aviso de bloqueio na tela (hipótese): diálogo ou alerta com o texto "Tente novamente mais tarde". */
export function findBlockNotice(root: RootLike): ElementLike | null {
  return findOne(root, 'blockNotice');
}

/** Aviso de restrição de atividade na tela (hipótese): diálogo ou alerta com um dos rótulos de restrictionNotice. */
export function findRestrictionNotice(root: RootLike): ElementLike | null {
  return findOne(root, 'restrictionNotice');
}

/**
 * Seletor barato que precisa existir para valer a pena procurar um aviso (diálogo ou alerta). A checagem periódica do
 * content script só procura os avisos quando ele acha algo.
 */
export const NOTICE_CONTAINER = '[role="dialog"], [role="alert"]';

/**
 * Texto máximo de um contêiner para valer como aviso de bloqueio. Avisos são curtos; um diálogo longo (post com
 * comentários, conversa) traz conteúdo de terceiros, e um comentário com "Tente novamente mais tarde" não pode abrir o
 * disjuntor.
 */
export const NOTICE_MAX_CHARS = 400;

/**
 * Aviso de bloqueio na tela (hipótese): um diálogo ou alerta CURTO (até NOTICE_MAX_CHARS) com o texto de restrição
 * ('restricted') ou "Tente novamente mais tarde" ('try_again_later'). Restrição tem precedência.
 */
export function findScreenNotice(root: RootLike): 'restricted' | 'try_again_later' | null {
  let found: 'restricted' | 'try_again_later' | null = null;
  for (const el of Array.from(root.querySelectorAll(NOTICE_CONTAINER))) {
    // Para de juntar o texto assim que passa do limite (com folga para espaços que a normalização colapsa): um modal de
    // post enorme custa quase nada a cada checagem.
    const text = visibleTextUpTo(el, NOTICE_MAX_CHARS * 4);
    if (text === null || normalizeText(text).length > NOTICE_MAX_CHARS) continue;
    if (labelContained(text, LABELS.restrictionNotice.all)) return 'restricted';
    if (labelContained(text, LABELS.blockNotice.all)) found = 'try_again_later';
  }
  return found;
}

/**
 * O caminho da URL é o de um checkpoint/desafio de conta (hipótese: nunca visto)? Mesma regra do detector compartilhado
 * (decodificado, sem diferença de maiúsculas): /challenge ou /challenge/...
 */
export function isChallengePath(pathname: string): boolean {
  return detectBlockInPath(pathname);
}

/** O caminho é de uma conversa (/direct/t/<id>/)? */
export function isThreadPath(pathname: string): boolean {
  return pathname.startsWith(PATHS.threadPrefix) && pathname.length > PATHS.threadPrefix.length;
}

// ---------------------------------------------------------------------------------------------------------------------
// Conta ativa (sessão 1.6)

/**
 * Primeiros segmentos de caminho que são rotas do Instagram, não handles (um link /explore/ ou /reels/ nunca é o do perfil).
 * Em minúsculas.
 */
export const RESERVED_ROUTES: ReadonlySet<string> = new Set([
  'about', 'accounts', 'api', 'ar', 'challenge', 'developer', 'direct', 'directory', 'emails', 'explore', 'graphql', 'igtv',
  'legal', 'locations', 'lite', 'nametag', 'notifications', 'oauth', 'p', 'privacy', 'reel', 'reels', 'session', 'stories',
  'topics', 'tv', 'web', 'your_activity', 'create', 'settings', 'threads', 'download', 'press', 'help',
]);

/** href "/<handle>/" (um segmento só, sem query) → o handle, se ele tem a forma de handle e não é rota reservada; senão null. */
export function handleFromProfileHref(href: string | null): string | null {
  if (href === null) return null;
  const m = /^\/([^/?#]+)\/?$/.exec(href);
  const h = m?.[1];
  if (h === undefined || !IG_HANDLE_PATTERN.test(h) || RESERVED_ROUTES.has(h.toLowerCase())) return null;
  return h;
}

const ALT_TEMPLATES: readonly RegExp[] = LABELS.profilePictureAlt.all.map((t) => {
  const [before = '', after = ''] = t.split('{handle}');
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc(before) + '(.+?)' + esc(after) + '$', 'i');
});

/**
 * alt de uma foto de perfil → o handle que ele nomeia (modelos de LABELS.profilePictureAlt), ou null se o alt não segue
 * nenhum modelo.
 */
export function handleFromPictureAlt(alt: string | null): string | null {
  if (alt === null) return null;
  const text = alt.replace(/\s+/g, ' ').trim();
  for (const re of ALT_TEMPLATES) {
    const h = re.exec(text)?.[1]?.trim();
    if (h !== undefined && h !== '') return h;
  }
  return null;
}

/**
 * Handle da conta ativa pelo link "Perfil" da barra lateral (navProfile): texto visível "Perfil" (ou a hipótese em inglês),
 * href "/<handle>/" de um segmento que não é rota reservada e, se o link tem uma foto cujo alt nomeia um handle, o mesmo
 * handle (senão o link é ignorado). Vários links que discordam = null. Só lê; nunca clica. O handle é dado local: nunca
 * em log.
 */
export function findProfileHandle(root: RootLike): string | null {
  let found: string | null = null;
  for (const el of findAll(root, 'navProfile')) {
    const handle = handleFromProfileHref(el.getAttribute('href'));
    if (handle === null) continue;
    let agrees = true;
    for (const img of Array.from(el.querySelectorAll('img[alt]'))) {
      const named = handleFromPictureAlt(img.getAttribute('alt'));
      if (named !== null && named.toLowerCase() !== handle.toLowerCase()) agrees = false;
    }
    if (!agrees) continue;
    if (found !== null && found.toLowerCase() !== handle.toLowerCase()) return null;
    found ??= handle;
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------------
// Página indisponível (sessão 2.1)

/**
 * O aviso de página indisponível está na tela? Um título ou span cujo texto visível (curto) é exatamente um dos rótulos de
 * LABELS.pageUnavailable, fora de diálogos e de posts (um comentário ou legenda com a mesma frase não conta). Só diz sim ou
 * não: o texto da página nunca sai daqui.
 */
export function findPageUnavailable(root: RootLike): boolean {
  for (const el of Array.from(root.querySelectorAll(PAGE_UNAVAILABLE_CANDIDATES))) {
    if (el.closest(PAGE_UNAVAILABLE_EXCLUDED) !== null) continue;
    const text = visibleTextUpTo(el, PAGE_UNAVAILABLE_MAX_CHARS);
    if (text !== null && labelMatches(text, LABELS.pageUnavailable.all)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Da caixa à página de resultados (sessão 2.7)

const IG_ORIGIN = 'https://www.instagram.com';

/**
 * Chave de comparação de um texto de busca: NFC, minúsculas, espaços seguidos viram um e sem os das pontas. Dois textos
 * com a mesma chave levam à mesma página de resultados (o q da URL vem decodificado: '+' e %20 são espaço).
 */
export function searchTextKey(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** URL do Instagram (relativa resolvida contra a origem), ou null se for de outra origem ou ilegível. */
function igUrl(href: string): URL | null {
  let u: URL;
  try {
    u = new URL(href, IG_ORIGIN + '/');
  } catch {
    return null;
  }
  return u.origin === IG_ORIGIN ? u : null;
}

function slashPath(pathname: string): string {
  const p = pathname.toLowerCase();
  return p.endsWith('/') ? p : p + '/';
}

/** A tag de /explore/tags/<tag>/ (decodificada; um segmento só), ou null. */
function tagOfPath(pathname: string): string | null {
  const p = slashPath(pathname);
  if (!p.startsWith(PATHS.tagPrefix)) return null;
  const rest = p.slice(PATHS.tagPrefix.length).replace(/\/$/, '');
  if (rest === '' || rest.includes('/')) return null;
  try {
    return decodeURIComponent(pathname.split('/').filter((s) => s !== '')[2] ?? '');
  } catch {
    return null;
  }
}

/** A tag é a do texto buscado ('#' + tag igual ao texto, sem diferença de caixa; só quando o texto começa com '#')? */
function tagMatches(tag: string, query: string): boolean {
  return query.startsWith('#') && searchTextKey('#' + tag) === searchTextKey(query);
}

/** O q de /explore/search/keyword/?q=... é o texto buscado (searchTextKey)? */
function resultsQueryMatches(u: URL, query: string): boolean {
  const q = u.searchParams.get('q');
  return q !== null && searchTextKey(q) === searchTextKey(query);
}

/**
 * Classe de um link da tela de busca pelo href resolvido (o href e o texto nunca saem daqui): a página de resultados do
 * texto exato ou de outro, a página da hashtag do texto ou de outra, um perfil (um segmento só, fora das rotas reservadas),
 * um post ou reel, um local, ou outra coisa (outra origem também).
 */
export function classifySearchHref(href: string, query: string): SearchLinkClass {
  const u = igUrl(href);
  if (u === null) return 'other';
  const path = slashPath(u.pathname);
  if (path === PATHS.searchResults) return resultsQueryMatches(u, query) ? 'resultsExact' : 'resultsOther';
  if (path.startsWith(PATHS.tagPrefix)) {
    const tag = tagOfPath(u.pathname);
    if (tag === null) return 'other';
    return tagMatches(tag, query) ? 'tagExact' : 'tagOther';
  }
  if (path.startsWith(PATHS.locationPrefix)) return 'location';
  const route = pageRouteOf(u.href);
  if (route === 'post' || route === 'reel') return 'post';
  if (handleFromProfileHref(u.pathname) !== null) return 'profile';
  return 'other';
}

/**
 * Onde a aba está, para search_open (a URL nunca sai daqui): results = /explore/search/keyword/ com o q do texto; tags = a
 * página da hashtag do texto (a SPA redireciona para results); explore = /explore/ (onde fica a caixa); other = o resto
 * (inclusive a página de resultados de outro texto).
 */
export function searchPageClass(url: string, query: string): SearchOpenAt {
  const u = igUrl(url);
  if (u === null) return 'other';
  const path = slashPath(u.pathname);
  if (path === PATHS.searchResults) return resultsQueryMatches(u, query) ? 'results' : 'other';
  if (path === PATHS.explore) return 'explore';
  const tag = tagOfPath(u.pathname);
  return tag !== null && tagMatches(tag, query) ? 'tags' : 'other';
}

/** Atributo role numa lista curta (SEARCH_TARGET_ROLES): ausente ou vazio = 'none'; fora da lista = 'other'. */
export function searchRoleOf(role: string | null): SearchTargetRole {
  const r = (role ?? '').trim().toLowerCase();
  if (r === '') return 'none';
  return (SEARCH_TARGET_ROLES as readonly string[]).includes(r) && r !== 'other' ? (r as SearchTargetRole) : 'other';
}

/**
 * Itens "ver todos os resultados" (LABELS.searchSeeAll, hipótese): candidatos cujo texto visível curto é exatamente um dos
 * rótulos, só o mais interno de cada (o span dentro do link conta uma vez). Só acha; quem clica é o search_open, e nunca
 * por aqui (ele clica só pelo href).
 */
export function findSearchSeeAll(root: RootLike): ElementLike[] {
  const hits: ElementLike[] = [];
  for (const el of Array.from(root.querySelectorAll(SEARCH_SEE_ALL_CANDIDATES))) {
    const text = visibleTextUpTo(el, SEARCH_SEE_ALL_MAX_CHARS);
    if (text !== null && labelMatches(text, LABELS.searchSeeAll.all)) hits.push(el);
  }
  return innermost(hits);
}

/** Onde o texto buscado pode aparecer numa linha de sugestão (sessão 2.7): texto, links, botões e itens de lista. */
export const SEARCH_QUERY_TEXT_CANDIDATES = 'span, div, a, button, li, [role="button"], [role="link"], [role="option"]';
/** O que recebe o clique de uma linha de sugestão: o clicável mais próximo do texto (ele mesmo incluído). */
export const SEARCH_ROW_CLICKABLE = 'a[href], button, [role="button"], [role="link"], [role="option"], [tabindex]';
/** Clicáveis contados perto da caixa (diag.nearClickables: os itens da lista de sugestões). */
export const SEARCH_NEAR_CLICKABLES = 'a[href], button, [role="button"], [role="link"], [role="option"]';
/** Texto máximo de um candidato a linha com o texto buscado. */
const SEARCH_QUERY_TEXT_MAX_CHARS = 80;

/**
 * O texto visível de um elemento é o texto buscado ('exact': mesma searchTextKey; com '#', com ou sem ele), só o contém
 * ('contains': sem o '#'), ou nada (null). Texto vazio nunca casa.
 */
export function queryTextMatch(text: string, query: string): 'exact' | 'contains' | null {
  const t = searchTextKey(text);
  const q = searchTextKey(query);
  if (t === '' || q === '') return null;
  const bare = q.startsWith('#') ? q.slice(1).trim() : q;
  if (t === q || (bare !== q && t === bare)) return 'exact';
  return bare !== '' && t.includes(bare) ? 'contains' : null;
}

/** Só os mais internos: sai quem tem outro da lista como descendente. */
function innermost(hits: ElementLike[]): ElementLike[] {
  const set = new Set(hits);
  const outer = new Set<ElementLike>();
  for (const el of hits) for (let p = el.parentElement; p !== null; p = p.parentElement) if (set.has(p)) outer.add(p);
  return hits.filter((el) => !outer.has(el));
}

/**
 * Elementos com o texto buscado (sessão 2.7): exact = texto curto (até 80 caracteres) igual ao texto buscado; contains = que
 * o contém (inclui os exatos). Em cada lista, só o mais interno (o span dentro da linha conta uma vez). Só acha: o texto
 * nunca sai daqui.
 */
export function findQueryText(root: RootLike, query: string): { exact: ElementLike[]; contains: ElementLike[] } {
  const exact: ElementLike[] = [];
  const contains: ElementLike[] = [];
  for (const el of Array.from(root.querySelectorAll(SEARCH_QUERY_TEXT_CANDIDATES))) {
    const text = visibleTextUpTo(el, SEARCH_QUERY_TEXT_MAX_CHARS);
    if (text === null) continue;
    const m = queryTextMatch(text, query);
    if (m === 'exact') exact.push(el);
    if (m !== null) contains.push(el);
  }
  return { exact: innermost(exact), contains: innermost(contains) };
}

/** Blocos de JSON embutido no HTML da carga (sessão 1.6): o content script lê o textContent, sem mudar nada. */
export const EMBEDDED_JSON_SCRIPTS = 'script[type="application/json"]';

// Respostas de um comentário (sessão 4.1) ------------------------------------------------------------------------------

/** Shortcode de /p/<shortcode>/ (a página do post, sem mais nada no caminho), ou null. */
export function openPostOf(pathname: string): string | null {
  return /^\/p\/([A-Za-z0-9_-]+)\/?$/.exec(pathname)?.[1] ?? null;
}

/** De que post e de que comentário de primeiro nível é um link permanente (/p/<shortcode>/c/<id>/...), ou null. */
export function parseCommentHref(href: string | null): { shortcode: string; commentId: string } | null {
  const m = href === null ? null : /^\/p\/([A-Za-z0-9_-]{1,64})\/c\/([0-9]{1,32})(?:\/|$)/.exec(href);
  return m === null ? null : { shortcode: m[1]!, commentId: m[2]! };
}

/**
 * Texto de um botão que abre respostas, com ou sem o número: "Ver 1 resposta" e "Visualizar todas as 13 respostas…" (vistos),
 * "Ver respostas (3)", "Ver mais respostas" e o inglês (hipóteses). O texto inteiro: "Ocultar respostas", "Responder",
 * "Curtir" e "Ver tradução" nunca casam.
 */
const REPLIES_LABEL = /^(?:(?:ver|visualizar) (?:mais |todas as |todas )?(?:[0-9][0-9.,]* )?(?:mais )?respostas?|view (?:all |more )?(?:[0-9][0-9.,]* )?(?:more )?(?:reply|replies))(?: \([0-9.,]+\))?(?: ?\.\.\.)?$/;
/** Um bloco de texto maior que isto não é o botão (nem é juntado inteiro). */
const REPLIES_LABEL_MAX_CHARS = 60;

export function isRepliesLabel(text: string): boolean {
  return REPLIES_LABEL.test(normalizeText(text));
}

/** O que nunca pode estar dentro do botão de respostas: ícones (o curtir é um svg), links, campos e outros botões. */
const REPLIES_FORBIDDEN_INSIDE = 'svg, img, a, button, input, textarea, [role="button"], [role="link"]';
/** Fora da lista de comentários: a subida a partir do link permanente nunca passa daqui. */
const COMMENT_ITEM_LIMIT = 'body, main, [role="main"], [role="dialog"], article, form';

/**
 * O botão "Ver N respostas" do comentário, ou null (o comentário não está na tela, ou não tem o botão). Parte do link permanente
 * dele neste post e sobe só enquanto o bloco tem links permanentes desse comentário e de nenhum outro; dentro do bloco, o botão é
 * o [role=button] com o texto inteiro de isRepliesLabel, sem nada clicável nem ícone dentro e fora de links.
 */
export function findRepliesButton(root: RootLike, shortcode: string, commentId: string): ElementLike | null {
  const own = (a: ElementLike): boolean => {
    const ref = parseCommentHref(a.getAttribute('href'));
    return ref !== null && ref.shortcode === shortcode && ref.commentId === commentId;
  };
  const link = Array.from(root.querySelectorAll(COMMENT_LINK)).find(own);
  if (link === undefined) return null;
  let item: ElementLike = link;
  for (let p = link.parentElement; p !== null; p = p.parentElement) {
    if (p.closest(COMMENT_ITEM_LIMIT) === p || !Array.from(p.querySelectorAll(COMMENT_LINK)).every(own)) break;
    item = p;
  }
  for (const el of Array.from(item.querySelectorAll(CONTROLS.commentsRepliesToggle.css))) {
    const text = visibleTextUpTo(el, REPLIES_LABEL_MAX_CHARS);
    if (text === null || !isRepliesLabel(text)) continue;
    if (el.closest('a[href], [role="link"]') !== null || el.querySelector(REPLIES_FORBIDDEN_INSIDE) !== null) continue;
    if (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled')) continue;
    return el;
  }
  return null;
}

// Quem curtiu um post (sessão 4.2) -------------------------------------------------------------------------------------

/** O texto inteiro da contagem ao lado do coração: "87", "1.234", "12,3 mil", "1,2 mi", "381K". */
const LIKES_COUNT = /^[0-9][0-9.,]*(?: ?(?:mil|mi|bi|k|m|b))?$/;
/** O texto inteiro do link para a lista: "outras pessoas" (contagem oculta) e "N curtidas" (modal) foram vistos; o resto é hipótese. */
const LIKES_LINK_LABEL = /^(?:[0-9][0-9.,]*(?: ?(?:mil|mi|bi|k|m|b))? (?:curtidas?|likes?|outras pessoas|others)|outras (?:[0-9][0-9.,]*(?: ?(?:mil|mi|bi))? )?pessoas|outra pessoa|others?)$/;
const LIKES_TEXT_MAX_CHARS = 40;
/** O que nunca pode estar dentro do controle: ícones (o coração é um svg), links, campos e outros botões. */
const LIKES_FORBIDDEN_INSIDE = 'svg, img, a, button, input, textarea, [role="button"], [role="link"]';

/** Ícones de tamanho de post (medido) com um destes rótulos, numa section fora de diálogos. */
function postIcons(root: RootLike, labels: readonly string[]): ElementLike[] {
  return Array.from(root.querySelectorAll(svgLabelSelector(labels, 'section'))).filter((el) => iconSize(el) >= POST_ICON_MIN_SIZE && el.closest('[role="dialog"]') === null);
}

/** O coração do post: o único ícone "Curtir" ou "Descurtir" de tamanho de post da página; nenhum ou mais de um = null. */
function postHeart(root: RootLike): ElementLike | null {
  const hearts = postIcons(root, [...LABELS.like.all, ...LABELS.unlike.all]);
  return hearts.length === 1 ? hearts[0]! : null;
}

/** O rótulo do coração do post aberto, como está ("Curtir"); null = nenhum coração reconhecido, ou mais de um. */
export function postHeartLabel(root: RootLike): string | null {
  return postHeart(root)?.getAttribute('aria-label') ?? null;
}

/**
 * O coração do post deixou de ter o rótulo before? Vale para qualquer rótulo novo, também um desconhecido (o de um post curtido nunca foi
 * visto): basta a fila de ações (o "Comentar") continuar na tela sem um coração com before. Fila fora da tela = false: não há o que ver.
 */
export function postHeartChanged(root: RootLike, before: string): boolean {
  return postIcons(root, [before]).length === 0 && postIcons(root, LABELS.comment.all).length > 0;
}

/** O elemento é clicável por si, com o texto inteiro que label aceita, sem nada clicável nem ícone dentro ou em volta. */
function plainControl(el: ElementLike, label: RegExp): boolean {
  const text = visibleTextUpTo(el, LIKES_TEXT_MAX_CHARS);
  if (text === null || !label.test(normalizeText(text))) return false;
  if (el.hasAttribute('aria-label') || isDisabled(el)) return false;
  return el.querySelector(LIKES_FORBIDDEN_INSIDE) === null && (el.parentElement?.closest('a, button, [role="button"], [role="link"]') ?? null) === null;
}

/**
 * A contagem de curtidas de /p/<shortcode>/ (vista em 2026-12-23): na fila de ações, o [role=button] que fica sozinho entre o bloco do
 * coração e o bloco do "Comentar", com o texto inteiro de uma contagem. A de comentários vem depois do "Comentar" e nunca serve;
 * com qualquer outra ordem, ou mais de um elemento entre os dois, null.
 */
function likesCountButton(root: RootLike): ElementLike | null {
  const heart = postHeart(root);
  const section = heart?.closest('section') ?? null;
  if (heart === null || section === null) return null;
  const comments = Array.from(section.querySelectorAll(svgLabelSelector(LABELS.comment.all))).filter((el) => iconSize(el) >= POST_ICON_MIN_SIZE);
  if (comments.length !== 1) return null;
  const above = new Set<ElementLike>();
  for (let p: ElementLike | null = comments[0]!; p !== null && p !== section.parentElement; p = p.parentElement) above.add(p);
  // Sobe do coração até o elemento que também contém o Comentar: é a fila; item = o filho dela que contém o coração.
  let item: ElementLike = heart;
  let row = heart.parentElement;
  while (row !== null && !above.has(row)) {
    item = row;
    row = row.parentElement;
  }
  if (row === null) return null;
  const kids = Array.from(row.children);
  const i = kids.indexOf(item);
  const el = kids[i + 1];
  if (i < 0 || el === undefined || !above.has(kids[i + 2]!)) return null;
  return el.getAttribute('role') === 'button' && plainControl(el, LIKES_COUNT) ? el : null;
}

/** O link para a lista deste post: o href inteiro /p/<shortcode>/liked_by/ e o texto inteiro conhecido; mais de um = null. */
function likesLink(root: RootLike, shortcode: string): ElementLike | null {
  const own = Array.from(root.querySelectorAll(CONTROLS.postLikedByLink.css)).filter((a) =>
    a.getAttribute('href') === '/p/' + shortcode + '/liked_by/' && a.closest('[role="dialog"]') === null && plainControl(a, LIKES_LINK_LABEL));
  return own.length === 1 ? own[0]! : null;
}

/**
 * O controle que abre a lista de quem curtiu o post aberto, ou null (nada a clicar, ou dúvida). Nunca o coração: ele é um ícone, e aqui
 * só passa um elemento de texto puro, sem ícone nem botão dentro ou em volta.
 */
export function findLikesControl(root: RootLike, shortcode: string): ElementLike | null {
  return likesCountButton(root) ?? likesLink(root, shortcode);
}

/** O diálogo de quem curtiu, aberto na tela: o que tem o título "Curtidas" (só para rolar: nenhuma linha dele é clicada). */
export function findLikersDialog(root: RootLike): ElementLike | null {
  const open = Array.from(root.querySelectorAll('[role="dialog"]')).filter((d) => titled(d, LABELS.likersHeading.all));
  return open.length === 1 ? open[0]! : null;
}

const titled = (dialog: ElementLike, labels: readonly string[]): boolean =>
  Array.from(dialog.querySelectorAll('h1, h2, [role="heading"]')).some((h) => labelMatches(visibleText(h), labels));

// Seguidores e seguindo (sessão 4.3) -----------------------------------------------------------------------------------

/** O texto inteiro de cada contador do cabeçalho do perfil, já normalizado: sempre um número e a palavra ("83 seguindo"). */
const COUNTER_NUMBER = '([0-9][0-9.,]*)(?: ?(mil|mi|bi|k|m|b))?';
const COUNTER_TEXT = {
  posts: new RegExp('^' + COUNTER_NUMBER + ' (?:posts?|publicacao|publicacoes)$'),
  followers: new RegExp('^' + COUNTER_NUMBER + ' (?:seguidor|seguidores|followers?)$'),
  following: new RegExp('^' + COUNTER_NUMBER + ' (?:seguindo|following)$'),
} as const;
const COUNTER_TEXT_MAX_CHARS = 60;
/** O que nunca pode estar dentro de um contador nem em volta dele. */
const COUNTER_FORBIDDEN_INSIDE = 'svg, img, a, button, input, textarea, [role="button"], [role="link"]';

/** Diálogos abertos (um dentro de outro conta uma vez). */
function openDialogs(root: RootLike): ElementLike[] {
  return Array.from(root.querySelectorAll('[role="dialog"]')).filter((d) => (d.parentElement?.closest('[role="dialog"]') ?? null) === null);
}

/**
 * O cabeçalho do perfil de handle (minúsculas): o único header da página, com um único h2, que é o handle. Senão null. Um h1 é outra coisa:
 * uma conta comercial tem um (o endereço, visto vazio em 2026-12-23).
 */
function profileHeaderOf(root: RootLike, handle: string): ElementLike | null {
  const headers = Array.from(root.querySelectorAll(CONTROLS.profileHeader.css)).filter((h) => h.closest('[role="dialog"]') === null);
  const titles = headers.length === 1 ? Array.from(headers[0]!.querySelectorAll('h2')) : [];
  return titles.length === 1 && visibleText(titles[0]!).trim().toLowerCase() === handle ? headers[0]! : null;
}

/** O texto do contador (null = não é um: o texto não é, inteiro, um número e a palavra dele). */
function counterText(el: ElementLike, kind: keyof typeof COUNTER_TEXT): RegExpExecArray | null {
  const text = visibleTextUpTo(el, COUNTER_TEXT_MAX_CHARS);
  return text === null ? null : COUNTER_TEXT[kind].exec(normalizeText(text));
}

/** O link do contador numa célula da fileira: a célula só tem ele, e ele só tem texto. */
function counterLink(cell: ElementLike, handle: string, list: ConnectionKind): ElementLike | null {
  const a = cell.children[0];
  if (cell.children.length !== 1 || a === undefined || a.tagName.toLowerCase() !== 'a' || a.getAttribute('role') !== 'link') return null;
  const href = a.getAttribute('href')?.toLowerCase();
  if (href !== '#' && href !== '/' + handle + '/' + list + '/') return null;
  if (counterText(a, list) === null || counterText(cell, list) === null) return null;
  if (a.hasAttribute('aria-label') || isDisabled(a) || a.querySelector(COUNTER_FORBIDDEN_INSIDE) !== null) return null;
  return cell.closest('a, button, [role="button"], [role="link"]') === null ? a : null;
}

/**
 * O contador que abre a lista de seguidores ou de seguindo do perfil de handle (minúsculas), ou null (dúvida: nada a clicar). Os links têm
 * href "#" (visto em 18 e 23/12/2026), então o que os identifica é a fileira inteira: no cabeçalho deste perfil, exatamente três células, na
 * ordem publicações, seguidores e seguindo, com o texto inteiro de cada uma. Nunca um botão: o de seguir é um button e diz só "Seguindo",
 * sem número. count: a contagem do perfil; se o contador mostra o número inteiro, tem de ser ela. Com um diálogo aberto, null.
 */
export function findConnectionsLink(root: RootLike, handle: string, list: ConnectionKind, count: number): ElementLike | null {
  const header = profileHeaderOf(root, handle);
  if (header === null || openDialogs(root).length > 0) return null;
  const links = Array.from(header.querySelectorAll('a[role="link"]')).filter((a) => counterText(a, list) !== null);
  const row = links.length === 1 ? (links[0]!.parentElement?.parentElement ?? null) : null;
  if (row === null || row.children.length !== 3) return null;
  const [posts, followers, following] = Array.from(row.children) as [ElementLike, ElementLike, ElementLike];
  if (counterText(posts, 'posts') === null || posts.querySelector(COUNTER_FORBIDDEN_INSIDE) !== null) return null;
  const pair = { followers: counterLink(followers, handle, 'followers'), following: counterLink(following, handle, 'following') };
  if (pair.followers === null || pair.following === null || pair[list] !== links[0]) return null;
  const [, digits, unit] = counterText(pair[list], list)!;
  return unit === undefined && Number(digits!.replace(/[.,]/g, '')) !== count ? null : pair[list];
}

/**
 * O botão de seguir do perfil de handle, como está agora: o texto dele, ou "own" no perfil da conta ativa, que não tem um. null = não dá
 * para dizer (nenhum botão conhecido, ou mais de um).
 */
export function profileFollowLabel(root: RootLike, handle: string): string | null {
  const header = profileHeaderOf(root, handle);
  if (header === null) return null;
  const labels = Array.from(header.querySelectorAll(ROLE_BUTTON)).map((el) => visibleText(el)).filter((text) => followState(text) !== null);
  if (labels.length === 1) return normalizeText(labels[0]!);
  return labels.length === 0 && findProfileHandle(root)?.toLowerCase() === handle ? 'own' : null;
}

/** O diálogo aberto agora: a lista pedida (o único diálogo, com o título dela), outro, ou nenhum. */
export function connectionsDialogState(root: RootLike, list: ConnectionKind): 'list' | 'other' | 'none' {
  if (openDialogs(root).length === 0) return 'none';
  return findConnectionsDialog(root, list) !== null ? 'list' : 'other';
}

/** O diálogo da lista de seguidores ou de seguindo (só para rolar: nada nele é clicado); outro diálogo, ou mais de um = null. */
export function findConnectionsDialog(root: RootLike, list: ConnectionKind): ElementLike | null {
  const open = openDialogs(root);
  return open.length === 1 && titled(open[0]!, LABELS[list === 'followers' ? 'followersHeading' : 'followingHeading'].all) ? open[0]! : null;
}

/** O elemento está dentro de um diálogo de curtidas, seguidores ou seguindo? Lá só se rola: a caixa de busca dele não é a do Instagram. */
export function inPeopleDialog(el: ElementLike): boolean {
  const dialog = el.closest('[role="dialog"]');
  return dialog !== null && titled(dialog, [...LABELS.likersHeading.all, ...LABELS.followersHeading.all, ...LABELS.followingHeading.all]);
}

/** Uma lista de seguidores ou de seguindo está aberta na tela? */
export function connectionsListOpen(root: RootLike): boolean {
  return CONNECTION_KINDS.some((list) => findConnectionsDialog(root, list) !== null);
}

// Conversa, seguir e curtir (sessão 6.1) ---------------------------------------------------------------------------------

/** Uma conversa aberta: na página /direct/t/<id>/ ou na janela sobre outra página. composer null = não há onde escrever. */
export interface OpenThread {
  root: ElementLike;
  composer: ElementLike | null;
}

/** De quem é a conversa deste link do topo (minúsculas): o rótulo inteiro segue o modelo e o href é de um perfil. Senão null. */
function threadLinkHandle(a: ElementLike): string | null {
  const label = normalizeText(a.getAttribute('aria-label') ?? '');
  const known = LABELS.threadProfile.all.some((t) => label.startsWith(normalizeText(t.replace('{handle}', ''))));
  return known ? (handleFromProfileHref(a.getAttribute('href'))?.toLowerCase() ?? null) : null;
}

/**
 * A conversa com handle (minúsculas) aberta na tela: sobe do link do topo dela até o bloco que tem as mensagens ou o compositor. Nenhuma, mais
 * de uma, ou um bloco que também é de outra conversa = null: na dúvida não há onde escrever.
 */
export function findThread(root: RootLike, handle: string): OpenThread | null {
  const own = Array.from(root.querySelectorAll(CONTROLS.threadProfileLink.css)).filter((a) => threadLinkHandle(a) === handle);
  if (own.length !== 1) return null;
  for (let p = own[0]!.parentElement; p !== null; p = p.parentElement) {
    if (Array.from(p.querySelectorAll(CONTROLS.threadProfileLink.css)).filter((a) => threadLinkHandle(a) !== null).length !== 1) return null;
    const composers = Array.from(p.querySelectorAll(CONTROLS.threadComposer.css));
    if (composers.length > 1) return null;
    if (composers.length === 1 || p.querySelector(CONTROLS.threadMessages.css) !== null) return { root: p, composer: composers[0] ?? null };
  }
  return null;
}

/** O estado da conversa. Os avisos do Instagram só valem fora das mensagens: o texto delas é de terceiros. */
export function threadState(thread: OpenThread): ThreadState {
  // Nem o nome dela, no topo, que pode imitar um aviso: só um texto solto, fora de links.
  const notice = (labels: Labels): boolean =>
    Array.from(thread.root.querySelectorAll('span, div')).some((el) =>
      el.children.length === 0 && labelMatches(visibleText(el), labels.all) && el.closest(CONTROLS.threadMessages.css + ', a[href], [contenteditable="true"]') === null);
  if (notice(LABELS.threadRestricted)) return 'restricted';
  if (thread.composer !== null) return 'ready';
  if (findOne(thread.root, 'requestAccept') !== null) return 'request';
  return notice(LABELS.threadLimited) ? 'limited' : 'closed';
}

/** Para comparar o que foi digitado com o que apareceu, os espaços e as quebras não contam: a página os desenha de outro jeito. */
const packed = (s: string): string => s.normalize('NFC').replace(/\s+/g, '');

/** O texto de um bloco com os emojis, que a página desenha como imagens (o emoji fica no alt), sem espaços; null = passou de max. */
function packedText(el: NodeLike, max: number): string | null {
  let out = '';
  const walk = (node: NodeLike): boolean => {
    for (const child of Array.from(node.childNodes)) {
      const name = child.nodeName.toLowerCase();
      if (child.nodeType === 3) out += packed(child.textContent ?? '');
      else if (name === 'img') out += packed((child as NodeLike & ElementLike).getAttribute('alt') ?? '');
      else if (child.nodeType === 1 && name !== 'svg' && !walk(child)) return false;
      if (out.length > max) return false;
    }
    return true;
  };
  return walk(el) ? out : null;
}

/** Quantos blocos com exatamente este texto há na tela, só os mais internos, fora de uma caixa de escrever. */
function countText(root: ElementLike, text: string): number {
  const want = packed(text);
  const hits = Array.from(root.querySelectorAll('span, div, h1')).filter(
    (el) => packedText(el, want.length) === want && el.closest('[contenteditable="true"], form') === null,
  );
  return innermost(hits).length;
}

/** Quantas vezes o texto aparece nas mensagens da conversa. */
export function shownInThread(thread: OpenThread, text: string): number {
  return countText(thread.root.querySelector(CONTROLS.threadMessages.css) ?? thread.root, text);
}

/** Quantas vezes o texto aparece nos comentários do post aberto. */
export function shownInPost(root: RootLike, text: string): number {
  const main = Array.from(root.querySelectorAll('main, [role="main"]'));
  return main.length === 1 ? countText(main[0]!, text) : 0;
}

/** O botão "Enviar mensagem" do perfil de handle (minúsculas), ou null: nenhum, mais de um, ou um diálogo aberto por cima. */
export function findMessageButton(root: RootLike, handle: string): ElementLike | null {
  const header = profileHeaderOf(root, handle);
  if (header === null || openDialogs(root).length > 0) return null;
  const hits = Array.from(header.querySelectorAll(ROLE_BUTTON)).filter((el) => labelMatches(visibleText(el), LABELS.profileMessage.all));
  return hits.length === 1 && !isDisabled(hits[0]!) ? hits[0]! : null;
}

/** O botão de seguir do perfil de handle e o estado dele; nenhum conhecido, mais de um, ou um diálogo aberto por cima = null. */
export function findFollowControl(root: RootLike, handle: string): { el: ElementLike; state: NonNullable<ReturnType<typeof followState>> } | null {
  const header = profileHeaderOf(root, handle);
  if (header === null || openDialogs(root).length > 0) return null;
  // Só o button de verdade: depois de seguir, o cabeçalho abre uma fila de contas sugeridas, cada uma com um div[role=button] "Seguir".
  const hits = Array.from(header.querySelectorAll(CONTROLS.profileFollow.css.replace('header ', ''))).flatMap((el) => {
    const state = followState(visibleText(el));
    return state === null ? [] : [{ el, state }];
  });
  return hits.length === 1 && !isDisabled(hits[0]!.el) ? hits[0]! : null;
}

/** O "Deixar de seguir" do diálogo que o botão "Seguindo" abre, se o diálogo diz que é de handle e é o único aberto. */
export function findUnfollowConfirm(root: RootLike, handle: string): ElementLike | null {
  const open = openDialogs(root);
  if (open.length !== 1) return null;
  const dialog = open[0]!;
  // O nome sozinho no primeiro diálogo; "Deixar de seguir @<handle>?" num segundo, que o Instagram tem para contas privadas (nunca visto).
  const names = [handle, ...LABELS.unfollowConfirm.all.map((l) => l.toLowerCase() + ' @' + handle + '?')];
  const named = Array.from(dialog.querySelectorAll('span, div, h1, h2')).some((el) => names.includes(visibleTextUpTo(el, 80)?.trim().toLowerCase() ?? ''));
  const hits = Array.from(dialog.querySelectorAll(ROLE_BUTTON)).filter((el) => labelMatches(visibleText(el), LABELS.unfollowConfirm.all));
  return named && hits.length === 1 && !isDisabled(hits[0]!) ? hits[0]! : null;
}

/** O coração do post aberto (o botão em volta do ícone) e se está curtido; nenhum, ou mais de um = null. */
export function findHeart(root: RootLike): { el: ElementLike; liked: boolean } | null {
  const heart = postHeart(root);
  const el = heart?.closest(ROLE_BUTTON) ?? null;
  if (heart === null || el === null || isDisabled(el) || el.querySelectorAll('svg').length !== 1) return null;
  return { el, liked: LABELS.unlike.all.includes(heart.getAttribute('aria-label') ?? '') };
}

/** O botão "Nova mensagem" do inbox (o que recebe o clique), ou null. */
export function findNewMessage(root: RootLike): ElementLike | null {
  const hits = findAll(root, 'inboxNewMessage');
  return hits.length === 1 && openDialogs(root).length === 0 ? clickTarget(hits[0]!, 'inboxNewMessage') : null;
}

/** O handle de uma opção do diálogo Nova mensagem: o último texto dela. O nome vem antes e é escrito pela pessoa: nunca decide. */
function optionHandle(option: ElementLike): string | null {
  const texts = innermost(Array.from(option.querySelectorAll('span')).filter((el) => visibleText(el).trim() !== '')).map((el) => visibleText(el).trim());
  return texts.length >= 1 && texts.length <= 2 ? texts.at(-1)!.toLowerCase() : null;
}

/** A opção de handle (minúsculas) na busca do diálogo Nova mensagem; nenhuma ou mais de uma = null. */
export function findRecipientOption(root: RootLike, handle: string): ElementLike | null {
  const hits = findAll(root, 'newMessageOption').filter((el) => optionHandle(el) === handle);
  return hits.length === 1 ? hits[0]! : null;
}

/** O botão "Conversa" do diálogo, habilitado, com handle como a única pessoa escolhida; senão null. */
export function findStartChat(root: RootLike, handle: string): ElementLike | null {
  const chosen = findAll(root, 'newMessageOption').filter((el) => el.getAttribute('aria-selected') === 'true');
  if (chosen.length !== 1 || optionHandle(chosen[0]!) !== handle) return null;
  const hits = findAll(root, 'newMessageConfirm');
  return hits.length === 1 && !isDisabled(hits[0]!) ? hits[0]! : null;
}

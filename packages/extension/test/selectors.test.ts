import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  CONTROL_MAP,
  LABELS,
  PATHS,
  SELECTORS,
  clickTarget,
  cssString,
  findAll,
  findBlockNotice,
  findCommentSubmit,
  findOne,
  findPostLike,
  findProfileCounter,
  findProfileFollowButton,
  findRequestButton,
  findRequestItems,
  findThreadItems,
  findThreadSend,
  followState,
  hasUnreadMarker,
  hrefSelector,
  iconSize,
  isChallengePath,
  isDisabled,
  isThreadPath,
  labelContained,
  labelMatches,
  labelSelector,
  looksLikeRequestThread,
  normalizeText,
  recipientCheckboxSelector,
  svgLabelSelector,
  visibleText,
  type ControlName,
} from '../src/selectors';
import { findRepliesButton, isRepliesLabel, openPostOf, parseCommentHref } from '../src/selectors';
import { C1, C2, C3, OTHER_SC, SC, commentItem, postPage, repliesButton } from './comments-dom';
import { classifySearchHref, findQueryText, findSearchSeeAll, queryTextMatch, searchPageClass, searchRoleOf, searchTextKey } from '../src/selectors';

// Telas inventadas no formato observado em 2026-12-18 (docs/dom-map.md): só estrutura e rótulos de interface, nenhum dado real.
function dom(html: string): Document {
  return new JSDOM('<!doctype html><body>' + html + '</body>', { url: 'https://www.instagram.com/' }).window.document;
}

const NAV = '<nav>' +
  '<a role="link" href="/"><svg aria-label="Página inicial"></svg></a>' +
  '<a role="link" href="/reels/"><svg aria-label="Reels"></svg></a>' +
  '<a role="link" href="/direct/inbox/"><svg aria-label="Mensagens"></svg></a>' +
  '<a role="link" href="/explore/"><svg aria-label="Pesquisa"></svg></a>' +
  '<a role="link" href="#"><svg aria-label="Notificações"></svg></a>' +
  '<a role="link" href="#" id="criar"><svg aria-label="Postar"></svg></a>' +
  '</nav>';

const INBOX = NAV +
  '<div role="navigation" aria-label="Lista de tópicos" id="lista">' +
  '<div role="button" tabindex="0" id="troca"><svg aria-label="Ícone de seta para baixo"></svg></div>' +
  '<div role="button" tabindex="0" id="nova"><svg aria-label="Nova mensagem"></svg></div>' +
  '<input placeholder="Pesquisar">' +
  '<div role="tab" aria-selected="true">Primary</div><div role="tab" aria-selected="false">General</div><div role="tab" aria-selected="false" id="pedidos">Pedidos</div>' +
  '<div role="button" tabindex="0" id="c1"><span>contato_a</span><span>mensagem inventada</span><span aria-label="há 4 semanas">4 sem</span></div>' +
  '<div role="button" tabindex="0" id="c2"><span>contato_b</span><span>Não lido</span></div>' +
  '</div>';

const THREAD = '<main><div><svg aria-label="Informações da conversa"></svg></div>' +
  '<div class="x"><div role="textbox" contenteditable="true" data-lexical-editor="true" aria-placeholder="Mensagem..."></div>' +
  '<div role="button" id="enviar">Enviar</div></div></main>';

const REQUEST_THREAD = '<main><svg aria-label="Voltar"></svg><div role="button">Bloquear</div><div role="button">Excluir</div><div role="button">Accept</div>' +
  '<div role="button"><svg aria-label="Informações da conversa"></svg></div></main>';

const NEW_MESSAGE = '<div role="dialog"><h1>Nova mensagem</h1><span>Para:</span><input name="queryBox" placeholder="Pesquisar...">' +
  '<label><input type="checkbox" name="IGDRecipientContactSearchResultCheckbox" aria-label="Contato Inventado A"></label>' +
  '<label><input type="checkbox" name="IGDRecipientContactSearchResultCheckbox" aria-label="Contato Inventado B"></label>' +
  '<div role="button" aria-disabled="true">Conversa</div><div role="button" id="fechar"><svg aria-label="Fechar"></svg></div></div>';

const REQUESTS = '<h2>Pedidos de contato</h2><div role="button">Solicitações ocultas</div>' +
  '<div role="navigation"><button>nome_a</button><button>nome_b Não lido</button></div>';

const PROFILE = '<header><section><h2>perfil_inventado</h2><button type="button" id="seguir">Seguir</button>' +
  '<div role="button" id="msg">Enviar mensagem</div><div role="button" id="opcoes"><svg aria-label="Opções"></svg></div></section>' +
  '<ul><li><a role="link" href="#" id="seguidores">1,2 mil seguidores</a></li><li><a role="link" href="#" id="seguindo">300 seguindo</a></li></ul></header>' +
  '<main><button type="button">Seguir</button></main>';

// O post inteiro e o comentário dentro da mesma section de propósito: só a altura do ícone separa os dois "Curtir".
const POST = '<div role="dialog"><article><header><a href="/autor_inventado/">autor_inventado</a><button type="button" id="seguir-autor">Seguir</button></header>' +
  '<ul><li>comentario inventado <div role="button" id="like-comentario"><svg aria-label="Curtir" height="16" width="16"></svg></div>' +
  '<button id="ver-respostas">Ver respostas (3)</button></li>' +
  '<li><button id="mais"><svg aria-label="Carregar mais comentários"></svg></button></li></ul>' +
  '<section>' +
  '<div role="button" id="like-post"><svg aria-label="Curtir" height="24" width="24"></svg></div>' +
  '<div role="button" id="comentar"><svg aria-label="Comentar" height="24"></svg></div>' +
  '<div role="button" id="compartilhar"><svg aria-label="Compartilhar post" height="24"></svg></div>' +
  '<div role="button" id="salvar"><svg aria-label="Salvar" height="24"></svg></div>' +
  '</section>' +
  '<a href="/p/ABC123/liked_by/">1.234 curtidas</a>' +
  '<form><textarea aria-label="Adicione um comentário..."></textarea><div role="button" aria-disabled="true" id="postar">Postar</div></form>' +
  '</article></div>' +
  '<nav><a href="#" role="link" id="criar"><svg aria-label="Postar"></svg></a></nav>';

const SEARCH = '<div><div role="button" id="capa"></div><input aria-label="Entrada da pesquisa" placeholder="Pesquisar"></div>';

const LIKED_BY = '<div role="dialog"><svg aria-label="Fechar"></svg><div><span>perfil_a</span><button>Seguir</button></div><div><span>perfil_b</span><button>Seguir</button></div></div>';

const ids = (els: { id: string }[]) => els.map((e) => e.id);

describe('texto e rótulos', () => {
  it('normalizeText tira acento, caixa, reticências e espaços', () => {
    expect(normalizeText('  Não   Lido ')).toBe('nao lido');
    expect(normalizeText('Adicione um comentário…')).toBe('adicione um comentario...');
  });
  it('labelMatches é exato; labelContained por trecho; vazio nunca casa', () => {
    expect(labelMatches('Seguir', ['Seguir', 'Follow'])).toBe(true);
    expect(labelMatches('seguir de volta', ['Seguir'])).toBe(false);
    expect(labelMatches('', [''])).toBe(false);
    expect(labelContained('1,2 mil seguidores', ['seguidores'])).toBe(true);
    expect(labelContained('300 seguindo', ['seguidores'])).toBe(false);
  });
  it('monta seletores com aspas e barras escapadas e com escopo', () => {
    expect(cssString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(svgLabelSelector(['Curtir', 'Like'])).toBe('svg[aria-label="Curtir"], svg[aria-label="Like"]');
    expect(svgLabelSelector(['Fechar'], ['[role="dialog"]', 'main'])).toBe('[role="dialog"] svg[aria-label="Fechar"], main svg[aria-label="Fechar"]');
    expect(labelSelector('input', 'placeholder', ['Pesquisar'])).toBe('input[placeholder="Pesquisar"]');
    expect(hrefSelector('$=', '/liked_by/')).toBe('a[href$="/liked_by/"]');
  });
});

describe('o mapa de controles', () => {
  const names = Object.keys(CONTROL_MAP) as ControlName[];
  it('SELECTORS mantém os valores que já existiam e traz todos os controles', () => {
    expect(SELECTORS.loginUsername).toBe('input[name="username"]');
    expect(SELECTORS.loginPassword).toBe('input[name="password"]');
    expect(SELECTORS.loggedInNav).toBe('a[href^="/direct/inbox"]');
    expect(SELECTORS.link).toBe('a[href]');
    for (const n of names) expect(SELECTORS[n]).toBe(CONTROL_MAP[n].css);
  });
  it('todo seletor CSS compila', () => {
    const doc = dom('');
    for (const [name, sel] of Object.entries(SELECTORS)) expect(() => doc.querySelector(sel), name).not.toThrow();
    expect(() => doc.querySelector(recipientCheckboxSelector('Nome "com" aspas'))).not.toThrow();
  });
  it('nenhum seletor usa classe do Instagram (nem [class])', () => {
    for (const [name, sel] of Object.entries(SELECTORS)) {
      const semTextos = sel.replace(/"(?:[^"\\]|\\.)*"/g, '""');
      expect(semTextos, name).not.toMatch(/\.[A-Za-z_-]/);
      expect(semTextos, name).not.toMatch(/\[class/i);
    }
  });
  it('todo controle tem papel, o que acha e status; os por rótulo trazem a lista nos dois idiomas', () => {
    for (const n of names) {
      const c = CONTROL_MAP[n];
      expect(c.role, n).not.toBe('');
      expect(c.what, n).not.toBe('');
      if (c.via === 'aria') for (const l of c.labels?.all ?? []) expect(c.css, n).toContain(cssString(l));
      if (c.via === 'text' || c.via === 'contains') expect(c.labels?.all.length, n).toBeGreaterThan(0);
      if (c.status === 'hipotese') expect(c.labels?.observed ?? [], n).toEqual([]);
    }
    for (const [n, l] of Object.entries(LABELS)) expect(l.all, n).toEqual([...l.observed, ...l.hypothesis]);
  });
  it('os caminhos e o desafio', () => {
    expect(PATHS.requests).toBe('/direct/requests/');
    expect(isChallengePath('/challenge/action/')).toBe(true);
    expect(isChallengePath('/direct/inbox/')).toBe(false);
    expect(isThreadPath('/direct/t/123/')).toBe(true);
    expect(isThreadPath('/direct/t/')).toBe(false);
  });
});

describe('navegação lateral', () => {
  const doc = dom(NAV);
  it('acha cada link pelo href, sem confundir com Postar nem Notificações', () => {
    expect(findOne(doc, 'navHome')?.getAttribute('href')).toBe('/');
    expect(findOne(doc, 'navReels')?.getAttribute('href')).toBe('/reels/');
    expect(findOne(doc, 'navMessages')?.getAttribute('href')).toBe('/direct/inbox/');
    expect(findOne(doc, 'navSearch')?.getAttribute('href')).toBe('/explore/');
    expect(findAll(doc, 'navMessages')).toHaveLength(1);
    expect(doc.querySelectorAll(SELECTORS.loggedInNav)).toHaveLength(1);
  });
});

describe('inbox', () => {
  const doc = dom(INBOX);
  it('a lista é a navigation "Lista de tópicos"', () => {
    expect(findOne(doc, 'inboxThreadList')?.id).toBe('lista');
  });
  it('os itens são as conversas, sem o Nova mensagem nem a troca de conta', () => {
    expect(ids(findThreadItems(doc))).toEqual(['c1', 'c2']);
  });
  it('abas: ativa por aria-selected e Pedidos por texto', () => {
    expect(findOne(doc, 'inboxTabSelected')?.textContent).toBe('Primary');
    expect(findAll(doc, 'inboxTab')).toHaveLength(3);
    expect(findAll(doc, 'inboxTabRequests').map((e) => e.id)).toEqual(['pedidos']);
  });
  it('Nova mensagem: o ícone e, pelo clickTarget, o botão em volta', () => {
    const icon = findOne(doc, 'inboxNewMessage');
    expect(icon?.tagName.toLowerCase()).toBe('svg');
    expect(clickTarget(icon as Element, 'inboxNewMessage').id).toBe('nova');
    expect(clickTarget(findOne(doc, 'inboxAccountSwitcher') as Element, 'inboxAccountSwitcher').id).toBe('troca');
  });
  it('o campo Pesquisar do inbox; não lido só na conversa marcada', () => {
    expect(findAll(doc, 'inboxSearch')).toHaveLength(1);
    expect(hasUnreadMarker(doc.getElementById('c1') as Element)).toBe(false);
    expect(hasUnreadMarker(doc.getElementById('c2') as Element)).toBe(true);
  });
  it('sem a lista na tela, nada de conversa', () => {
    expect(findThreadItems(dom(NAV))).toEqual([]);
    expect(findOne(dom(NAV), 'inboxThreadList')).toBeNull();
  });
});

describe('conversa e solicitação', () => {
  it('compositor Lexical, informações e o Enviar (hipótese) perto do compositor', () => {
    const doc = dom(THREAD + '<div role="button" id="outro">Enviar</div>');
    expect(findOne(doc, 'threadComposer')?.getAttribute('aria-placeholder')).toBe('Mensagem...');
    expect(findOne(doc, 'threadInfo')).not.toBeNull();
    expect(findThreadSend(doc)?.id).toBe('enviar');
    expect(findThreadSend(dom('<main></main>'))).toBeNull();
  });
  it('sem texto digitado não há Enviar', () => {
    const doc = dom(THREAD.replace('<div role="button" id="enviar">Enviar</div>', ''));
    expect(findThreadSend(doc)).toBeNull();
  });
  it('solicitação: sem compositor, com Accept e Bloquear', () => {
    const doc = dom(REQUEST_THREAD);
    expect(looksLikeRequestThread(doc)).toBe(true);
    expect(findRequestButton(doc, 'accept')?.textContent).toBe('Accept');
    expect(findRequestButton(doc, 'block')?.textContent).toBe('Bloquear');
    expect(findRequestButton(doc, 'delete')?.textContent).toBe('Excluir');
    expect(looksLikeRequestThread(dom(THREAD))).toBe(false);
    expect(findOne(doc, 'threadInfo')).not.toBeNull();
  });
  it('Aceitar em português também vale (hipótese)', () => {
    expect(findRequestButton(dom('<div role="button">Aceitar</div>'), 'accept')).not.toBeNull();
  });
  it('lista de solicitações: título, ocultas e itens', () => {
    const doc = dom(REQUESTS);
    expect(findOne(doc, 'requestsHeading')?.tagName.toLowerCase()).toBe('h2');
    expect(findOne(doc, 'requestsHidden')?.textContent).toBe('Solicitações ocultas');
    expect(findAll(doc, 'requestsItem')).toHaveLength(2);
    expect(hasUnreadMarker(findAll(dom(REQUESTS.replace('nome_b Não lido', 'nome_b <span>Não lido</span>')), 'requestsItem')[1] as Element)).toBe(true);
  });
});

describe('texto visível (sem o <title> dos ícones)', () => {
  const COM_TITLE = '<div role="button" id="b"><svg aria-label="Ícone"><title>Seta para a direita</title></svg>Solicitações ocultas<svg><title>Outro ícone</title></svg></div>';
  it('visibleText ignora o que está dentro de svg e separa elementos vizinhos', () => {
    const doc = dom(COM_TITLE + '<div id="c"><span>nome_a</span><span>Não lido</span></div>');
    expect(doc.getElementById('b')?.textContent).toContain('Seta para a direita');
    expect(visibleText(doc.getElementById('b') as Element).trim()).toBe('Solicitações ocultas');
    expect(visibleText(doc.getElementById('c') as Element)).toBe('nome_a Não lido');
  });
  it('botão com ícone com <title> antes do texto ainda casa por texto (text e contains)', () => {
    const doc = dom(COM_TITLE);
    expect(findOne(doc, 'requestsHidden')?.id).toBe('b');
    const seguir = dom('<header><button type="button" id="s"><svg><title>Mais</title></svg>Seguir</button></header>');
    expect(findOne(seguir, 'profileFollow')?.id).toBe('s');
    expect(findProfileFollowButton(seguir)?.state).toBe('follow');
    const delAll = dom('<div role="button" id="d"><svg><title>Lixeira</title></svg>Delete all 3</div>');
    expect(findOne(delAll, 'requestsDeleteAll')?.id).toBe('d');
  });
});

describe('modal de post', () => {
  const MODAL = '<div role="dialog"><article>post</article></div><div role="button" id="x"><svg aria-label="Fechar"></svg></div>';
  it('o Fechar do modal fica fora do [role=dialog]; o de diálogo não o acha', () => {
    const doc = dom(MODAL);
    expect(findAll(doc, 'dialogClose')).toHaveLength(0);
    expect(clickTarget(findOne(doc, 'postModalClose') as Element, 'postModalClose').id).toBe('x');
  });
});

describe('diálogo Nova mensagem', () => {
  const doc = dom(NEW_MESSAGE);
  it('campo, destinatários, Conversa desabilitada e Fechar', () => {
    expect(findOne(doc, 'newMessageQuery')?.getAttribute('placeholder')).toBe('Pesquisar...');
    expect(findAll(doc, 'newMessageRecipient')).toHaveLength(2);
    expect(doc.querySelectorAll(recipientCheckboxSelector('Contato Inventado B'))).toHaveLength(1);
    expect(doc.querySelectorAll(recipientCheckboxSelector('Contato Inventado C'))).toHaveLength(0);
    const confirm = findOne(doc, 'newMessageConfirm');
    expect(confirm?.textContent).toBe('Conversa');
    expect(isDisabled(confirm as Element)).toBe(true);
    expect(clickTarget(findOne(doc, 'dialogClose') as Element, 'dialogClose').id).toBe('fechar');
    expect(findAll(doc, 'dialog')).toHaveLength(1);
  });
  it('Fechar fora de um diálogo não conta', () => {
    expect(findOne(dom('<svg aria-label="Fechar"></svg>'), 'dialogClose')).toBeNull();
  });
});

describe('solicitações: lista expandida', () => {
  const EXPANDIDA = '<h2>Pedidos de contato</h2><p>Os pedidos feitos há mais de 30 dias não são exibidos.</p>' +
    '<div role="navigation">' +
    '<div role="button" id="voltar"><svg aria-label="Voltar"><title>Voltar</title></svg></div>' +
    '<div role="button" id="ocultas"><svg><title>Seta</title></svg>Solicitações ocultas</div>' +
    '<div role="button" id="r1"><span>nome_a</span><span>previa</span></div>' +
    '<div role="button" id="r2"><span>nome_b</span><span>Não lido</span></div>' +
    '<div role="button" id="r3"><span>nome_c</span></div>' +
    '<div role="button" id="todos">Ver todos</div>' +
    '<div role="button" id="apagar">Delete all 3</div></div>';
  const doc = dom(EXPANDIDA);
  it('Ver todos e Delete all são reconhecidos', () => {
    expect(findOne(doc, 'requestsSeeAll')?.id).toBe('todos');
    expect(findOne(doc, 'requestsDeleteAll')?.id).toBe('apagar');
    expect(findOne(dom('<div role="button">Excluir tudo</div>'), 'requestsDeleteAll')).not.toBeNull();
  });
  it('findRequestItems devolve só as solicitações', () => {
    expect(findAll(doc, 'requestsItem')).toHaveLength(7);
    expect(ids(findRequestItems(doc))).toEqual(['r1', 'r2', 'r3']);
  });
  it('Excluir (uma solicitação aberta) não casa com Delete all', () => {
    expect(findOne(dom('<div role="button">Delete all 3</div>'), 'requestDelete')).toBeNull();
  });
});

describe('perfil', () => {
  const doc = dom(PROFILE);
  it('Seguir do cabeçalho, e não o de fora dele', () => {
    expect(ids(findAll(doc, 'profileFollow'))).toEqual(['seguir']);
    expect(findProfileFollowButton(doc)?.state).toBe('follow');
  });
  it('Enviar mensagem e Opções são os do cabeçalho', () => {
    expect(findOne(doc, 'profileMessage')?.id).toBe('msg');
    expect(clickTarget(findOne(doc, 'profileOptions') as Element, 'profileOptions').id).toBe('opcoes');
  });
  it('contadores: seguidores e seguindo não se confundem', () => {
    expect(findProfileCounter(doc, 'followers')?.id).toBe('seguidores');
    expect(findProfileCounter(doc, 'following')?.id).toBe('seguindo');
  });
  it('estados de seguir (hipóteses) pelo texto do botão', () => {
    expect(followState('Seguir')).toBe('follow');
    expect(followState('Seguir de volta')).toBe('follow_back');
    expect(followState('Seguindo')).toBe('following');
    expect(followState('Solicitado')).toBe('requested');
    expect(followState('Following')).toBe('following');
    expect(followState('Enviar mensagem')).toBeNull();
    const seguindo = dom(PROFILE.replace('>Seguir</button><div role="button" id="msg"', '>Seguindo</button><div role="button" id="msg"'));
    expect(findProfileFollowButton(seguindo)?.state).toBe('following');
    expect(findAll(seguindo, 'profileFollow')).toHaveLength(0);
  });
});

describe('post', () => {
  const doc = dom(POST);
  it('Curtir do post (altura 24), não o do comentário (altura 16)', () => {
    const like = findPostLike(doc);
    expect(like).not.toBeNull();
    expect(iconSize(like as Element)).toBe(24);
    expect(clickTarget(like as Element, 'postLike').id).toBe('like-post');
    // a section do post é o escopo: o do comentário nem está nela
    expect(findAll(doc, 'postLike')).toHaveLength(1);
  });
  it('mesmo com o comentário dentro da section, a altura separa os dois', () => {
    const inside = dom('<section><div role="button" id="a"><svg aria-label="Curtir" height="16"></svg></div><div role="button" id="b"><svg aria-label="Curtir" height="24"></svg></div></section>');
    expect(findAll(inside, 'postLike')).toHaveLength(2);
    expect(clickTarget(findPostLike(inside) as Element, 'postLike').id).toBe('b');
    const soComentario = dom('<section><div><svg aria-label="Curtir" height="16"></svg></div></section>');
    expect(findPostLike(soComentario)).toBeNull();
  });
  it('Descurtir (hipótese) é achado quando o post está curtido', () => {
    const liked = dom('<section><div role="button" id="d"><svg aria-label="Descurtir" height="24"></svg></div></section>');
    expect(findPostLike(liked)).toBeNull();
    expect(clickTarget(findPostLike(liked, 'liked') as Element, 'postUnlike').id).toBe('d');
  });
  it('Comentar, Compartilhar (post ou modal) e Salvar', () => {
    expect(clickTarget(findOne(doc, 'postComment') as Element, 'postComment').id).toBe('comentar');
    expect(clickTarget(findOne(doc, 'postShare') as Element, 'postShare').id).toBe('compartilhar');
    expect(clickTarget(findOne(doc, 'postSave') as Element, 'postSave').id).toBe('salvar');
    expect(findOne(dom('<section><svg aria-label="Compartilhar" height="24"></svg></section>'), 'postShare')).not.toBeNull();
  });
  it('caixa de comentário, o Postar da caixa (não o da navegação) e o link de curtidas', () => {
    expect(findOne(doc, 'postCommentBox')?.tagName.toLowerCase()).toBe('textarea');
    expect(findCommentSubmit(doc)?.id).toBe('postar');
    expect(isDisabled(findCommentSubmit(doc) as Element)).toBe(true);
    expect(findOne(doc, 'navHome')).toBeNull();
    expect(findOne(doc, 'postLikedByLink')?.getAttribute('href')).toBe('/p/ABC123/liked_by/');
    expect(findCommentSubmit(dom('<nav><a href="#"><svg aria-label="Postar"></svg></a></nav>'))).toBeNull();
  });
  it('Carregar mais comentários e Ver respostas', () => {
    expect(clickTarget(findOne(doc, 'commentsLoadMore') as Element, 'commentsLoadMore').id).toBe('mais');
    expect(findOne(doc, 'commentsRepliesToggle')?.id).toBe('ver-respostas');
    expect(findAll(dom('<button>Ver respostas</button><button>Responder</button>'), 'commentsRepliesToggle')).toHaveLength(1);
  });
  it('no modal o header do autor tem o próprio Seguir: o seletor do perfil o acharia, por isso vale só na página do perfil', () => {
    expect(ids(findAll(doc, 'profileFollow'))).toEqual(['seguir-autor']);
  });
  it('a section de ações do post', () => {
    expect(findAll(doc, 'postActions')).toHaveLength(1);
  });
});

describe('diálogo de curtidas, seguidores e seguindo', () => {
  it('um Seguir por linha e o Fechar', () => {
    const doc = dom(LIKED_BY);
    expect(findAll(doc, 'dialogFollow')).toHaveLength(2);
    expect(findOne(doc, 'dialogClose')).not.toBeNull();
  });
  it('o Seguir fora do diálogo não conta', () => {
    expect(findAll(dom('<button>Seguir</button>'), 'dialogFollow')).toHaveLength(0);
  });
});

describe('busca', () => {
  it('a caixa por aria-label "Entrada da pesquisa", não o campo do inbox nem o div que a cobre', () => {
    const doc = dom(SEARCH + '<input placeholder="Pesquisar" id="inbox">');
    expect(findAll(doc, 'searchInput')).toHaveLength(1);
    expect(findOne(doc, 'searchInput')?.getAttribute('placeholder')).toBe('Pesquisar');
    expect(findOne(doc, 'inboxSearch')).not.toBeNull();
  });
});

describe('avisos de bloqueio (hipótese)', () => {
  it('diálogo ou alerta com "Tente novamente mais tarde" (sem acento e caixa também)', () => {
    expect(findBlockNotice(dom('<div role="dialog"><h2>Tente novamente mais tarde</h2><p>texto</p></div>'))).not.toBeNull();
    expect(findBlockNotice(dom('<div role="alert">Try again later</div>'))).not.toBeNull();
    expect(findBlockNotice(dom('<div role="dialog">tente novamente mais tarde.</div>'))).not.toBeNull();
  });
  it('outros diálogos e o texto fora de diálogo não disparam', () => {
    expect(findBlockNotice(dom(NEW_MESSAGE))).toBeNull();
    expect(findBlockNotice(dom('<p>Tente novamente mais tarde</p>'))).toBeNull();
  });
});

describe('da caixa aos resultados (sessão 2.7)', () => {
  const IG = 'https://www.instagram.com';
  it('classifySearchHref: resultados do texto exato (NFC, sem caixa, espaços) ou de outro', () => {
    expect(classifySearchHref(IG + '/explore/search/keyword/?q=bolo%20inventado', 'bolo inventado')).toBe('resultsExact');
    expect(classifySearchHref(IG + '/explore/search/keyword/?q=Bolo+Inventado', 'bolo inventado')).toBe('resultsExact');
    expect(classifySearchHref('/explore/search/keyword?q=%23tag_falsa', '#TAG_falsa')).toBe('resultsExact');
    // NFC: o "e" com acento combinado casa com o "é" composto.
    const decomposed = 'cafe' + String.fromCodePoint(0x301);
    const composed = 'caf' + String.fromCodePoint(0xe9);
    expect(classifySearchHref(IG + '/explore/search/keyword/?q=' + encodeURIComponent(decomposed), composed)).toBe('resultsExact');
    expect(classifySearchHref(IG + '/explore/search/keyword/?q=bolo', 'bolo inventado')).toBe('resultsOther');
    expect(classifySearchHref(IG + '/explore/search/keyword/', 'bolo')).toBe('resultsOther');
  });
  it('classifySearchHref: hashtag do texto só quando o texto começa com #; outras tags; perfil, post, local e o resto', () => {
    expect(classifySearchHref(IG + '/explore/tags/tag_falsa/', '#Tag_Falsa')).toBe('tagExact');
    expect(classifySearchHref('/explore/tags/tag_falsa', '#tag_falsa')).toBe('tagExact');
    expect(classifySearchHref(IG + '/explore/tags/' + encodeURIComponent('pão') + '/', '#pão')).toBe('tagExact');
    expect(classifySearchHref(IG + '/explore/tags/tag_falsa/', 'tag_falsa')).toBe('tagOther');
    expect(classifySearchHref(IG + '/explore/tags/outra_tag/', '#tag_falsa')).toBe('tagOther');
    expect(classifySearchHref(IG + '/explore/tags/', '#tag_falsa')).toBe('other');
    expect(classifySearchHref(IG + '/conta_inventada/', '#tag_falsa')).toBe('profile');
    expect(classifySearchHref('/conta.inventada', 'x')).toBe('profile');
    for (const p of ['/p/AbC123xyz/', '/reel/AbC123xyz/', '/reels/AbC123xyz/', '/conta_inventada/p/AbC123xyz/']) expect(classifySearchHref(IG + p, 'x'), p).toBe('post');
    expect(classifySearchHref(IG + '/explore/locations/123/lugar-inventado/', 'x')).toBe('location');
    for (const h of [IG + '/', IG + '/explore/', IG + '/reels/', IG + '/direct/inbox/', IG + '/conta_inventada/tagged/', 'https://example.com/explore/search/keyword/?q=x', 'http://[', '']) {
      expect(classifySearchHref(h, 'x'), h).toBe('other');
    }
  });
  it('searchPageClass: resultados do texto, a hashtag do texto, /explore/ e o resto', () => {
    expect(searchPageClass(IG + '/explore/search/keyword/?q=%23tag_falsa', '#tag_falsa')).toBe('results');
    expect(searchPageClass(IG + '/explore/search/keyword/?q=outra', '#tag_falsa')).toBe('other');
    expect(searchPageClass(IG + '/explore/tags/tag_falsa/', '#tag_falsa')).toBe('tags');
    expect(searchPageClass(IG + '/explore/tags/tag_falsa/', 'tag_falsa')).toBe('other');
    expect(searchPageClass(IG + '/explore/', 'x')).toBe('explore');
    expect(searchPageClass(IG + '/explore', 'x')).toBe('explore');
    for (const u of [IG + '/conta_inventada/', IG + '/p/AbC123xyz/', IG + '/explore/locations/1/', 'https://example.com/explore/', 'lixo']) {
      expect(searchPageClass(u, 'x'), u).toBe('other');
    }
  });
  it('searchTextKey e searchRoleOf', () => {
    expect(searchTextKey('  Bolo   INVENTADO ')).toBe('bolo inventado');
    expect(searchRoleOf(null)).toBe('none');
    expect(searchRoleOf(' ')).toBe('none');
    expect(searchRoleOf('Option')).toBe('option');
    expect(searchRoleOf('other')).toBe('other');
    expect(searchRoleOf('qualquer coisa')).toBe('other');
  });
  it('rótulo "ver todos os resultados" é hipótese nos dois idiomas; acha só o elemento mais interno com o texto exato', () => {
    expect(LABELS.searchSeeAll.observed).toEqual([]);
    expect(LABELS.searchSeeAll.hypothesis).toEqual(['Ver todos os resultados', 'See all results']);
    expect(CONTROL_MAP.searchSeeAll.status).toBe('hipotese');
    const doc = dom(
      '<div role="dialog"><a href="/explore/search/keyword/?q=x" id="link"><div><span id="span">Ver todos os resultados</span></div></a>' +
      '<div role="button" id="botao">See all results</div><span>Ver todos os resultados de ontem</span>' +
      '<p>Ver todos os resultados</p></div>',
    );
    expect(findSearchSeeAll(doc).map((e) => e.id)).toEqual(['span', 'botao']);
  });
  it('queryTextMatch: exato pela chave (com #, com ou sem ele), contém sem o #; vazio nunca', () => {
    expect(queryTextMatch('#Tag_Falsa', '#tag_falsa')).toBe('exact');
    expect(queryTextMatch('tag_falsa', '#tag_falsa')).toBe('exact');
    expect(queryTextMatch('  Bolo   inventado ', 'bolo inventado')).toBe('exact');
    expect(queryTextMatch('#bolo inventado', 'bolo inventado')).toBe('contains');
    expect(queryTextMatch('Ver tag_falsa agora', '#tag_falsa')).toBe('contains');
    expect(queryTextMatch('outra coisa', '#tag_falsa')).toBeNull();
    expect(queryTextMatch('', '#tag_falsa')).toBeNull();
  });
  it('findQueryText: só o mais interno de cada lista; texto longo não é juntado', () => {
    const doc = dom(
      '<ul><li id="l1"><div role="button" id="b1"><span id="s1">#tag_falsa</span></div></li>' +
      '<li id="l2"><span id="s2">tag_falsa e mais</span></li>' +
      '<li id="l3"><span>' + 'x'.repeat(90) + ' tag_falsa</span></li><input value="#tag_falsa"></ul>',
    );
    const found = findQueryText(doc, '#tag_falsa');
    expect(found.exact.map((e) => e.id)).toEqual(['s1']);
    expect(found.contains.map((e) => e.id)).toEqual(['s1', 's2']);
  });
});

describe('respostas de um comentário (sessão 4.1)', () => {
  const found = (html: string, commentId: string, shortcode = SC) => findRepliesButton(dom(html), shortcode, commentId) as Element | null;

  it('isRepliesLabel: os rótulos vistos, com ou sem número; nunca ocultar, responder, curtir, traduzir ou seguir', () => {
    for (const ok of ['Ver 1 resposta', 'Visualizar todas as 13 respostas…', 'Ver respostas (3)', '  Ver   3 respostas ']) {
      expect(isRepliesLabel(ok), ok).toBe(true);
    }
    for (const no of [
      'Ocultar todas as respostas', 'Ocultar respostas', 'Responder', 'Curtir', 'Ver tradução', 'Seguir', 'Ver respostas de fulano',
      'Ver 3 respostas de conta_exemplo', 'respostas', '3 respostas', '', '   ',
    ]) {
      expect(isRepliesLabel(no), no).toBe(false);
    }
  });

  it('parseCommentHref e openPostOf: só o link permanente e só /p/<shortcode>/', () => {
    expect(parseCommentHref('/p/EXEMPLO01/c/7000000101/')).toEqual({ shortcode: 'EXEMPLO01', commentId: '7000000101' });
    for (const bad of [null, '/p/EXEMPLO01/', '/p/EXEMPLO01/c/abc/', '/reel/EXEMPLO01/c/7000000101/', 'https://example.com/p/EXEMPLO01/c/1/', '/p/EXEMPLO01/c/7000000101x']) {
      expect(parseCommentHref(bad), String(bad)).toBeNull();
    }
    expect(openPostOf('/p/EXEMPLO01/')).toBe('EXEMPLO01');
    expect(openPostOf('/p/EXEMPLO01')).toBe('EXEMPLO01');
    for (const bad of ['/', '/conta_exemplo/', '/reel/EXEMPLO01/', '/p/EXEMPLO01/c/7000000101/', '/conta_exemplo/p/EXEMPLO01/']) {
      expect(openPostOf(bad), bad).toBeNull();
    }
  });

  it('findRepliesButton: o botão do comentário pedido, nunca o de outro', () => {
    const html = postPage([{ id: C1 }, { id: C2, replies: 'Visualizar todas as 13 respostas…' }, { id: C3, replies: null }]);
    expect(found(html, C1)?.id).toBe('respostas-' + C1);
    expect(found(html, C2)?.id).toBe('respostas-' + C2);
    // Sem botão próprio: não pega o dos vizinhos.
    expect(found(html, C3)).toBeNull();
    const first = postPage([{ id: C1, replies: null }, { id: C2 }]);
    expect(found(first, C1)).toBeNull();
  });

  it('findRepliesButton: comentário fora da tela ou de outro post = null', () => {
    const html = postPage([{ id: C1 }, { id: C2 }]);
    expect(found(html, C3)).toBeNull();
    expect(found(html, C1, OTHER_SC)).toBeNull();
    expect(found('<main></main>', C1)).toBeNull();
  });

  it('findRepliesButton: recusa "Ocultar", ícone ou link dentro, botão dentro de link e botão desabilitado', () => {
    const cases: [string, string][] = [
      ['ocultar', repliesButton(C1, 'Ocultar todas as respostas')],
      ['com svg dentro', '<div role="button"><svg aria-label="Curtir"></svg><span>Ver 1 resposta</span></div>'],
      ['com link dentro', '<div role="button"><a href="/conta_exemplo/"><span>Ver 1 resposta</span></a></div>'],
      ['dentro de link', '<a href="/conta_exemplo/">' + repliesButton(C1, 'Ver 1 resposta') + '</a>'],
      ['dentro de role=link', '<div role="link">' + repliesButton(C1, 'Ver 1 resposta') + '</div>'],
      ['aria-disabled', repliesButton(C1, 'Ver 1 resposta', ' aria-disabled="true"')],
      ['disabled', '<button disabled>Ver 1 resposta</button>'],
      ['span solto, sem botão', '<span>Ver 1 resposta</span>'],
    ];
    for (const [name, repliesHtml] of cases) {
      expect(found(postPage([{ id: C1, repliesHtml }, { id: C2 }]), C1), name).toBeNull();
    }
  });

  it('findRepliesButton: um comentário que escreve "Ver 3 respostas" num span nunca é devolvido', () => {
    const text = 'Ver 3 respostas';
    expect(found(postPage([{ id: C1, text, replies: null }, { id: C2 }]), C1)).toBeNull();
    expect(found(postPage([{ id: C1, text }, { id: C2 }]), C1)?.id).toBe('respostas-' + C1);
  });

  it('findRepliesButton: com um comentário só na lista, a busca não sai do main', () => {
    const outside = repliesButton('fora', 'Ver 1 resposta');
    const html = '<div>' + postPage([{ id: C1, replies: null }]) + outside + '</div>';
    expect(found(html, C1)).toBeNull();
    expect(found('<div>' + outside + '<main>' + commentItem({ id: C1 }) + '</main></div>', C1)?.id).toBe('respostas-' + C1);
  });
});

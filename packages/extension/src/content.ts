// Content script em https://www.instagram.com/*, desde document_start (precisa estar lá antes dos scripts da página para o
// aperto de mão com o hook do main world). Responde se há sessão aberta e se a página está visível (lendo o DOM na hora da
// pergunta), guarda as respostas que o hook captura num buffer desta aba e as entrega ao service worker sob demanda, e
// navega como pessoa quando o service worker pede (link visível ou location), desde a sessão 2.2 rola o documento em
// passos de roda (sem clique, tecla ou seletor) e, desde a sessão 2.4, digita um texto na caixa de busca (clique na caixa,
// foco e uma tecla por vez; nunca Enter nem clique num resultado) e, desde a sessão 2.7, da caixa com o texto vai à página
// de resultados com um gesto (clique na sugestão dos resultados do texto exato ou Enter na caixa; search-open-page.ts) e, desde a
// sessão 4.1, rola a lista de comentários de um post e abre as respostas de um comentário (replies-page.ts) e, desde a 4.2, abre
// a lista de quem curtiu o post (likes-page.ts) e, desde a 4.3, a de seguidores ou de seguindo de um perfil (connections-page.ts).
// Desde a sessão 6.1, escreve e age (act-page.ts): abre uma conversa, digita e envia o que está na caixa, segue e curte. Nenhuma outra
// ação na página.
// Sessão 1.6: uma vez por carga, põe no buffer o JSON embutido no HTML (kind 'embedded') e lê a conta ativa a cada
// CONTENT_STATUS (cookie ds_user_id, link Perfil e o último data.viewer desta página). Id e handle nunca vão para log.
// Sessão 2.6: repassa DIRECT_STATUS e DIRECT_GO ao hook do main world (chamada direta: a página refaz um pedido que ela mesma
// fez, só com o alvo trocado; content-direct.ts) e devolve só o que a página recebeu.
import { INSTAGRAM_ORIGIN } from '@insta/shared/constants';
import { viewerIdOfBody, viewerIdOfData } from '@insta/shared/ig/viewer';
import { CaptureBuffer, randomHex128 } from './capture-buffer';
import { DirectClient, answerDirect } from './content-direct';
import { answerNet } from './content-net';
import { navigationEntryUrl, startEmbeddedRead } from './embedded-page';
import { createBlockWatch, startPageWatch } from './block-watch';
import { createActor, domActPage, parseActRequest } from './act-page';
import { ACT_GO, CONNECTIONS_GO, CONTENT_STATUS, HELLO, LIKES_GO, NAV_GO, REPLIES_GO, SCROLL_GO, SEARCH_OPEN_GO, SEARCH_TYPE_GO } from './messages';
import { createConnectionsOpener, domConnectionsPage, parseConnectionsRequest } from './connections-page';
import { createLikesOpener, domLikesPage, parseLikesRequest } from './likes-page';
import { createNavigator, domNavigatePage, parseNavigateRequest } from './navigate-page';
import { createRepliesOpener, domRepliesPage, parseRepliesRequest } from './replies-page';
import { createScroller, domCommentsPage, domConnectionsListPage, domLikersPage, domScrollPage, parseScrollRequest } from './scroll-page';
import { createSearchOpener, domSearchOpenPage, parseSearchOpenRequest } from './search-open-page';
import { createSearchTyper, domSearchPage, parseSearchTypeRequest } from './search-type-page';
import { startContentChannel } from './net-channel';
import type { ContentChannel } from './net-channel';
import { ViewerTracker, answerStatus, cookieAccountId, shouldRegister } from './page';

// O service worker reinjeta este script quando a aba não responde a tempo; se a primeira cópia só estava lenta,
// a segunda não registra de novo. Uma cópia órfã (extensão recarregada) não conta: a nova registra (e o init dela
// passa a receber as capturas do hook, que continua na página).
if (shouldRegister(globalThis as unknown as Record<string, unknown>, chrome.runtime)) {
  const buffer = new CaptureBuffer({ pageId: randomHex128(crypto) });
  // Sinais de bloqueio (sessão 1.4): respostas capturadas, URL e avisos na tela vão ao service worker (só código e origem).
  const watch = createBlockWatch((msg) => chrome.runtime.sendMessage(msg));
  // Último data.viewer desta página, com o id do cookie no momento (conferência da conta ativa).
  const viewers = new ViewerTracker();
  const noteViewer = (viewerId: string | null): void => {
    if (viewerId !== null) viewers.note(viewerId, cookieAccountId(document.cookie));
  };
  // Chamada direta: pedidos ao hook pelo canal (o canal é criado logo abaixo, antes de qualquer pedido).
  let channel: ContentChannel | undefined;
  const direct = new DirectClient((req) => channel?.sendDirect(req));
  channel = startContentChannel(window, {
    nonce: randomHex128(crypto),
    origin: INSTAGRAM_ORIGIN,
    onResponse: (r) => {
      buffer.push(r);
      watch.checkResponse(r);
      noteViewer(viewerIdOfBody(r.body));
    },
    onSkipped: (n) => buffer.noteSkipped(n),
    onInvalid: () => buffer.noteInvalid(),
    onTooLarge: () => buffer.noteRejected(),
    onDirect: (r) => direct.onReply(r),
  });

  // JSON embutido no HTML: uma vez por carga, no DOMContentLoaded (ou na hora, se reinjetado depois da carga).
  startEmbeddedRead({
    doc: document,
    href: () => location.href,
    navigationUrl: () => navigationEntryUrl(performance),
    now: () => Date.now(),
    onItem: (item) => {
      buffer.push(item.response);
      noteViewer(viewerIdOfData(item.data));
    },
    onSkipped: (n) => buffer.noteSkipped(n),
    onRejected: (n) => {
      for (let i = 0; i < n; i++) buffer.noteRejected();
    },
  });

  // Uma navegação por vez nesta aba (a segunda responde BUSY sem agir).
  const navigate = createNavigator(domNavigatePage(window));
  // Uma rolagem por vez nesta aba (a segunda responde BUSY sem rolar).
  const scroll = createScroller(domScrollPage(window), {
    comments: () => domCommentsPage(window), likers: () => domLikersPage(window),
    followers: () => domConnectionsListPage(window, 'followers'), following: () => domConnectionsListPage(window, 'following'),
  });
  // Abrir as respostas de um comentário (sessão 4.1): um pedido por vez nesta aba.
  const openReplies = createRepliesOpener(domRepliesPage(window));
  // Abrir a lista de quem curtiu o post (sessão 4.2): um pedido por vez nesta aba.
  const openLikes = createLikesOpener(domLikesPage(window));
  // Abrir a lista de seguidores ou de seguindo do perfil (sessão 4.3): um pedido por vez nesta aba.
  const openConnections = createConnectionsOpener(domConnectionsPage(window));
  // Conversa, caixa, enviar, seguir e curtir (sessão 6.1): um gesto por vez nesta aba.
  const act = createActor(domActPage(window, () => buffer.lastSeq));
  // Uma digitação na busca por vez nesta aba (a segunda responde BUSY sem agir).
  const searchType = createSearchTyper(domSearchPage(window));
  // Da caixa à página de resultados (sessão 2.7): um pedido por vez nesta aba (o segundo responde BUSY sem agir).
  const searchOpen = createSearchOpener(domSearchOpenPage(window));

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
    if (type === CONTENT_STATUS) {
      const status = answerStatus(document, location.pathname, viewers.last);
      if (status.block) watch.report(status.block.code, status.block.source);
      sendResponse(status);
      return false;
    }
    if (type === NAV_GO) {
      const req = parseNavigateRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      void navigate(req.url, { forceLocation: req.forceLocation, budgetMs: req.budgetMs }).then(sendResponse, () => sendResponse({ error: 'INTERNAL' }));
      return true;
    }
    if (type === SCROLL_GO) {
      const req = parseScrollRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      // pageId: a página rolada (cursor da captura para o que a lista baixar depois da rolagem).
      void scroll(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    if (type === REPLIES_GO) {
      const req = parseRepliesRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      void openReplies(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    if (type === LIKES_GO) {
      const req = parseLikesRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      void openLikes(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    if (type === CONNECTIONS_GO) {
      const req = parseConnectionsRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      void openConnections(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    if (type === ACT_GO) {
      const req = parseActRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      void act(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    if (type === SEARCH_TYPE_GO) {
      const req = parseSearchTypeRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      // pageId: a página onde digitou (cursor da captura para as respostas da busca que a página baixar).
      void searchType(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    if (type === SEARCH_OPEN_GO) {
      const req = parseSearchOpenRequest(message);
      if (!req) {
        sendResponse({ error: 'BAD_REQUEST' });
        return false;
      }
      // pageId: a página onde o gesto foi feito (antes de a rota mudar). O clique ou o Enter roda depois desta resposta.
      void searchOpen(req).then(
        (out) => sendResponse('error' in out ? out : { ...out, pageId: buffer.pageId }),
        () => sendResponse({ error: 'INTERNAL' }),
      );
      return true;
    }
    const d = answerDirect(direct, message);
    if (d) {
      void d.then(sendResponse, () => sendResponse({ error: 'FAILED' }));
      return true;
    }
    const net = answerNet(buffer, message);
    if (net instanceof Promise) {
      void net.then(sendResponse);
      return true;
    }
    if (net !== undefined) sendResponse(net);
    return false;
  });

  // Checagem leve da URL e dos avisos (troca de rota da SPA, diálogo novo).
  startPageWatch({ doc: document, location, watch, setInterval: (fn, ms) => setInterval(fn, ms) });

  // Acorda o service worker (e a conexão com o daemon) quando o Instagram abre.
  chrome.runtime.sendMessage({ type: HELLO }).catch(() => {});
}

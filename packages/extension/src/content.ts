// Content script em https://www.instagram.com/*, desde document_start (precisa estar lá antes dos scripts da página para o
// aperto de mão com o hook do main world). Responde se há sessão aberta e se a página está visível (lendo o DOM na hora da
// pergunta), guarda as respostas que o hook captura num buffer desta aba e as entrega ao service worker sob demanda, e
// navega como pessoa quando o service worker pede (link visível ou location). Nenhuma outra ação na página.
import { INSTAGRAM_ORIGIN } from '@insta/shared/constants';
import { CaptureBuffer, randomHex128 } from './capture-buffer';
import { answerNet } from './content-net';
import { createBlockWatch, startPageWatch } from './block-watch';
import { CONTENT_STATUS, HELLO, NAV_GO } from './messages';
import { createNavigator, domNavigatePage, parseNavigateRequest } from './navigate-page';
import { startContentChannel } from './net-channel';
import { answerStatus, shouldRegister } from './page';

// O service worker reinjeta este script quando a aba não responde a tempo; se a primeira cópia só estava lenta,
// a segunda não registra de novo. Uma cópia órfã (extensão recarregada) não conta: a nova registra (e o init dela
// passa a receber as capturas do hook, que continua na página).
if (shouldRegister(globalThis as unknown as Record<string, unknown>, chrome.runtime)) {
  const buffer = new CaptureBuffer({ pageId: randomHex128(crypto) });
  // Sinais de bloqueio (sessão 1.4): respostas capturadas, URL e avisos na tela vão ao service worker (só código e origem).
  const watch = createBlockWatch((msg) => chrome.runtime.sendMessage(msg));
  startContentChannel(window, {
    nonce: randomHex128(crypto),
    origin: INSTAGRAM_ORIGIN,
    onResponse: (r) => {
      buffer.push(r);
      watch.checkResponse(r);
    },
    onSkipped: (n) => buffer.noteSkipped(n),
    onInvalid: () => buffer.noteInvalid(),
    onTooLarge: () => buffer.noteRejected(),
  });

  // Uma navegação por vez nesta aba (a segunda responde BUSY sem agir).
  const navigate = createNavigator(domNavigatePage(window));

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
    if (type === CONTENT_STATUS) {
      const status = answerStatus(document, location.pathname);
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

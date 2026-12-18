// Content script em https://www.instagram.com/*. Nesta sessão só responde se há sessão aberta e se a página está visível:
// nada de captura de rede, leitura de dados ou ações (fora do escopo).
import { CONTENT_STATUS, HELLO } from './messages';
import { answerStatus, shouldRegister } from './page';

// O service worker reinjeta este script quando a aba não responde a tempo; se a primeira cópia só estava lenta,
// a segunda não registra de novo. Uma cópia órfã (extensão recarregada) não conta: a nova registra.
if (shouldRegister(globalThis as unknown as Record<string, unknown>, chrome.runtime)) {
  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
    if (type === CONTENT_STATUS) sendResponse(answerStatus(document));
    return false;
  });

  // Acorda o service worker (e a conexão com o daemon) quando o Instagram abre.
  chrome.runtime.sendMessage({ type: HELLO }).catch(() => {});
}

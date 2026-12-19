// Script do main world (registrado pelo service worker com world MAIN, document_start, só em https://www.instagram.com/*).
// Liga o hook de rede ao canal com o content script: capturas e, desde a sessão 2.6, os pedidos de chamada direta.
// Sem zod e sem globais: o esbuild embrulha tudo numa IIFE.
import { INSTAGRAM_ORIGIN } from '@insta/shared/constants';
import { startHookChannel } from './net-channel';
import { installNetHook } from './net-hook';

try {
  const channel = startHookChannel(window);
  const hook = installNetHook(window, { origin: INSTAGRAM_ORIGIN, onResponse: channel.send, onSkipped: channel.skipped });
  channel.setDirect(hook.direct);
} catch {
  // Um erro do hook nunca pode quebrar a página.
}

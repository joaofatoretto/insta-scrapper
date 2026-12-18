// Script do main world (registrado pelo service worker com world MAIN, document_start, só em https://www.instagram.com/*).
// Liga o hook de rede ao canal com o content script. Sem zod e sem globais: o esbuild embrulha tudo numa IIFE.
import { INSTAGRAM_ORIGIN } from '@insta/shared/constants';
import { startHookChannel } from './net-channel';
import { installNetHook } from './net-hook';

try {
  const channel = startHookChannel(window);
  installNetHook(window, { origin: INSTAGRAM_ORIGIN, onResponse: channel.send, onSkipped: channel.skipped });
} catch {
  // Um erro do hook nunca pode quebrar a página.
}

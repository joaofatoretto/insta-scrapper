// Service worker da extensão: liga a conexão com o daemon, a lógica de ig_status e da captura de rede às APIs do Chrome.
import './zod-jitless';
import { DEFAULT_PORT } from '@insta/shared';
import { Connection } from './connection';
import type { SocketLike } from './connection';
import { createHookRegistrar } from './hook-registration';
import type { ScriptingApi } from './hook-registration';
import { LocalGuard } from './local-guard';
import type { GuardStorage } from './local-guard';
import { ensureContentScripts, handleRequest, isTrustedHello } from './logic';
import type { BrowserApi } from './logic';
import { GET_STATUS, RECONNECT, RECONNECT_ALARM } from './messages';
import { SignalForwarder, trustedSignal } from './signals';
import type { BlockCode, BlockSource } from '@insta/shared';

/** Dá tempo de a resposta do reload_extension chegar ao daemon antes de a extensão reiniciar. */
const RELOAD_DELAY_MS = 300;

const api: BrowserApi = {
  queryTabs: (url) => chrome.tabs.query({ url }),
  getWindow: (windowId) => chrome.windows.get(windowId),
  getTab: (tabId) => chrome.tabs.get(tabId).catch(() => undefined),
  sendMessage: (tabId, message) => chrome.tabs.sendMessage(tabId, message),
  async injectContentScript(tabId) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  },
  scheduleReload() {
    setTimeout(() => chrome.runtime.reload(), RELOAD_DELAY_MS);
  },
  // Só eventos e números (ex.: método e tempo da navegação), nunca URL ou conteúdo.
  log: (message) => console.info('[insta] ' + message),
};

const scripting: ScriptingApi = {
  getRegistered: (ids) => chrome.scripting.getRegisteredContentScripts({ ids }),
  // O tipo do @types/chrome usa enums para runAt e world; os valores são as mesmas strings.
  register: (scripts) => chrome.scripting.registerContentScripts(scripts as unknown as chrome.scripting.RegisteredContentScript[]),
  update: (scripts) => chrome.scripting.updateContentScripts(scripts as unknown as chrome.scripting.RegisteredContentScript[]),
};
/** Registra (ou atualiza) o hook de rede no main world; idempotente e serializado. */
const ensureHook = createHookRegistrar(scripting);

/** chrome.storage.local como GuardStorage (guarda local e fila de sinais). */
const localStorageApi: GuardStorage = {
  async get(key) {
    return (await chrome.storage.local.get(key))[key];
  },
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
};
/** Rede de segurança: tetos absolutos e bloqueio próprio, mesmo que o daemon erre. */
const guard = new LocalGuard({ storage: localStorageApi });
// Atribuída logo abaixo; o envio dos sinais só acontece depois (em eventos).
let conn: Connection;
/** Sinais de bloqueio: bloqueio local e repasse ao daemon (ou fila até a próxima auth). */
const signals = new SignalForwarder({ storage: localStorageApi, guard, send: (m) => conn.send(m), log: api.log });
const onSignal = (code: BlockCode, source: BlockSource) => void signals.accept(code, source);

conn = new Connection({
  async getConfig() {
    const { token, port } = await chrome.storage.local.get(['token', 'port']);
    const p = Number(port);
    return {
      ...(typeof token === 'string' && token.trim() ? { token: token.trim() } : {}),
      port: Number.isInteger(p) && p > 0 && p < 65536 ? p : DEFAULT_PORT,
    };
  },
  createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
  handleRequest: (req) => handleRequest(req, api, { guard, onSignal }),
  onConnected: () => void signals.flush(),
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as number),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as number),
  async loadReplacedAt() {
    const { replacedAt } = await chrome.storage.session.get('replacedAt');
    return typeof replacedAt === 'number' ? replacedAt : undefined;
  },
  saveReplacedAt(at) {
    if (at === undefined) void chrome.storage.session.remove('replacedAt');
    else void chrome.storage.session.set({ replacedAt: at });
  },
  async loadAuthFailed() {
    const { authFailed } = await chrome.storage.session.get('authFailed');
    return authFailed === true;
  },
  saveAuthFailed(failed) {
    if (failed) void chrome.storage.session.set({ authFailed: true });
    else void chrome.storage.session.remove('authFailed');
  },
});

/** O alarme acorda o service worker parado (setTimeout não) e reconecta se preciso. */
function ensureAlarm(): void {
  void chrome.alarms.get(RECONNECT_ALARM).then((a) => {
    if (!a) void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) void conn.ensureConnected();
});
chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  void ensureHook();
  void conn.ensureConnected();
});
chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  void ensureHook();
  void conn.ensureConnected();
  // Instalada ou recarregada (inclusive pelo reload_extension): põe o content script novo nas abas já abertas.
  void ensureContentScripts(api);
});

chrome.storage.onChanged.addListener((changes, area) => {
  // Só token ou porta novos reconectam (a guarda local e a fila de sinais também gravam no storage local).
  if (area === 'local' && ('token' in changes || 'port' in changes)) conn.restart();
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Só aceita mensagens da própria extensão.
  if (sender.id !== chrome.runtime.id) return false;
  if (isTrustedHello(message, sender, chrome.runtime.id)) {
    void conn.ensureConnected();
    return false;
  }
  // Sinal de bloqueio do content script de uma aba do Instagram: bloqueio local e repasse ao daemon.
  const signal = trustedSignal(message, sender, chrome.runtime.id);
  if (signal) {
    onSignal(signal.code, signal.source);
    void conn.ensureConnected();
    sendResponse({ ok: true });
    return false;
  }
  const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
  // Só a página de opções (página da extensão, sem aba de site) pede status ou reconexão.
  const fromExtensionPage = typeof sender.url === 'string' && sender.url.startsWith('chrome-extension://' + chrome.runtime.id + '/');
  if (type === GET_STATUS && fromExtensionPage) {
    sendResponse(conn.getStatus());
  } else if (type === RECONNECT && fromExtensionPage) {
    conn.restart();
    sendResponse(conn.getStatus());
  }
  return false;
});

ensureAlarm();
void ensureHook();
void conn.ensureConnected();

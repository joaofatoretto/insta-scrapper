// Lógica do service worker, sem APIs do Chrome: o background.ts liga isto ao chrome.* e os testes, a um navegador simulado.
import {
  ErrorCode, INSTAGRAM_ORIGIN, INSTAGRAM_URL_PATTERN, Method, RECONNECT_MAX_MS, RECONNECT_MIN_MS, igTabStatusSchema,
} from '@insta/shared';
import type { IgTabStatus, RequestMessage, ResponseMessage } from '@insta/shared';
import { CONTENT_STATUS, HELLO, parseContentStatus } from './messages';
import type { ContentStatus } from './messages';

/** O que o service worker usa de uma aba (subconjunto de chrome.tabs.Tab). */
export interface TabInfo {
  id?: number;
  windowId?: number;
  url?: string;
  active?: boolean;
  discarded?: boolean;
  lastAccessed?: number;
}

/** O que o service worker usa de uma janela (subconjunto de chrome.windows.Window). */
export interface WindowInfo {
  /** normal, minimized, maximized, fullscreen... */
  state?: string;
  /** normal, popup, app... */
  type?: string;
  focused?: boolean;
}

/** Camada fina sobre chrome.tabs, chrome.windows, chrome.scripting e chrome.runtime, para testar sem o Chrome. */
export interface BrowserApi {
  queryTabs(urlPattern: string): Promise<TabInfo[]>;
  getWindow(windowId: number): Promise<WindowInfo>;
  sendMessage(tabId: number, message: unknown): Promise<unknown>;
  /** Injeta content.js na aba (aberta antes de a extensão carregar, ou depois de um reload). */
  injectContentScript(tabId: number): Promise<void>;
  /** Agenda chrome.runtime.reload() para logo depois de a resposta sair. */
  scheduleReload(): void;
}

/** Prazo para o content script responder (e para a reinjeção). */
export const CONTENT_TIMEOUT_MS = 3_000;
/**
 * Orçamento total de um ig_status (todas as abas, perguntas e reinjeções), bem abaixo do REQUEST_TIMEOUT_MS do daemon (30 s):
 * a extensão sempre responde antes de o daemon desistir.
 */
export const IG_STATUS_BUDGET_MS = 20_000;
/** Quantas abas do Instagram tentar, no máximo, antes de desistir. */
export const MAX_TABS_TRIED = 5;
/** Tamanho máximo da URL no protocolo. */
const MAX_URL_LENGTH = 2_048;

export function backoffDelay(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt));
}

/** URL de uma aba do Instagram Web (www.instagram.com, https). */
export function isInstagramTabUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith(INSTAGRAM_ORIGIN + '/');
}

/** Só aceita o hello vindo do content script da própria extensão numa aba do Instagram. */
export function isTrustedHello(message: unknown, sender: { id?: string; tab?: { url?: string } }, extensionId: string): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === HELLO &&
    sender.id === extensionId &&
    isInstagramTabUrl(sender.tab?.url)
  );
}

interface Candidate {
  tab: TabInfo & { id: number; url: string };
  win: WindowInfo;
}

/** A aba é a ativa de uma janela não minimizada. */
function frontmost(c: Candidate): boolean {
  return c.tab.active === true && c.win.state !== 'minimized';
}

/**
 * Ordem de escolha entre várias abas do Instagram (determinística):
 * 1. não descartada; 2. numa janela normal (não popup/app); 3. ativa numa janela não minimizada;
 * 4. na janela com foco; 5. usada mais recentemente (lastAccessed); 6. menor id.
 */
export function compareCandidates(a: Candidate, b: Candidate): number {
  const rank = (c: Candidate) => [
    c.tab.discarded ? 1 : 0,
    c.win.type === undefined || c.win.type === 'normal' ? 0 : 1,
    frontmost(c) ? 0 : 1,
    c.win.focused ? 0 : 1,
    -(c.tab.lastAccessed ?? 0),
    c.tab.id,
  ];
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i++) {
    const d = ra[i]! - rb[i]!;
    if (d !== 0) return d;
  }
  return 0;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function askOnce(api: BrowserApi, tabId: number, timeoutMs: number): Promise<ContentStatus | null> {
  try {
    return parseContentStatus(await withTimeout(api.sendMessage(tabId, { type: CONTENT_STATUS }), timeoutMs));
  } catch {
    return null;
  }
}

/** Prazo que encolhe: cada passo usa o menor entre o seu prazo e o que resta do orçamento. */
interface Budget {
  /** Prazo do próximo passo, ou 0 se o orçamento acabou. */
  step(): number;
}

function budget(totalMs: number, stepMs: number, now: () => number): Budget {
  const deadline = now() + totalMs;
  return { step: () => Math.max(0, Math.min(stepMs, deadline - now())) };
}

/** Pergunta ao content script; sem resposta, reinjeta e pergunta de novo. null se a aba não responder (ou o orçamento acabar). */
async function askStatus(api: BrowserApi, tab: Candidate['tab'], b: Budget): Promise<ContentStatus | null> {
  let ms = b.step();
  if (ms <= 0) return null;
  const first = await askOnce(api, tab.id, ms);
  if (first || tab.discarded) return first;
  ms = b.step();
  if (ms <= 0) return null;
  try {
    await withTimeout(api.injectContentScript(tab.id), ms);
  } catch {
    return null;
  }
  ms = b.step();
  if (ms <= 0) return null;
  return askOnce(api, tab.id, ms);
}

/** URL da aba para o protocolo: a URL inteira, ou só origem e caminho se passar do limite. */
function protocolUrl(url: string): string {
  if (url.length <= MAX_URL_LENGTH) return url;
  try {
    const u = new URL(url);
    return (u.origin + u.pathname).slice(0, MAX_URL_LENGTH);
  } catch {
    return INSTAGRAM_ORIGIN + '/';
  }
}

export type IgStatusOutcome = { ok: true; result: IgTabStatus } | { ok: false; error: { code: string; message: string } };

/**
 * ig_status: acha a aba do Instagram (ordem em compareCandidates), pergunta ao content script se há sessão e se a página
 * está visível, e responde { tabOpen, loggedIn, url, visible }. Nunca lê nem devolve conteúdo da página.
 */
export interface IgStatusOptions {
  /** Prazo de cada pergunta ou reinjeção. */
  timeoutMs?: number;
  /** Orçamento total (todas as abas). */
  budgetMs?: number;
  now?: () => number;
}

export async function igStatus(api: BrowserApi, opts: IgStatusOptions = {}): Promise<IgStatusOutcome> {
  const b = budget(opts.budgetMs ?? IG_STATUS_BUDGET_MS, opts.timeoutMs ?? CONTENT_TIMEOUT_MS, opts.now ?? Date.now);
  let tabs: TabInfo[];
  try {
    tabs = await api.queryTabs(INSTAGRAM_URL_PATTERN);
  } catch {
    return { ok: false, error: { code: ErrorCode.INTERNAL, message: 'Falha ao procurar a aba do Instagram.' } };
  }
  const ig = tabs.filter((t): t is Candidate['tab'] => t.id !== undefined && isInstagramTabUrl(t.url));
  if (ig.length === 0) {
    return { ok: false, error: { code: ErrorCode.NO_IG_TAB, message: 'Nenhuma aba de https://www.instagram.com aberta no perfil da extensão.' } };
  }
  const candidates: Candidate[] = await Promise.all(
    ig.map(async (tab) => {
      let win: WindowInfo = {};
      if (tab.windowId !== undefined) {
        try {
          win = await api.getWindow(tab.windowId);
        } catch {
          // Janela fechando: fica sem informação de janela.
        }
      }
      return { tab, win };
    }),
  );
  candidates.sort(compareCandidates);
  for (const c of candidates.slice(0, MAX_TABS_TRIED)) {
    if (b.step() <= 0) break;
    const status = await askStatus(api, c.tab, b);
    if (!status) continue;
    const parsed = igTabStatusSchema.safeParse({
      tabOpen: true,
      loggedIn: status.loggedIn,
      url: protocolUrl(c.tab.url),
      visible: frontmost(c) && status.visibility === 'visible',
    });
    if (!parsed.success) return { ok: false, error: { code: ErrorCode.INVALID_RESPONSE, message: 'Estado da aba fora do formato.' } };
    return { ok: true, result: parsed.data };
  }
  return {
    ok: false,
    error: {
      code: ErrorCode.CONTENT_SCRIPT_UNAVAILABLE,
      message: 'A aba do Instagram não respondeu a tempo (nem depois de reinjetar o content script); recarregue a página.',
    },
  };
}

/** Responde um request do daemon. Método fora daqui: UNKNOWN_METHOD. */
export async function handleRequest(req: RequestMessage, api: BrowserApi): Promise<ResponseMessage> {
  if (req.method === Method.reload_extension) {
    // Usado pelo deploy:win: a extensão relê os arquivos do disco sem ninguém abrir chrome://extensions.
    api.scheduleReload();
    return { type: 'response', id: req.id, ok: true, result: { reloading: true } };
  }
  if (req.method === Method.ig_status) {
    const out = await igStatus(api);
    return out.ok
      ? { type: 'response', id: req.id, ok: true, result: out.result }
      : { type: 'response', id: req.id, ok: false, error: out.error };
  }
  return { type: 'response', id: req.id, ok: false, error: { code: ErrorCode.UNKNOWN_METHOD, message: 'Método desconhecido.' } };
}

/**
 * Depois de instalar ou recarregar a extensão, as abas do Instagram já abertas ficam sem content script.
 * Pergunta a cada aba e injeta só onde ninguém responde, sem recarregar a página. Devolve quantas receberam o script.
 */
export async function ensureContentScripts(api: BrowserApi, timeoutMs = CONTENT_TIMEOUT_MS): Promise<number> {
  let tabs: TabInfo[];
  try {
    tabs = await api.queryTabs(INSTAGRAM_URL_PATTERN);
  } catch {
    return 0;
  }
  let injected = 0;
  for (const tab of tabs) {
    if (tab.id === undefined || tab.discarded || !isInstagramTabUrl(tab.url)) continue;
    if (await askOnce(api, tab.id, timeoutMs)) continue;
    try {
      await api.injectContentScript(tab.id);
      injected++;
    } catch {
      // Aba ainda carregando ou fechada no meio: o manifest injeta quando ela terminar de carregar.
    }
  }
  return injected;
}

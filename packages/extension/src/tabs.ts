// Escolha da aba do Instagram (usada por ig_status e pela captura de rede), sem APIs do Chrome.
import { ErrorCode, INSTAGRAM_ORIGIN, INSTAGRAM_URL_PATTERN } from '@insta/shared';
import { CONTENT_STATUS, parseContentStatus } from './messages';
import type { ContentStatus } from './messages';

/** O que o service worker usa de uma aba (subconjunto de chrome.tabs.Tab). */
export interface TabInfo {
  id?: number;
  windowId?: number;
  url?: string;
  active?: boolean;
  discarded?: boolean;
  lastAccessed?: number;
  /** loading ou complete. */
  status?: string;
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
  /** A aba, ou undefined se ela não existe mais. */
  getTab(tabId: number): Promise<TabInfo | undefined>;
  sendMessage(tabId: number, message: unknown): Promise<unknown>;
  /** Injeta content.js na aba (aberta antes de a extensão carregar, ou depois de um reload). */
  injectContentScript(tabId: number): Promise<void>;
  /** Agenda chrome.runtime.reload() para logo depois de a resposta sair. */
  scheduleReload(): void;
  /** Log do service worker (console): só eventos e números, nunca URL ou conteúdo. */
  log?(message: string): void;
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

/** URL de uma aba do Instagram Web (www.instagram.com, https). */
export function isInstagramTabUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith(INSTAGRAM_ORIGIN + '/');
}

export interface Candidate {
  tab: TabInfo & { id: number; url: string };
  win: WindowInfo;
}

/** A aba é a ativa de uma janela não minimizada. */
export function frontmost(c: Candidate): boolean {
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

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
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

export async function askOnce(api: BrowserApi, tabId: number, timeoutMs: number): Promise<ContentStatus | null> {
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


/** Ordem de escolha entre as abas do Instagram abertas (compareCandidates). */
export type RankedTabs = { ok: true; candidates: Candidate[] } | { ok: false; error: { code: string; message: string } };

export async function rankIgTabs(api: BrowserApi): Promise<RankedTabs> {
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
  return { ok: true, candidates };
}

export interface SelectTabOptions {
  /** Prazo de cada pergunta ou reinjeção. */
  timeoutMs?: number;
  /** Orçamento total (todas as abas). */
  budgetMs?: number;
  now?: () => number;
}

export type SelectedTab = { ok: true; tab: Candidate; status: ContentStatus } | { ok: false; error: { code: string; message: string } };

/**
 * Escolhe a aba do Instagram (ordem em compareCandidates) cujo content script responde (reinjetando se preciso), até
 * MAX_TABS_TRIED abas e dentro do orçamento. Usada por ig_status e pelos métodos de captura de rede.
 */
export async function selectIgTab(api: BrowserApi, opts: SelectTabOptions = {}): Promise<SelectedTab> {
  const b = budget(opts.budgetMs ?? IG_STATUS_BUDGET_MS, opts.timeoutMs ?? CONTENT_TIMEOUT_MS, opts.now ?? Date.now);
  const ranked = await rankIgTabs(api);
  if (!ranked.ok) return ranked;
  for (const c of ranked.candidates.slice(0, MAX_TABS_TRIED)) {
    if (b.step() <= 0) break;
    const status = await askStatus(api, c.tab, b);
    if (status) return { ok: true, tab: c, status };
  }
  return {
    ok: false,
    error: {
      code: ErrorCode.CONTENT_SCRIPT_UNAVAILABLE,
      message: 'A aba do Instagram não respondeu a tempo (nem depois de reinjetar o content script); recarregue a página.',
    },
  };
}

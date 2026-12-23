// Lógica do service worker, sem APIs do Chrome: o background.ts liga isto ao chrome.* e os testes, a um navegador simulado.
import {
  ErrorCode, INSTAGRAM_ORIGIN, INSTAGRAM_URL_PATTERN, Method, RECONNECT_MAX_MS, RECONNECT_MIN_MS, detectBlockInUrl, igTabStatusSchema,
} from '@insta/shared';
import type { BlockCode, BlockSource, IgTabStatus, LocalGuardResetResult, RequestMessage, ResponseMessage } from '@insta/shared';
import { boxSubmitTab, boxTypeTab, followSetTab, likeSetTab, threadOpenTab } from './act';
import { directCall, directStatus } from './direct';
import type { LocalGuard } from './local-guard';
import { HELLO } from './messages';
import { navigateTab } from './navigate';
import { netResponses, netWait } from './net';
import { connectionsTab, likesTab, repliesTab, scrollTab } from './scroll';
import { searchOpenTab } from './search-open';
import { searchTypeTab } from './search-type';
import { CONTENT_TIMEOUT_MS, askOnce, frontmost, isInstagramTabUrl, selectIgTab } from './tabs';
import type { BrowserApi, SelectTabOptions, TabInfo } from './tabs';

export {
  CONTENT_TIMEOUT_MS, IG_STATUS_BUDGET_MS, MAX_TABS_TRIED, compareCandidates, isInstagramTabUrl, rankIgTabs, selectIgTab,
} from './tabs';
export type { BrowserApi, Candidate, SelectTabOptions, SelectedTab, TabInfo, WindowInfo } from './tabs';

/** Tamanho máximo da URL no protocolo. */
const MAX_URL_LENGTH = 2_048;

export function backoffDelay(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt));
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
 * ig_status: acha a aba do Instagram (selectIgTab), pergunta ao content script se há sessão e se a página
 * está visível, e responde { tabOpen, loggedIn, url, visible }. Nunca lê nem devolve conteúdo da página.
 */
export interface IgStatusOptions extends SelectTabOptions {
  /** Sinal de bloqueio visto na aba (aviso na tela ou URL em /challenge/). */
  onSignal?: (code: BlockCode, source: BlockSource) => void;
}

export async function igStatus(api: BrowserApi, opts: IgStatusOptions = {}): Promise<IgStatusOutcome> {
  const sel = await selectIgTab(api, opts);
  if (!sel.ok) return sel;
  // Sinal de bloqueio: o que o content script viu na página, ou a URL da aba conferida aqui.
  const block = sel.status.block ?? (detectBlockInUrl(sel.tab.tab.url) ? { code: 'CHALLENGE_URL' as const, source: 'url' as const } : undefined);
  if (block) opts.onSignal?.(block.code, block.source);
  const parsed = igTabStatusSchema.safeParse({
    tabOpen: true,
    loggedIn: sel.status.loggedIn,
    url: protocolUrl(sel.tab.tab.url),
    visible: frontmost(sel.tab) && sel.status.visibility === 'visible',
    ...(block ? { block } : {}),
    // Conta ativa (sessão 1.6): só repassada (nunca para log). Ausente = content script anterior à 1.6.
    ...(sel.status.account !== undefined ? { account: sel.status.account } : {}),
    ...(sel.status.accountReason !== undefined ? { accountReason: sel.status.accountReason } : {}),
    // Aviso de página (sessão 2.1): só o tipo.
    ...(sel.status.pageNotice !== undefined ? { pageNotice: sel.status.pageNotice } : {}),
  });
  if (!parsed.success) return { ok: false, error: { code: ErrorCode.INVALID_RESPONSE, message: 'Estado da aba fora do formato.' } };
  return { ok: true, result: parsed.data };
}

function respond(
  id: string,
  out: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; retryAt?: number } },
): ResponseMessage {
  return out.ok ? { type: 'response', id, ok: true, result: out.result } : { type: 'response', id, ok: false, error: out.error };
}

/** O que o service worker liga às respostas além do navegador: guarda local e sinais de bloqueio (sessão 1.4). */
export interface SwContext {
  guard?: LocalGuard;
  onSignal?: (code: BlockCode, source: BlockSource) => void;
}

/** Escrever e agir na tela (sessão 6.1). */
const ACT_METHODS: Readonly<Partial<Record<string, (api: BrowserApi, params: unknown, opts: SwContext) => Promise<IgStatusOutcome | { ok: true; result: unknown }>>>> = {
  [Method.thread_open]: threadOpenTab,
  [Method.box_type]: boxTypeTab,
  [Method.box_submit]: boxSubmitTab,
  [Method.follow_set]: followSetTab,
  [Method.like_set]: likeSetTab,
};

/** Responde um request do daemon. Método fora daqui: UNKNOWN_METHOD. */
export async function handleRequest(req: RequestMessage, api: BrowserApi, ctx: SwContext = {}): Promise<ResponseMessage> {
  const sig = ctx.onSignal ? { onSignal: ctx.onSignal } : {};
  if (req.method === Method.reload_extension) {
    // Usado pelo deploy:win: a extensão relê os arquivos do disco sem ninguém abrir chrome://extensions.
    api.scheduleReload();
    return { type: 'response', id: req.id, ok: true, result: { reloading: true } };
  }
  if (req.method === Method.ig_status) return respond(req.id, await igStatus(api, sig));
  if (req.method === Method.net_responses) return respond(req.id, await netResponses(api, req.params));
  if (req.method === Method.net_wait) return respond(req.id, await netWait(api, req.params));
  if (req.method === Method.navigate) {
    return respond(req.id, await navigateTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.scroll) {
    return respond(req.id, await scrollTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.replies_open) {
    return respond(req.id, await repliesTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.likes_open) {
    return respond(req.id, await likesTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.connections_open) {
    return respond(req.id, await connectionsTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  const gesture = Object.hasOwn(ACT_METHODS, req.method) ? ACT_METHODS[req.method] : undefined;
  if (gesture !== undefined) return respond(req.id, await gesture(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  if (req.method === Method.search_type) {
    return respond(req.id, await searchTypeTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.search_open) {
    return respond(req.id, await searchOpenTab(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.direct_status) return respond(req.id, await directStatus(api));
  if (req.method === Method.direct_call) {
    return respond(req.id, await directCall(api, req.params, { ...sig, ...(ctx.guard ? { guard: ctx.guard } : {}) }));
  }
  if (req.method === Method.local_guard_reset) {
    // Só o breaker_reset do daemon (pedido pelo usuário na CLI) manda isto.
    const { wasBlocked } = ctx.guard ? await ctx.guard.reset() : { wasBlocked: false };
    api.log?.('guarda local resetada');
    const result: LocalGuardResetResult = { cleared: true, wasBlocked };
    return respond(req.id, { ok: true, result });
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

// Navegação humana no service worker, sem APIs do Chrome: escolhe a aba como o ig_status, pede ao content script o clique
// num link visível (ou location), espera a aba chegar ao destino (e, com página nova, o content script novo responder),
// pausa como pessoa e mede o tempo. Nunca loga a URL.
import {
  ErrorCode, NAVIGATE_DEFAULT_TIMEOUT_MS, PAGE_ID_PATTERN, detectBlockInUrl, navigableUrl, navigateParamsSchema, sameDestination,
} from '@insta/shared';
import type { BlockCode, BlockSource } from '@insta/shared';
import type { LocalGuard } from './local-guard';
import type { NavigateResult } from '@insta/shared';
import { NAV_GO, NET_LIST } from './messages';
import { PAUSE_AFTER_ARRIVAL, randomDelay, sleep as realSleep } from './pause';
import { IG_STATUS_BUDGET_MS, isInstagramTabUrl, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

export type NavigateOutcome =
  | { ok: true; result: NavigateResult }
  | { ok: false; error: { code: string; message: string; retryAt?: number } };

const fail = (code: string, message: string, retryAt?: number): NavigateOutcome => ({
  ok: false,
  error: { code, message, ...(retryAt !== undefined ? { retryAt } : {}) },
});

/** Intervalo entre as consultas à aba enquanto ela não chega ao destino. */
export const NAVIGATE_POLL_MS = 100;
/**
 * Clique sem efeito visível neste tempo: se a página também não mostrou atividade (nenhuma resposta nova capturada, nenhum
 * carregamento), a SPA ignorou o clique e a navegação vai por location. Com atividade, continua esperando a URL.
 */
export const CLICK_FALLBACK_MS = 8_000;
/** Folga para a resposta do content script voltar: ele recebe o prazo restante menos isto e não age depois dele. */
export const NAV_REPLY_MARGIN_MS = 1_000;
/** Prazo de cada pergunta rápida ao content script (estado da página). */
const ASK_MS = 1_500;

/** Abas com uma navegação em andamento neste service worker (a segunda responde BUSY). */
const busyTabs = new Set<number>();

export interface NavigateOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rng?: () => number;
  pollMs?: number;
  clickFallbackMs?: number;
  /** Guarda local (tetos absolutos e bloqueio próprio): confere e conta um page_view antes de agir. */
  guard?: LocalGuard;
  /** Sinal de bloqueio visto durante a navegação (a aba caiu em /challenge/). */
  onSignal?: (code: BlockCode, source: BlockSource) => void;
}

interface PageState {
  pageId: string;
  /** Última resposta capturada na página (cresce quando a SPA busca dados). */
  lastSeq: number;
}

/** pageId e lastSeq da página na aba (o content script responde um lote vazio a partir do fim do buffer), ou null. */
export async function pageStateOf(api: BrowserApi, tabId: number, ms: number): Promise<PageState | null> {
  try {
    const r = (await withTimeout(api.sendMessage(tabId, { type: NET_LIST, afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }), Math.max(1, ms))) as {
      pageId?: unknown;
      nextSeq?: unknown;
    } | null;
    if (!r || typeof r.pageId !== 'string' || !PAGE_ID_PATTERN.test(r.pageId)) return null;
    return { pageId: r.pageId, lastSeq: typeof r.nextSeq === 'number' ? r.nextSeq : 0 };
  } catch {
    return null;
  }
}

/** navigate { url, timeoutMs? } -> { method, ms, totalMs, pageId }. */
export async function navigateTab(api: BrowserApi, params: unknown, opts: NavigateOptions = {}): Promise<NavigateOutcome> {
  const p = navigateParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (só URLs de https://www.instagram.com fora dos caminhos bloqueados).');
  const now = opts.now ?? Date.now;
  const timeoutMs = p.data.timeoutMs ?? NAVIGATE_DEFAULT_TIMEOUT_MS;
  const start = now();
  const sel = await selectIgTab(api, { budgetMs: Math.min(IG_STATUS_BUDGET_MS, timeoutMs), now });
  if (!sel.ok) return sel;
  const tabId = sel.tab.tab.id;
  // A aba já está num desafio de segurança: é sinal de bloqueio. Não age (nem conta), avisa e para.
  if (detectBlockInUrl(sel.tab.tab.url)) {
    opts.onSignal?.('CHALLENGE_URL', 'url');
    return fail(ErrorCode.BLOCKED, 'A aba está num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
  }
  if (busyTabs.has(tabId)) return fail(ErrorCode.BUSY, 'Já há uma navegação em andamento nesta aba.');
  busyTabs.add(tabId);
  try {
    // Rede de segurança: mesmo que o daemon erre, a extensão não passa do teto absoluto nem age com o bloqueio local ligado.
    if (opts.guard) {
      let d;
      try {
        d = await opts.guard.acquire('page_view');
      } catch {
        return fail(ErrorCode.INTERNAL, 'A guarda local da extensão não respondeu; nada foi feito.');
      }
      if (!d.ok) return fail(d.code === 'BLOCKED' ? ErrorCode.BLOCKED : ErrorCode.LOCAL_CAP, d.message, d.retryAt);
    }
    return await navigateIn(api, tabId, sel.tab.tab.url, navigableUrl(p.data.url)!,
      // Com uma lista de seguidores ou de seguindo aberta, nunca clica num link (as linhas dela são links) nem fica onde está.
      p.data.load === true || sel.status.listOpen === true, start, start + timeoutMs, opts);
  } finally {
    busyTabs.delete(tabId);
  }
}

async function navigateIn(
  api: BrowserApi,
  tabId: number,
  startUrl: string,
  url: string,
  load: boolean,
  start: number,
  deadline: number,
  opts: NavigateOptions,
): Promise<NavigateOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const poll = opts.pollMs ?? NAVIGATE_POLL_MS;
  const left = () => deadline - now();
  const timeout = () => fail(ErrorCode.TIMEOUT, 'A aba não chegou ao destino no prazo.');

  const before = await pageStateOf(api, tabId, Math.min(ASK_MS, left()));
  if (!before) {
    return left() <= 0
      ? timeout()
      : fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram não respondeu; recarregue a página.');
  }
  if (!load && sameDestination(startUrl, url)) {
    return { ok: true, result: { method: 'already', ms: 0, totalMs: Math.max(0, now() - start), pageId: before.pageId } };
  }

  // Pede a ação ao content script com o prazo que resta (menos a folga da resposta): ele encolhe as pausas para caber e,
  // se o prazo acabar antes da ação, não age e responde TIMEOUT. Ele responde antes de clicar ou trocar a location.
  const act = async (mode?: 'location'): Promise<'click' | 'location' | NavigateOutcome> => {
    const budgetMs = Math.floor(left() - NAV_REPLY_MARGIN_MS);
    if (budgetMs < 1) return timeout();
    try {
      const msg = { type: NAV_GO, url, budgetMs, ...(mode ? { mode } : {}) };
      const ans = (await withTimeout(api.sendMessage(tabId, msg), Math.max(1, left()))) as { method?: unknown; error?: unknown } | null;
      if (ans && ans.error === 'TIMEOUT') return timeout();
      if (ans && ans.error === 'BUSY') return fail(ErrorCode.BUSY, 'Já há uma navegação em andamento nesta aba.');
      if (!ans || (ans.method !== 'click' && ans.method !== 'location')) {
        return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
      }
      return ans.method;
    } catch (err) {
      if (err instanceof Error && err.message === 'timeout') return timeout();
      return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');
    }
  };
  const first = await act(load ? 'location' : undefined);
  if (typeof first !== 'string') return first;
  let method = first;
  let actionAt = now();
  // Estado logo depois do clique: atividade da SPA depois daqui (respostas novas, página nova) impede o fallback.
  const afterClick = method === 'click' ? await pageStateOf(api, tabId, Math.min(ASK_MS, left())) : null;
  const fallbackMs = opts.clickFallbackMs ?? CLICK_FALLBACK_MS;
  let fallbackChecked = false;

  // Espera chegar: URL da aba no destino; com location, a aba completa e o content script novo responde (outro pageId).
  let pageId: string | null = null;
  let arrivedAt = 0;
  while (left() > 0) {
    let tab;
    try {
      tab = await api.getTab(tabId);
    } catch {
      tab = undefined;
    }
    if (!tab) return fail(ErrorCode.NO_IG_TAB, 'A aba do Instagram foi fechada durante a navegação.');
    if (tab.url !== undefined && detectBlockInUrl(tab.url)) {
      // Caiu num desafio de segurança: é sinal de bloqueio. Para aqui, nunca insiste.
      opts.onSignal?.('CHALLENGE_URL', 'url');
      return fail(ErrorCode.BLOCKED, 'A aba caiu num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
    }
    if (tab.url !== undefined && sameDestination(tab.url, url) && tab.status !== 'loading') {
      const state = await pageStateOf(api, tabId, Math.min(ASK_MS, left()));
      if (state && (method === 'click' || state.pageId !== before.pageId)) {
        pageId = state.pageId;
        arrivedAt = now();
        break;
      }
    } else if (tab.url !== undefined && !isInstagramTabUrl(tab.url) && tab.status !== 'loading') {
      return fail(ErrorCode.NO_IG_TAB, 'A aba saiu do Instagram durante a navegação.');
    } else if (method === 'click' && !fallbackChecked && tab.url === startUrl && tab.status !== 'loading' && now() - actionAt >= fallbackMs) {
      fallbackChecked = true;
      const state = await pageStateOf(api, tabId, Math.min(ASK_MS, left()));
      const active = state !== null && afterClick !== null && (state.pageId !== afterClick.pageId || state.lastSeq > afterClick.lastSeq);
      if (!active) {
        // O clique não levou a nada (a SPA pode ignorar cliques sintéticos) e a página está parada: vai por location.
        const again = await act('location');
        if (typeof again !== 'string') return again;
        method = again;
        actionAt = now();
      }
    }
    await sleep(Math.min(poll, Math.max(0, left())));
  }
  if (!pageId) return timeout();

  // Pausa depois de chegar (a página termina de desenhar), sem passar do prazo.
  await sleep(Math.max(0, Math.min(randomDelay(PAUSE_AFTER_ARRIVAL, opts.rng), left())));
  const ms = Math.max(0, arrivedAt - actionAt);
  api.log?.('navigate: ' + method + ' em ' + ms + ' ms');
  return { ok: true, result: { method, ms, totalMs: Math.max(0, now() - start), pageId } };
}

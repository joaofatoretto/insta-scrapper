// Rolagem humana no service worker (sessão 2.2), sem APIs do Chrome: escolhe a aba como o navigate, recusa num desafio de
// segurança, uma rolagem por vez por aba, conta um list_scroll na guarda local e pede ao content script os passos de roda
// com o prazo restante. Nunca loga a URL: só passos e pixels.
import {
  ErrorCode, PAGE_ID_PATTERN, SCROLL_DEFAULT_TIMEOUT_MS, SCROLL_MAX_STEPS, detectBlockInUrl, pageRouteOf, scrollParamsSchema,
} from '@insta/shared';
import type { BlockCode, BlockSource, ScrollResult, ScrollTarget } from '@insta/shared';
import type { LocalGuard } from './local-guard';
import { SCROLL_GO } from './messages';
import { IG_STATUS_BUDGET_MS, frontmost, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

export type ScrollOutcome =
  | { ok: true; result: ScrollResult }
  | { ok: false; error: { code: string; message: string; retryAt?: number } };

const fail = (code: string, message: string, retryAt?: number): ScrollOutcome => ({
  ok: false,
  error: { code, message, ...(retryAt !== undefined ? { retryAt } : {}) },
});

/** Folga para a resposta do content script voltar: ele recebe o prazo restante menos isto e não rola depois dele. */
export const SCROLL_REPLY_MARGIN_MS = 1_000;

/** Abas com uma rolagem em andamento neste service worker (a segunda responde BUSY). */
const busyTabs = new Set<number>();

export interface ScrollTabOptions {
  now?: () => number;
  /** Guarda local (tetos absolutos e bloqueio próprio): confere e conta um list_scroll antes de rolar. */
  guard?: LocalGuard;
  /** Sinal de bloqueio visto (a aba está ou caiu em /challenge/). */
  onSignal?: (code: BlockCode, source: BlockSource) => void;
}

interface PageAnswer {
  pageId: string;
  moved: number;
  atBottom: boolean;
  visible: boolean;
  steps: number;
}

/** Resposta do content script a SCROLL_GO, validada (só estes campos), ou null. */
export function parseScrollAnswer(raw: unknown): PageAnswer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { pageId, moved, atBottom, visible, steps } = raw as Record<string, unknown>;
  if (typeof pageId !== 'string' || !PAGE_ID_PATTERN.test(pageId)) return null;
  if (typeof moved !== 'number' || !Number.isInteger(moved)) return null;
  if (typeof atBottom !== 'boolean' || typeof visible !== 'boolean') return null;
  if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 0 || steps > SCROLL_MAX_STEPS) return null;
  return { pageId, moved, atBottom, visible, steps };
}

/**
 * A aba está na lista que o alvo rola: profile_grid = a grade do perfil (/<handle>/, sem aba depois do handle);
 * profile_reels = a aba Reels (/<handle>/reels/); search_results = a página de resultados por palavra ou hashtag
 * (/explore/search/keyword/, com qualquer query); profile_tagged = a aba de marcados (/<handle>/tagged/). Outra página (um post aberto, outra aba do perfil, outra rota) = false.
 */
export function onScrollTarget(url: string | undefined, target: ScrollTarget): boolean {
  if (url === undefined) return false;
  const route = pageRouteOf(url);
  if (route !== (target === 'search_results' ? 'search' : 'profile')) return false;
  let segs: string[];
  try {
    segs = new URL(url).pathname.split('/').filter((s) => s !== '').map((s) => s.toLowerCase());
  } catch {
    return false;
  }
  if (target === 'search_results') return segs.length === 3 && segs[1] === 'search' && segs[2] === 'keyword';
  if (target === 'profile_grid') return segs.length === 1;
  return segs.length === 2 && segs[1] === (target === 'profile_tagged' ? 'tagged' : 'reels');
}

/** scroll { target, steps?, timeoutMs? } -> { pageId, moved, atBottom, visible, steps, ms }. */
export async function scrollTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ScrollOutcome> {
  const p = scrollParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (target profile_grid, profile_reels, search_results ou profile_tagged, steps 1 a 3).');
  const now = opts.now ?? Date.now;
  const timeoutMs = p.data.timeoutMs ?? SCROLL_DEFAULT_TIMEOUT_MS;
  const start = now();
  const deadline = start + timeoutMs;
  const left = () => deadline - now();
  const sel = await selectIgTab(api, { budgetMs: Math.min(IG_STATUS_BUDGET_MS, timeoutMs), now });
  if (!sel.ok) return sel;
  const tabId = sel.tab.tab.id;
  // A aba já está num desafio de segurança: é sinal de bloqueio. Não rola (nem conta), avisa e para.
  if (detectBlockInUrl(sel.tab.tab.url)) {
    opts.onSignal?.('CHALLENGE_URL', 'url');
    return fail(ErrorCode.BLOCKED, 'A aba está num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
  }
  if (!sel.status.loggedIn) return fail(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram está deslogada; nada foi rolado.');
  // Página errada (um post aberto, outra aba do perfil, outra rota): não rola nem conta na guarda; quem pediu abre a lista de novo.
  if (!onScrollTarget(sel.tab.tab.url, p.data.target)) {
    return fail(ErrorCode.WRONG_PAGE, 'A aba do Instagram não está na lista pedida (' + p.data.target + '); nada foi rolado.');
  }
  if (busyTabs.has(tabId)) return fail(ErrorCode.BUSY, 'Já há uma rolagem em andamento nesta aba.');
  busyTabs.add(tabId);
  try {
    // Rede de segurança: mesmo que o daemon erre, a extensão não passa do teto absoluto nem rola com o bloqueio local ligado.
    if (opts.guard) {
      let d;
      try {
        d = await opts.guard.acquire('list_scroll');
      } catch {
        return fail(ErrorCode.INTERNAL, 'A guarda local da extensão não respondeu; nada foi feito.');
      }
      if (!d.ok) return fail(d.code === 'BLOCKED' ? ErrorCode.BLOCKED : ErrorCode.LOCAL_CAP, d.message, d.retryAt);
    }
    const timeout = () => fail(ErrorCode.TIMEOUT, 'A rolagem não coube no prazo.');
    // O content script recebe o prazo que resta menos a folga da resposta: encolhe as pausas e, sem espaço para um passo,
    // responde TIMEOUT sem rolar.
    const budgetMs = Math.floor(left() - SCROLL_REPLY_MARGIN_MS);
    if (budgetMs < 1) return timeout();
    let raw: unknown;
    try {
      raw = await withTimeout(api.sendMessage(tabId, { type: SCROLL_GO, steps: p.data.steps ?? 1, budgetMs }), Math.max(1, left()));
    } catch (err) {
      if (err instanceof Error && err.message === 'timeout') return timeout();
      return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');
    }
    const refusal = typeof raw === 'object' && raw !== null ? (raw as { error?: unknown }).error : undefined;
    if (refusal === 'TIMEOUT') return timeout();
    if (refusal === 'BUSY') return fail(ErrorCode.BUSY, 'Já há uma rolagem em andamento nesta aba.');
    const ans = parseScrollAnswer(raw);
    if (!ans) return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
    // Depois de rolar: a aba caiu num desafio de segurança? Sinal de bloqueio; para aqui.
    let tab;
    try {
      tab = await api.getTab(tabId);
    } catch {
      tab = undefined;
    }
    if (tab?.url !== undefined && detectBlockInUrl(tab.url)) {
      opts.onSignal?.('CHALLENGE_URL', 'url');
      return fail(ErrorCode.BLOCKED, 'A aba caiu num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
    }
    const visible = frontmost(sel.tab) && ans.visible;
    api.log?.('scroll: ' + ans.steps + ' passos, ' + ans.moved + ' px' + (ans.atBottom ? ', fim do documento' : ''));
    return {
      ok: true,
      result: { pageId: ans.pageId, moved: ans.moved, atBottom: ans.atBottom, visible, steps: ans.steps, ms: Math.max(0, now() - start) },
    };
  } finally {
    busyTabs.delete(tabId);
  }
}

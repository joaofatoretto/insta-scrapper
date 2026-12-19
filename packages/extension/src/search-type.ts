// Digitação na caixa de busca no service worker (sessão 2.4), sem APIs do Chrome: escolhe a aba como o scroll, recusa num
// desafio de segurança, uma digitação por vez por aba, conta um page_view na guarda local e pede ao content script o clique
// na caixa e as teclas com o prazo restante. Nunca loga o texto digitado nem a URL: só contagens.
import {
  ErrorCode, PAGE_ID_PATTERN, SEARCH_QUERY_MAX_CHARS, SEARCH_TYPE_DEFAULT_TIMEOUT_MS, detectBlockInUrl, searchTypeParamsSchema,
} from '@insta/shared';
import type { BlockCode, BlockSource, SearchTypeDiag, SearchTypeResult } from '@insta/shared';
import type { LocalGuard } from './local-guard';
import { SEARCH_TYPE_GO } from './messages';
import { IG_STATUS_BUDGET_MS, frontmost, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

export type SearchTypeOutcome =
  | { ok: true; result: SearchTypeResult }
  | { ok: false; error: { code: string; message: string; retryAt?: number } };

const fail = (code: string, message: string, retryAt?: number): SearchTypeOutcome => ({
  ok: false,
  error: { code, message, ...(retryAt !== undefined ? { retryAt } : {}) },
});

/** Folga para a resposta do content script voltar: ele recebe o prazo restante menos isto e não digita depois dele. */
export const SEARCH_TYPE_REPLY_MARGIN_MS = 1_000;

/** Abas com uma digitação em andamento neste service worker (a segunda responde BUSY). */
const busyTabs = new Set<number>();

export interface SearchTypeTabOptions {
  now?: () => number;
  /** Guarda local (tetos absolutos e bloqueio próprio): confere e conta um page_view antes de digitar. */
  guard?: LocalGuard;
  /** Sinal de bloqueio visto (a aba está ou caiu em /challenge/). */
  onSignal?: (code: BlockCode, source: BlockSource) => void;
}

interface PageAnswer {
  pageId: string;
  typed: number;
  lastKeyAt: number;
  focused: boolean;
  visible: boolean;
  cleared: boolean;
  diag?: SearchTypeDiag;
}

const DIAG_COUNTS = ['candidates', 'visibleCandidates'] as const;
const DIAG_FLAGS = ['pointHit', 'clickedCover', 'pointForeign', 'focusedByClick', 'focusCalled', 'activeMatched', 'inputSwapped'] as const;

const isCount = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/** Diagnóstico { contagens e sim/não } no formato (só estes campos), ou null. */
export function parseSearchTypeDiag(raw: unknown): SearchTypeDiag | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const out: Record<string, number | boolean> = {};
  for (const k of DIAG_COUNTS) {
    const v = r[k];
    if (!isCount(v, 1_000)) return null;
    out[k] = v;
  }
  for (const k of DIAG_FLAGS) {
    const v = r[k];
    if (typeof v !== 'boolean') return null;
    out[k] = v;
  }
  return out as unknown as SearchTypeDiag;
}

/** Resposta do content script a SEARCH_TYPE_GO, validada (só estes campos; diag, se veio, também no formato), ou null. */
export function parseSearchTypeAnswer(raw: unknown, maxTyped = SEARCH_QUERY_MAX_CHARS): PageAnswer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { pageId, typed, lastKeyAt, focused, visible, cleared, diag } = raw as Record<string, unknown>;
  if (typeof pageId !== 'string' || !PAGE_ID_PATTERN.test(pageId)) return null;
  if (!isCount(typed, maxTyped)) return null;
  if (!isCount(lastKeyAt, Number.MAX_SAFE_INTEGER)) return null;
  if (typeof focused !== 'boolean' || typeof visible !== 'boolean' || typeof cleared !== 'boolean') return null;
  let d: SearchTypeDiag | undefined;
  if (diag !== undefined) {
    const parsed = parseSearchTypeDiag(diag);
    if (!parsed) return null;
    d = parsed;
  }
  return { pageId, typed, lastKeyAt, focused, visible, cleared, ...(d ? { diag: d } : {}) };
}

/** search_type { query, timeoutMs? } -> { pageId, typed, lastKeyAt, focused, visible, cleared, ms, diag? }. */
export async function searchTypeTab(api: BrowserApi, params: unknown, opts: SearchTypeTabOptions = {}): Promise<SearchTypeOutcome> {
  const p = searchTypeParamsSchema.safeParse(params ?? {});
  if (!p.success) {
    return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (query de 1 a ' + SEARCH_QUERY_MAX_CHARS + ' caracteres, sem quebra de linha nem caractere de controle).');
  }
  const now = opts.now ?? Date.now;
  const timeoutMs = p.data.timeoutMs ?? SEARCH_TYPE_DEFAULT_TIMEOUT_MS;
  const start = now();
  const deadline = start + timeoutMs;
  const left = () => deadline - now();
  const sel = await selectIgTab(api, { budgetMs: Math.min(IG_STATUS_BUDGET_MS, timeoutMs), now });
  if (!sel.ok) return sel;
  const tabId = sel.tab.tab.id;
  // A aba já está num desafio de segurança: é sinal de bloqueio. Não digita (nem conta), avisa e para.
  if (detectBlockInUrl(sel.tab.tab.url)) {
    opts.onSignal?.('CHALLENGE_URL', 'url');
    return fail(ErrorCode.BLOCKED, 'A aba está num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
  }
  if (!sel.status.loggedIn) return fail(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram está deslogada; nada foi digitado.');
  if (busyTabs.has(tabId)) return fail(ErrorCode.BUSY, 'Já há uma digitação em andamento nesta aba.');
  busyTabs.add(tabId);
  try {
    // Rede de segurança: mesmo que o daemon erre, a extensão não passa do teto absoluto nem digita com o bloqueio local ligado.
    if (opts.guard) {
      let d;
      try {
        d = await opts.guard.acquire('page_view');
      } catch {
        return fail(ErrorCode.INTERNAL, 'A guarda local da extensão não respondeu; nada foi feito.');
      }
      if (!d.ok) return fail(d.code === 'BLOCKED' ? ErrorCode.BLOCKED : ErrorCode.LOCAL_CAP, d.message, d.retryAt);
    }
    const timeout = () => fail(ErrorCode.TIMEOUT, 'A digitação não coube no prazo.');
    // O content script recebe o prazo que resta menos a folga da resposta: encolhe as pausas e, sem espaço para o texto todo,
    // responde TIMEOUT sem clicar nem digitar.
    const budgetMs = Math.floor(left() - SEARCH_TYPE_REPLY_MARGIN_MS);
    if (budgetMs < 1) return timeout();
    let raw: unknown;
    try {
      raw = await withTimeout(api.sendMessage(tabId, { type: SEARCH_TYPE_GO, query: p.data.query, budgetMs }), Math.max(1, left()));
    } catch (err) {
      if (err instanceof Error && err.message === 'timeout') return timeout();
      return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');
    }
    const refusal = typeof raw === 'object' && raw !== null ? (raw as { error?: unknown }).error : undefined;
    if (refusal === 'TIMEOUT') return timeout();
    if (refusal === 'BUSY') return fail(ErrorCode.BUSY, 'Já há uma digitação em andamento nesta aba.');
    if (refusal === 'NO_SEARCH_BOX') {
      return fail(ErrorCode.NO_SEARCH_BOX, 'Nenhuma caixa de busca visível na página; nada foi clicado nem digitado (abra /explore/ e tente de novo).');
    }
    const ans = parseSearchTypeAnswer(raw, Array.from(p.data.query).length);
    if (!ans) return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
    // Depois de digitar: a aba caiu num desafio de segurança? Sinal de bloqueio; para aqui.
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
    api.log?.(
      'search_type: ' + ans.typed + ' teclas' + (ans.cleared ? ', texto anterior apagado' : '') + (ans.focused ? '' : ', sem foco no fim'),
    );
    return {
      ok: true,
      result: {
        pageId: ans.pageId,
        typed: ans.typed,
        lastKeyAt: ans.lastKeyAt,
        focused: ans.focused,
        visible,
        cleared: ans.cleared,
        ms: Math.max(0, now() - start),
        ...(ans.diag ? { diag: ans.diag } : {}),
      },
    };
  } finally {
    busyTabs.delete(tabId);
  }
}

// Da caixa de busca à página de resultados no service worker (sessão 2.7), sem APIs do Chrome: escolhe a aba como o
// search_type, recusa num desafio de segurança, um pedido por vez por aba e, fora do inspect, conta um page_view na guarda
// local. Pede ao content script o gesto (clique na sugestão dos resultados do texto exato ou Enter na caixa; o Enter não
// abriu a página de resultados na interface de 2026-12-19) com o prazo restante e espera a URL da aba virar a página de resultados do texto, como o navigate espera o destino (a página da
// hashtag do texto vale como caminho: a SPA redireciona). Nunca tenta de novo e nunca vai por location: a volta é do job.
// Nunca loga o texto nem a URL: só contagens, o método e a classe da página.
import {
  ErrorCode, PAGE_ID_PATTERN, SEARCH_LINK_CLASSES, SEARCH_OPEN_ARRIVE_MS, SEARCH_OPEN_DEFAULT_TIMEOUT_MS, SEARCH_OPEN_DIAG_MAX,
  SEARCH_QUERY_MAX_CHARS, SEARCH_ROW_TAGS, SEARCH_TARGET_NEAR_MAX_LEVELS, SEARCH_TARGET_ROLES, detectBlockInUrl, searchOpenParamsSchema,
} from '@insta/shared';
import type { BlockCode, BlockSource, SearchOpenAt, SearchOpenDiag, SearchOpenResult, SearchOpenRow, SearchOpenTarget } from '@insta/shared';
import type { LocalGuard } from './local-guard';
import { SEARCH_OPEN_GO } from './messages';
import { pageStateOf } from './navigate';
import { PAUSE_AFTER_ARRIVAL, randomDelay, sleep as realSleep } from './pause';
import { searchPageClass } from './selectors';
import { IG_STATUS_BUDGET_MS, isInstagramTabUrl, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

export type SearchOpenOutcome =
  | { ok: true; result: SearchOpenResult }
  | { ok: false; error: { code: string; message: string; retryAt?: number } };

const fail = (code: string, message: string, retryAt?: number): SearchOpenOutcome => ({
  ok: false,
  error: { code, message, ...(retryAt !== undefined ? { retryAt } : {}) },
});

/** Folga para a resposta do content script voltar: ele recebe o prazo restante menos isto e não age depois dele. */
export const SEARCH_OPEN_REPLY_MARGIN_MS = 1_000;
/** Intervalo entre as consultas à aba enquanto a URL não chega. */
export const SEARCH_OPEN_POLL_MS = 100;
/** Prazo de cada pergunta rápida ao content script (estado da página). */
const ASK_MS = 1_500;

/** Abas com um search_open em andamento neste service worker (o segundo responde BUSY). */
const busyTabs = new Set<number>();

export interface SearchOpenTabOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rng?: () => number;
  pollMs?: number;
  /** Quanto a URL tem para chegar depois do gesto (padrão SEARCH_OPEN_ARRIVE_MS). */
  arriveMs?: number;
  /** Guarda local (tetos absolutos e bloqueio próprio): confere e conta um page_view antes do gesto (não no inspect). */
  guard?: LocalGuard;
  /** Sinal de bloqueio visto (a aba está ou caiu em /challenge/). */
  onSignal?: (code: BlockCode, source: BlockSource) => void;
}

const isCount = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

const DIAG_COUNTS = [
  'inputs', 'visibleInputs', 'links', 'resultsExact', 'resultsOther', 'tagExact', 'tagOther', 'profile', 'post', 'location', 'other', 'seeAll',
  'seeAllLinks', 'queryTextExact', 'queryTextContains', 'nearClickables', 'nearNoHref',
] as const;
const DIAG_FLAGS = ['valueMatches', 'inputFocused', 'focusCalled', 'inputInForm', 'formHasSubmit', 'willSubmit'] as const;

function parseTarget(raw: unknown): SearchOpenTarget | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object') return undefined;
  const { kind, tag, role, containerRole, inDialog, nearInput } = raw as Record<string, unknown>;
  if (kind !== 'results' && kind !== 'tag') return undefined;
  if (tag !== 'a' && tag !== 'other') return undefined;
  if (!oneOf(role, SEARCH_TARGET_ROLES) || !oneOf(containerRole, SEARCH_TARGET_ROLES)) return undefined;
  if (typeof inDialog !== 'boolean') return undefined;
  if (nearInput !== null && !isCount(nearInput, SEARCH_TARGET_NEAR_MAX_LEVELS)) return undefined;
  return { kind, tag, role, containerRole, inDialog, nearInput };
}

function parseRow(raw: unknown): SearchOpenRow | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object') return undefined;
  const { kind, clickable, tag, role, hrefClass, hasTabindex, inDialog, nearInput, siblingRows } = raw as Record<string, unknown>;
  if (kind !== 'exact' && kind !== 'contains') return undefined;
  if (!oneOf(tag, SEARCH_ROW_TAGS) || !oneOf(role, SEARCH_TARGET_ROLES)) return undefined;
  if (hrefClass !== 'none' && !oneOf(hrefClass, SEARCH_LINK_CLASSES)) return undefined;
  if (typeof clickable !== 'boolean' || typeof hasTabindex !== 'boolean' || typeof inDialog !== 'boolean') return undefined;
  if (nearInput !== null && !isCount(nearInput, SEARCH_TARGET_NEAR_MAX_LEVELS)) return undefined;
  if (!isCount(siblingRows, SEARCH_OPEN_DIAG_MAX)) return undefined;
  return { kind, clickable, tag, role, hrefClass, hasTabindex, inDialog, nearInput, siblingRows };
}

/** Diagnóstico no formato (só estes campos: contagens, sim/não e classes curtas), ou null. */
export function parseSearchOpenDiag(raw: unknown): SearchOpenDiag | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of DIAG_COUNTS) {
    if (!isCount(r[k], SEARCH_OPEN_DIAG_MAX)) return null;
    out[k] = r[k];
  }
  for (const k of DIAG_FLAGS) {
    if (typeof r[k] !== 'boolean') return null;
    out[k] = r[k];
  }
  if (r.seeAllLinkClass !== 'none' && !oneOf(r.seeAllLinkClass, SEARCH_LINK_CLASSES)) return null;
  out.seeAllLinkClass = r.seeAllLinkClass;
  const target = parseTarget(r.target);
  if (target === undefined) return null;
  out.target = target;
  const row = parseRow(r.queryRow);
  if (row === undefined) return null;
  out.queryRow = row;
  return out as unknown as SearchOpenDiag;
}

interface PageAnswer {
  pageId: string;
  method: 'link' | 'enter' | 'none';
  diag: SearchOpenDiag;
}

/** Resposta do content script a SEARCH_OPEN_GO, validada (só estes campos), ou null. */
export function parseSearchOpenAnswer(raw: unknown): PageAnswer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { pageId, method, diag } = raw as Record<string, unknown>;
  if (typeof pageId !== 'string' || !PAGE_ID_PATTERN.test(pageId)) return null;
  if (method !== 'link' && method !== 'enter' && method !== 'none') return null;
  const d = parseSearchOpenDiag(diag);
  return d === null ? null : { pageId, method, diag: d };
}

/** O método que o content script disse ter usado combina com o pedido? */
function methodFits(how: string, method: PageAnswer['method']): boolean {
  if (how === 'inspect') return method === 'none';
  if (how === 'auto') return method === 'link' || method === 'enter';
  return method === how;
}

/** search_open { query, how, timeoutMs? } -> { pageId, method, arrived, at, ms, totalMs, diag }. */
export async function searchOpenTab(api: BrowserApi, params: unknown, opts: SearchOpenTabOptions = {}): Promise<SearchOpenOutcome> {
  const p = searchOpenParamsSchema.safeParse(params ?? {});
  if (!p.success) {
    return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (query de 1 a ' + SEARCH_QUERY_MAX_CHARS + ' caracteres; how inspect, link, enter ou auto).');
  }
  const { query, how } = p.data;
  const now = opts.now ?? Date.now;
  const timeoutMs = p.data.timeoutMs ?? SEARCH_OPEN_DEFAULT_TIMEOUT_MS;
  const start = now();
  const deadline = start + timeoutMs;
  const left = () => deadline - now();
  const sel = await selectIgTab(api, { budgetMs: Math.min(IG_STATUS_BUDGET_MS, timeoutMs), now });
  if (!sel.ok) return sel;
  const tabId = sel.tab.tab.id;
  // A aba já está num desafio de segurança: é sinal de bloqueio. Não age (nem conta), avisa e para.
  if (detectBlockInUrl(sel.tab.tab.url)) {
    opts.onSignal?.('CHALLENGE_URL', 'url');
    return fail(ErrorCode.BLOCKED, 'A aba está num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
  }
  if (!sel.status.loggedIn) return fail(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram está deslogada; nada foi feito.');
  if (busyTabs.has(tabId)) return fail(ErrorCode.BUSY, 'Já há um search_open em andamento nesta aba.');
  busyTabs.add(tabId);
  try {
    // Rede de segurança: o gesto abre uma página (page_view). inspect só lê o DOM da aba: não conta.
    if (how !== 'inspect' && opts.guard) {
      let d;
      try {
        d = await opts.guard.acquire('page_view');
      } catch {
        return fail(ErrorCode.INTERNAL, 'A guarda local da extensão não respondeu; nada foi feito.');
      }
      if (!d.ok) return fail(d.code === 'BLOCKED' ? ErrorCode.BLOCKED : ErrorCode.LOCAL_CAP, d.message, d.retryAt);
    }
    const timeout = () => fail(ErrorCode.TIMEOUT, 'A abertura dos resultados não coube no prazo.');
    const budgetMs = Math.floor(left() - SEARCH_OPEN_REPLY_MARGIN_MS);
    if (budgetMs < 1) return timeout();
    let raw: unknown;
    try {
      raw = await withTimeout(api.sendMessage(tabId, { type: SEARCH_OPEN_GO, query, how, budgetMs }), Math.max(1, left()));
    } catch (err) {
      if (err instanceof Error && err.message === 'timeout') return timeout();
      return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');
    }
    const refusal = typeof raw === 'object' && raw !== null ? (raw as { error?: unknown }).error : undefined;
    if (refusal === 'TIMEOUT') return timeout();
    if (refusal === 'BUSY') return fail(ErrorCode.BUSY, 'Já há um search_open em andamento nesta aba.');
    if (refusal === 'NO_SEARCH_BOX') {
      return fail(ErrorCode.NO_SEARCH_BOX, 'Nenhuma caixa de busca visível com o texto digitado; nada foi clicado nem teclado (digite com search_type antes).');
    }
    if (refusal === 'NO_RESULTS_LINK') {
      return fail(ErrorCode.NO_RESULTS_LINK, 'Nenhuma sugestão visível leva à página de resultados deste texto; nada foi clicado.');
    }
    const ans = parseSearchOpenAnswer(raw);
    if (!ans || !methodFits(how, ans.method)) return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
    const d = ans.diag;
    const counts = d.links + ' links (' + d.resultsExact + ' resultados, ' + d.tagExact + ' hashtag, ' + d.seeAll + ' ver todos)';

    if (how === 'inspect') {
      const at = searchPageClass(sel.tab.tab.url, query);
      api.log?.('search_open inspect: ' + counts + ', em ' + at);
      return { ok: true, result: { pageId: ans.pageId, method: 'none', arrived: false, at, ms: 0, totalMs: Math.max(0, now() - start), diag: d } };
    }
    return await waitResults(api, tabId, query, ans, start, deadline, counts, opts);
  } finally {
    busyTabs.delete(tabId);
  }
}

/**
 * Depois do gesto: lê a aba a cada SEARCH_OPEN_POLL_MS até a URL ser a página de resultados do texto (a da hashtag do texto
 * é caminho: espera o redirecionamento) e o content script responder (pageId). Desafio = BLOCKED; aba fechada ou fora do
 * Instagram = NO_IG_TAB. Passado SEARCH_OPEN_ARRIVE_MS: em /explore/ (ou parada na hashtag) = SEARCH_NOT_OPENED; em outra
 * página = WRONG_PAGE. Nunca tenta de novo.
 */
async function waitResults(
  api: BrowserApi,
  tabId: number,
  query: string,
  ans: PageAnswer,
  start: number,
  deadline: number,
  counts: string,
  opts: SearchOpenTabOptions,
): Promise<SearchOpenOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const poll = opts.pollMs ?? SEARCH_OPEN_POLL_MS;
  const left = () => deadline - now();
  const actionAt = now();
  const windowEnd = actionAt + (opts.arriveMs ?? SEARCH_OPEN_ARRIVE_MS);
  const until = Math.min(windowEnd, deadline);
  let at: SearchOpenAt | null = null;
  let pageId: string | null = null;
  let arrivedAt = 0;
  while (now() < until) {
    let tab;
    try {
      tab = await api.getTab(tabId);
    } catch {
      tab = undefined;
    }
    if (!tab) return fail(ErrorCode.NO_IG_TAB, 'A aba do Instagram foi fechada durante a abertura dos resultados.');
    if (tab.url !== undefined && detectBlockInUrl(tab.url)) {
      opts.onSignal?.('CHALLENGE_URL', 'url');
      return fail(ErrorCode.BLOCKED, 'A aba caiu num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
    }
    if (tab.url !== undefined && !isInstagramTabUrl(tab.url) && tab.status !== 'loading') {
      return fail(ErrorCode.NO_IG_TAB, 'A aba saiu do Instagram durante a abertura dos resultados.');
    }
    if (tab.url !== undefined) at = searchPageClass(tab.url, query);
    if (at === 'results' && tab.status !== 'loading') {
      // Troca de rota da SPA: o mesmo pageId; carga nova: o do content script novo.
      const state = await pageStateOf(api, tabId, Math.min(ASK_MS, Math.max(1, left())));
      if (state) {
        pageId = state.pageId;
        arrivedAt = now();
        break;
      }
    }
    await sleep(Math.min(poll, Math.max(0, until - now())));
  }
  if (pageId === null) {
    // O prazo total acabou antes da janela de chegada: TIMEOUT, como nos outros métodos.
    if (windowEnd > deadline) {
      return fail(ErrorCode.TIMEOUT, 'A página de resultados não chegou no prazo.');
    }
    api.log?.('search_open ' + ans.method + ': não abriu (' + (at ?? 'other') + '); ' + counts);
    if (at === 'explore') {
      return fail(ErrorCode.SEARCH_NOT_OPENED, 'O gesto não abriu a página de resultados (a aba ficou em /explore/); nada mais foi feito.');
    }
    if (at === 'tags') {
      return fail(ErrorCode.SEARCH_NOT_OPENED, 'A aba parou na página da hashtag sem ir à página de resultados; nada mais foi feito.');
    }
    if (at === 'results') {
      return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'A página de resultados abriu, mas o content script não respondeu; recarregue a página.');
    }
    return fail(ErrorCode.WRONG_PAGE, 'A aba foi para outra página que não a de resultados deste texto (não devia); nada mais foi feito.');
  }
  // Pausa depois de chegar (a página termina de desenhar e a pessoa olha), sem passar do prazo.
  await sleep(Math.max(0, Math.min(randomDelay(PAUSE_AFTER_ARRIVAL, opts.rng), left())));
  const ms = Math.max(0, arrivedAt - actionAt);
  api.log?.('search_open ' + ans.method + ': resultados em ' + ms + ' ms; ' + counts);
  return {
    ok: true,
    result: { pageId, method: ans.method, arrived: true, at: 'results', ms, totalMs: Math.max(0, now() - start), diag: ans.diag },
  };
}

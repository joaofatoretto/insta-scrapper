// Rolagem humana no service worker (sessão 2.2), sem APIs do Chrome: escolhe a aba como o navigate, recusa num desafio de
// segurança, uma rolagem por vez por aba, conta um list_scroll na guarda local e pede ao content script os passos de roda
// com o prazo restante. Nunca loga a URL: só passos e pixels.
import {
  ErrorCode, PAGE_ID_PATTERN, CONNECTIONS_DEFAULT_TIMEOUT_MS, LIKES_DEFAULT_TIMEOUT_MS, REPLIES_DEFAULT_TIMEOUT_MS, SCROLL_DEFAULT_TIMEOUT_MS, SCROLL_MAX_STEPS, detectBlockInUrl, pageRouteOf,
  connectionsOpenParamsSchema, likesOpenParamsSchema, repliesOpenParamsSchema, scrollClassOf, scrollParamsSchema,
} from '@insta/shared';
import type { ActionClass, BlockCode, BlockSource, ConnectionsOpenResult, LikesOpenResult, RepliesOpenResult, ScrollResult, ScrollTarget } from '@insta/shared';
import type { GuardDecision, LocalGuard } from './local-guard';
import { CONNECTIONS_GO, LIKES_GO, REPLIES_GO, SCROLL_GO } from './messages';
import { openPostOf } from './selectors';
import { IG_STATUS_BUDGET_MS, frontmost, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

type ScrollFailure = { ok: false; error: { code: string; message: string; retryAt?: number } };
export type ScrollOutcome = { ok: true; result: ScrollResult } | ScrollFailure;

const fail = (code: string, message: string, retryAt?: number): ScrollFailure => ({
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
 * (/explore/search/keyword/, com qualquer query); profile_tagged = a aba de marcados (/<handle>/tagged/); post_comments e post_likers =
 * um post aberto (/p/<shortcode>/); profile_followers e profile_following = o perfil (/<handle>/), com o diálogo da lista aberto por cima. Outra página (um post aberto, outra aba do perfil, outra rota) = false.
 */
export function onScrollTarget(url: string | undefined, target: ScrollTarget): boolean {
  if (url === undefined) return false;
  const onPost = target === 'post_comments' || target === 'post_likers';
  const route = pageRouteOf(url);
  if (route !== (target === 'search_results' ? 'search' : onPost ? 'post' : 'profile')) return false;
  let segs: string[];
  try {
    segs = new URL(url).pathname.split('/').filter((s) => s !== '').map((s) => s.toLowerCase());
  } catch {
    return false;
  }
  if (target === 'search_results') return segs.length === 3 && segs[1] === 'search' && segs[2] === 'keyword';
  if (onPost) return segs.length === 2 && segs[0] === 'p';
  if (target === 'profile_grid') return segs.length === 1;
  // O diálogo de seguidores ou de seguindo abre sem mudar a URL do perfil.
  if (target === 'profile_followers' || target === 'profile_following') return segs.length === 1;
  return segs.length === 2 && segs[1] === (target === 'profile_tagged' ? 'tagged' : 'reels');
}

/** A lista que cada alvo rola no lugar do documento. */
const LIST_OF: Partial<Record<ScrollTarget, 'comments' | 'likers' | 'followers' | 'following'>> = {
  post_comments: 'comments', post_likers: 'likers', profile_followers: 'followers', profile_following: 'following',
};

/** Um gesto na página da aba (rolar uma lista, abrir respostas, e desde a sessão 6.1 escrever, enviar, seguir e curtir): o que muda entre os métodos. */
export interface ListGesture<A> {
  /** A classe que a guarda local conta; null = nenhuma (o gesto não muda nada na conta), mas um bloqueio local ainda o impede. */
  cls: ActionClass | null;
  timeoutMs: number;
  /** A aba está na página em que o gesto vale. */
  onPage(url: string | undefined): boolean;
  wrongPage: string;
  timeout: string;
  /** Pedido ao content script com o prazo que ele tem. */
  message(budgetMs: number): unknown;
  /** Recusas do content script além de TIMEOUT e BUSY. */
  refusals: Readonly<Record<string, { code: string; message: string }>>;
  parse(raw: unknown): A | null;
}

/** Sem classe para contar, a guarda ainda diz se a extensão está bloqueada. */
async function blockedOnly(guard: LocalGuard): Promise<GuardDecision> {
  const b = await guard.current();
  return b === null ? { ok: true } : { ok: false, code: 'BLOCKED', retryAt: b.until, message: 'Bloqueio local da extensão (' + b.code + ') até ' + new Date(b.until).toISOString() + ': nenhuma ação até lá.' };
}

/**
 * Escolhe a aba, recusa num desafio, deslogada ou noutra página, conta o gesto na guarda local, manda o pedido ao content
 * script e confere o desafio de novo. Um gesto por vez por aba.
 */
export async function listGesture<A extends { visible: boolean }>(
  api: BrowserApi, g: ListGesture<A>, opts: ScrollTabOptions,
): Promise<{ ok: true; answer: A; visible: boolean; ms: number } | ScrollFailure> {
  const now = opts.now ?? Date.now;
  const start = now();
  const deadline = start + g.timeoutMs;
  const left = () => deadline - now();
  const sel = await selectIgTab(api, { budgetMs: Math.min(IG_STATUS_BUDGET_MS, g.timeoutMs), now });
  if (!sel.ok) return sel;
  const tabId = sel.tab.tab.id;
  // A aba já está num desafio de segurança: é sinal de bloqueio. Não rola (nem conta), avisa e para.
  if (detectBlockInUrl(sel.tab.tab.url)) {
    opts.onSignal?.('CHALLENGE_URL', 'url');
    return fail(ErrorCode.BLOCKED, 'A aba está num desafio de segurança do Instagram: disjuntor aberto, nenhuma ação até o prazo.');
  }
  if (!sel.status.loggedIn) return fail(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram está deslogada; nada foi feito.');
  // Página errada (um post aberto, outra aba do perfil, outra rota): não rola nem conta na guarda; quem pediu abre a lista de novo.
  if (!g.onPage(sel.tab.tab.url)) return fail(ErrorCode.WRONG_PAGE, g.wrongPage);
  if (busyTabs.has(tabId)) return fail(ErrorCode.BUSY, 'Já há um gesto em andamento nesta aba.');
  busyTabs.add(tabId);
  try {
    // Rede de segurança: mesmo que o daemon erre, a extensão não passa do teto absoluto nem rola com o bloqueio local ligado.
    if (opts.guard) {
      let d;
      try {
        d = g.cls !== null ? await opts.guard.acquire(g.cls) : await blockedOnly(opts.guard);
      } catch {
        return fail(ErrorCode.INTERNAL, 'A guarda local da extensão não respondeu; nada foi feito.');
      }
      if (!d.ok) return fail(d.code === 'BLOCKED' ? ErrorCode.BLOCKED : ErrorCode.LOCAL_CAP, d.message, d.retryAt);
    }
    const timeout = () => fail(ErrorCode.TIMEOUT, g.timeout);
    // O content script recebe o prazo que resta menos a folga da resposta: encolhe as pausas e, sem espaço para um passo,
    // responde TIMEOUT sem rolar.
    const budgetMs = Math.floor(left() - SCROLL_REPLY_MARGIN_MS);
    if (budgetMs < 1) return timeout();
    let raw: unknown;
    try {
      raw = await withTimeout(api.sendMessage(tabId, g.message(budgetMs)), Math.max(1, left()));
    } catch (err) {
      if (err instanceof Error && err.message === 'timeout') return timeout();
      return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');
    }
    const refusal = typeof raw === 'object' && raw !== null ? (raw as { error?: unknown }).error : undefined;
    if (refusal === 'TIMEOUT') return timeout();
    if (refusal === 'BUSY') return fail(ErrorCode.BUSY, 'Já há um gesto em andamento nesta aba.');
    const refused = typeof refusal === 'string' && Object.hasOwn(g.refusals, refusal) ? g.refusals[refusal] : undefined;
    if (refused !== undefined) return fail(refused.code, refused.message);
    const ans = g.parse(raw);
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
    return { ok: true, answer: ans, visible: frontmost(sel.tab) && ans.visible, ms: Math.max(0, now() - start) };
  } finally {
    busyTabs.delete(tabId);
  }
}

/** scroll { target, steps?, timeoutMs? } -> { pageId, moved, atBottom, visible, steps, ms }. */
export async function scrollTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ScrollOutcome> {
  const p = scrollParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (target profile_grid, profile_reels, search_results, profile_tagged, post_comments, post_likers, profile_followers ou profile_following, steps 1 a 3).');
  const { target, steps } = p.data;
  const list = LIST_OF[target];
  const r = await listGesture(api, {
    cls: scrollClassOf(target),
    timeoutMs: p.data.timeoutMs ?? SCROLL_DEFAULT_TIMEOUT_MS,
    onPage: (url) => onScrollTarget(url, target),
    wrongPage: 'A aba do Instagram não está na lista pedida (' + target + '); nada foi rolado.',
    timeout: 'A rolagem não coube no prazo.',
    message: (budgetMs) => ({ type: SCROLL_GO, steps: steps ?? 1, budgetMs, ...(list !== undefined ? { list } : {}) }),
    refusals: { NO_LIST: { code: ErrorCode.WRONG_PAGE, message: 'A página aberta não mostra a lista pedida (' + target + '); nada foi rolado.' } },
    parse: parseScrollAnswer,
  }, opts);
  if (!r.ok) return r;
  const ans = r.answer;
  api.log?.('scroll: ' + ans.steps + ' passos, ' + ans.moved + ' px' + (ans.atBottom ? ', fim da lista' : ''));
  return { ok: true, result: { pageId: ans.pageId, moved: ans.moved, atBottom: ans.atBottom, visible: r.visible, steps: ans.steps, ms: r.ms } };
}

export type RepliesOutcome = { ok: true; result: RepliesOpenResult } | ScrollFailure;

/** Resposta do content script a REPLIES_GO, validada (só estes campos), ou null. */
export function parseRepliesAnswer(raw: unknown): { pageId: string; visible: boolean } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { pageId, visible } = raw as Record<string, unknown>;
  if (typeof pageId !== 'string' || !PAGE_ID_PATTERN.test(pageId) || typeof visible !== 'boolean') return null;
  return { pageId, visible };
}

/**
 * replies_open { shortcode, commentId, timeoutMs? } -> { pageId, visible, ms } (sessão 4.1): abre as respostas de um comentário do
 * post aberto na aba. Conta um list_scroll, como uma rolagem.
 */
export async function repliesTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<RepliesOutcome> {
  const p = repliesOpenParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (shortcode do post e commentId).');
  const { shortcode, commentId } = p.data;
  const wrongPage = 'A aba do Instagram não está no post pedido; nada foi clicado.';
  const r = await listGesture(api, {
    cls: 'list_scroll',
    timeoutMs: p.data.timeoutMs ?? REPLIES_DEFAULT_TIMEOUT_MS,
    onPage: (url) => url !== undefined && onScrollTarget(url, 'post_comments') && openPostOf(new URL(url).pathname) === shortcode,
    wrongPage,
    timeout: 'Abrir as respostas não coube no prazo.',
    message: (budgetMs) => ({ type: REPLIES_GO, shortcode, commentId, budgetMs }),
    refusals: {
      WRONG_PAGE: { code: ErrorCode.WRONG_PAGE, message: wrongPage },
      NO_REPLIES: { code: ErrorCode.NO_REPLIES, message: 'O comentário não está na tela ou não tem respostas a abrir; nada foi clicado.' },
    },
    parse: parseRepliesAnswer,
  }, opts);
  if (!r.ok) return r;
  api.log?.('replies_open: respostas abertas');
  return { ok: true, result: { pageId: r.answer.pageId, visible: r.visible, ms: r.ms } };
}

export type LikesOutcome = { ok: true; result: LikesOpenResult } | ScrollFailure;

/**
 * likes_open { shortcode, timeoutMs? } -> { pageId, visible, ms } (sessão 4.2): abre a lista de quem curtiu o post aberto na aba. Conta um
 * list_scroll, como uma rolagem.
 */
export async function likesTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<LikesOutcome> {
  const p = likesOpenParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (shortcode do post).');
  const { shortcode } = p.data;
  const wrongPage = 'A aba do Instagram não está no post pedido; nada foi clicado.';
  const r = await listGesture(api, {
    cls: 'list_scroll',
    timeoutMs: p.data.timeoutMs ?? LIKES_DEFAULT_TIMEOUT_MS,
    onPage: (url) => url !== undefined && onScrollTarget(url, 'post_comments') && openPostOf(new URL(url).pathname) === shortcode,
    wrongPage,
    timeout: 'Abrir a lista de curtidas não coube no prazo.',
    message: (budgetMs) => ({ type: LIKES_GO, shortcode, budgetMs }),
    refusals: {
      WRONG_PAGE: { code: ErrorCode.WRONG_PAGE, message: wrongPage },
      NO_LIKES: { code: ErrorCode.NO_LIKES, message: 'O post não mostra um controle reconhecido que abra a lista de curtidas; nada foi clicado.' },
      LIKE_CHANGED: { code: ErrorCode.LIKE_CHANGED, message: 'O coração do post mudou de estado depois do clique: confira o post na aba. Nada mais foi clicado.' },
    },
    parse: parseRepliesAnswer,
  }, opts);
  if (!r.ok) return r;
  api.log?.('likes_open: lista aberta');
  return { ok: true, result: { pageId: r.answer.pageId, visible: r.visible, ms: r.ms } };
}

export type ConnectionsOutcome = { ok: true; result: ConnectionsOpenResult } | ScrollFailure;

/**
 * connections_open { handle, list, count, timeoutMs? } -> { pageId, visible, ms } (sessão 4.3): abre a lista de seguidores ou de seguindo do
 * perfil aberto na aba. Conta um connections_scroll, a classe própria destas listas.
 */
export async function connectionsTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ConnectionsOutcome> {
  const p = connectionsOpenParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (handle, list followers ou following, count).');
  const { handle, list, count } = p.data;
  const wrongPage = 'A aba do Instagram não está no perfil pedido; nada foi clicado.';
  const halted = 'Nada mais foi clicado: confira a aba.';
  const r = await listGesture(api, {
    cls: 'connections_scroll',
    timeoutMs: p.data.timeoutMs ?? CONNECTIONS_DEFAULT_TIMEOUT_MS,
    onPage: (url) => url !== undefined && onScrollTarget(url, 'profile_grid') && new URL(url).pathname.toLowerCase().replaceAll('/', '') === handle,
    wrongPage,
    timeout: 'A lista não abriu no prazo.',
    message: (budgetMs) => ({ type: CONNECTIONS_GO, handle, list, count, budgetMs }),
    refusals: {
      WRONG_PAGE: { code: ErrorCode.WRONG_PAGE, message: wrongPage },
      NO_LIST: { code: ErrorCode.NO_LIST, message: 'O perfil não mostra, na forma conhecida, o contador que abre a lista; nada foi clicado.' },
      FOLLOW_CHANGED: { code: ErrorCode.FOLLOW_CHANGED, message: 'O botão de seguir do perfil mudou de estado depois do clique. ' + halted },
      UNEXPECTED_DIALOG: { code: ErrorCode.UNEXPECTED_DIALOG, message: 'O clique abriu um diálogo que não é a lista pedida. ' + halted },
    },
    parse: parseRepliesAnswer,
  }, opts);
  if (!r.ok) return r;
  api.log?.('connections_open: lista aberta');
  return { ok: true, result: { pageId: r.answer.pageId, visible: r.visible, ms: r.ms } };
}

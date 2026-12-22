// Job 'search' (sessão 2.4, só leitura): a busca do Instagram como pessoa. Três tipos (docs/tools.md, "Tipo search"):
// - accounts: na caixa "Pesquisar" de /explore/ (navega até lá se a aba estiver em outra página, um page_view), digita o texto
//   (search_type, outro page_view; nunca Enter, nunca clique num resultado) e lê a resposta da caixa
//   (PolarisSearchBoxRefetchableQuery) para o texto completo: a que começou depois da última tecla (menos uma folga). A caixa
//   espera uma pausa entre teclas (debounce): as respostas de prefixos começam antes da última tecla e ficam de fora. Um passo.
// - hashtag e keyword (sessão 2.7): chega à página de resultados /explore/search/keyword/?q=<texto> como pessoa, pela caixa
//   (openThroughBox): /explore/ se a aba estiver em outra página (navigate, um page_view), digita o texto (search_type, um
//   page_view; hashtag = '#' + nome), espera a resposta da caixa para o texto completo, conta as sugestões (search_open
//   inspect, de graça; sem alvo, uma espera curta e outra contagem) e clica na sugestão dos resultados do texto exato ou no
//   item da hashtag exata (search_open link, um page_view; o item da hashtag passa por /explore/tags/ e a SPA redireciona).
//   Sem essa sugestão (palavra-chave: a caixa não a oferece; hashtag cuja tag exata a caixa não sugeriu), sem caixa, ou se o
//   clique não abriu a página: abre a URL (navigate) e registra a volta (via 'url' e viaCode no resumo). O Enter na caixa não
//   abriu a página de resultados na interface de 2026-12-19 e nunca é tentado. A aba indo para outra página depois do clique
//   (WRONG_PAGE: nunca deveria) para a busca, sem volta. Depois lê a 1ª página (PolarisKeywordSearchExplorePageRelayQuery) e rola
//   (scroll search_results, um list_scroll por pedido) lendo as seguintes (...PaginationQuery), filtrando por kind (reels =
//   product_type clips; posts = o resto), sem repetir mídia, até limit. Um passo = uma página, como o job 'posts' (mesma
//   mecânica de buffer, fim, orçamento, rolagens vazias, aba escondida e WRONG_PAGE).
// Cada passo grava, na mesma transação, os usuários e posts dos resultados (itens), a linha de searches e os resultados novos
// (search_results). Resumo só com números e códigos: nunca o texto da busca, um handle ou uma legenda.
import { ErrorCode, SEARCH_EXPLORE_URL, SEARCH_MAX_SCROLLS, SEARCH_PAGE_SIZE, SEARCH_QUERY_MAX_CHARS, SEARCH_STOPS, igStatusResultSchema, netResponsesResultSchema,
  netWaitResultSchema, navigateResultSchema, scrollResultSchema, searchJobParamsSchema, searchOpenResultSchema, searchPageUrl,
  searchTypeResultSchema,
} from '@insta/shared';
import type { NetEntry, SearchJobParams, SearchStop } from '@insta/shared';
import { parseNetEntry, postTypeOf } from '@insta/shared/ig';
import type { HashtagHeader, Post, TopSearch } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN, USER_ID_PATTERN } from '../db/store';
import type { SearchWrite } from '../db/store';
import { findInPage, navigateTo, waitFor } from './capture';
import type { CaptureAt } from './capture';
import { POSTS_MAX_EMPTY_SCROLLS, budgetEnd, checkVisible, scrollWaitMs } from './posts';
import { JobInterrupt } from './types';
import type { JobItem, JobType, SearchStep, StepContext, StepResult } from './types';

export const SEARCH = 'search';

/** Consultas da caixa de busca e da página de resultados (friendly names; docs/endpoints.md, "Busca"). */
export const TOP_SEARCH_Q = 'PolarisSearchBoxRefetchableQuery';
export const KEYWORD_FIRST_Q = 'PolarisKeywordSearchExplorePageRelayQuery';
export const KEYWORD_NEXT_Q = 'PolarisKeywordSearchExplorePageRelayPaginationQuery';
export const HASHTAG_HEADER_Q = 'PolarisHashtagHeaderActionButtonsQuery';

/** Quanto esperar a resposta da caixa para o texto completo depois da última tecla. */
export const SEARCH_BOX_WAIT_MS = 10_000;
/**
 * Folga antes da última tecla: a resposta que começou até aqui antes dela ainda conta (a hora da última tecla é lida logo
 * depois de o evento ser despachado; o pedido da caixa sai ~250 ms depois da última tecla, visto ao vivo, então a folga é
 * pequena: um prefixo só cai nela se o pedido dele saiu nos últimos ms antes da última tecla).
 */
export const SEARCH_KEY_MARGIN_MS = 50;
/**
 * Achada só uma resposta que começou na folga (antes da última tecla): espera mais isto por uma que começou depois dela (a de
 * um prefixo, depois de uma hesitação longa, pode cair na folga e chegar primeiro).
 */
export const SEARCH_SETTLE_MS = 2_000;
/** Espera pela 1ª página de resultados depois de abrir a página. */
export const SEARCH_FIRST_PAGE_WAIT_MS = 20_000;
/** Espera pelo cabeçalho da hashtag (vem junto com a 1ª página). */
export const SEARCH_HEADER_WAIT_MS = 5_000;
/** Passos de roda por rolagem na página de resultados (uma página nova por rolagem, visto ao vivo). */
export const SEARCH_SCROLL_STEPS = 2;
/** Ids de mídia fora do kind guardados no cursor (só para não contar duas vezes em seen). */
const MAX_OTHER_IDS = 1_200;
/** Lotes de net_responses ao procurar páginas que já chegaram. */
const MAX_SCAN_BATCHES = 20;
/** Fatia de cada net_wait na espera da caixa. */
const WAIT_SLICE_MS = 5_000;
/**
 * Sem sugestão-alvo na 1ª contagem: espera isto (a lista desenha depois da resposta da caixa) e conta de novo, uma vez. O
 * StepContext não tem sleep: a espera é um net_wait que não pode casar (afterSeq no máximo) e sempre termina em TIMEOUT.
 */
export const SEARCH_SUGGEST_SETTLE_MS = 1_000;
/**
 * Por que a busca abriu a página de resultados pela URL e não pela caixa (o código do que faltou). TIMEOUT só vale no clique
 * (o gesto pode ter saído e a página não chegou no prazo: a URL leva ao mesmo lugar).
 */
const URL_FALLBACK_CODES: readonly string[] = [ErrorCode.NO_RESULTS_LINK, ErrorCode.SEARCH_NOT_OPENED, ErrorCode.NO_SEARCH_BOX, ErrorCode.UNKNOWN_METHOD];
/**
 * viaCode da hashtag de SEARCH_QUERY_MAX_CHARS caracteres: com o '#' o texto passa do teto de search_type (a caixa não é
 * usada; vai direto pela URL, sem gastar /explore/ nem a digitação).
 */
export const VIA_QUERY_TOO_LONG = 'QUERY_TOO_LONG';
/**
 * viaCode da palavra-chave: a caixa não oferece gesto para a página de resultados de uma palavra (sessão 2.7, ao vivo), então
 * digitar só gastaria dois page_view antes da mesma URL. A palavra-chave vai direto pela URL (decisão do usuário, 20/12/2026).
 */
export const VIA_KEYWORD_DIRECT = 'KEYWORD_DIRECT';

export const searchParamsSchema = searchJobParamsSchema;
export type SearchParams = SearchJobParams;

/** Rolagens padrão: 2 por página esperada de 24 mais 4, até SEARCH_MAX_SCROLLS. limit 40 = 8; 200 = 22. */
export function defaultSearchScrolls(limit: number): number {
  return Math.min(SEARCH_MAX_SCROLLS, Math.ceil(limit / SEARCH_PAGE_SIZE) * 2 + 4);
}

/** A mídia é reel (product_type clips; sem product_type, um vídeo) para o filtro de kind. */
export function isReel(p: Post): boolean {
  return p.productType !== null ? p.productType === 'clips' : p.media.kind === 'video';
}

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  /** hashtag/keyword: a página de resultados foi aberta (navegação feita, 1ª página procurada). */
  entered: z.boolean(),
  pageId: z.string().nullable(),
  /** Última resposta lida da página (as páginas seguintes vêm depois dela). */
  afterSeq: count,
  hasNext: z.boolean().nullable(),
  scrolls: count,
  empty: count,
  pages: count,
  warnings: count,
  /** Resultados, na ordem: id da mídia e tipo (r reel, c carrossel, i imagem). Accounts não usa (um passo só). */
  results: z.array(z.object({ id: z.string().max(64), t: z.enum(['r', 'c', 'i']) })).max(200),
  /** Mídias vistas fora do kind (para seen sem repetição). */
  others: z.array(z.string().max(64)).max(MAX_OTHER_IDS),
  seen: count,
  users: count,
  hashtags: count,
  tagFound: z.boolean().nullable(),
  stop: z.enum(SEARCH_STOPS).nullable(),
  code: z.string().max(64).nullable(),
  wrongPage: count,
  retryAt: count.nullable(),
  /**
   * hashtag/keyword (sessão 2.7): como a página de resultados abriu: typed = pela caixa (digitar e clicar na sugestão); url =
   * pela URL (a volta). O pior caso vale (uma reabertura pela URL marca url). Cursor da 2.4 (sem o campo) = null.
   */
  via: z.enum(['typed', 'url']).nullable().default(null),
  /** Por que foi pela URL (NO_RESULTS_LINK, SEARCH_NOT_OPENED, NO_SEARCH_BOX, UNKNOWN_METHOD), ou null. */
  viaCode: z.string().max(64).nullable().default(null),
});
type Cursor = z.infer<typeof cursorSchema>;

const START: Cursor = {
  entered: false, pageId: null, afterSeq: 0, hasNext: null, scrolls: 0, empty: 0, pages: 0, warnings: 0, results: [], others: [], seen: 0,
  users: 0, hashtags: 0, tagFound: null, stop: null, code: null, wrongPage: 0, retryAt: null, via: null, viaCode: null,
};

interface Run {
  ctx: StepContext;
  p: SearchParams;
  c: Cursor;
  maxScrolls: number;
  items: JobItem[];
  rows: SearchWrite['results'];
  /** A lista acabou neste passo (e por quê). */
  ended: SearchStop | null;
  finished: boolean;
}

const typeChar = (p: Post): 'r' | 'c' | 'i' => ({ reel: 'r', carousel: 'c', image: 'i' } as const)[postTypeOf(p)];

/** Termina com o código (stop: a lista não veio ou acabou). */
function endWith(r: Run, stop: SearchStop, code: string | null): void {
  r.c.stop = stop;
  r.c.code = code;
  r.finished = true;
}

/**
 * A resposta não veio: sem extensão, sem aba ou deslogada = pausa com o código; aba escondida = TAB_HIDDEN (a página não
 * busca nem carrega em segundo plano); senão SEARCH_UNAVAILABLE (transitório).
 */
async function unavailable(r: Run): Promise<void> {
  await checkVisible(r.ctx);
  endWith(r, 'stalled', ErrorCode.SEARCH_UNAVAILABLE);
}

// accounts ---------------------------------------------------------------------------------------------------------------

async function bufferEnd(ctx: StepContext): Promise<{ pageId: string; nextSeq: number }> {
  const res = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }));
  if (!res.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return { pageId: res.data.pageId, nextSeq: res.data.nextSeq };
}

const onExplore = (url: string | null | undefined): boolean => {
  if (typeof url !== 'string') return false;
  try {
    return /^\/explore\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

async function openExplore(ctx: StepContext): Promise<void> {
  const nav = navigateResultSchema.safeParse(await ctx.call('navigate', { url: SEARCH_EXPLORE_URL }));
  if (!nav.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
}

/**
 * A resposta da caixa para o texto completo: no buffer da página depois de at, a PolarisSearchBoxRefetchableQuery que começou
 * a partir de lastKeyAt - SEARCH_KEY_MARGIN_MS (a que começou por último, se houver várias). Uma que começou depois da última tecla
 * responde na hora; uma só na folga espera mais SEARCH_SETTLE_MS por outra. Nada em SEARCH_BOX_WAIT_MS = null (nunca uma
 * resposta mais velha, de um prefixo).
 */
export async function findTopSearch(ctx: StepContext, at: CaptureAt, lastKeyAt: number): Promise<NetEntry | null> {
  const from = lastKeyAt - SEARCH_KEY_MARGIN_MS;
  let after = at.afterSeq;
  let best: NetEntry | null = null;
  let settleUntil: number | null = null;
  const deadline = ctx.now() + SEARCH_BOX_WAIT_MS;
  let timeouts = 0;
  const maxTimeouts = Math.ceil(SEARCH_BOX_WAIT_MS / WAIT_SLICE_MS) + 1;
  for (;;) {
    for (let b = 0; b < MAX_SCAN_BATCHES; b++) {
      const res = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: after, pageId: at.pageId, limit: 200 }));
      if (!res.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
      if (res.data.pageId !== at.pageId) return best;
      // A que COMEÇOU por último (não a que chegou por último: um prefixo pode chegar depois do texto completo).
      for (const e of res.data.entries) {
        if (e.friendlyName !== TOP_SEARCH_Q || e.startedAt < from) continue;
        if (best === null || e.startedAt > best.startedAt || (e.startedAt === best.startedAt && e.seq > best.seq)) best = e;
      }
      after = Math.max(after, res.data.nextSeq);
      if (!res.data.truncated) break;
    }
    if (best !== null && best.startedAt >= lastKeyAt) return best;
    if (best !== null && settleUntil === null) settleUntil = ctx.now() + SEARCH_SETTLE_MS;
    const left = Math.min(deadline, settleUntil ?? deadline) - ctx.now();
    if (left <= 0 || timeouts >= maxTimeouts) return best;
    try {
      const w = netWaitResultSchema.safeParse(
        await ctx.call('net_wait', { filter: { friendlyName: TOP_SEARCH_Q }, afterSeq: after, pageId: at.pageId, timeoutMs: Math.max(1, Math.min(left, WAIT_SLICE_MS)) }),
      );
      if (!w.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    } catch (err) {
      if (!(err instanceof JobInterrupt && err.code === ErrorCode.TIMEOUT)) throw err;
      timeouts++;
    }
  }
}

function topSearchOf(e: NetEntry): { value: TopSearch | null; warnings: number } {
  const p = parseNetEntry(e);
  if (!p || p.kind !== 'topSearch') return { value: null, warnings: 0 };
  return { value: p.result.value, warnings: p.result.warnings.length };
}

/** URL da aba, depois de conferir extensão, aba e login (sem eles o job pausa com o código). */
async function tabUrl(ctx: StepContext): Promise<string | null> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  if (!st.data.extensionConnected) throw new JobInterrupt(ErrorCode.EXTENSION_NOT_CONNECTED);
  if (!st.data.tabOpen) throw new JobInterrupt(ErrorCode.NO_IG_TAB);
  if (!st.data.loggedIn) throw new JobInterrupt(ErrorCode.NOT_LOGGED_IN);
  return st.data.url;
}

/** Busca de contas: um passo (navegar se preciso, digitar, ler a resposta da caixa). */
async function accountsStep(r: Run): Promise<void> {
  const { ctx, p, c } = r;
  let navigated = false;
  if (!onExplore(await tabUrl(ctx))) {
    await openExplore(ctx);
    navigated = true;
  }
  let at: CaptureAt | null = null;
  let lastKeyAt = 0;
  while (at === null) {
    const mark = await bufferEnd(ctx);
    let raw: unknown;
    try {
      raw = await ctx.call('search_type', { query: p.query });
    } catch (err) {
      // Sem caixa de busca na página: abre /explore/ uma vez; de novo sem caixa lá = a busca não está disponível agora.
      if (!(err instanceof JobInterrupt && err.code === ErrorCode.NO_SEARCH_BOX)) throw err;
      if (navigated) return unavailable(r);
      await openExplore(ctx);
      navigated = true;
      continue;
    }
    const typed = searchTypeResultSchema.safeParse(raw);
    if (!typed.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    lastKeyAt = typed.data.lastKeyAt;
    at = typed.data.pageId === mark.pageId ? { pageId: mark.pageId, afterSeq: mark.nextSeq } : { pageId: typed.data.pageId, afterSeq: 0 };
  }
  c.pageId = at.pageId;
  const e = await findTopSearch(ctx, at, lastKeyAt);
  const ts = e === null ? null : topSearchOf(e);
  if (ts === null || ts.value === null) return unavailable(r);
  c.pages = 1;
  c.warnings += ts.warnings;
  type Entry = { position: number | null; row: SearchWrite['results'][number]; item: JobItem | null; kind: 'user' | 'hashtag' };
  const entries: Entry[] = [];
  for (const u of ts.value.users) {
    if (u.user.id === null || !USER_ID_PATTERN.test(u.user.id)) continue;
    entries.push({ position: u.position, kind: 'user', item: { kind: 'user', user: u.user }, row: { position: 0, itemType: 'user', userId: u.user.id, followersApprox: u.followersApprox } });
  }
  // Hashtags só quando o texto pede ('#...'): nos outros textos a caixa não as mostrou.
  if (p.query.startsWith('#')) {
    for (const h of ts.value.hashtags) entries.push({ position: h.position, kind: 'hashtag', item: null, row: { position: 0, itemType: 'hashtag', hashtag: h.name, mediaCount: h.mediaCount } });
  }
  const ordered = entries
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.position ?? Number.MAX_SAFE_INTEGER) - (b.x.position ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
    .map((y) => y.x);
  const kept = ordered.slice(0, p.limit);
  c.seen = ordered.length;
  kept.forEach((x, i) => {
    r.rows.push({ ...x.row, position: i + 1 });
    if (x.item) r.items.push(x.item);
  });
  c.users = kept.filter((x) => x.kind === 'user').length;
  c.hashtags = kept.filter((x) => x.kind === 'hashtag').length;
  if (kept.length === 0) return endWith(r, 'end', ErrorCode.EMPTY);
  endWith(r, ordered.length > p.limit ? 'limit' : 'end', null);
}

// hashtag e keyword ------------------------------------------------------------------------------------------------------

/** A página de resultados numa entrada (1ª, seguinte, ou o embutido de uma carga do zero), ou null. */
function keywordPage(e: NetEntry, names: readonly string[]): { posts: Post[]; hasMore: boolean | null; warnings: number } | null {
  if (e.kind !== 'embedded' && (e.friendlyName === undefined || !names.includes(e.friendlyName))) return null;
  const p = parseNetEntry(e);
  if (!p || p.kind !== 'keywordSearch' || p.result.value === null) return null;
  return { posts: p.result.value.items, hasMore: p.result.value.hasMore, warnings: p.result.warnings.length };
}

function headerOf(e: NetEntry): HashtagHeader | null {
  if (e.friendlyName !== HASHTAG_HEADER_Q) return null;
  const p = parseNetEntry(e);
  return p && p.kind === 'hashtagHeader' ? p.result.value : null;
}

/** Uma página: filtra por kind, sem repetir mídia, até limit. */
function consume(r: Run, posts: Post[], hasMore: boolean | null, warnings: number): void {
  const { c, p } = r;
  c.pages++;
  c.warnings += warnings;
  c.hasNext = hasMore;
  for (const post of posts) {
    const id = post.id;
    if (id === null || !POST_ID_PATTERN.test(id)) continue;
    if (c.results.some((x) => x.id === id) || c.others.includes(id)) continue;
    c.seen++;
    if ((p.kind === 'reels') !== isReel(post)) {
      if (c.others.length < MAX_OTHER_IDS) c.others.push(id);
      continue;
    }
    c.results.push({ id, t: typeChar(post) });
    r.items.push({ kind: 'post', post });
    r.rows.push({ position: c.results.length, itemType: 'post', postId: id });
    if (c.results.length >= p.limit) {
      r.ended = 'limit';
      return;
    }
  }
}

function consumeEntry(r: Run, e: NetEntry, page: { posts: Post[]; hasMore: boolean | null; warnings: number }): void {
  r.c.afterSeq = Math.max(r.c.afterSeq, e.seq);
  r.c.empty = 0;
  consume(r, page.posts, page.hasMore, page.warnings);
}

/** Como a página de resultados abriu: pela caixa (typed) ou pela URL (url, com o código do que faltou). */
type Opened = { at: CaptureAt; via: 'typed' | 'url'; viaCode: string | null } | { wrongPage: true };

/** search_open; o resultado validado. */
async function searchOpen(ctx: StepContext, query: string, how: 'inspect' | 'link') {
  const res = searchOpenResultSchema.safeParse(await ctx.call('search_open', { query, how }));
  if (!res.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return res.data;
}

const fallbackCode = (err: unknown): string | null =>
  err instanceof JobInterrupt && URL_FALLBACK_CODES.includes(err.code) ? err.code : null;

/**
 * Chega à página de resultados como pessoa (ver o cabeçalho): /explore/ se preciso, digita o texto, espera a resposta da
 * caixa, conta as sugestões (inspect; sem alvo, espera SEARCH_SUGGEST_SETTLE_MS e conta de novo) e clica na sugestão dos
 * resultados do texto exato ou da hashtag exata (link). Sem alvo, sem caixa (duas vezes), clique que não abriu ou extensão
 * anterior à 2.7: abre a URL (via 'url' com o código). WRONG_PAGE do clique: { wrongPage } (sem volta). O resto (governador,
 * disjuntor, aba) sobe como erro. O texto nunca vai para log nem resumo.
 */
async function openThroughBox(r: Run): Promise<Opened> {
  const { ctx, p } = r;
  const type = p.type as 'hashtag' | 'keyword';
  const text = type === 'hashtag' ? '#' + p.query : p.query;
  const byUrl = async (viaCode: string): Promise<Opened> => ({ at: await navigateTo(ctx, searchPageUrl(type, p.query)), via: 'url', viaCode });
  if (type === 'keyword') return byUrl(VIA_KEYWORD_DIRECT);
  if (Array.from(text).length > SEARCH_QUERY_MAX_CHARS) return byUrl(VIA_QUERY_TOO_LONG);
  let navigated = false;
  if (!onExplore(await tabUrl(ctx))) {
    await openExplore(ctx);
    navigated = true;
  }
  let at: CaptureAt | null = null;
  let lastKeyAt = 0;
  while (at === null) {
    const mark = await bufferEnd(ctx);
    let raw: unknown;
    try {
      raw = await ctx.call('search_type', { query: text });
    } catch (err) {
      // Sem caixa na página: abre /explore/ uma vez; de novo sem caixa = pela URL.
      if (!(err instanceof JobInterrupt && err.code === ErrorCode.NO_SEARCH_BOX)) throw err;
      if (navigated) return byUrl(ErrorCode.NO_SEARCH_BOX);
      await openExplore(ctx);
      navigated = true;
      continue;
    }
    const typed = searchTypeResultSchema.safeParse(raw);
    if (!typed.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    lastKeyAt = typed.data.lastKeyAt;
    at = typed.data.pageId === mark.pageId ? { pageId: mark.pageId, afterSeq: mark.nextSeq } : { pageId: typed.data.pageId, afterSeq: 0 };
  }
  // A resposta da caixa para o texto completo (as sugestões vêm dela); sem ela, segue (a contagem diz o que há na tela).
  await findTopSearch(ctx, at, lastKeyAt);
  let target = false;
  try {
    target = (await searchOpen(ctx, text, 'inspect')).diag.target !== null;
    if (!target) {
      // A lista desenha depois da resposta: uma espera curta e outra contagem.
      await waitFor(ctx, TOP_SEARCH_Q, { pageId: at.pageId, afterSeq: Number.MAX_SAFE_INTEGER }, SEARCH_SUGGEST_SETTLE_MS);
      target = (await searchOpen(ctx, text, 'inspect')).diag.target !== null;
    }
  } catch (err) {
    // Extensão anterior à 2.7 (sem search_open): pela URL.
    const code = fallbackCode(err);
    if (code === null) throw err;
    return byUrl(code);
  }
  if (!target) return byUrl(ErrorCode.NO_RESULTS_LINK);
  const mark = await bufferEnd(ctx);
  try {
    const opened = await searchOpen(ctx, text, 'link');
    return { at: { pageId: opened.pageId, afterSeq: opened.pageId === mark.pageId ? mark.nextSeq : 0 }, via: 'typed', viaCode: null };
  } catch (err) {
    if (err instanceof JobInterrupt && err.code === ErrorCode.WRONG_PAGE) return { wrongPage: true };
    // A sugestão sumiu, o clique não abriu a página (ou não chegou no prazo) ou a caixa sumiu: pela URL (nunca Enter).
    const code = err instanceof JobInterrupt && err.code === ErrorCode.TIMEOUT ? ErrorCode.TIMEOUT : fallbackCode(err);
    if (code === null) throw err;
    return byUrl(code);
  }
}

/**
 * Abre a página de resultados pela caixa (openThroughBox; a volta é a URL) e lê a 1ª página (a que chegar, ou a do buffer:
 * carga do zero embutida). Na primeira vez: sem 1ª página = SEARCH_UNAVAILABLE (ou a pausa da aba); vazia = EMPTY (hashtag
 * sem mídia e sem a tag = HASHTAG_UNAVAILABLE); WRONG_PAGE do clique = stalled com WRONG_PAGE. Reaberta (página trocada,
 * WRONG_PAGE da rolagem): pela caixa de novo (a pessoa que perdeu a página busca de novo), segue sem repetir mídia; sem 1ª
 * página ou WRONG_PAGE, 'stalled'; recusa por orçamento em qualquer chamada termina com o que tem.
 */
async function enter(r: Run): Promise<void> {
  const { ctx, p, c } = r;
  const firstTime = c.pages === 0;
  let opened: Opened;
  try {
    opened = await openThroughBox(r);
  } catch (err) {
    // Reabrir a página depois de já ter resultados: recusa por orçamento termina com o que tem.
    if (!firstTime && budgetEnd(err, ctx.now())) {
      c.code = err.code;
      c.retryAt = err.retryAt;
      r.ended = 'budget';
      return;
    }
    throw err;
  }
  if ('wrongPage' in opened) {
    if (firstTime) return endWith(r, 'stalled', ErrorCode.WRONG_PAGE);
    r.ended = 'stalled';
    return;
  }
  // O pior caso vale: uma reabertura pela URL marca url, com o código dela.
  if (opened.via === 'url') {
    c.via = 'url';
    c.viaCode = opened.viaCode;
  } else if (c.via === null) c.via = 'typed';
  const at = opened.at;
  const found = await findInPage(ctx, at, (e) => {
    const page = keywordPage(e, [KEYWORD_FIRST_Q]);
    return page === null ? null : { e, page };
  }, SEARCH_FIRST_PAGE_WAIT_MS);
  c.pageId = at.pageId;
  c.entered = true;
  c.afterSeq = at.afterSeq;
  c.empty = 0;
  if (found === null) {
    if (firstTime) return unavailable(r);
    r.ended = 'stalled';
    return;
  }
  if (firstTime && p.type === 'hashtag' && c.tagFound === null) {
    const h = await findInPage(ctx, at, headerOf, SEARCH_HEADER_WAIT_MS);
    if (h !== null) c.tagFound = h.tagFound;
  }
  if (firstTime && found.page.posts.length === 0) {
    c.pages = 1;
    c.warnings += found.page.warnings;
    c.hasNext = found.page.hasMore;
    c.afterSeq = Math.max(c.afterSeq, found.e.seq);
    return endWith(r, 'end', p.type === 'hashtag' && c.tagFound === false ? ErrorCode.HASHTAG_UNAVAILABLE : ErrorCode.EMPTY);
  }
  consumeEntry(r, found.e, found.page);
}

/** Página seguinte que já chegou depois de afterSeq (uma rolagem pode trazer mais de uma; a retomada acha as do buffer). */
async function pending(r: Run): Promise<{ pageId: string; nextSeq: number; hit: { e: NetEntry; page: NonNullable<ReturnType<typeof keywordPage>> } | null }> {
  const pageId = r.c.pageId!;
  let afterSeq = r.c.afterSeq;
  for (let i = 0; i < MAX_SCAN_BATCHES; i++) {
    const res = netResponsesResultSchema.safeParse(await r.ctx.call('net_responses', { afterSeq, pageId, limit: 200 }));
    if (!res.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (res.data.pageId !== pageId) return { pageId: res.data.pageId, nextSeq: res.data.nextSeq, hit: null };
    for (const e of res.data.entries) {
      if (e.kind === 'embedded') continue;
      const page = keywordPage(e, [KEYWORD_NEXT_Q]);
      if (page !== null) return { pageId, nextSeq: res.data.nextSeq, hit: { e, page } };
    }
    afterSeq = res.data.nextSeq;
    if (!res.data.truncated) break;
  }
  return { pageId, nextSeq: afterSeq, hit: null };
}

/** Rola a página de resultados e lê a página que a rolagem traz (a mecânica do job 'posts'). */
async function scrollOnce(r: Run): Promise<void> {
  const { ctx, c } = r;
  const scan = await pending(r);
  // A página mudou (aba recarregada, retomada depois de uma pausa): abre a página de novo e segue sem repetir mídia.
  if (scan.pageId !== c.pageId) return enter(r);
  if (scan.hit !== null) {
    c.wrongPage = 0;
    return consumeEntry(r, scan.hit.e, scan.hit.page);
  }
  if (c.scrolls >= r.maxScrolls) {
    r.ended = 'budget';
    return;
  }
  let raw: unknown;
  try {
    raw = await ctx.call('scroll', { target: 'search_results', steps: SEARCH_SCROLL_STEPS });
  } catch (err) {
    if (budgetEnd(err, ctx.now())) {
      c.code = err.code;
      c.retryAt = err.retryAt;
      r.ended = 'budget';
      return;
    }
    // A aba saiu da página de resultados (um post aberto, outra página): abre de novo; recusado de novo logo depois = 'stalled'.
    if (err instanceof JobInterrupt && err.code === ErrorCode.WRONG_PAGE) {
      c.wrongPage++;
      if (c.wrongPage >= 2) {
        r.ended = 'stalled';
        return;
      }
      return enter(r);
    }
    throw err;
  }
  const sr = scrollResultSchema.safeParse(raw);
  if (!sr.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  c.scrolls++;
  // Aba em segundo plano: a página não redesenha nem pede a próxima. Pausa na hora.
  if (!sr.data.visible && sr.data.moved <= 0) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
  if (sr.data.pageId !== scan.pageId) return;
  // A espera do job posts (sessão 2.9): curta, a longa só antes de declarar a lista parada; uma página que chega depois da
  // espera curta fica no buffer depois de c.afterSeq e é lida por pending no próximo passo.
  const e = await waitFor(ctx, KEYWORD_NEXT_Q, { pageId: scan.pageId, afterSeq: scan.nextSeq }, scrollWaitMs(c.empty));
  c.wrongPage = 0;
  const page = e === null ? null : keywordPage(e, [KEYWORD_NEXT_Q]);
  if (e !== null && page !== null) return consumeEntry(r, e, page);
  if (e !== null) c.afterSeq = Math.max(c.afterSeq, e.seq);
  c.empty++;
  if (c.empty >= POSTS_MAX_EMPTY_SCROLLS) {
    await checkVisible(ctx);
    r.ended = 'stalled';
  }
}

/** Fim da lista neste passo (ou não). Sem nenhum resultado no fim da lista = EMPTY (nada do kind pedido). */
function settle(r: Run): void {
  const { c } = r;
  if (r.finished) return;
  let why = r.ended;
  if (why === null && c.entered && c.hasNext === false) why = 'end';
  if (why === null) return;
  c.stop = why;
  if (c.results.length === 0 && why === 'end' && c.code === null) c.code = ErrorCode.EMPTY;
  r.finished = true;
}

/** Resumo: só números e códigos (nunca o texto da busca, um handle ou uma legenda). */
function summaryOf(r: Run): Record<string, unknown> {
  const { c, p } = r;
  const media = p.type !== 'accounts';
  const results = media ? c.results.length : c.users + c.hashtags;
  const out: Record<string, unknown> = {
    type: p.type,
    ...(p.kind !== undefined ? { kind: p.kind } : {}),
    limit: p.limit,
    results,
    seen: c.seen,
    reels: c.results.filter((x) => x.t === 'r').length,
    carousels: c.results.filter((x) => x.t === 'c').length,
    images: c.results.filter((x) => x.t === 'i').length,
    users: c.users,
    hashtags: c.hashtags,
    pages: c.pages,
    scrolls: c.scrolls,
    maxScrolls: media ? r.maxScrolls : 0,
    warnings: c.warnings,
    stop: c.stop,
  };
  if (c.code !== null) out.code = c.code;
  if (p.type === 'hashtag') out.tagFound = c.tagFound;
  // Como a página de resultados abriu (sessão 2.7): typed (pela caixa) ou url, com o código da volta.
  if (media) {
    out.via = c.via;
    if (c.via === 'url' && c.viaCode !== null) out.viaCode = c.viaCode;
  }
  if (c.retryAt !== null) out.retryAt = c.retryAt;
  return out;
}

function searchStep(r: Run): SearchStep {
  const { c, p } = r;
  return {
    type: p.type,
    query: p.query,
    kind: p.kind ?? null,
    limit: p.limit,
    seen: c.seen,
    resultCount: p.type === 'accounts' ? c.users + c.hashtags : c.results.length,
    stop: r.finished ? c.stop : null,
    code: c.code,
    tagFound: c.tagFound,
    finished: r.finished,
    results: r.rows,
  };
}

export const searchJob: JobType<SearchParams> = {
  type: SEARCH,
  paramsSchema: searchParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    let c: Cursor = { ...START, results: [], others: [] };
    const first = job.cursor === null || job.cursor === undefined;
    if (!first) {
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      c = { ...parsed.data, results: parsed.data.results.map((x) => ({ ...x })), others: [...parsed.data.others] };
    }
    const r: Run = { ctx, p, c, maxScrolls: p.maxScrolls ?? defaultSearchScrolls(p.limit), items: [], rows: [], ended: null, finished: false };
    if (p.type === 'accounts') await accountsStep(r);
    else if (!c.entered) await enter(r);
    else await scrollOnce(r);
    settle(r);
    const results = p.type === 'accounts' ? c.users + c.hashtags : c.results.length;
    return {
      cursor: r.c,
      progress: { done: results, total: p.limit, unit: 'resultados' },
      items: r.items,
      search: searchStep(r),
      ...(r.finished ? { done: summaryOf(r) } : {}),
    };
  },
};

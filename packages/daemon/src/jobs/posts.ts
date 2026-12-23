// Job 'posts' (sessão 2.2, só leitura): os posts de uma conta, rolando a grade (/<handle>/) ou a aba Reels (/<handle>/reels/)
// como pessoa e capturando as páginas que a própria página baixa. Um passo = uma página: a navegação de um estágio (um
// page_view pelo governador) ou uma rolagem (scroll, um list_scroll pelo governador) e a resposta que ela traz.
//
// Estágios, por kind (docs/tools.md, "Tipo posts"):
// - posts: perfil → grade (principal).
// - all:   perfil → grade (principal) → aba Reels (complemento: as views dos reels coletados; pula sem reel coletado).
// - reels: perfil → aba Reels (principal) → grade (complemento: legenda, data, duração e música dos reels coletados).
// O perfil (1º passo) é o do job profile (inexistente, indisponível, privado fechado) e grava a consulta (get_profile fica
// fresco); a 1ª página da grade vem com ele. O principal coleta (dono, fixado/skipPinned, since, untilId, limit); o complemento só
// grava de novo os coletados que aparecem (o Store junta as duas formas pelo id). Itens = o dono e os posts do resultado, na
// ordem em que apareceram. Resumo só com números e códigos: nenhum handle, legenda ou id.
import {
  ErrorCode, POSTS_KINDS, POSTS_MAX_LIMIT, POSTS_MAX_SCROLLS, POSTS_STOPS, igStatusResultSchema, netResponsesResultSchema, profileHandle,
  scrollResultSchema,
} from '@insta/shared';
import type { NetEntry, PostsKind, PostsStop, ScrollTarget } from '@insta/shared';
import { childrenMissing, postTypeOf, viewsOf } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN, USER_ID_PATTERN } from '../db/store';
import { rowChildrenMissing, rowViews } from '../post-rows';
import { closedTo, latestInBuffer, matchesNet, missingCode, navigateFresh, pageOf, postsOf, profileOf, sameHandle, waitFor } from './capture';
import type { NetMatch } from './capture';
import { PROFILE_POSTS_WAIT_MS, PROFILE_QUERY_WAIT_MS } from './profile';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

export const POSTS = 'posts';

/**
 * Espera pela página seguinte depois de uma rolagem (sessão 2.9: a página chega de 0,1 a 1,5 s depois da rolagem, visto no log;
 * uma que chega depois disto é achada no buffer no começo do passo seguinte, sem outra rolagem).
 */
export const POSTS_PAGE_WAIT_MS = 3_000;
/** Espera mais longa antes de declarar a lista parada: na rolagem que seria a POSTS_MAX_EMPTY_SCROLLS-ésima vazia seguida. */
export const POSTS_STALL_WAIT_MS = 10_000;
/** Espera pela 1ª página da aba Reels depois de navegar até ela. */
export const POSTS_REELS_WAIT_MS = 20_000;
/** Rolagens seguidas sem página nova antes de perguntar à aba (visível = a lista parou: 'stalled'). */
export const POSTS_MAX_EMPTY_SCROLLS = 3;
/** Recusas por orçamento (governador ou guarda local): o job termina com o que tem em vez de esperar (ver budgetEnd). */
export const POSTS_BUDGET_CODES: readonly string[] = [ErrorCode.BUDGET_EXHAUSTED, ErrorCode.LOCAL_CAP];
/**
 * BUDGET_EXHAUSTED com retryAt até aqui à frente é o teto por hora: o job espera (waiting, o runner volta sozinho). Mais
 * longe (o teto do dia) ou sem prazo, ou LOCAL_CAP: termina com 'budget'.
 */
export const POSTS_BUDGET_WAIT_MAX_MS = 3_600_000;
/** Lotes de net_responses ao procurar páginas que já chegaram. */
const MAX_SCAN_BATCHES = 20;
/** Fixados pulados guardados no cursor (para não contar duas vezes; são poucos por aba). */
const MAX_SKIPPED_IDS = 50;

export type Tab = 'grid' | 'reels';
export interface TabSpec {
  /** Consulta da 1ª página (ao abrir a aba) e das seguintes (uma por rolagem). */
  first: string;
  next: string;
  parse: 'timeline' | 'clips' | 'tagged';
  target: ScrollTarget;
  /**
   * Passos de roda por rolagem (sessão 2.9). Grade 2: um passo (700 a 1000 px) é menos que uma página de 12 posts (~4 linhas,
   * 1200 px ou mais) e 1 em 3 rolagens vinha vazia. Aba Reels 1 (5 reels por rolagem, visto ao vivo).
   */
  steps: number;
  /** Caminho depois de /<handle>/. */
  path: string;
  firstWaitMs: number;
}
/** As listas do perfil (também usadas pelo estágio das views do job post, sessão 2.5). */
export const TABS: Record<Tab, TabSpec> = {
  grid: {
    first: 'PolarisProfilePostsQuery', next: 'PolarisProfilePostsTabContentQuery_connection', parse: 'timeline', target: 'profile_grid', steps: 2, path: '',
    firstWaitMs: PROFILE_POSTS_WAIT_MS,
  },
  reels: {
    first: 'PolarisProfileReelsTabContentQuery', next: 'PolarisProfileReelsTabContentQuery_connection', parse: 'clips', target: 'profile_reels',
    steps: 1, path: 'reels/', firstWaitMs: POSTS_REELS_WAIT_MS,
  },
};
const PLANS: Record<PostsKind, { main: Tab; complement: Tab | null }> = {
  posts: { main: 'grid', complement: null },
  all: { main: 'grid', complement: 'reels' },
  reels: { main: 'reels', complement: 'grid' },
};
const PROFILE_Q = 'PolarisProfilePageContentQuery';

export const postsParamsSchema = z
  .object({
    /** Handle válido (como no job profile), gravado em minúsculas. */
    handle: z.string().max(30).refine((h) => profileHandle(h) !== null, 'handle inválido').transform((h) => profileHandle(h)!),
    kind: z.enum(POSTS_KINDS),
    limit: z.number().int().min(1).max(POSTS_MAX_LIMIT),
    /** Epoch em segundos: só posts a partir daqui (onde há data: a grade). */
    since: z.number().int().min(0).max(4_102_444_800).optional(),
    skipPinned: z.boolean().optional(),
    /** Teto de rolagens do job inteiro (padrão: profileMaxScrolls no passo do perfil; sempre vence). */
    maxScrolls: z.number().int().min(1).max(POSTS_MAX_SCROLLS).optional(),
    /**
     * Sessão 3.1 (a releitura do job 'download'): o estágio principal termina (stop 'until') ao coletar este post não fixado ou ao
     * achar o primeiro não fixado com pk menor (passou dele: as listas vão do mais novo ao mais velho). Fixados ficam no topo fora
     * da ordem: nunca encerram. Id do post ('<pk>' ou '<pk>_<dono>').
     */
    untilId: z.string().max(64).regex(POST_ID_PATTERN).optional(),
  })
  .strict();
export type PostsParams = z.infer<typeof postsParamsSchema>;

/**
 * Rolagens padrão: 2 por página esperada de cada estágio (12 posts por página na grade; 5 por rolagem na aba Reels) mais
 * 6 de folga, até POSTS_MAX_SCROLLS. limit 30: posts 12, all e reels 24. O kind reels usa profileMaxScrolls (pelo perfil) desde a
 * sessão 2.9; esta fórmula fica para posts, all e cursores de antes.
 */
export function defaultMaxScrolls(kind: PostsKind, limit: number): number {
  const grid = Math.ceil(limit / 12) * 2;
  const reels = Math.ceil(limit / 5) * 2;
  const n = kind === 'posts' ? grid : grid + reels;
  return Math.min(POSTS_MAX_SCROLLS, n + 6);
}

/** Razão posts/reels do perfil quando não dá para calcular (sem reels contados ou sem o total de posts). */
export const POSTS_UNKNOWN_RATIO = 3;
/** Limites da razão posts/reels usada no teto do kind reels. */
export const POSTS_RATIO_MIN = 1;
export const POSTS_RATIO_MAX = 8;

/**
 * Rolagens padrão pelo perfil (sessão 2.9). No kind reels o complemento (a grade) precisa rolar até os reels mais velhos
 * coletados, e numa conta cheia de carrosséis e imagens eles ficam bem mais fundo na grade: a aba Reels pede
 * ceil(limit / 5) * 2, a grade ceil(limit * razão / 12) * 2, com razão = mediaCount / clipsCount presa em [1, 8] (sem
 * clipsCount ou mediaCount: 3), mais 6, até POSTS_MAX_SCROLLS. Razão 1 dá o mesmo que defaultMaxScrolls. Kinds posts e all:
 * defaultMaxScrolls.
 */
export function profileMaxScrolls(kind: PostsKind, limit: number, mediaCount: number | null, clipsCount: number | null): number {
  if (kind !== 'reels') return defaultMaxScrolls(kind, limit);
  const raw = mediaCount !== null && clipsCount !== null && clipsCount > 0 ? mediaCount / clipsCount : POSTS_UNKNOWN_RATIO;
  const ratio = Math.min(POSTS_RATIO_MAX, Math.max(POSTS_RATIO_MIN, raw));
  const reels = Math.ceil(limit / 5) * 2;
  const grid = Math.ceil((limit * ratio) / 12) * 2;
  return Math.min(POSTS_MAX_SCROLLS, reels + grid + 6);
}

// Marcas de cada post coletado (cursor.posts[].f): o que já se sabe dele neste job.
const F = {
  views: 1, caption: 2, complete: 4, dated: 8,
  /** Fixado quando foi coletado (na aba do estágio principal). */
  pinned: 16,
  /** Pode aparecer no complemento (reel do tipo clips no kind all; todo reel no kind reels). */
  expected: 32,
  /** Já apareceu no complemento. */
  seen: 64,
  /** Data conhecida mais velha que since. */
  old: 128,
} as const;

const count = z.number().int().nonnegative();
const stopSchema = z.enum(POSTS_STOPS);
const cursorSchema = z.object({
  stage: z.enum(['main', 'complement']),
  /** A aba do estágio já foi aberta (navegação feita, 1ª página lida). */
  entered: z.boolean(),
  pageId: z.string().nullable(),
  /** Última resposta lida da página (as páginas seguintes vêm depois dela). */
  afterSeq: count,
  /** has_next_page da última página do estágio. */
  hasNext: z.boolean().nullable(),
  scrolls: count,
  /** Rolagens seguidas sem página nova. */
  empty: count,
  pages: count,
  warnings: count,
  userId: z.string().nullable(),
  /** Coletados, na ordem: id, tipo (r reel, c carrossel, i imagem) e marcas (F). */
  posts: z.array(z.object({ id: z.string().max(64), t: z.enum(['r', 'c', 'i']), f: count })).max(POSTS_MAX_LIMIT),
  skippedPinned: count,
  skipped: z.array(z.string().max(64)).max(MAX_SKIPPED_IDS),
  stop: stopSchema.nullable(),
  complementStop: stopSchema.nullable(),
  code: z.string().max(64).nullable(),
  /** scroll recusado com WRONG_PAGE desde a última página lida (a 2ª seguida encerra o estágio com 'stalled'). */
  wrongPage: count.optional(),
  /** Quando o orçamento que encerrou o job volta (epoch ms; retryAt da recusa), se o governador disse. */
  retryAt: count.nullable().optional(),
  /**
   * Teto de rolagens calculado no passo do perfil quando params.maxScrolls não veio (profileMaxScrolls, sessão 2.9). Cursor
   * antigo, sem o campo: defaultMaxScrolls.
   */
  maxScrolls: z.number().int().min(1).max(POSTS_MAX_SCROLLS).optional(),
});
type Cursor = z.infer<typeof cursorSchema>;
type Ref = Cursor['posts'][number];

const START: Cursor = {
  stage: 'main', entered: false, pageId: null, afterSeq: 0, hasNext: null, scrolls: 0, empty: 0, pages: 0, warnings: 0, userId: null,
  posts: [], skippedPinned: 0, skipped: [], stop: null, complementStop: null, code: null, retryAt: null,
};

/** Estado de um passo: o cursor (cópia), os itens e o fim do estágio, quando houver. */
interface Run {
  ctx: StepContext;
  p: PostsParams;
  c: Cursor;
  maxScrolls: number;
  items: JobItem[];
  lookups: ProfileLookup[];
  /** O estágio atual acabou neste passo (e por quê). */
  ended: PostsStop | null;
  /** O job acabou. */
  finished: boolean;
}

const role = (r: Run) => r.c.stage;
const tabOf = (r: Run): Tab => (r.c.stage === 'main' ? PLANS[r.p.kind].main : PLANS[r.p.kind].complement!);
const urlOf = (handle: string, tab: Tab) => 'https://www.instagram.com/' + handle + '/' + TABS[tab].path;
const typeChar = (p: Post): Ref['t'] => ({ reel: 'r', carousel: 'c', image: 'i' } as const)[postTypeOf(p)];
/**
 * Recusa por orçamento que termina o job: LOCAL_CAP, ou BUDGET_EXHAUSTED sem prazo ou com prazo além de
 * POSTS_BUDGET_WAIT_MAX_MS (o teto do dia). O teto por hora (prazo perto) segue o runner: waiting, e o job continua sozinho.
 */
export function budgetEnd(err: unknown, now: number): err is JobInterrupt {
  if (!(err instanceof JobInterrupt) || !POSTS_BUDGET_CODES.includes(err.code)) return false;
  if (err.code === ErrorCode.LOCAL_CAP) return true;
  return err.retryAt === null || err.retryAt > now + POSTS_BUDGET_WAIT_MAX_MS;
}

/** Termina o estágio pelo orçamento com o código e o prazo da recusa. */
function endByBudget(r: Run, err: JobInterrupt): void {
  r.c.code = err.code;
  r.c.retryAt = err.retryAt;
  r.ended = 'budget';
}

/** pk de um id de post ('<pk>' ou '<pk>_<dono>'), para comparar a ordem (maior = mais novo). */
const pkOf = (id: string): bigint => BigInt(id.split('_')[0]!);

/** O que esta resposta diz do post (marcas F que ela traz). */
function factsOf(post: Post, since: number | undefined): number {
  let f = 0;
  if (viewsOf(post) !== null) f |= F.views;
  if (post.caption !== null) f |= F.caption;
  if (!childrenMissing(post)) f |= F.complete;
  if (post.takenAt !== null) {
    f |= F.dated;
    if (since !== undefined && post.takenAt < since) f |= F.old;
  }
  return f;
}

/** Coletado que o complemento espera ver: no kind all, os reels (clips) da grade; no kind reels, todos (reels da aba). */
function expectedIn(kind: PostsKind, post: Post): boolean {
  if (kind === 'reels') return true;
  if (kind === 'all') return postTypeOf(post) === 'reel' && (post.productType === 'clips' || post.productType === null);
  return false;
}

/**
 * O complemento já viu o que podia ver: todos os esperados, ou o último esperado não fixado (o mais velho: as duas listas
 * vêm da mais nova para a mais velha, então um esperado mais novo que ainda não apareceu não está nesta aba).
 */
function covered(c: Cursor): boolean {
  const expected = c.posts.filter((r) => (r.f & F.expected) !== 0);
  if (expected.every((r) => (r.f & F.seen) !== 0)) return true;
  const last = expected.filter((r) => (r.f & F.pinned) === 0).at(-1);
  return last !== undefined && (last.f & F.seen) !== 0;
}

/**
 * O complemento passou dos esperados que faltam (sessão 2.9): todos os não fixados da página (com id) têm pk menor que o menor
 * pk entre os esperados não fixados que ainda não apareceram. A lista vai do mais novo ao mais velho, então os que faltam não
 * estão nela; a página inteira precisa ser mais velha (uma inversão de ordem dentro dela não encerra). Página só com
 * fixados, ou nenhum esperado não fixado faltando: false.
 */
function passed(c: Cursor, posts: readonly Post[]): boolean {
  const missing = c.posts.filter((x) => (x.f & F.expected) !== 0 && (x.f & F.seen) === 0 && (x.f & F.pinned) === 0).map((x) => pkOf(x.id));
  if (missing.length === 0) return false;
  const oldest = missing.reduce((a, b) => (b < a ? b : a));
  const pks = posts.filter((p) => p.isPinned !== true && p.id !== null && POST_ID_PATTERN.test(p.id)).map((p) => pkOf(p.id!));
  return pks.length > 0 && pks.every((pk) => pk < oldest);
}

/**
 * A grade (complemento do kind reels) passou de since: os esperados não fixados que ainda não apareceram e vêm depois do
 * último que apareceu, na ordem coletada (a aba Reels vai do mais novo ao mais velho), são mais velhos que since (F.old).
 */
function markOlder(c: Cursor): void {
  let last = -1;
  c.posts.forEach((x, i) => {
    if ((x.f & F.seen) !== 0) last = i;
  });
  for (const x of c.posts.slice(last + 1)) {
    if ((x.f & F.expected) !== 0 && (x.f & F.seen) === 0 && (x.f & F.pinned) === 0) x.f |= F.old;
  }
}

/**
 * Marcas de cada post do resultado pelo cursor do job (validado): pinned = fixado na lista do estágio principal quando foi
 * coletado; old = mais velho que since (data vista, ou depois do último que a grade mostrou antes de since). null = cursor
 * ausente ou fora do formato. Usado por posts_list.
 */
export function resultMarks(cursor: unknown): Map<string, { pinned: boolean; old: boolean }> | null {
  const parsed = cursorSchema.safeParse(cursor);
  if (!parsed.success) return null;
  return new Map(parsed.data.posts.map((x) => [x.id, { pinned: (x.f & F.pinned) !== 0, old: (x.f & F.old) !== 0 }]));
}

/** Uma página do estágio atual: coleta (principal) ou completa (complemento). */
function consume(r: Run, posts: Post[], hasMore: boolean | null, warnings: number): void {
  const { c, p } = r;
  c.pages++;
  c.warnings += warnings;
  c.hasNext = hasMore;
  const tab = tabOf(r);
  for (const post of posts) {
    const id = post.id;
    if (id === null || !POST_ID_PATTERN.test(id)) continue;
    const pinned = post.isPinned === true;
    const ref = c.posts.find((x) => x.id === id);
    if (role(r) === 'main') {
      if (ref || c.skipped.includes(id)) continue;
      if (pinned && p.skipPinned === true) {
        c.skippedPinned++;
        if (c.skipped.length < MAX_SKIPPED_IDS) c.skipped.push(id);
        continue;
      }
      if (p.since !== undefined && post.takenAt !== null && post.takenAt < p.since) {
        // Fixado velho fica no topo: só é pulado. O primeiro não fixado mais velho que since encerra a coleta.
        if (pinned) continue;
        r.ended = 'since';
        return;
      }
      if (tab === 'reels' && postTypeOf(post) !== 'reel') continue;
      // untilId (sessão 3.1): o primeiro não fixado mais velho que o pedido encerra a coleta sem entrar (passou dele).
      if (p.untilId !== undefined && !pinned && pkOf(id) < pkOf(p.untilId)) {
        r.ended = 'until';
        return;
      }
      c.posts.push({ id, t: typeChar(post), f: factsOf(post, p.since) | (pinned ? F.pinned : 0) | (expectedIn(p.kind, post) ? F.expected : 0) });
      r.items.push({ kind: 'post', post });
      if (p.untilId !== undefined && !pinned && pkOf(id) === pkOf(p.untilId)) {
        r.ended = 'until';
        return;
      }
      if (c.posts.length >= p.limit) {
        r.ended = 'limit';
        return;
      }
    } else {
      if (ref) {
        if ((ref.f & F.seen) === 0) r.items.push({ kind: 'post', post });
        ref.f |= F.seen | factsOf(post, p.since);
      }
      if (tab === 'grid' && p.since !== undefined && !pinned && post.takenAt !== null && post.takenAt < p.since) {
        markOlder(c);
        r.ended = 'since';
        return;
      }
      if (covered(c)) {
        r.ended = 'covered';
        return;
      }
    }
  }
  // Complemento: a página inteira já é mais velha que os esperados que faltam (eles ficam sem data; o chamador usa get_post).
  if (role(r) === 'complement' && passed(c, posts)) r.ended = 'covered';
}

/** Depois de três rolagens vazias: aba escondida pausa (TAB_HIDDEN); sem extensão, aba ou login, o código. */
export async function checkVisible(ctx: StepContext): Promise<void> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  if (!st.data.extensionConnected) throw new JobInterrupt(ErrorCode.EXTENSION_NOT_CONNECTED);
  if (!st.data.tabOpen) throw new JobInterrupt(ErrorCode.NO_IG_TAB);
  if (!st.data.loggedIn) throw new JobInterrupt(ErrorCode.NOT_LOGGED_IN);
  if (st.data.visible === false) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
}

const ownedBy = (r: Run, tab: Tab) => (e: NetEntry): boolean => r.c.userId !== null && pageOf(postsOf(e, TABS[tab].parse).posts, r.c.userId);

function consumeEntry(r: Run, e: NetEntry): void {
  const page = postsOf(e, TABS[tabOf(r)].parse);
  r.c.afterSeq = Math.max(r.c.afterSeq, e.seq);
  r.c.empty = 0;
  consume(r, page.posts ?? [], page.hasMore, page.warnings);
}

// Rolagem de uma lista do perfil (grade ou aba Reels), comum ao job posts e ao estágio das views do job post (sessão 2.5) --

/** Estado da rolagem de uma lista, no cursor do job (o chamador o guarda e o reinicia ao abrir a lista). */
export interface ListState {
  pageId: string | null;
  /** Última resposta lida da página (as páginas seguintes vêm depois dela). */
  afterSeq: number;
  /** Rolagens seguidas sem página nova. */
  empty: number;
  /** Rolagens feitas (o teto é do chamador). */
  scrolls: number;
  /** scroll recusado com WRONG_PAGE desde a última página lida. */
  wrongPage?: number | undefined;
}

/**
 * O que uma rolagem deu: page = uma página da lista (já marcada como lida em s; o chamador a consome); reenter = abrir a
 * lista de novo (a página mudou, ou WRONG_PAGE pela 1ª vez); ceiling = o teto de rolagens do chamador; budget = recusa por
 * orçamento que termina (budgetEnd); stalled = a lista parou (3 rolagens vazias com a aba visível, ou WRONG_PAGE de novo logo
 * depois de abrir); none = nada neste passo (rolagem vazia, ou a página trocou durante a rolagem); atBottom = a
 * lista estava no fim.
 */
export type ScrollOutcome =
  | { kind: 'page'; entry: NetEntry }
  | { kind: 'reenter' }
  | { kind: 'ceiling' }
  | { kind: 'budget'; err: JobInterrupt }
  | { kind: 'stalled' }
  | { kind: 'none'; atBottom: boolean };

/**
 * Abre uma lista (navegação: um page_view pelo governador) e acha a 1ª página: do buffer da página (cache do Relay) ou a que
 * chegar. As recusas da navegação sobem para o chamador.
 */
export async function openList(ctx: StepContext, url: string, spec: TabSpec, owned: (e: NetEntry) => boolean): Promise<{ pageId: string; entry: NetEntry | null }> {
  const at = await navigateFresh(ctx, url);
  let e = await latestInBuffer(ctx, at.pageId, spec.first, owned);
  if (e === null) {
    const w = await waitFor(ctx, spec.first, at, spec.firstWaitMs);
    e = w !== null && owned(w) ? w : null;
  }
  return { pageId: at.pageId, entry: e };
}

/** Espera pela página depois de uma rolagem, com empty rolagens vazias seguidas antes dela (job posts, views e search). */
export function scrollWaitMs(empty: number): number {
  return empty + 1 >= POSTS_MAX_EMPTY_SCROLLS ? POSTS_STALL_WAIT_MS : POSTS_PAGE_WAIT_MS;
}

/** Página da lista que já chegou depois de afterSeq (uma rolagem pode trazer mais de uma; a retomada acha as do buffer). */
async function pending(ctx: StepContext, s: ListState, next: NetMatch, owned: (e: NetEntry) => boolean): Promise<{ pageId: string; nextSeq: number; entry: NetEntry | null }> {
  const pageId = s.pageId!;
  let afterSeq = s.afterSeq;
  for (let i = 0; i < MAX_SCAN_BATCHES; i++) {
    const res = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq, pageId, limit: 200 }));
    if (!res.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (res.data.pageId !== pageId) return { pageId: res.data.pageId, nextSeq: res.data.nextSeq, entry: null };
    for (const e of res.data.entries) if (matchesNet(e, next) && owned(e)) return { pageId, nextSeq: res.data.nextSeq, entry: e };
    afterSeq = res.data.nextSeq;
    if (!res.data.truncated) break;
  }
  return { pageId, nextSeq: afterSeq, entry: null };
}

/**
 * Uma rolagem da lista aberta (s.pageId), como pessoa: primeiro as páginas que já chegaram; depois, abaixo do teto, scroll
 * (uma licença da classe do alvo pelo governador) e a espera pela página seguinte. Atualiza s (afterSeq, empty, scrolls, wrongPage).
 */
export async function scrollList(
  ctx: StepContext, s: ListState, spec: Pick<TabSpec, 'target' | 'steps'> & { next: NetMatch }, owned: (e: NetEntry) => boolean, maxScrolls: number,
): Promise<ScrollOutcome> {
  const page = (e: NetEntry): ScrollOutcome => {
    s.afterSeq = Math.max(s.afterSeq, e.seq);
    s.empty = 0;
    return { kind: 'page', entry: e };
  };
  const scan = await pending(ctx, s, spec.next, owned);
  // A página mudou (aba recarregada, retomada depois de uma pausa): abre a lista de novo e segue deduplicando.
  if (scan.pageId !== s.pageId) return { kind: 'reenter' };
  if (scan.entry !== null) {
    s.wrongPage = 0;
    return page(scan.entry);
  }
  if (s.scrolls >= maxScrolls) return { kind: 'ceiling' };
  let raw: unknown;
  try {
    raw = await ctx.call('scroll', { target: spec.target, steps: spec.steps });
  } catch (err) {
    if (budgetEnd(err, ctx.now())) return { kind: 'budget', err };
    // A aba não está na lista (um post aberto, outra aba): abre a lista de novo, como numa página nova. Recusado de novo logo
    // depois de abrir: a lista não está onde se espera; para em vez de navegar em laço.
    if (err instanceof JobInterrupt && err.code === ErrorCode.WRONG_PAGE) {
      s.wrongPage = (s.wrongPage ?? 0) + 1;
      return s.wrongPage >= 2 ? { kind: 'stalled' } : { kind: 'reenter' };
    }
    throw err;
  }
  const sr = scrollResultSchema.safeParse(raw);
  if (!sr.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  s.scrolls++;
  // Aba em segundo plano: a página não redesenha nem pede a próxima (visto ao vivo). Pausa na hora.
  if (!sr.data.visible && sr.data.moved <= 0) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
  // A página trocou durante a rolagem: o próximo passo abre a lista de novo.
  if (sr.data.pageId !== scan.pageId) return { kind: 'none', atBottom: false };
  // Espera curta; a longa só na rolagem que, vazia, declararia a lista parada. Uma página que chega depois da espera curta
  // fica no buffer depois de s.afterSeq (que não anda numa rolagem vazia) e é lida por pending no próximo passo.
  const e = await waitFor(ctx, spec.next, { pageId: scan.pageId, afterSeq: scan.nextSeq }, scrollWaitMs(s.empty));
  s.wrongPage = 0;
  if (e !== null && owned(e)) return page(e);
  if (e !== null) s.afterSeq = Math.max(s.afterSeq, e.seq);
  s.empty++;
  if (s.empty >= POSTS_MAX_EMPTY_SCROLLS) {
    await checkVisible(ctx);
    return { kind: 'stalled' };
  }
  return { kind: 'none', atBottom: sr.data.atBottom };
}

/** Abre a aba do estágio (navegação) e lê a 1ª página: do buffer da página (cache do Relay) ou a que chegar. */
async function enter(r: Run): Promise<void> {
  const tab = tabOf(r);
  let opened;
  try {
    opened = await openList(r.ctx, urlOf(r.p.handle, tab), TABS[tab], ownedBy(r, tab));
  } catch (err) {
    // No complemento, recusa por orçamento termina com o que tem.
    if (role(r) === 'complement' && budgetEnd(err, r.ctx.now())) {
      endByBudget(r, err);
      return;
    }
    throw err;
  }
  r.c.pageId = opened.pageId;
  r.c.entered = true;
  r.c.afterSeq = 0;
  r.c.empty = 0;
  if (opened.entry === null) {
    r.ended = 'stalled';
    return;
  }
  consumeEntry(r, opened.entry);
}

/** Rola a aba do estágio e lê a página que a rolagem traz. */
async function scrollOnce(r: Run): Promise<void> {
  const tab = tabOf(r);
  const out = await scrollList(r.ctx, r.c, TABS[tab], ownedBy(r, tab), r.maxScrolls);
  if (out.kind === 'page') return consumeEntry(r, out.entry);
  if (out.kind === 'reenter') return enter(r);
  if (out.kind === 'ceiling') r.ended = 'budget';
  else if (out.kind === 'budget') endByBudget(r, out.err);
  else if (out.kind === 'stalled') r.ended = 'stalled';
}

/** Primeiro passo: o perfil (como o job profile) e a 1ª página da grade. */
async function profileStep(r: Run): Promise<void> {
  const { ctx, p, c } = r;
  const handle = p.handle;
  const at = await navigateFresh(ctx, urlOf(handle, 'grid'));
  let prof = profileOf(await waitFor(ctx, PROFILE_Q, at, PROFILE_QUERY_WAIT_MS));
  if (!sameHandle(prof.user, handle)) {
    prof = profileOf(await latestInBuffer(ctx, at.pageId, PROFILE_Q, (e) => sameHandle(profileOf(e).user, handle)));
  }
  const user = sameHandle(prof.user, handle) && prof.user!.id !== null && USER_ID_PATTERN.test(prof.user!.id) ? prof.user! : null;
  c.pageId = at.pageId;
  if (user === null) {
    const code = await missingCode(ctx);
    r.lookups.push({ handle, userId: null, code });
    c.code = code;
    c.stop = code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable';
    r.finished = true;
    return;
  }
  c.userId = user.id!;
  c.warnings += prof.warnings;
  r.items.push({ kind: 'user', user });
  if (closedTo(user)) {
    r.lookups.push({ handle, userId: c.userId, code: ErrorCode.PRIVATE });
    c.code = ErrorCode.PRIVATE;
    c.stop = 'private';
    r.finished = true;
    return;
  }
  r.lookups.push({ handle, userId: c.userId, code: null });
  if (p.maxScrolls === undefined) {
    c.maxScrolls = profileMaxScrolls(p.kind, p.limit, user.mediaCount, user.clipsCount);
    r.maxScrolls = c.maxScrolls;
  }
  if (PLANS[p.kind].main === 'reels') {
    // A 1ª página da grade fica no buffer da página: o complemento a acha lá. Sem reels no perfil, nada a rolar.
    if (user.clipsCount === 0) r.ended = 'end';
    return;
  }
  const owned = ownedBy(r, 'grid');
  let e = await waitFor(ctx, TABS.grid.first, at, PROFILE_POSTS_WAIT_MS);
  if (e === null || !owned(e)) e = await latestInBuffer(ctx, at.pageId, TABS.grid.first, owned);
  c.entered = true;
  if (e === null) {
    r.ended = 'stalled';
    return;
  }
  consumeEntry(r, e);
}

/** Fim do estágio (ou não): passa ao complemento, ou termina o job. */
function settle(r: Run): void {
  const { c } = r;
  if (r.finished) return;
  let why = r.ended;
  if (why === null && c.entered && c.hasNext === false) why = 'end';
  if (why === null) return;
  if (c.stage === 'main') {
    c.stop = why;
    const next = PLANS[r.p.kind].complement;
    // Orçamento esgotado termina o job; sem coletado que o complemento possa completar, ele é pulado.
    if (why !== 'budget' && next !== null && c.posts.some((x) => (x.f & F.expected) !== 0)) {
      Object.assign(c, { stage: 'complement', entered: false, hasNext: null, empty: 0 });
      return;
    }
  } else c.complementStop = why;
  r.finished = true;
}

/** Resumo: só números e códigos. As marcas do job somadas ao que o banco já sabia (leituras de antes). */
function summaryOf(r: Run): Record<string, unknown> {
  const { c, p } = r;
  const flags = new Map(c.posts.map((x) => [x.id, x.f]));
  for (const row of r.ctx.read.postsByIds(c.posts.map((x) => x.id))) {
    let f = 0;
    if (rowViews(row) !== null) f |= F.views;
    if (row.caption !== null) f |= F.caption;
    if (!rowChildrenMissing(row, r.ctx.read.getMedia(row.id))) f |= F.complete;
    if (row.taken_at !== null) {
      f |= F.dated;
      if (p.since !== undefined && row.taken_at < p.since) f |= F.old;
    }
    flags.set(row.id, (flags.get(row.id) ?? 0) | f);
  }
  const has = (x: Ref, bit: number) => ((flags.get(x.id) ?? 0) & bit) !== 0;
  const withViews = c.posts.filter((x) => has(x, F.views)).length;
  const out: Record<string, unknown> = {
    kind: p.kind,
    limit: p.limit,
    collected: c.posts.length,
    reels: c.posts.filter((x) => x.t === 'r').length,
    carousels: c.posts.filter((x) => x.t === 'c').length,
    images: c.posts.filter((x) => x.t === 'i').length,
    withViews,
    withoutViews: c.posts.length - withViews,
    withCaption: c.posts.filter((x) => has(x, F.caption)).length,
    childrenMissing: c.posts.filter((x) => x.t === 'c' && !has(x, F.complete)).length,
    skippedPinned: c.skippedPinned,
    // Sem data e sem saber se é mais velho que since (os marcados old saem do resultado e contam em olderThanSince).
    undated: c.posts.filter((x) => !has(x, F.dated) && !has(x, F.old)).length,
    ...(p.since !== undefined ? { olderThanSince: c.posts.filter((x) => has(x, F.old)).length } : {}),
    pages: c.pages,
    scrolls: c.scrolls,
    maxScrolls: r.maxScrolls,
    warnings: c.warnings,
    stop: c.stop,
  };
  if (c.complementStop !== null) out.complementStop = c.complementStop;
  if (c.code !== null) out.code = c.code;
  if (typeof c.retryAt === 'number') out.retryAt = c.retryAt;
  return out;
}

export const postsJob: JobType<PostsParams> = {
  type: POSTS,
  paramsSchema: postsParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    let c: Cursor = { ...START, posts: [], skipped: [] };
    const first = job.cursor === null || job.cursor === undefined;
    if (!first) {
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      c = { ...parsed.data, posts: parsed.data.posts.map((x) => ({ ...x })), skipped: [...parsed.data.skipped] };
    }
    const r: Run = {
      ctx, p, c, maxScrolls: p.maxScrolls ?? c.maxScrolls ?? defaultMaxScrolls(p.kind, p.limit), items: [], lookups: [], ended: null, finished: false,
    };
    if (first) await profileStep(r);
    else if (c.userId === null) throw new JobInterrupt(ErrorCode.INTERNAL);
    else if (!c.entered) await enter(r);
    else await scrollOnce(r);
    settle(r);
    return {
      cursor: r.c,
      progress: { done: r.c.posts.length, total: p.limit, unit: 'posts' },
      items: r.items,
      ...(r.lookups.length > 0 ? { lookups: r.lookups } : {}),
      ...(r.finished ? { done: summaryOf(r) } : {}),
    };
  },
};

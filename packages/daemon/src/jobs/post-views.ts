// Estágio das views do job 'post' (sessão 2.5): o post aberto por /p/ não traz as views de um reel; elas só vêm da aba Reels
// do dono (play_count). Com params.views, depois das leituras por /p/, o job agrupa por dono os reels pedidos que ainda não
// têm views (ou, com viewsMaxAgeMs, que as têm velhas) e faz **uma visita** à aba Reels de cada dono (/<handle>/reels/, um
// page_view pelo governador), rolando como o job posts (a mesma rolagem, consultas e parsers: scrollList em posts.ts; cada
// rolagem um list_scroll) até achar todos, passar do pk mais velho pedido (os ids crescem com o tempo), o fim da lista ou o
// teto. Grava só os reels pedidos que aparecem (a forma da aba Reels traz play_count; o Store junta pelo id e não apaga
// legenda nem data). Cursor com ids e o id do dono; resumo só com contagens e códigos (nenhum handle, shortcode ou id).
import { VIEWS_MAX_SCROLLS, profileHandle } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import type { Post } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN, USER_ID_PATTERN } from '../db/store';
import type { PostRow } from '../db/store';
import { rowViews } from '../post-rows';
import { pageOf, postsOf } from './capture';
import { TABS, budgetEnd, openList, scrollList } from './posts';
import type { JobInterrupt, JobItem, StepContext } from './types';

/** Por que a busca num dono parou. */
export const VIEWS_STOPS = ['covered', 'passed', 'end', 'budget', 'stalled'] as const;
export type ViewsStop = (typeof VIEWS_STOPS)[number];
/** Reels que a aba Reels carrega por rolagem (como no defaultMaxScrolls do job posts). */
export const VIEWS_REELS_PER_SCROLL = 5;
/** Rolagens por página esperada (como no defaultMaxScrolls: a página às vezes só chega na 2ª). */
export const VIEWS_SCROLLS_PER_PAGE = 2;
/** Folga do teto de cada dono, somada à estimativa. */
export const VIEWS_SCROLL_SLACK = 4;
/** Teto de um dono quando a 1ª página não permite estimar (menos de 2 reels não fixados) e há mais páginas. */
export const VIEWS_FALLBACK_SCROLLS = 6;
/** Reels por job no estágio das views (o tamanho de params.views). */
const MAX_REELS = 30;

const count = z.number().int().nonnegative();
const idSchema = z.string().max(64).regex(POST_ID_PATTERN);
const ownerSchema = z.object({
  userId: z.string().max(32).regex(USER_ID_PATTERN),
  /** Ids dos reels pedidos deste dono e dos já achados. */
  want: z.array(idSchema).max(MAX_REELS),
  found: z.array(idSchema).max(MAX_REELS),
  stop: z.enum(VIEWS_STOPS).nullable(),
  /** Teto de rolagens deste dono, estimado na 1ª página; null = ainda não. */
  max: count.nullable(),
});
type Owner = z.infer<typeof ownerSchema>;
export const viewsCursorSchema = z.object({
  owners: z.array(ownerSchema).max(MAX_REELS),
  /** Dono atual (índice em owners). */
  o: count,
  /** A aba Reels do dono atual está aberta (navegação feita). */
  entered: z.boolean(),
  /** Rolagem da aba do dono atual (scrolls: deste dono). */
  list: z.object({ pageId: z.string().nullable(), afterSeq: count, empty: count, scrolls: count, wrongPage: count.optional() }),
  requested: count,
  reels: count,
  /** Pedidos que não são reels (imagem, carrossel). */
  notReels: count,
  /** Pedidos sem post no banco (não lidos, inexistentes). */
  unknown: count,
  /** Vídeos que não são clips (não aparecem na aba Reels). */
  notInTab: count,
  /** Reels que já tinham views (e não velhas, com viewsMaxAgeMs). */
  withViews: count,
  /** Reels sem dono com username no banco (não há aba a abrir). */
  noHandle: count,
  visits: count,
  scrolls: count,
  pages: count,
  warnings: count,
  /** Recusa por orçamento que encerrou o estágio (code e retryAt da recusa). */
  code: z.string().max(64).nullable(),
  retryAt: count.nullable(),
});
export type ViewsCursor = z.infer<typeof viewsCursorSchema>;

const pkOf = (id: string): bigint => BigInt(id.split('_')[0]!);
function postPk(p: Post): bigint | null {
  const pk = p.pk ?? (p.id !== null ? p.id.split('_')[0]! : null);
  return pk !== null && /^[0-9]{1,32}$/.test(pk) ? BigInt(pk) : null;
}

/** O reel precisa de views: sem nenhuma, ou (com maxAgeMs) lidas há mais que isso ou sem data. */
function needsViews(row: PostRow, maxAgeMs: number | undefined, now: number): boolean {
  if (rowViews(row) === null) return true;
  return maxAgeMs !== undefined && (row.views_read_at === null || now - row.views_read_at > maxAgeMs);
}

/** O plano, do banco (depois das leituras por /p/): os reels a completar agrupados por dono, na ordem em que aparecem. */
function plan(ctx: StepContext, views: readonly string[], maxAgeMs: number | undefined): ViewsCursor {
  const v: ViewsCursor = {
    owners: [], o: 0, entered: false, list: { pageId: null, afterSeq: 0, empty: 0, scrolls: 0 }, requested: views.length, reels: 0, notReels: 0,
    unknown: 0, notInTab: 0, withViews: 0, noHandle: 0, visits: 0, scrolls: 0, pages: 0, warnings: 0, code: null, retryAt: null,
  };
  const rows = new Map(ctx.read.postsByShortcodes(views).map((r) => [r.shortcode, r]));
  const now = ctx.now();
  const seen = new Set<string>();
  for (const sc of views) {
    const row = rows.get(sc);
    if (!row || !POST_ID_PATTERN.test(row.id)) v.unknown++;
    else if (row.media_type !== 'video') v.notReels++;
    // Vídeo que não é clips (IGTV, vídeo do feed antigo) não aparece na aba Reels.
    else if (row.product_type !== null && row.product_type !== 'clips') v.notInTab++;
    else if (!needsViews(row, maxAgeMs, now)) v.withViews++;
    else if (row.owner_id === null || !USER_ID_PATTERN.test(row.owner_id) || profileHandle(ctx.read.getUser(row.owner_id)?.username ?? '') === null) v.noHandle++;
    else if (!seen.has(row.id)) {
      seen.add(row.id);
      v.reels++;
      let owner = v.owners.find((x) => x.userId === row.owner_id);
      if (!owner) {
        owner = { userId: row.owner_id, want: [], found: [], stop: null, max: null };
        v.owners.push(owner);
      }
      owner.want.push(row.id);
    }
  }
  return v;
}

/**
 * Teto de rolagens de um dono, pela 1ª página: o passo médio de pk entre os reels não fixados dela, quantos reels faltam até
 * o pk mais velho pedido e, a VIEWS_REELS_PER_SCROLL por rolagem, VIEWS_SCROLLS_PER_PAGE rolagens por página mais
 * VIEWS_SCROLL_SLACK. Menos de 2 não fixados: VIEWS_FALLBACK_SCROLLS.
 */
export function viewsCeiling(pagePks: readonly bigint[], oldestWanted: bigint): number {
  if (pagePks.length < 2) return VIEWS_FALLBACK_SCROLLS;
  const max = pagePks.reduce((a, b) => (b > a ? b : a));
  const min = pagePks.reduce((a, b) => (b < a ? b : a));
  const step = (max - min) / BigInt(pagePks.length - 1);
  if (step <= 0n) return VIEWS_FALLBACK_SCROLLS;
  if (oldestWanted >= min) return VIEWS_SCROLL_SLACK;
  const items = (min - oldestWanted + step - 1n) / step;
  const n = items > 10_000n ? 10_000 : Number(items);
  return Math.ceil(n / VIEWS_REELS_PER_SCROLL) * VIEWS_SCROLLS_PER_PAGE + VIEWS_SCROLL_SLACK;
}

const ownedBy = (owner: Owner) => (e: NetEntry): boolean => pageOf(postsOf(e, 'clips').posts, owner.userId);

/** Uma página da aba Reels do dono: grava os reels pedidos que aparecem e decide se para (covered, passed, end). */
function consume(v: ViewsCursor, owner: Owner, e: NetEntry, items: JobItem[]): void {
  const page = postsOf(e, 'clips');
  const posts = page.posts ?? [];
  v.pages++;
  v.warnings += page.warnings;
  for (const post of posts) {
    const id = post.id;
    if (id === null || !owner.want.includes(id) || owner.found.includes(id)) continue;
    owner.found.push(id);
    items.push({ kind: 'post', post });
  }
  const left = owner.want.filter((id) => !owner.found.includes(id));
  if (left.length === 0) {
    owner.stop = 'covered';
    return;
  }
  const oldest = left.map(pkOf).reduce((a, b) => (b < a ? b : a));
  // Fixados ficam no topo fora de ordem: só os não fixados dizem onde a lista está.
  const pks = posts.filter((p) => p.isPinned !== true).map(postPk).filter((x): x is bigint => x !== null);
  if (owner.max === null) owner.max = Math.min(viewsCeiling(pks, oldest), Math.max(0, VIEWS_MAX_SCROLLS - v.scrolls));
  if (pks.some((pk) => pk < oldest)) owner.stop = 'passed';
  else if (page.hasMore === false) owner.stop = 'end';
}

/** Recusa por orçamento que não volta logo: o estágio acaba aqui (os donos que faltam também), sem abrir a aba de novo. */
function endByBudget(v: ViewsCursor, err: JobInterrupt): void {
  v.code = err.code;
  v.retryAt = err.retryAt;
  for (const x of v.owners.slice(v.o)) if (x.stop === null) x.stop = 'budget';
}

/** Abre a aba Reels do dono (uma visita) e lê a 1ª página. De novo no mesmo dono (página trocada, WRONG_PAGE): mesmo teto. */
async function enter(ctx: StepContext, v: ViewsCursor, owner: Owner, items: JobItem[]): Promise<void> {
  const handle = profileHandle(ctx.read.getUser(owner.userId)?.username ?? '');
  if (handle === null) {
    owner.stop = 'stalled';
    return;
  }
  let opened;
  try {
    opened = await openList(ctx, 'https://www.instagram.com/' + handle + '/' + TABS.reels.path, TABS.reels, ownedBy(owner));
  } catch (err) {
    if (budgetEnd(err, ctx.now())) return endByBudget(v, err);
    throw err;
  }
  v.visits++;
  v.entered = true;
  Object.assign(v.list, { pageId: opened.pageId, afterSeq: 0, empty: 0 });
  if (opened.entry === null) {
    owner.stop = 'stalled';
    return;
  }
  v.list.afterSeq = Math.max(v.list.afterSeq, opened.entry.seq);
  consume(v, owner, opened.entry, items);
}

/** Uma rolagem na aba Reels do dono (a do job posts), até o teto do dono. */
async function scroll(ctx: StepContext, v: ViewsCursor, owner: Owner, items: JobItem[]): Promise<void> {
  const before = v.list.scrolls;
  const out = await scrollList(ctx, v.list, TABS.reels, ownedBy(owner), owner.max ?? VIEWS_FALLBACK_SCROLLS);
  v.scrolls += v.list.scrolls - before;
  if (out.kind === 'page') consume(v, owner, out.entry, items);
  else if (out.kind === 'reenter') await enter(ctx, v, owner, items);
  else if (out.kind === 'ceiling') owner.stop = 'budget';
  else if (out.kind === 'budget') endByBudget(v, out.err);
  else if (out.kind === 'stalled') owner.stop = 'stalled';
}

/**
 * Um passo do estágio: no primeiro, o plano (só o banco) e a visita ao primeiro dono; depois uma rolagem (ou a visita ao
 * próximo dono) por passo. finished = todos os donos pararam.
 */
export async function viewsStep(
  ctx: StepContext, views: readonly string[], maxAgeMs: number | undefined, prev: ViewsCursor | undefined,
): Promise<{ v: ViewsCursor; items: JobItem[]; finished: boolean }> {
  const v: ViewsCursor = prev ? structuredCloneCursor(prev) : plan(ctx, views, maxAgeMs);
  const items: JobItem[] = [];
  const owner = v.owners[v.o];
  if (owner) {
    if (owner.stop === null) {
      if (!v.entered) await enter(ctx, v, owner, items);
      else await scroll(ctx, v, owner, items);
    }
    if (owner.stop !== null) {
      v.o++;
      // Depois de um orçamento que encerrou, os donos seguintes já estão parados.
      while (v.o < v.owners.length && v.owners[v.o]!.stop !== null) v.o++;
      v.entered = false;
      v.list = { pageId: null, afterSeq: 0, empty: 0, scrolls: 0 };
    }
  }
  return { v, items, finished: v.o >= v.owners.length };
}

function structuredCloneCursor(c: ViewsCursor): ViewsCursor {
  return { ...c, owners: c.owners.map((x) => ({ ...x, want: [...x.want], found: [...x.found] })), list: { ...c.list } };
}

/** Reels pedidos já resolvidos (pulados no plano, ou de donos que pararam): o progresso do estágio. */
export function viewsDone(v: ViewsCursor | undefined): number {
  if (!v) return 0;
  return v.requested - v.owners.filter((x) => x.stop === null).reduce((s, x) => s + x.want.length, 0);
}

/** Bloco views do resumo: só contagens e códigos. */
export function viewsSummary(v: ViewsCursor | undefined, requested: number): Record<string, unknown> {
  if (!v) return { requested, reels: 0 };
  const stops = Object.fromEntries(VIEWS_STOPS.map((s) => [s, v.owners.filter((x) => x.stop === s).length]));
  const found = v.owners.reduce((s, x) => s + x.found.length, 0);
  const out: Record<string, unknown> = {
    requested: v.requested, reels: v.reels, notReels: v.notReels, unknown: v.unknown, notInTab: v.notInTab, withViews: v.withViews,
    noHandle: v.noHandle, owners: v.owners.length, visits: v.visits, found, notFound: v.reels - found, scrolls: v.scrolls,
    maxScrolls: v.owners.reduce((s, x) => s + (x.max ?? 0), 0), pages: v.pages, warnings: v.warnings, stops,
  };
  if (v.code !== null) out.code = v.code;
  if (v.retryAt !== null) out.retryAt = v.retryAt;
  return out;
}

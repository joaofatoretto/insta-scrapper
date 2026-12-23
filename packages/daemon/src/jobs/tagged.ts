// Job 'tagged' (sessão 4.4, só leitura): os posts em que uma conta foi marcada, da aba de marcados (/<handle>/tagged/), rolando
// como pessoa. 1º passo: a página (um page_view) com a consulta do perfil e a 1ª página da lista (PolarisProfileTaggedTabContentQuery);
// depois, uma rolagem por passo (scroll 'profile_tagged', um list_scroll), com a mecânica do job 'posts' (scrollList).
//
// Os posts são de outras contas (o dono de cada um é quem marcou) e a resposta não diz de qual perfil é a lista: quem diz é o
// targetId da captura (findOfVisit). Antes de rolar, confere se a aba ainda está em /<handle>/tagged/ (um job pausado pode voltar com
// ela na lista de outra conta). Itens: o usuário, os posts e uma aresta 'tagged' (usuário → post) por post. A aba não traz data nem visualizações.
// Não grava profile_lookups: esta página não traz a grade, e get_profile ficaria "fresco" sem os últimos posts. Resumo só com
// números e códigos.
import { ErrorCode, TAGGED_MAX_LIMIT, TAGGED_MAX_SCROLLS, igStatusResultSchema, profileHandle, sameDestination } from '@insta/shared';
import type { NetEntry, PostsStop } from '@insta/shared';
import { postTypeOf } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN } from '../db/store';
import { closedTo, findOfVisit, missingCode, postsOf, visitProfile } from './capture';
import { budgetEnd, scrollList } from './posts';
import type { TabSpec } from './posts';
import { PROFILE_QUERY_WAIT_MS } from './profile';
import { JobInterrupt } from './types';
import type { JobItem, JobType, StepContext, StepResult } from './types';

export const TAGGED = 'tagged';

/** A aba de marcados: 12 posts por página; 2 passos de roda por rolagem trazem uma página ou mais (visto ao vivo em 2026-12-22). */
export const TAGGED_TAB: TabSpec = {
  first: 'PolarisProfileTaggedTabContentQuery', next: 'PolarisProfileTaggedTabContentQuery_connection', parse: 'tagged', target: 'profile_tagged',
  steps: 2, path: 'tagged/', firstWaitMs: 20_000,
};

/** Vezes que um job reabre a aba (a página recarregou, ou ela foi para outro lugar) antes de desistir (stalled): cada uma é um page_view. */
export const TAGGED_MAX_REOPENS = 5;

/** Rolagens padrão: 2 por página esperada (12 posts) mais 6 de folga, até TAGGED_MAX_SCROLLS. */
export function defaultTaggedScrolls(limit: number): number {
  return Math.min(TAGGED_MAX_SCROLLS, Math.ceil(limit / 12) * 2 + 6);
}

export const taggedParamsSchema = z
  .object({
    /** Handle válido (como no job profile), gravado em minúsculas. */
    handle: z.string().max(30).refine((h) => profileHandle(h) !== null, 'handle inválido').transform((h) => profileHandle(h)!),
    limit: z.number().int().min(1).max(TAGGED_MAX_LIMIT),
    maxScrolls: z.number().int().min(1).max(TAGGED_MAX_SCROLLS).optional(),
  })
  .strict();
export type TaggedParams = z.infer<typeof taggedParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  userId: z.string().nullable(),
  // ListState de scrollList.
  pageId: z.string().nullable(),
  afterSeq: count,
  empty: count,
  scrolls: count,
  wrongPage: count.optional(),
  reopens: count,
  hasNext: z.boolean().nullable(),
  pages: count,
  warnings: count,
  /** Coletados, na ordem: id e tipo (r reel, c carrossel, i imagem). */
  posts: z.array(z.object({ id: z.string().max(64), t: z.enum(['r', 'c', 'i']) })).max(TAGGED_MAX_LIMIT),
});
type Cursor = z.infer<typeof cursorSchema>;

const START: Cursor = { userId: null, pageId: null, afterSeq: 0, empty: 0, scrolls: 0, reopens: 0, hasNext: null, pages: 0, warnings: 0, posts: [] };
const TYPE = { reel: 'r', carousel: 'c', image: 'i' } as const;

interface End {
  stop: PostsStop;
  code?: string | null;
  retryAt?: number | null;
}

/** Uma página da lista: coleta até limit. */
function consume(c: Cursor, items: JobItem[], e: NetEntry, limit: number): End | null {
  const page = postsOf(e, 'tagged');
  c.afterSeq = Math.max(c.afterSeq, e.seq);
  c.empty = 0;
  c.pages++;
  c.warnings += page.warnings;
  c.hasNext = page.hasMore;
  const known = new Set(c.posts.map((x) => x.id));
  for (const post of page.posts ?? []) {
    if (c.posts.length >= limit) return { stop: 'limit' };
    const id = post.id;
    if (id === null || !POST_ID_PATTERN.test(id) || known.has(id)) continue;
    known.add(id);
    c.posts.push({ id, t: TYPE[postTypeOf(post)] });
    items.push({ kind: 'post', post }, { kind: 'edge', edge: { kind: 'tagged', srcId: c.userId!, dstId: id } });
  }
  if (c.posts.length >= limit) return { stop: 'limit' };
  return c.hasNext === false ? { stop: 'end' } : null;
}

const listOf = (e: NetEntry): Post[] | null => postsOf(e, 'tagged').posts;

/** Abre a aba (ou a reabre: a página mudou, ou ela saiu da lista) e lê a 1ª página. */
async function open(ctx: StepContext, p: TaggedParams, c: Cursor, items: JobItem[]): Promise<End | null> {
  const v = await visitProfile(ctx, p.handle, PROFILE_QUERY_WAIT_MS, TAGGED_TAB.path);
  c.pageId = v.at.pageId;
  c.empty = 0;
  if (v.user === null) {
    const code = await missingCode(ctx);
    return { stop: code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable', code };
  }
  if (c.userId === null) items.push({ kind: 'user', user: v.user });
  c.userId = v.user.id!;
  c.warnings += v.warnings;
  if (closedTo(v.user)) return { stop: 'private', code: ErrorCode.PRIVATE };
  const first = await findOfVisit(ctx, v, TAGGED_TAB.first, listOf, TAGGED_TAB.firstWaitMs);
  if (first === null) return { stop: 'stalled' };
  c.afterSeq = 0;
  return consume(c, items, first.entry, p.limit);
}

/** A aba está em /<handle>/tagged/? Sem a URL (a extensão não a informou), supõe que sim: o scroll confere o tipo de página. */
async function onList(ctx: StepContext, handle: string): Promise<boolean> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return st.data.url === null || sameDestination(st.data.url.toLowerCase(), 'https://www.instagram.com/' + handle + '/' + TAGGED_TAB.path);
}

async function scrollOnce(ctx: StepContext, p: TaggedParams, c: Cursor, items: JobItem[]): Promise<End | null> {
  const owned = (e: NetEntry) => e.targetId === c.userId && listOf(e) !== null;
  const out = (await onList(ctx, p.handle))
    ? await scrollList(ctx, c, TAGGED_TAB, owned, p.maxScrolls ?? defaultTaggedScrolls(p.limit))
    : ({ kind: 'reenter' } as const);
  if (out.kind === 'page') return consume(c, items, out.entry, p.limit);
  if (out.kind === 'ceiling') return { stop: 'budget' };
  if (out.kind === 'budget') return { stop: 'budget', code: out.err.code, retryAt: out.err.retryAt };
  if (out.kind === 'stalled') return { stop: 'stalled' };
  if (out.kind === 'none') return null;
  if (c.reopens >= TAGGED_MAX_REOPENS) return { stop: 'stalled' };
  c.reopens++;
  try {
    return await open(ctx, p, c, items);
  } catch (err) {
    if (!budgetEnd(err, ctx.now())) throw err;
    return { stop: 'budget', code: err.code, retryAt: err.retryAt };
  }
}

/** Só números e códigos. owners: donos distintos (o id do post termina no id do dono). */
function summaryOf(p: TaggedParams, c: Cursor, end: End): Record<string, unknown> {
  const n = (t: Cursor['posts'][number]['t']) => c.posts.filter((x) => x.t === t).length;
  return {
    limit: p.limit, collected: c.posts.length, reels: n('r'), carousels: n('c'), images: n('i'),
    owners: new Set(c.posts.map((x) => x.id.split('_')[1] ?? x.id)).size,
    pages: c.pages, scrolls: c.scrolls, maxScrolls: p.maxScrolls ?? defaultTaggedScrolls(p.limit), warnings: c.warnings, stop: end.stop,
    ...(end.code ? { code: end.code } : {}), ...(typeof end.retryAt === 'number' ? { retryAt: end.retryAt } : {}),
  };
}

export const taggedJob: JobType<TaggedParams> = {
  type: TAGGED,
  paramsSchema: taggedParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    let c: Cursor = { ...START, posts: [] };
    const first = job.cursor === null || job.cursor === undefined;
    if (!first) {
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      c = parsed.data;
    }
    const items: JobItem[] = [];
    const end = first ? await open(ctx, p, c, items) : await scrollOnce(ctx, p, c, items);
    return {
      cursor: c,
      progress: { done: c.posts.length, total: p.limit, unit: 'posts' },
      items,
      ...(end !== null ? { done: summaryOf(p, c, end) } : {}),
    };
  },
};

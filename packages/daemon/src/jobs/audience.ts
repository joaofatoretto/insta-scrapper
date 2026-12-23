// Job 'audience' (sessão 4.1, só leitura): quem comentou nos últimos posts de uma conta. 1º, o perfil e a grade (como o job profile;
// rola a grade se os posts pedidos passam da 1ª página); depois, um post por vez, com o motor do job 'comments' (commentsStep), sem
// abrir respostas, e, com likes, as curtidas dele com o motor do job 'likers' (likersStep), na mesma página (sessão 4.2). Os posts são os mais novos pelo pk, que cresce com o tempo: um fixado antigo não toma o lugar de um recente. Post sem
// nenhum comentário na grade não é aberto. A conta (e quem mais publicou cada post) não conta como público.
//
// O resultado são os comentários (job_comments) e as arestas 'commented' e 'liked'; a frequência por pessoa sai do banco (jobCommenters). Um
// post que não abriu ou parou no meio não para o job: fica com a parada dele. Resumo só com números e códigos.
import {
  AUDIENCE_MAX_PER_POST, AUDIENCE_MAX_POSTS, COMMENTS_MAX_SCROLLS, COMMENTS_STOPS, ErrorCode, IG_SHORTCODE_PATTERN, LIKERS_FAILED_STOPS, LIKERS_MAX_LIMIT, postLikesSchema,
  profileHandle,
} from '@insta/shared';
import type { AudienceStop, CommentsPost, NetEntry, PostLikes } from '@insta/shared';
import type { Post } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN } from '../db/store';
import { pageOf, postsOf } from './capture';
import { commentsStep, defaultCommentScrolls, postReadSchema, readDone, startRead } from './comments';
import type { PostRead, ReadOut } from './comments';
import { likeReadSchema, likersStep, likesOf, likesShown, startLikes } from './likers';
import type { LikeRead } from './likers';
import { TABS, budgetEnd, scrollList } from './posts';
import { readProfile } from './profile';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

export const AUDIENCE = 'audience';
/** Vezes que a grade é reaberta antes de seguir com os posts já vistos. */
const GRID_MAX_REOPENS = 3;

export const audienceParamsSchema = z
  .object({
    /** Handle válido (como no job profile), gravado em minúsculas. */
    handle: z.string().max(30).refine((h) => profileHandle(h) !== null, 'handle inválido').transform((h) => profileHandle(h)!),
    posts: z.number().int().min(1).max(AUDIENCE_MAX_POSTS),
    /** Teto de comentários de primeiro nível por post. */
    perPost: z.number().int().min(1).max(AUDIENCE_MAX_PER_POST),
    /** Rolagens por post (padrão defaultCommentScrolls(perPost)). */
    maxScrolls: z.number().int().min(1).max(COMMENTS_MAX_SCROLLS).optional(),
    /** Lê também quem curtiu cada post (um clique a mais em cada um, sessão 4.2). */
    likes: z.literal(true).optional(),
  })
  .strict();
export type AudienceParams = z.infer<typeof audienceParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  userId: z.string().max(32).nullable(),
  /** Posts vistos na grade (id, shortcode e totais de comentários e de curtidas), na ordem dela; depois de escolher, os escolhidos. */
  posts: z.array(z.object({ id: z.string().max(64), sc: z.string().max(64), n: count.nullable(), l: count.nullable().optional(), pinned: z.boolean() })).max(200),
  /** Os posts já foram escolhidos: a grade acabou. */
  picked: z.boolean(),
  /** A grade parou antes de ter os posts pedidos e sem chegar ao fim (stalled, ou o teto de rolagens): o job termina com esta parada. */
  gridStop: z.enum(['stalled', 'budget']).nullable(),
  // ListState da grade.
  pageId: z.string().nullable(),
  afterSeq: count,
  empty: count,
  scrolls: count,
  wrongPage: count.optional(),
  reopens: count,
  /** Próximo post (índice em posts) e a leitura em andamento. */
  i: count,
  cur: postReadSchema.nullable(),
  /** As curtidas do post atual, depois de os comentários dele acabarem. */
  like: likeReadSchema.nullable().optional(),
  /** Os lidos: replies = as respostas que o Instagram diz haver nos comentários coletados (não são abertas). */
  done: z.array(z.object({
    sc: z.string().max(64), shown: count.nullable(), collected: count, replies: count, stop: z.enum(COMMENTS_STOPS), code: z.string().max(64).nullable(), scrolls: count,
    likes: postLikesSchema.nullable().optional(),
  })).max(AUDIENCE_MAX_POSTS),
  warnings: count,
});
type Cursor = z.infer<typeof cursorSchema>;

const START: Cursor = {
  userId: null, posts: [], picked: false, gridStop: null, pageId: null, afterSeq: 0, empty: 0, scrolls: 0, reopens: 0, i: 0, cur: null, done: [], warnings: 0,
};

interface End {
  stop: AudienceStop;
  code?: string | null;
  retryAt?: number | null;
}

const pkOf = (id: string): bigint => BigInt(id.split('_')[0]!);

function addPosts(c: Cursor, posts: readonly Post[]): void {
  const known = new Set(c.posts.map((x) => x.id));
  for (const p of posts) {
    if (p.id === null || !POST_ID_PATTERN.test(p.id) || known.has(p.id) || p.shortcode === null || !IG_SHORTCODE_PATTERN.test(p.shortcode)) continue;
    if (c.posts.length >= 200) return;
    known.add(p.id);
    const n = p.commentCount;
    c.posts.push({ id: p.id, sc: p.shortcode, n: n !== null && n >= 0 ? n : null, l: likesShown(p).shown, pinned: p.isPinned === true });
  }
}

/** Os n mais novos pelo pk. */
function pick(c: Cursor, n: number): void {
  c.posts = [...c.posts].sort((a, b) => (pkOf(a.id) < pkOf(b.id) ? 1 : pkOf(a.id) > pkOf(b.id) ? -1 : 0)).slice(0, n);
  c.picked = true;
}

/** Já há n posts não fixados: os fixados que vierem antes deles na ordem do tempo também já foram vistos. */
const enough = (c: Cursor, n: number): boolean => c.posts.filter((x) => !x.pinned).length >= n;

/** O perfil e a 1ª página da grade. */
async function openGrid(ctx: StepContext, p: AudienceParams, c: Cursor, items: JobItem[], lookups: ProfileLookup[]): Promise<End | null> {
  const r = await readProfile(ctx, p.handle);
  items.push(...r.items);
  lookups.push(r.lookup);
  c.warnings += r.warnings;
  const code = r.lookup.code;
  if (r.lookup.userId === null) return { stop: code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable', code };
  c.userId = r.lookup.userId;
  if (code === ErrorCode.PRIVATE) return { stop: 'private', code };
  c.pageId = r.visit.at.pageId;
  c.afterSeq = 0;
  c.empty = 0;
  addPosts(c, r.items.flatMap((x) => (x.kind === 'post' ? [x.post] : [])));
  const total = r.visit.user?.mediaCount ?? null;
  // Nenhum post veio, mas o perfil diz que há: a grade não carregou.
  if (c.posts.length === 0 && total !== 0) return { stop: 'stalled' };
  if (enough(c, p.posts) || r.hasMore === false || (total !== null && c.posts.length >= total)) pick(c, p.posts);
  return null;
}

/** Uma rolagem da grade, até ter os posts pedidos ou a grade acabar. Parou antes (teto, lista parada): segue com os que há, e o job diz a parada. */
async function moreGrid(ctx: StepContext, p: AudienceParams, c: Cursor, items: JobItem[], lookups: ProfileLookup[]): Promise<End | null> {
  const owned = (e: NetEntry) => pageOf(postsOf(e, 'timeline').posts, c.userId!);
  const r = await scrollList(ctx, c, TABS.grid, owned, Math.ceil(p.posts / 12) * 2 + 6);
  if (r.kind === 'none') return null;
  if (r.kind === 'reenter' && c.reopens < GRID_MAX_REOPENS) {
    c.reopens++;
    const end = await openGrid(ctx, p, c, items, lookups);
    return end;
  }
  if (r.kind === 'budget') return { stop: 'budget', code: r.err.code, retryAt: r.err.retryAt };
  if (r.kind === 'page') {
    const page = postsOf(r.entry, 'timeline');
    c.warnings += page.warnings;
    for (const post of page.posts ?? []) items.push({ kind: 'post', post });
    addPosts(c, page.posts ?? []);
    if (!enough(c, p.posts) && page.hasMore !== false) return null;
  } else c.gridStop = r.kind === 'ceiling' ? 'budget' : 'stalled';
  pick(c, p.posts);
  return null;
}

/** Fecha a leitura do post atual e passa ao próximo. */
function close(c: Cursor, s: PostRead, like: LikeRead | null): void {
  c.done.push({
    sc: s.sc, shown: s.shown, collected: s.ids.length, replies: s.repliesShown, stop: s.stop!, code: s.code, scrolls: s.scrolls, likes: like === null ? null : likesOf(like),
  });
  c.warnings += s.warnings + (like?.warnings ?? 0);
  c.cur = null;
  c.like = null;
  c.i++;
}

async function readPost(ctx: StepContext, p: AudienceParams, c: Cursor, out: ReadOut): Promise<End | null> {
  const next = c.posts[c.i]!;
  const s = c.cur ?? { ...startRead(next.sc), creators: [c.userId!] };
  if (!readDone(s)) {
    await commentsStep(ctx, s, { limit: p.perPost, threads: 0, maxScrolls: p.maxScrolls ?? defaultCommentScrolls(p.perPost), partial: true }, out);
    c.cur = s;
    if (!readDone(s)) return null;
    // As curtidas são um passo à parte, na página que já está aberta.
    if (p.likes === true && s.postId !== null && !(s.stop === 'budget' && s.code !== null)) {
      c.like = startLikes(s.sc, { postId: s.postId, creators: s.creators, pageId: s.pageId, ...s.likes });
      if (c.like.stop === null) return null;
    }
  } else if (c.like) {
    const { like } = c;
    // Sem rolar: a lista vem numa página só, e a confirmação custaria mais 3 rolagens por post.
    await likersStep(ctx, like, { limit: LIKERS_MAX_LIMIT, maxScrolls: 0, partial: true }, out);
    if (like.stop === null) return null;
    if (like.stop === 'budget') {
      close(c, s, like);
      return { stop: 'budget', code: like.code, retryAt: like.retryAt };
    }
  }
  const { stop, code, retryAt } = s;
  // O teto de rolagens (sem código) é deste post; uma recusa do governador vale para todos. Recusado antes de abrir: não foi lido.
  const refused = stop === 'budget' && code !== null;
  if (refused && s.postId === null) c.cur = null;
  else close(c, s, c.like ?? null);
  return refused ? { stop: 'budget', code, retryAt } : null;
}

/** Posts sem nenhum comentário na grade (e, com likes, sem nenhuma curtida): não abre, só registra. */
function skipEmpty(c: Cursor, likes: boolean): void {
  while (c.cur === null && c.posts[c.i]?.n === 0 && (!likes || c.posts[c.i]!.l === 0)) {
    const none: PostLikes = { shown: 0, hidden: false, collected: 0, byCreator: 0, truncated: false, stop: 'end', code: null };
    c.done.push({ sc: c.posts[c.i]!.sc, shown: 0, collected: 0, replies: 0, stop: 'end', code: null, scrolls: 0, likes: likes ? none : null });
    c.i++;
  }
}

const FAILED: readonly string[] = ['stalled', 'not_found', 'unavailable'];

/** likesFailed: posts cuja lista de curtidas não chegou; likesNoList: sem um controle que a abra (NO_LIKES); likesCut: os que o Instagram cortou; likesHidden: contagem oculta. */
function likesSummary(c: Cursor): Record<string, number> {
  const all = c.done.flatMap((x) => x.likes ?? []);
  return {
    likesShown: all.reduce((s, x) => s + (x.shown ?? 0), 0), likesCollected: all.reduce((s, x) => s + x.collected, 0), likesCut: all.filter((x) => x.truncated === true && x.collected > 0).length,
    likesHidden: all.filter((x) => x.hidden).length, likesNoList: all.filter((x) => x.code === ErrorCode.NO_LIKES).length,
    likesFailed: all.filter((x) => x.stop !== null && LIKERS_FAILED_STOPS.includes(x.stop)).length,
  };
}

/** Só números e códigos. failed: posts que não abriram ou pararam de carregar; cut: os que pararam num teto. */
function summaryOf(p: AudienceParams, c: Cursor, end: End): Record<string, unknown> {
  const sum = (f: (x: Cursor['done'][number]) => number) => c.done.reduce((s, x) => s + f(x), 0);
  return {
    posts: p.posts, perPost: p.perPost, found: c.picked ? c.posts.length : 0, read: c.done.length, failed: c.done.filter((x) => FAILED.includes(x.stop)).length,
    cut: c.done.filter((x) => x.stop === 'limit' || x.stop === 'budget').length, shown: sum((x) => x.shown ?? 0), collected: sum((x) => x.collected), repliesShown: sum((x) => x.replies),
    scrolls: c.scrolls + sum((x) => x.scrolls), warnings: c.warnings, ...(p.likes === true ? likesSummary(c) : {}), stop: end.stop,
    ...(end.code ? { code: end.code } : {}), ...(typeof end.retryAt === 'number' ? { retryAt: end.retryAt } : {}),
  };
}

/** O job 'audience' com estes params lê também as curtidas? */
export const audienceWithLikes = (params: unknown): boolean => (params as { likes?: unknown } | null)?.likes === true;

/** O que o cursor de um job 'audience' diz (para comments_list): a conta e os posts lidos ou em leitura; null = ainda sem cursor. */
export function audienceReadOf(cursor: unknown): { userId: string | null; posts: CommentsPost[] } | null {
  const c = cursorSchema.safeParse(cursor).data;
  if (c === undefined) return null;
  const posts: CommentsPost[] = c.done.map((x) => ({
    shortcode: x.sc, shown: x.shown, collected: x.collected, repliesShown: x.replies, replies: 0, stop: x.stop, code: x.code, likes: x.likes ?? null,
  }));
  if (c.cur !== null) {
    posts.push({ shortcode: c.cur.sc, shown: c.cur.shown, collected: c.cur.ids.length, repliesShown: c.cur.repliesShown, replies: 0, stop: null, code: null, likes: c.like ? likesOf(c.like) : null });
  }
  return { userId: c.userId, posts };
}

export const audienceJob: JobType<AudienceParams> = {
  type: AUDIENCE,
  paramsSchema: audienceParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    let c: Cursor = { ...START, posts: [], done: [] };
    if (job.cursor !== null && job.cursor !== undefined) {
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      c = parsed.data;
    }
    const out: ReadOut = { items: [], comments: [], postLookups: [] };
    const lookups: ProfileLookup[] = [];
    let end: End | null;
    if (c.userId === null) end = await openGrid(ctx, p, c, out.items, lookups);
    else if (!c.picked) {
      try {
        end = await moreGrid(ctx, p, c, out.items, lookups);
      } catch (err) {
        if (!budgetEnd(err, ctx.now())) throw err;
        end = { stop: 'budget', code: err.code, retryAt: err.retryAt };
      }
    } else end = await readPost(ctx, p, c, out);
    if (c.picked) skipEmpty(c, p.likes === true);
    if (end === null && c.picked && c.i >= c.posts.length) end = { stop: c.gridStop ?? 'end' };
    return {
      cursor: c,
      progress: { done: c.done.length, total: c.picked ? c.posts.length : p.posts, unit: 'posts' },
      ...out,
      ...(lookups.length > 0 ? { lookups } : {}),
      ...(end !== null ? { done: summaryOf(p, c, end) } : {}),
    };
  },
};

// Job 'comments' (sessão 4.1, só leitura): os comentários de um post, rolando a lista como pessoa, e, se pedido, as respostas. O
// mesmo motor (commentsStep) lê cada post do job 'audience'.
//
// 1º passo: carrega https://www.instagram.com/p/<sc>/ do zero (navigate load, um page_view): a mídia e a 1ª página (15) vêm embutidas no
// HTML. Depois, um gesto por passo, cada um um list_scroll: rolar a lista (scroll 'post_comments'; 10 por página,
// PolarisPostCommentsPaginationQuery) ou abrir as respostas de um comentário (replies_open; PolarisPostChildCommentsQuery). As
// respostas de cada página são abertas antes de rolar para a próxima: os comentários dela ainda estão na tela.
//
// De quem é cada resposta: a página de comentários diz a mídia (comments_media.id) e a de respostas diz o comentário
// (fetch__XIGComment.id): nada de outro post entra, nem atrasado, nem do buffer, nem num job que volta de uma pausa. Antes de cada
// gesto, confere se a aba ainda está em /p/<sc>/.
//
// Itens: o post, o dono, os coautores, os autores e uma aresta 'commented' (pessoa → post) por autor; quem publicou o post (dono e
// coautores) não ganha aresta: não é público dele. Resumo só com números e códigos: nenhum texto, handle ou shortcode.
import {
  COMMENTS_MAX_LIMIT, COMMENTS_MAX_SCROLLS, COMMENTS_MAX_THREADS, COMMENTS_STOPS, ErrorCode, IG_COMMENT_ID_PATTERN, IG_SHORTCODE_PATTERN, igStatusResultSchema,
  repliesOpenResultSchema, sameDestination,
} from '@insta/shared';
import type { CommentsStop, NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { Comment } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN, USER_ID_PATTERN } from '../db/store';
import { findInPage, findPost, missingCode, navigateTo } from './capture';
import { commentsInEntry } from './post';
import { budgetEnd, scrollList } from './posts';
import type { TabSpec } from './posts';
import { JobInterrupt } from './types';
import type { JobItem, JobType, PostComment, PostLookup, StepContext, StepResult } from './types';

export const COMMENTS = 'comments';

export const COMMENTS_NEXT_Q = 'PolarisPostCommentsPaginationQuery';
export const REPLIES_Q = 'PolarisPostChildCommentsQuery';
/** A lista de comentários: 10 por página; 2 passos de roda passam de uma página (~1.100 px, visto ao vivo em 2026-12-23). */
const LIST: Pick<TabSpec, 'next' | 'target' | 'steps'> = { next: COMMENTS_NEXT_Q, target: 'post_comments', steps: 2 };
/** Espera pela 1ª página de comentários depois da mídia (as duas vêm embutidas no mesmo HTML). */
export const COMMENTS_FIRST_WAIT_MS = 6_000;
/** Espera pelas respostas depois do clique. */
export const REPLIES_WAIT_MS = 8_000;
/** Vezes que a leitura de um post o recarrega (a página mudou, ou a aba foi para outro lugar) antes de desistir (stalled). */
export const COMMENTS_MAX_REOPENS = 5;
/** Páginas de respostas de um comentário, no máximo (todas as vistas vieram numa só). */
export const REPLIES_MAX_PAGES = 10;

/** Rolagens padrão: 2 por página esperada (10 comentários) mais 6 de folga, até COMMENTS_MAX_SCROLLS. */
export function defaultCommentScrolls(limit: number): number {
  return Math.min(COMMENTS_MAX_SCROLLS, Math.ceil(limit / 10) * 2 + 6);
}

export const commentsParamsSchema = z
  .object({
    shortcode: z.string().max(64).regex(IG_SHORTCODE_PATTERN, 'shortcode inválido'),
    /** Teto de comentários de primeiro nível. */
    limit: z.number().int().min(1).max(COMMENTS_MAX_LIMIT),
    /** Comentários com as respostas abertas, no máximo; ausente = nenhum. */
    threads: z.number().int().min(1).max(COMMENTS_MAX_THREADS).optional(),
    maxScrolls: z.number().int().min(1).max(COMMENTS_MAX_SCROLLS).optional(),
  })
  .strict();
export type CommentsParams = z.infer<typeof commentsParamsSchema>;

const count = z.number().int().nonnegative();
const commentId = z.string().regex(IG_COMMENT_ID_PATTERN);

/** A leitura de um post, no cursor do job. */
export const postReadSchema = z.object({
  sc: z.string().max(64),
  /** null = o post ainda não abriu. */
  postId: z.string().max(64).nullable(),
  /** Dono e coautores: não são público do post. */
  creators: z.array(z.string().max(32)).max(20),
  /** comment_count do post (com as respostas). */
  shown: count.nullable(),
  // ListState de scrollList.
  pageId: z.string().nullable(),
  afterSeq: count,
  empty: count,
  scrolls: count,
  wrongPage: count.optional(),
  reopens: count,
  pages: count,
  warnings: count,
  /** Comentários de primeiro nível coletados, na ordem. */
  ids: z.array(commentId).max(COMMENTS_MAX_LIMIT),
  /** Soma das respostas que o Instagram diz haver nos coletados. */
  repliesShown: count,
  /** Respostas a abrir: o comentário, a última resposta lida dele e as já coletadas. */
  pending: z.array(z.object({ id: commentId, seq: count, pages: count, got: z.array(commentId) })).max(COMMENTS_MAX_THREADS),
  /** Comentários com respostas já postos em pending; os abertos por inteiro; os que não abriram ou ficaram pela metade. */
  threads: count,
  threadsRead: count,
  threadsMissed: count,
  replies: count,
  stop: z.enum(COMMENTS_STOPS).nullable(),
  code: z.string().max(64).nullable(),
  retryAt: count.nullable(),
});
export type PostRead = z.infer<typeof postReadSchema>;

export const startRead = (shortcode: string): PostRead => ({
  sc: shortcode, postId: null, creators: [], shown: null, pageId: null, afterSeq: 0, empty: 0, scrolls: 0, reopens: 0, pages: 0, warnings: 0, ids: [],
  repliesShown: 0, pending: [], threads: 0, threadsRead: 0, threadsMissed: 0, replies: 0, stop: null, code: null, retryAt: null,
});

export interface ReadOptions {
  limit: number;
  /** Comentários com as respostas abertas, no máximo (0 = nenhum). */
  threads: number;
  maxScrolls: number;
  /** Já há algo lido neste job: orçamento esgotado termina com o que tem, em vez de subir para a fila. */
  partial: boolean;
}

/** O que um passo grava. */
export interface ReadOut {
  items: JobItem[];
  comments: PostComment[];
  postLookups: PostLookup[];
}

/** A leitura do post acabou: tem uma parada e nenhuma resposta a abrir. */
export const readDone = (s: PostRead): boolean => s.stop !== null && s.pending.length === 0;

const urlOf = (sc: string) => 'https://www.instagram.com/p/' + sc + '/';
const refOf = (postId: string) => ({ id: postId, pk: postId.split('_')[0]! });

function stopAt(s: PostRead, stop: CommentsStop, code: string | null = null, retryAt: number | null = null): void {
  s.stop = stop;
  s.code = code;
  s.retryAt = retryAt;
}

/** Orçamento acabado: para aqui, sem abrir as respostas que faltavam. */
function stopByBudget(s: PostRead, err: JobInterrupt): void {
  stopAt(s, 'budget', err.code, err.retryAt);
  s.threadsMissed += s.pending.length;
  s.pending = [];
}

/** Guarda um comentário (ou resposta) deste post: a linha, o autor e a aresta, se o autor não publicou o post. */
function save(s: PostRead, out: ReadOut, c: Comment): void {
  const postId = s.postId!;
  out.comments.push({ postId, comment: c });
  const userId = c.user?.id ?? null;
  if (c.user === null || userId === null || !USER_ID_PATTERN.test(userId)) return;
  out.items.push({ kind: 'user', user: c.user });
  if (!s.creators.includes(userId)) out.items.push({ kind: 'edge', edge: { kind: 'commented', srcId: userId, dstId: postId } });
}

function consume(s: PostRead, out: ReadOut, page: { items: Comment[]; warnings: number; hasMore: boolean | null }, seq: number, o: ReadOptions): void {
  s.afterSeq = Math.max(s.afterSeq, seq);
  s.empty = 0;
  s.pages++;
  s.warnings += page.warnings;
  const known = new Set(s.ids);
  for (const c of page.items) {
    if (c.id === null || !IG_COMMENT_ID_PATTERN.test(c.id) || c.parentId !== null || known.has(c.id)) continue;
    if (s.ids.length >= o.limit) return stopAt(s, 'limit');
    known.add(c.id);
    s.ids.push(c.id);
    save(s, out, c);
    const n = Math.max(0, c.childCommentCount ?? 0);
    s.repliesShown += n;
    if (n > 0 && s.threads < o.threads) {
      s.threads++;
      s.pending.push({ id: c.id, seq: 0, pages: 0, got: [] });
    }
  }
  if (page.hasMore === false) stopAt(s, 'end');
  else if (s.ids.length >= o.limit) stopAt(s, 'limit');
}

/** Carrega o post (ou o recarrega: a página mudou, ou a aba saiu dele) e lê a 1ª página de comentários. */
async function open(ctx: StepContext, s: PostRead, o: ReadOptions, out: ReadOut): Promise<void> {
  const at = await navigateTo(ctx, urlOf(s.sc), { load: true });
  s.pageId = at.pageId;
  s.afterSeq = at.afterSeq;
  s.empty = 0;
  // Os seq das respostas já lidas eram da página anterior: a numeração recomeça na nova.
  for (const t of s.pending) t.seq = 0;
  const found = await findPost(ctx, at, s.sc);
  const post = found?.post ?? null;
  if (found === null || post === null || post.id === null || !POST_ID_PATTERN.test(post.id) || (s.postId !== null && s.postId !== post.id)) {
    const code = await missingCode(ctx, ErrorCode.POST_UNAVAILABLE);
    if (s.postId === null) out.postLookups.push({ shortcode: s.sc, postId: null, code, commentsRead: false });
    s.threadsMissed += s.pending.length;
    s.pending = [];
    return stopAt(s, code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable', code);
  }
  s.postId = post.id;
  s.shown = post.commentCount !== null && post.commentCount >= 0 ? post.commentCount : s.shown;
  const creators = [post.owner?.id, ...post.coauthors.map((u) => u.id)].filter((id): id is string => typeof id === 'string' && USER_ID_PATTERN.test(id));
  s.creators = [...new Set([...s.creators, ...creators])].slice(0, 20);
  s.warnings += found.warnings;
  if (post.owner?.id) out.items.push({ kind: 'user', user: post.owner });
  for (const u of post.coauthors) if (u.id) out.items.push({ kind: 'user', user: u });
  out.items.push({ kind: 'post', post });
  const some = (s.shown ?? 1) > 0 && post.commentsDisabled !== true;
  const page = await findInPage(ctx, at, (e) => {
    const p = commentsInEntry(e, post);
    return p === null ? null : { ...p, seq: e.seq };
  }, some ? COMMENTS_FIRST_WAIT_MS : 0);
  out.postLookups.push({ shortcode: s.sc, postId: post.id, code: null, commentsRead: page !== null });
  if (page !== null) consume(s, out, page, page.seq, o);
  if (s.ids.length === 0 && post.commentsDisabled === true) return stopAt(s, 'disabled');
  if (page === null) stopAt(s, some ? 'stalled' : 'end');
}

/** A aba está no post? Sem a URL (a extensão não a informou), supõe que sim: o gesto confere na página. */
async function onPost(ctx: StepContext, sc: string): Promise<boolean> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return st.data.url === null || sameDestination(st.data.url, urlOf(sc));
}

async function reopen(ctx: StepContext, s: PostRead, o: ReadOptions, out: ReadOut): Promise<void> {
  if (s.reopens >= COMMENTS_MAX_REOPENS) {
    s.threadsMissed += s.pending.length;
    s.pending = [];
    if (s.stop === null) stopAt(s, 'stalled');
    return;
  }
  s.reopens++;
  // Já tinha parado (limit, end) e só faltavam respostas: reabrir não muda a parada.
  const before = { stop: s.stop, code: s.code, retryAt: s.retryAt };
  await open(ctx, s, o, out);
  if (before.stop !== null) Object.assign(s, before);
}

async function scrollOnce(ctx: StepContext, s: PostRead, o: ReadOptions, out: ReadOut): Promise<void> {
  if (!(await onPost(ctx, s.sc))) return reopen(ctx, s, o, out);
  const ref = refOf(s.postId!);
  const r = await scrollList(ctx, s, LIST, (e: NetEntry) => commentsInEntry(e, ref) !== null, o.maxScrolls);
  if (r.kind === 'page') return consume(s, out, commentsInEntry(r.entry, ref)!, r.entry.seq, o);
  if (r.kind === 'ceiling') return stopAt(s, 'budget');
  if (r.kind === 'budget') return stopByBudget(s, r.err);
  if (r.kind === 'stalled') return stopAt(s, 'stalled');
  if (r.kind === 'reenter') return reopen(ctx, s, o, out);
}

/** As respostas do comentário id numa entrada do buffer mais nova que after, ou null. */
function repliesInEntry(e: NetEntry, id: string, after: number): { items: Comment[]; warnings: number; hasMore: boolean | null; seq: number } | null {
  if (e.friendlyName !== REPLIES_Q || e.seq <= after) return null;
  const p = parseNetEntry(e);
  if (p === null || p.kind !== 'commentReplies' || p.result.value === null || p.result.value.commentId !== id) return null;
  return { items: p.result.value.items, warnings: p.result.warnings.length, hasMore: p.result.value.hasMore, seq: e.seq };
}

/** Abre as respostas do primeiro comentário de pending: as que já chegaram, senão um clique e a espera. */
async function openThread(ctx: StepContext, s: PostRead, o: ReadOptions, out: ReadOut): Promise<void> {
  const t = s.pending[0]!;
  if (!(await onPost(ctx, s.sc))) return reopen(ctx, s, o, out);
  const pageId = s.pageId!;
  const find = (waitMs: number) => findInPage(ctx, { pageId, afterSeq: Math.max(s.afterSeq, t.seq) }, (e) => repliesInEntry(e, t.id, t.seq), waitMs);
  const missed = () => {
    s.threadsMissed++;
    s.pending.shift();
  };
  let got = await find(0);
  if (got === null) {
    let raw: unknown;
    try {
      raw = await ctx.call('replies_open', { shortcode: s.sc, commentId: t.id });
    } catch (err) {
      if (budgetEnd(err, ctx.now())) return stopByBudget(s, err);
      if (err instanceof JobInterrupt && err.code === ErrorCode.WRONG_PAGE) return reopen(ctx, s, o, out);
      // Não está mais na tela (a página foi recarregada), não tem o botão ou o clique não coube no prazo: fica como não aberto.
      if (err instanceof JobInterrupt && (err.code === ErrorCode.NO_REPLIES || err.code === ErrorCode.TIMEOUT)) return missed();
      throw err;
    }
    const r = repliesOpenResultSchema.safeParse(raw);
    if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    // O botão estava noutra página do mesmo post (a aba recarregou): lê de novo a partir dela.
    if (r.data.pageId !== pageId) return reopen(ctx, s, o, out);
    got = await find(REPLIES_WAIT_MS);
    if (got === null) {
      if (!r.data.visible) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
      return missed();
    }
  }
  s.warnings += got.warnings;
  for (const c of got.items) {
    if (c.id === null || !IG_COMMENT_ID_PATTERN.test(c.id) || c.parentId !== t.id || t.got.includes(c.id)) continue;
    t.got.push(c.id);
    s.replies++;
    save(s, out, c);
  }
  t.seq = got.seq;
  t.pages++;
  if (got.hasMore === true && t.pages < REPLIES_MAX_PAGES) return;
  if (got.hasMore === true) return missed();
  s.threadsRead++;
  s.pending.shift();
}

/**
 * Um passo da leitura de um post: carregar, abrir as respostas de um comentário ou rolar. Muda s e out; readDone(s) diz se acabou. As
 * recusas do governador que não encerram (o teto por hora) sobem para a fila, que espera e volta.
 */
export async function commentsStep(ctx: StepContext, s: PostRead, o: ReadOptions, out: ReadOut): Promise<void> {
  try {
    if (s.postId === null) await open(ctx, s, o, out);
    else if (s.pending.length > 0) await openThread(ctx, s, o, out);
    else await scrollOnce(ctx, s, o, out);
  } catch (err) {
    if (!budgetEnd(err, ctx.now()) || !(o.partial || s.postId !== null)) throw err;
    stopByBudget(s, err);
  }
}

/** Só números e códigos. repliesShown: as respostas que o Instagram diz haver nos comentários coletados. */
function summaryOf(p: CommentsParams, s: PostRead): Record<string, unknown> {
  return {
    limit: p.limit, shown: s.shown, collected: s.ids.length, repliesShown: s.repliesShown,
    ...(p.threads !== undefined ? { replies: s.replies, threads: s.threads, threadsRead: s.threadsRead, threadsMissed: s.threadsMissed } : {}),
    pages: s.pages, scrolls: s.scrolls, maxScrolls: p.maxScrolls ?? defaultCommentScrolls(p.limit), reopens: s.reopens, warnings: s.warnings, stop: s.stop,
    ...(s.code !== null ? { code: s.code } : {}), ...(s.retryAt !== null ? { retryAt: s.retryAt } : {}),
  };
}

/** A leitura do post no cursor de um job 'comments' (para comments_list), ou null. */
export function commentsReadOf(cursor: unknown): PostRead | null {
  return postReadSchema.safeParse(cursor).data ?? null;
}

export const commentsJob: JobType<CommentsParams> = {
  type: COMMENTS,
  paramsSchema: commentsParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    let s = startRead(p.shortcode);
    if (job.cursor !== null && job.cursor !== undefined) {
      const saved = commentsReadOf(job.cursor);
      if (saved === null) throw new JobInterrupt(ErrorCode.INTERNAL);
      s = saved;
    }
    const out: ReadOut = { items: [], comments: [], postLookups: [] };
    await commentsStep(ctx, s, { limit: p.limit, threads: p.threads ?? 0, maxScrolls: p.maxScrolls ?? defaultCommentScrolls(p.limit), partial: false }, out);
    return {
      cursor: s,
      progress: { done: s.ids.length, total: p.limit, unit: 'comentários' },
      ...out,
      ...(readDone(s) ? { done: summaryOf(p, s) } : {}),
    };
  },
};

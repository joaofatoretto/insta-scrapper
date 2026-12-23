// Job 'likers' (sessão 4.2, só leitura): quem curtiu um post, até onde o Instagram mostra. O mesmo motor (likersStep) lê as curtidas de
// cada post do job 'audience' com likes.
//
// 1º passo: carrega https://www.instagram.com/p/<sc>/ do zero (um page_view); a mídia embutida diz a contagem, ou que o criador a esconde.
// 2º: likes_open (um list_scroll) clica na contagem, nunca no coração, e a página baixa a lista (PolarisPostLikedByListDialogQuery) numa
// resposta só, de até 100 pessoas, sem cursor. Se veio menos do que o post mostra, rola o diálogo até o fim (scroll 'post_likers') para
// ver se vem mais: nada foi visto vir (2026-12-23), e a parada diz que o Instagram cortou a lista.
//
// De quem é a lista: a resposta traz o id da mídia (fetch__XDTMediaDict.id); a de outro post nunca entra.
//
// Itens: o post, quem o publicou, as pessoas e uma aresta 'liked' (pessoa → post) por pessoa, na ordem do Instagram; quem publicou o post
// não ganha aresta. Resumo só com números e códigos.
import { ErrorCode, IG_SHORTCODE_PATTERN, LIKERS_MAX_LIMIT, LIKERS_MAX_SCROLLS, LIKERS_STOPS, likesOpenResultSchema } from '@insta/shared';
import type { LikersStop, NetEntry, PostLikes } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { Post, User } from '@insta/shared/ig';
import { z } from 'zod';
import { USER_ID_PATTERN } from '../db/store';
import { findInPage, loadPost, onPost } from './capture';
import { sameMedia } from './post';
import { budgetEnd, scrollList } from './posts';
import type { TabSpec } from './posts';
import { JobInterrupt } from './types';
import type { JobItem, JobType, PostLookup, StepContext, StepResult } from './types';

export const LIKERS = 'likers';
export const LIKERS_Q = 'PolarisPostLikedByListDialogQuery';
/** O diálogo de quem curtiu: 100 linhas de 60 px; 3 passos de roda por rolagem o percorrem em 3 rolagens. */
const LIST: Pick<TabSpec, 'next' | 'target' | 'steps'> = { next: LIKERS_Q, target: 'post_likers', steps: 3 };
/** Espera pela lista depois do clique. */
export const LIKERS_WAIT_MS = 8_000;
/** Vezes que a leitura recarrega o post (a página mudou antes de a lista chegar) antes de desistir (stalled). */
export const LIKERS_MAX_REOPENS = 3;

const count = z.number().int().nonnegative();
export const shownLikesSchema = z.object({ shown: count.nullable(), hidden: z.boolean() });

/** A contagem que o post mostra. Escondida pelo criador, o like_count da resposta é um número de enfeite (3, visto): não é contagem. */
export function likesShown(post: Pick<Post, 'likeCount' | 'countsHidden'>): { shown: number | null; hidden: boolean } {
  const hidden = post.countsHidden === true;
  return { shown: !hidden && post.likeCount !== null && post.likeCount >= 0 ? post.likeCount : null, hidden };
}

/** A leitura das curtidas de um post, no cursor do job. */
export const likeReadSchema = z.object({
  sc: z.string().max(64),
  /** null = o post ainda não abriu. */
  postId: z.string().max(64).nullable(),
  creators: z.array(z.string().max(32)).max(20),
  shown: count.nullable(),
  hidden: z.boolean(),
  /** A lista já chegou: falta só rolar até o fim. */
  listed: z.boolean(),
  /** Pessoas lidas (com quem publicou o post), na ordem. */
  ids: z.array(z.string().max(32)).max(LIKERS_MAX_LIMIT),
  byCreator: count,
  // ListState de scrollList.
  pageId: z.string().nullable(),
  afterSeq: count,
  empty: count,
  scrolls: count,
  wrongPage: count.optional(),
  reopens: count,
  pages: count,
  warnings: count,
  stop: z.enum(LIKERS_STOPS).nullable(),
  code: z.string().max(64).nullable(),
  retryAt: count.nullable(),
});
export type LikeRead = z.infer<typeof likeReadSchema>;

/** open: o post que a aba já mostra (o job 'audience' acabou de ler os comentários dele). */
export function startLikes(shortcode: string, open: Partial<Pick<LikeRead, 'postId' | 'creators' | 'shown' | 'hidden' | 'pageId'>> = {}): LikeRead {
  const s: LikeRead = {
    sc: shortcode, postId: null, creators: [], shown: null, hidden: false, listed: false, ids: [], byCreator: 0, pageId: null, afterSeq: 0, empty: 0, scrolls: 0,
    reopens: 0, pages: 0, warnings: 0, stop: null, code: null, retryAt: null, ...open,
  };
  if (s.postId !== null) noLikes(s);
  return s;
}

export interface LikesOptions {
  limit: number;
  /** Rolagens da lista que veio menor que a contagem; 0 = não rola. */
  maxScrolls: number;
  /** Já há algo lido neste job: orçamento esgotado termina com o que tem, em vez de subir para a fila. */
  partial: boolean;
}

export interface LikesOut {
  items: JobItem[];
  postLookups: PostLookup[];
}

function stopAt(s: LikeRead, stop: LikersStop, code: string | null = null, retryAt: number | null = null): void {
  s.stop = stop;
  s.code = code;
  s.retryAt = retryAt;
}

/** O post mostra 0 curtidas: não há lista a abrir. */
function noLikes(s: LikeRead): void {
  if (s.shown === 0) stopAt(s, 'end');
}

/** A lista acabou: tudo o que o post mostra, ou o que o Instagram quis entregar. */
function finish(s: LikeRead): void {
  if (s.hidden) return stopAt(s, 'hidden');
  stopAt(s, s.shown === null ? 'no_total' : s.ids.length < s.shown ? 'cut' : 'end');
}

/** A lista de quem curtiu este post numa entrada do buffer, ou null. */
function likersInEntry(e: NetEntry, postId: string): { items: User[]; warnings: number; seq: number } | null {
  if (e.friendlyName !== LIKERS_Q) return null;
  const p = parseNetEntry(e);
  if (p === null || p.kind !== 'likers' || p.result.value === null) return null;
  const v = p.result.value;
  return sameMedia(v.mediaId, { id: postId, pk: postId.split('_')[0]! }) ? { items: v.items, warnings: p.result.warnings.length, seq: e.seq } : null;
}

function consume(s: LikeRead, out: LikesOut, page: { items: User[]; warnings: number; seq: number }, o: LikesOptions): void {
  s.listed = true;
  s.afterSeq = Math.max(s.afterSeq, page.seq);
  s.pages++;
  s.warnings += page.warnings;
  const known = new Set(s.ids);
  for (const user of page.items) {
    const id = user.id;
    if (id === null || !USER_ID_PATTERN.test(id) || known.has(id)) continue;
    if (s.ids.length >= o.limit) return stopAt(s, 'limit');
    known.add(id);
    s.ids.push(id);
    out.items.push({ kind: 'user', user });
    if (s.creators.includes(id)) s.byCreator++;
    else out.items.push({ kind: 'edge', edge: { kind: 'liked', srcId: id, dstId: s.postId! } });
  }
  if (o.maxScrolls === 0 || (s.shown !== null && s.ids.length >= s.shown)) finish(s);
}

async function open(ctx: StepContext, s: LikeRead, out: LikesOut): Promise<void> {
  const r = await loadPost(ctx, s.sc, s.postId);
  s.pageId = r.at.pageId;
  s.afterSeq = r.at.afterSeq;
  if ('code' in r) {
    if (s.postId === null) out.postLookups.push({ shortcode: s.sc, postId: null, code: r.code, commentsRead: false });
    return stopAt(s, r.code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable', r.code);
  }
  s.postId = r.opened.id;
  Object.assign(s, likesShown(r.opened.post));
  s.creators = [...new Set([...s.creators, ...r.opened.creators])].slice(0, 20);
  s.warnings += r.opened.warnings;
  out.items.push(...r.opened.items);
  // Sem postLookups aqui: a consulta diria que os comentários não foram lidos, e get_post já aceita o post gravado há pouco.
  noLikes(s);
}

async function reopen(ctx: StepContext, s: LikeRead, out: LikesOut): Promise<void> {
  if (s.reopens >= LIKERS_MAX_REOPENS) return stopAt(s, 'stalled');
  s.reopens++;
  await open(ctx, s, out);
}

/** Abre a lista: a que já chegou, senão um clique na contagem e a espera. */
async function openList(ctx: StepContext, s: LikeRead, o: LikesOptions, out: LikesOut): Promise<void> {
  if (!(await onPost(ctx, s.sc))) return reopen(ctx, s, out);
  const pageId = s.pageId!;
  const find = (waitMs: number) => findInPage(ctx, { pageId, afterSeq: s.afterSeq }, (e) => likersInEntry(e, s.postId!), waitMs);
  let page = await find(0);
  if (page === null) {
    let raw: unknown;
    try {
      raw = await ctx.call('likes_open', { shortcode: s.sc });
    } catch (err) {
      if (!(err instanceof JobInterrupt)) throw err;
      if (err.code === ErrorCode.WRONG_PAGE) return reopen(ctx, s, out);
      if (err.code === ErrorCode.NO_LIKES) return stopAt(s, s.hidden ? 'hidden' : 'no_list', err.code);
      if (err.code === ErrorCode.TIMEOUT) return stopAt(s, 'stalled', err.code);
      // LIKE_CHANGED também: o job falha com ele, e nada mais é clicado.
      throw err;
    }
    const r = likesOpenResultSchema.safeParse(raw);
    if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (r.data.pageId !== pageId) return reopen(ctx, s, out);
    page = await find(LIKERS_WAIT_MS);
    if (page === null) {
      if (!r.data.visible) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
      return stopAt(s, 'stalled');
    }
  }
  consume(s, out, page, o);
}

/** Rola a lista que veio menor que a contagem (ou sem contagem) até o fim dela, lendo o que vier. */
async function scrollOnce(ctx: StepContext, s: LikeRead, o: LikesOptions, out: LikesOut): Promise<void> {
  // A aba saiu do post: a lista já foi lida; o que falta é só conferir se vinha mais.
  if (!(await onPost(ctx, s.sc))) return finish(s);
  const r = await scrollList(ctx, s, LIST, (e) => likersInEntry(e, s.postId!) !== null, o.maxScrolls);
  if (r.kind === 'page') return consume(s, out, likersInEntry(r.entry, s.postId!)!, o);
  if (r.kind === 'ceiling') return stopAt(s, 'budget');
  if (r.kind === 'budget') return stopAt(s, 'budget', r.err.code, r.err.retryAt);
  if (r.kind === 'none' && !r.atBottom) {
    // As linhas já lidas passam sem nada novo: não é uma lista parada.
    s.empty = 0;
    return;
  }
  finish(s);
}

/**
 * Um passo da leitura das curtidas de um post: carregar, abrir a lista ou rolar. Muda s e out; s.stop diz se acabou. As recusas do
 * governador que não encerram (o teto por hora) sobem para a fila, que espera e volta.
 */
export async function likersStep(ctx: StepContext, s: LikeRead, o: LikesOptions, out: LikesOut): Promise<void> {
  try {
    if (s.postId === null) await open(ctx, s, out);
    else if (!s.listed) await openList(ctx, s, o, out);
    else await scrollOnce(ctx, s, o, out);
  } catch (err) {
    if (!budgetEnd(err, ctx.now()) || !(o.partial || s.postId !== null)) throw err;
    stopAt(s, 'budget', err.code, err.retryAt);
  }
}

/** O que foi lido, no fio e no resumo. truncated: há mais do que foi lido; com a contagem oculta, só se sabe quando o teto cortou. */
export function likesOf(s: Pick<LikeRead, 'shown' | 'hidden' | 'ids' | 'byCreator' | 'stop' | 'code'>): PostLikes {
  const collected = s.ids.length;
  return {
    shown: s.shown, hidden: s.hidden, collected, byCreator: s.byCreator, truncated: s.stop === 'limit' ? true : s.shown === null ? null : collected < s.shown,
    stop: s.stop, code: s.code,
  };
}

export const likersParamsSchema = z
  .object({
    shortcode: z.string().max(64).regex(IG_SHORTCODE_PATTERN, 'shortcode inválido'),
    /** Teto de pessoas. */
    limit: z.number().int().min(1).max(LIKERS_MAX_LIMIT),
    maxScrolls: z.number().int().min(0).max(LIKERS_MAX_SCROLLS).optional(),
  })
  .strict();
export type LikersParams = z.infer<typeof likersParamsSchema>;

/** A leitura no cursor de um job 'likers' (para likers_list), ou null. */
export function likersReadOf(cursor: unknown): LikeRead | null {
  return likeReadSchema.safeParse(cursor).data ?? null;
}

export const likersJob: JobType<LikersParams> = {
  type: LIKERS,
  paramsSchema: likersParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    let s = startLikes(p.shortcode);
    if (job.cursor !== null && job.cursor !== undefined) {
      const saved = likersReadOf(job.cursor);
      if (saved === null) throw new JobInterrupt(ErrorCode.INTERNAL);
      s = saved;
    }
    const maxScrolls = p.maxScrolls ?? LIKERS_MAX_SCROLLS;
    const out: LikesOut = { items: [], postLookups: [] };
    await likersStep(ctx, s, { limit: p.limit, maxScrolls, partial: false }, out);
    const { code, ...likes } = likesOf(s);
    return {
      cursor: s,
      progress: { done: s.ids.length, total: s.shown === null ? null : Math.min(s.shown, p.limit), unit: 'pessoas' },
      ...out,
      ...(s.stop !== null
        ? {
            done: {
              limit: p.limit, ...likes, pages: s.pages, scrolls: s.scrolls, maxScrolls, reopens: s.reopens, warnings: s.warnings,
              ...(code !== null ? { code } : {}), ...(s.retryAt !== null ? { retryAt: s.retryAt } : {}),
            },
          }
        : {}),
    };
  },
};

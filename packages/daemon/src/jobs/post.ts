// Job 'post' (sessão 2.3, só leitura): posts e reels avulsos por shortcode, um por passo. Abre
// https://www.instagram.com/p/<sc>/ (navigate, um page_view licenciado pelo governador; sempre /p/, também para reels: o
// Instagram abre o reel ali sem redirecionar, e /reel/ → /reels/ dá TIMEOUT no navigate), acha a mídia daquele shortcode no
// buffer da página (o JSON embutido de uma carga do zero, ou a resposta de rede de uma navegação pela SPA) e depois a primeira
// página de comentários (embutida: comments_media; pela rede: o REST /api/v1/media/<pk>/comments/). Grava o post, o dono, os
// coautores, os comentários e o resultado da consulta (post_lookups) na transação do passo. Sem chamada direta: o que foi
// lido há pouco vem do banco (post_get), quem decide é a tool get_post. Nenhum clique de ação.
//
// Por shortcode: mídia achada = lido (code null); sem a mídia, o job pergunta à aba (ig_status): aviso "Esta página não está
// disponível" = NOT_FOUND; senão POST_UNAVAILABLE (transitório). Sem extensão, aba ou login = o job pausa. Um código por
// shortcode não é falha do job: ele segue. Resumo só com contagens e códigos (nenhum shortcode nem conteúdo).
//
// Sessão 2.5: com params.views, depois do último shortcode vem o estágio das views (post-views.ts): uma visita à aba Reels de
// cada dono dos reels sem views, rolando como o job posts, para gravar o play_count deles.
import { ErrorCode, IG_SHORTCODE_PATTERN, POST_MAX_URLS } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { parseNetEntry, postTypeOf } from '@insta/shared/ig';
import type { Comment, Post } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN } from '../db/store';
import { findInPage, findPost, missingCode, navigateTo } from './capture';
import type { CaptureAt, FoundPost } from './capture';
import { viewsCursorSchema, viewsDone, viewsStep, viewsSummary } from './post-views';
import { JobInterrupt } from './types';
import type { JobItem, JobType, PostComment, PostLookup, StepContext, StepResult } from './types';

export const POST = 'post';
/**
 * Quanto esperar a primeira página de comentários depois de achar o post, quando ela ainda não está no buffer e o post tem
 * comentários (pela SPA o REST de comentários chega logo depois da mídia; embutidos, chegam junto).
 */
export const POST_COMMENTS_WAIT_MS = 6_000;

/** Lista de shortcodes válidos (até POST_MAX_URLS), sem repetição, na ordem. */
const shortcodeList = z
  .array(z.string().max(64).regex(IG_SHORTCODE_PATTERN, 'shortcode inválido'))
  .max(POST_MAX_URLS)
  .transform((s) => [...new Set(s)]);

/**
 * shortcodes: os lidos por /p/ (0 a 30). views (sessão 2.5): shortcodes cujos reels precisam de views (1 a 30): depois das
 * leituras, o estágio das views os procura na aba Reels de cada dono (post-views.ts). viewsMaxAgeMs: views mais velhas que
 * isto (ou sem data) também contam como faltando (get_post com refresh); ausente = só os reels sem views. Ao menos um de
 * shortcodes e views com algum shortcode.
 */
export const postParamsSchema = z
  .object({
    shortcodes: shortcodeList,
    views: shortcodeList.refine((s) => s.length > 0, 'views vazio').optional(),
    viewsMaxAgeMs: z.number().int().min(1).max(30 * 86_400_000).optional(),
  })
  .strict()
  .refine((p) => p.shortcodes.length > 0 || (p.views?.length ?? 0) > 0, 'nenhum shortcode');
export type PostParams = z.infer<typeof postParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  /** Próximo shortcode (índice em params.shortcodes). */
  i: count,
  read: count,
  notFound: count,
  unavailable: count,
  reels: count,
  carousels: count,
  images: count,
  comments: count,
  embedded: count,
  network: count,
  warnings: count,
  /** Estágio das views (sessão 2.5), depois do último shortcode; ausente = ainda não começou (ou sem params.views). */
  v: viewsCursorSchema.optional(),
});
type Cursor = z.infer<typeof cursorSchema>;
const START: Cursor = { i: 0, read: 0, notFound: 0, unavailable: 0, reels: 0, carousels: 0, images: 0, comments: 0, embedded: 0, network: 0, warnings: 0 };

/**
 * Id de mídia de comentários: comments_media.id vem como 'POLARIS_<pk>' (visto ao vivo em 2026-12-19); o caminho do REST traz
 * o pk ou '<pk>_<dono>'. O grupo 1 é o pk.
 */
const COMMENTS_MEDIA_ID = /^(?:POLARIS_)?([0-9]{1,32})(?:_[0-9]{1,32})?$/;

/** A mídia de comments_media.id (ou do caminho do REST) é este post? Compara pelo pk. */
function sameMedia(mediaId: string | null, post: Post): boolean {
  if (mediaId === null) return false;
  const m = COMMENTS_MEDIA_ID.exec(mediaId);
  const pk = post.pk ?? (post.id !== null ? post.id.split('_')[0]! : null);
  return m !== null && pk !== null && m[1] === pk;
}

/** pk do caminho /api/v1/media/<pk ou id>/comments/ (só os comentários de primeiro nível), ou null. */
function restCommentsMedia(url: string): string | null {
  try {
    const m = /^\/api\/v1\/media\/([0-9]{1,32}(?:_[0-9]{1,32})?)\/comments\/?$/.exec(new URL(url).pathname);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/** A primeira página de comentários deste post numa entrada do buffer (embutida, GraphQL ou REST), ou null. */
export function commentsInEntry(e: NetEntry, post: Post): { items: Comment[]; warnings: number } | null {
  const p = parseNetEntry(e);
  if (!p) return null;
  if (p.kind === 'commentsMedia') {
    const v = p.result.value;
    return v !== null && sameMedia(v.mediaId, post) ? { items: v.items, warnings: p.result.warnings.length } : null;
  }
  if (p.kind === 'comments') {
    const v = p.result.value;
    return v !== null && sameMedia(restCommentsMedia(e.url), post) ? { items: v.items, warnings: p.result.warnings.length } : null;
  }
  return null;
}

interface One {
  items: JobItem[];
  lookup: PostLookup;
  comments: PostComment[];
  found: FoundPost | null;
  warnings: number;
}

async function readOne(ctx: StepContext, shortcode: string): Promise<One> {
  const at: CaptureAt = await navigateTo(ctx, 'https://www.instagram.com/p/' + shortcode + '/');
  const found = await findPost(ctx, at, shortcode);
  const post = found?.post ?? null;
  if (found === null || post === null || post.id === null || !POST_ID_PATTERN.test(post.id)) {
    const code = await missingCode(ctx, ErrorCode.POST_UNAVAILABLE);
    return { items: [], lookup: { shortcode, postId: null, code, commentsRead: false }, comments: [], found: null, warnings: 0 };
  }
  // Comentários: os que já estão no buffer; espera curta só quando o post tem comentários e eles ainda não vieram.
  const waitMs = (post.commentCount ?? 0) > 0 && post.commentsDisabled !== true ? POST_COMMENTS_WAIT_MS : 0;
  const page = await findInPage(ctx, at, (e) => commentsInEntry(e, post), waitMs);
  const comments = (page?.items ?? []).filter((c) => c.id !== null && c.parentId === null);
  const items: JobItem[] = [];
  if (post.owner?.id) items.push({ kind: 'user', user: post.owner });
  for (const u of post.coauthors) if (u.id) items.push({ kind: 'user', user: u });
  items.push({ kind: 'post', post });
  for (const c of comments) if (c.user?.id) items.push({ kind: 'user', user: c.user });
  return {
    items,
    lookup: { shortcode, postId: post.id, code: null, commentsRead: page !== null },
    comments: comments.map((comment) => ({ postId: post.id!, comment })),
    found,
    warnings: found.warnings + (page?.warnings ?? 0),
  };
}

/** Só contagens e códigos: nada de shortcode nem de conteúdo. Usuários e posts distintos o runner acrescenta (items, media). */
function summaryOf(c: Cursor, p: PostParams): Record<string, unknown> {
  return {
    shortcodes: p.shortcodes.length, read: c.read, notFound: c.notFound, unavailable: c.unavailable, reels: c.reels, carousels: c.carousels,
    images: c.images, comments: c.comments, embedded: c.embedded, network: c.network, warnings: c.warnings,
    ...(p.views !== undefined ? { views: viewsSummary(c.v, p.views.length) } : {}),
  };
}

/** Progresso em posts: os shortcodes lidos por /p/ e os reels do estágio das views já resolvidos. */
const progressOf = (c: Cursor, p: PostParams) => ({ done: c.i + viewsDone(c.v), total: p.shortcodes.length + (p.views?.length ?? 0), unit: 'posts' });

export const postJob: JobType<PostParams> = {
  type: POST,
  paramsSchema: postParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    const shortcodes = p.shortcodes;
    const views = p.views ?? [];
    if (shortcodes.length + views.length === 0 || shortcodes.length > POST_MAX_URLS || views.length > POST_MAX_URLS) throw new JobInterrupt(ErrorCode.BAD_REQUEST);
    let c = START;
    if (job.cursor !== null && job.cursor !== undefined) {
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      c = parsed.data;
    }
    const shortcode = shortcodes[c.i];
    if (shortcode === undefined) {
      // Depois do último shortcode: o estágio das views, um passo por visita ou rolagem.
      if (views.length === 0) throw new JobInterrupt(ErrorCode.INTERNAL);
      const r = await viewsStep(ctx, views, p.viewsMaxAgeMs, c.v);
      const next: Cursor = { ...c, v: r.v };
      return { cursor: next, progress: progressOf(next, p), items: r.items, ...(r.finished ? { done: summaryOf(next, p) } : {}) };
    }
    const r = await readOne(ctx, shortcode);
    const code = r.lookup.code;
    const type = r.found ? postTypeOf(r.found.post) : null;
    const next: Cursor = {
      ...c,
      i: c.i + 1,
      read: c.read + (r.found ? 1 : 0),
      notFound: c.notFound + (code === ErrorCode.NOT_FOUND ? 1 : 0),
      unavailable: c.unavailable + (code === ErrorCode.POST_UNAVAILABLE ? 1 : 0),
      reels: c.reels + (type === 'reel' ? 1 : 0),
      carousels: c.carousels + (type === 'carousel' ? 1 : 0),
      images: c.images + (type === 'image' ? 1 : 0),
      comments: c.comments + r.comments.length,
      embedded: c.embedded + (r.found?.source === 'embedded' ? 1 : 0),
      network: c.network + (r.found?.source === 'network' ? 1 : 0),
      warnings: c.warnings + r.warnings,
    };
    const last = next.i >= shortcodes.length && views.length === 0;
    return {
      cursor: next,
      progress: progressOf(next, p),
      items: r.items,
      postLookups: [r.lookup],
      ...(r.comments.length > 0 ? { comments: r.comments } : {}),
      ...(last ? { done: summaryOf(next, p) } : {}),
    };
  },
};

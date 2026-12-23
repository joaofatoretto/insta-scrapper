// Job 'post' (sessão 2.3, só leitura): posts e reels avulsos por shortcode, um por passo. Abre
// https://www.instagram.com/p/<sc>/ (navigate, um page_view licenciado pelo governador; sempre /p/, também para reels: o
// Instagram abre o reel ali sem redirecionar, e /reel/ → /reels/ dá TIMEOUT no navigate), acha a mídia daquele shortcode no
// buffer da página (o JSON embutido de uma carga do zero, ou a resposta de rede de uma navegação pela SPA) e depois a primeira
// página de comentários (embutida: comments_media; pela rede: o REST /api/v1/media/<pk>/comments/). Grava o post, o dono, os
// coautores, os comentários e o resultado da consulta (post_lookups) na transação do passo. O que foi lido há pouco vem do
// banco (post_get), quem decide é a tool get_post. Nenhum clique de ação.
//
// Sessão 2.6 (chamada direta): um post que já está no banco (atualizar métricas) é lido primeiro pela chamada direta
// (direct_call post_shortcode: a página refaz o pedido que ela mesma fez, dentro do orçamento direct_call), com os mesmos
// parsers da leitura pela tela (uma entrada sintética), e os comentários por direct_call media_comments quando o post tem
// comentários. Sem modelo ou sem orçamento (NO_TEMPLATE, BUDGET_EXHAUSTED, LOCAL_CAP): esse post vai pela tela. Falha
// (DIRECT_CALL_FAILED, TIMEOUT, resposta sem o post...): pela tela, e o job desliga a chamada direta até o fim. BLOCKED (o
// daemon já abriu o disjuntor): o job pausa. Pausa humana, descanso ou fora do horário: o job espera e o mesmo passo tenta de
// novo. Post fora do banco: sempre pela tela, como antes.
//
// Por shortcode: mídia achada = lido (code null); sem a mídia, o job pergunta à aba (ig_status): aviso "Esta página não está
// disponível" = NOT_FOUND; senão POST_UNAVAILABLE (transitório). Sem extensão, aba ou login = o job pausa. Um código por
// shortcode não é falha do job: ele segue. Resumo só com contagens e códigos (nenhum shortcode nem conteúdo).
//
// Sessão 2.5: com params.views, depois do último shortcode vem o estágio das views (post-views.ts): uma visita à aba Reels de
// cada dono dos reels sem views, rolando como o job posts, para gravar o play_count deles.
import { DIRECT_POST_QUERY, ErrorCode, IG_SHORTCODE_PATTERN, POST_MAX_URLS, directCallKindSchema } from '@insta/shared';
import type { NetEntry, RpcResponse } from '@insta/shared';
import { parseNetEntry, postTypeOf } from '@insta/shared/ig';
import type { Comment, Post } from '@insta/shared/ig';
import { z } from 'zod';
import { POST_ID_PATTERN } from '../db/store';
import { findInPage, findPost, missingCode, navigateTo, postInEntry } from './capture';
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
  // Chamada direta (sessão 2.6); default para cursores gravados antes dela.
  /** Posts lidos pela chamada direta. */
  direct: count.default(0),
  /** Páginas de comentários lidas pela chamada direta. */
  directComments: count.default(0),
  /** Posts que tentaram a chamada direta e foram lidos pela tela. */
  directFallbacks: count.default(0),
  /** Código que desligou a chamada direta neste job (até o fim), ou null. */
  directOff: z.string().max(64).nullable().default(null),
  /** Estágio das views (sessão 2.5), depois do último shortcode; ausente = ainda não começou (ou sem params.views). */
  v: viewsCursorSchema.optional(),
});
type Cursor = z.infer<typeof cursorSchema>;
const START: Cursor = {
  i: 0, read: 0, notFound: 0, unavailable: 0, reels: 0, carousels: 0, images: 0, comments: 0, embedded: 0, network: 0, warnings: 0,
  direct: 0, directComments: 0, directFallbacks: 0, directOff: null,
};

/**
 * Id de mídia de comentários: comments_media.id vem como 'POLARIS_<pk>' (visto ao vivo em 2026-12-19); o caminho do REST traz
 * o pk ou '<pk>_<dono>'. O grupo 1 é o pk.
 */
const COMMENTS_MEDIA_ID = /^(?:POLARIS_)?([0-9]{1,32})(?:_[0-9]{1,32})?$/;

/** A mídia de comments_media.id (ou do caminho do REST, ou da lista de curtidas) é este post? Compara pelo pk. */
export function sameMedia(mediaId: string | null, post: Pick<Post, 'id' | 'pk'>): boolean {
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

/** Uma página de comentários deste post numa entrada do buffer (embutida, GraphQL ou REST), ou null. hasMore null = não diz. */
export function commentsInEntry(e: NetEntry, post: Pick<Post, 'id' | 'pk'>): { items: Comment[]; warnings: number; hasMore: boolean | null } | null {
  const p = parseNetEntry(e);
  if (!p) return null;
  if (p.kind === 'commentsMedia') {
    const v = p.result.value;
    return v !== null && sameMedia(v.mediaId, post) ? { items: v.items, warnings: p.result.warnings.length, hasMore: v.hasMore } : null;
  }
  if (p.kind === 'comments') {
    const v = p.result.value;
    return v !== null && sameMedia(restCommentsMedia(e.url), post) ? { items: v.items, warnings: p.result.warnings.length, hasMore: v.hasMore } : null;
  }
  return null;
}

interface One {
  items: JobItem[];
  lookup: PostLookup;
  comments: PostComment[];
  found: FoundPost | null;
  warnings: number;
  /** Como o post foi lido: pela tela (navegação) ou pela chamada direta. */
  via: 'screen' | 'direct';
  /** A primeira página de comentários veio pela chamada direta. */
  directComments: boolean;
}

/** O post tem comentários a ler (contagem conhecida acima de 0 e comentários ligados). */
const hasComments = (post: Post): boolean => (post.commentCount ?? 0) > 0 && post.commentsDisabled !== true;

/** Itens, consulta e comentários de um post lido (pela tela ou pela chamada direta). */
function oneOf(
  shortcode: string,
  found: FoundPost,
  page: { items: Comment[]; warnings: number } | null,
  via: One['via'],
  directComments = false,
): One {
  const post = found.post;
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
    via,
    directComments,
  };
}

/** Leitura pela tela: navega para /p/<sc>/ e procura no buffer da página (sessão 2.3). */
async function readScreen(ctx: StepContext, shortcode: string): Promise<One> {
  const url = 'https://www.instagram.com/p/' + shortcode + '/';
  let at: CaptureAt = await navigateTo(ctx, url);
  let found = at.already === true ? await findInPage(ctx, at, (e) => postInEntry(e, shortcode), 0) : await findPost(ctx, at, shortcode);
  // A aba já estava no post, mas o buffer não o tem mais (uma leitura longa de comentários o empurrou para fora): carrega de novo.
  if (found === null && at.already === true) {
    at = await navigateTo(ctx, url, { load: true });
    found = await findPost(ctx, at, shortcode);
  }
  const post = found?.post ?? null;
  if (found === null || post === null || post.id === null || !POST_ID_PATTERN.test(post.id)) {
    const code = await missingCode(ctx, ErrorCode.POST_UNAVAILABLE);
    return {
      items: [], lookup: { shortcode, postId: null, code, commentsRead: false }, comments: [], found: null, warnings: 0, via: 'screen', directComments: false,
    };
  }
  // Comentários: os que já estão no buffer; espera curta só quando o post tem comentários e eles ainda não vieram.
  const page = await findInPage(ctx, at, (e) => commentsInEntry(e, post), hasComments(post) ? POST_COMMENTS_WAIT_MS : 0);
  return oneOf(shortcode, found, page, 'screen');
}

// Chamada direta (sessão 2.6) ----------------------------------------------------------------------------------------------

/** Origem das entradas sintéticas (a chamada direta é sempre feita pela página do Instagram, na mesma origem). */
const IG_ORIGIN = 'https://www.instagram.com';

/** Sem modelo ou sem orçamento: esse post vai pela tela; o próximo tenta a chamada direta de novo. */
const DIRECT_SKIP_CODES: readonly string[] = [ErrorCode.NO_TEMPLATE, ErrorCode.BUDGET_EXHAUSTED, ErrorCode.LOCAL_CAP];
/** Recusas do governador com prazo: o job espera (waiting) e o mesmo passo tenta de novo. */
const DIRECT_WAIT_CODES: readonly string[] = [ErrorCode.PACING, ErrorCode.RESTING, ErrorCode.OUTSIDE_ACTIVE_HOURS];
/**
 * Sem extensão, aba ou login: o job pausa (a leitura pela tela também não andaria, e uma aba deslogada é motivo para parar,
 * não para navegar).
 */
const DIRECT_PAUSE_CODES: readonly string[] = [
  ErrorCode.EXTENSION_NOT_CONNECTED, ErrorCode.EXTENSION_DISCONNECTED, ErrorCode.NO_IG_TAB, ErrorCode.NOT_LOGGED_IN,
];

/** Resultado ok de direct_call (o daemon devolve só o kind, o status e o corpo). */
const directOkSchema = z.object({ kind: directCallKindSchema, status: z.literal(200), body: z.string() }).strict();

/** Uma chamada direta: o corpo (ok), 'skip' (vai pela tela), 'off' com o código (tela e desliga) ou lança JobInterrupt. */
type DirectAnswer = { ok: true; body: string } | { ok: false; skip: true } | { ok: false; skip: false; code: string };

/**
 * direct_call pelo /rpc do job. BLOCKED (o daemon já abriu o disjuntor) = JobInterrupt (o job pausa com todos os outros);
 * PACING, RESTING, OUTSIDE_ACTIVE_HOURS = JobInterrupt com retryAt (o runner espera); sem extensão, aba ou login =
 * JobInterrupt (pausa). Nunca tenta de novo por conta própria.
 */
async function directCall(ctx: StepContext, kind: 'post_shortcode' | 'media_comments', target: string): Promise<DirectAnswer> {
  const res: RpcResponse = await ctx.rpc('direct_call', { kind, target });
  if (!res.ok) {
    const code = res.error.code;
    if (code === ErrorCode.BLOCKED || DIRECT_WAIT_CODES.includes(code) || DIRECT_PAUSE_CODES.includes(code)) {
      throw new JobInterrupt(code, res.error.retryAt ?? null);
    }
    if (DIRECT_SKIP_CODES.includes(code)) return { ok: false, skip: true };
    return { ok: false, skip: false, code };
  }
  const r = directOkSchema.safeParse(res.result);
  if (!r.success || r.data.kind !== kind) return { ok: false, skip: false, code: ErrorCode.INVALID_RESPONSE };
  return { ok: true, body: r.data.body };
}

/** Entrada sintética com o corpo de uma chamada direta, para os mesmos parsers da leitura pela tela. */
function syntheticEntry(ctx: StepContext, e: { method: 'GET' | 'POST'; url: string; friendlyName?: string; body: string }): NetEntry {
  const now = Math.max(0, Math.floor(ctx.now()));
  return {
    seq: 1, kind: 'xhr', method: e.method, url: e.url, status: 200, ...(e.friendlyName !== undefined ? { friendlyName: e.friendlyName } : {}),
    startedAt: now, endedAt: now, body: e.body,
  };
}

/**
 * Leitura pela chamada direta: lido (one; off = código que desliga a chamada direta no resto do job, quando os comentários
 * falharam), 'skip' (vai pela tela) ou 'off' com o código (pela tela, e desliga a chamada direta no resto do job).
 */
type DirectRead = { one: One; off: string | null } | { skip: true } | { off: string } | { unknown: string };

/**
 * Códigos em que o pedido do post pode ter saído sem resposta legível (resultado desconhecido): o post não vai à tela neste
 * passo (fica POST_UNAVAILABLE, transitório) e a chamada direta desliga no resto do job; nada de abrir a mesma página logo
 * depois de um pedido sem resposta (revisão da sessão 2.6).
 */
const DIRECT_UNKNOWN_CODES: readonly string[] = [ErrorCode.TIMEOUT, ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, ErrorCode.INVALID_RESPONSE];

async function readDirect(ctx: StepContext, shortcode: string): Promise<DirectRead> {
  const a = await directCall(ctx, 'post_shortcode', shortcode);
  if (!a.ok) return a.skip ? { skip: true } : DIRECT_UNKNOWN_CODES.includes(a.code) ? { unknown: a.code } : { off: a.code };
  const entry = syntheticEntry(ctx, { method: 'POST', url: IG_ORIGIN + '/api/graphql', friendlyName: DIRECT_POST_QUERY, body: a.body });
  const hit = postInEntry(entry, shortcode);
  const post = hit?.post ?? null;
  // O post não veio no corpo (apagado, formato novo): a tela decide o código; a chamada direta para neste job.
  if (hit === null || post === null || post.id === null || !POST_ID_PATTERN.test(post.id)) return { off: ErrorCode.POST_UNAVAILABLE };
  const found: FoundPost = { post, source: 'network', warnings: hit.warnings };
  if (!hasComments(post)) return { one: oneOf(shortcode, found, null, 'direct'), off: null };
  // Comentários: qualquer falha (sem modelo, sem orçamento, resposta inútil) = commentsRead false, sem tela por isso. Uma
  // falha de verdade também desliga a chamada direta no resto do job; BLOCKED pausa o job (lança).
  let c: DirectAnswer;
  try {
    c = await directCall(ctx, 'media_comments', post.id);
  } catch (err) {
    if (err instanceof JobInterrupt && (DIRECT_WAIT_CODES.includes(err.code) || DIRECT_PAUSE_CODES.includes(err.code))) {
      // Pausa humana longa demais, ou a aba sumiu, para os comentários: o post já foi lido (sem refazer o pedido dele num
      // novo passo); os comentários ficam para a próxima leitura. Sem aba ou extensão, o próximo passo é que pausa.
      c = { ok: false, skip: true };
    } else throw err;
  }
  if (!c.ok) return { one: oneOf(shortcode, found, null, 'direct'), off: c.skip ? null : c.code };
  const page = commentsInEntry(syntheticEntry(ctx, { method: 'GET', url: IG_ORIGIN + '/api/v1/media/' + post.id + '/comments/', body: c.body }), post);
  // Corpo sem os comentários deste post: commentsRead false e a chamada direta para no resto do job.
  return { one: oneOf(shortcode, found, page, 'direct', page !== null), off: page === null ? ErrorCode.INVALID_RESPONSE : null };
}

/** O post já está no banco com um id válido (atualizar métricas): candidato à chamada direta. */
function knownPost(ctx: StepContext, shortcode: string): boolean {
  try {
    return ctx.read.postsByShortcodes([shortcode]).some((r) => r.shortcode === shortcode && POST_ID_PATTERN.test(r.id));
  } catch {
    return false;
  }
}

/** Um shortcode: pela chamada direta quando dá (post no banco, chamada direta ligada no job), senão pela tela. */
async function readOne(ctx: StepContext, shortcode: string, directOn: boolean): Promise<One & { tried: boolean; off: string | null }> {
  if (directOn && knownPost(ctx, shortcode)) {
    const d = await readDirect(ctx, shortcode);
    if ('one' in d) return { ...d.one, tried: true, off: d.off };
    if ('unknown' in d) {
      return {
        items: [], lookup: { shortcode, postId: null, code: ErrorCode.POST_UNAVAILABLE, commentsRead: false }, comments: [], found: null, warnings: 0,
        via: 'direct', directComments: false, tried: true, off: d.unknown,
      };
    }
    return { ...(await readScreen(ctx, shortcode)), tried: true, off: 'off' in d ? d.off : null };
  }
  return { ...(await readScreen(ctx, shortcode)), tried: false, off: null };
}

/** Só contagens e códigos: nada de shortcode nem de conteúdo. Usuários e posts distintos o runner acrescenta (items, media). */
function summaryOf(c: Cursor, p: PostParams): Record<string, unknown> {
  return {
    shortcodes: p.shortcodes.length, read: c.read, notFound: c.notFound, unavailable: c.unavailable, reels: c.reels, carousels: c.carousels,
    images: c.images, comments: c.comments, embedded: c.embedded, network: c.network, warnings: c.warnings,
    direct: c.direct, directComments: c.directComments, directFallbacks: c.directFallbacks, directOff: c.directOff,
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
    const r = await readOne(ctx, shortcode, c.directOff === null);
    const viaScreen = r.via === 'screen';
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
      embedded: c.embedded + (viaScreen && r.found?.source === 'embedded' ? 1 : 0),
      network: c.network + (viaScreen && r.found?.source === 'network' ? 1 : 0),
      warnings: c.warnings + r.warnings,
      direct: c.direct + (r.via === 'direct' && r.found !== null ? 1 : 0),
      directComments: c.directComments + (r.directComments ? 1 : 0),
      directFallbacks: c.directFallbacks + (r.tried && viaScreen ? 1 : 0),
      directOff: c.directOff ?? r.off,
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

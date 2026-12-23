// Tools get_comments e engaged_audience (sessão 4.1; curtidas, 4.2): os comentários de um post e quem comentou (e, se pedido, curtiu) nos
// últimos posts de uma conta. O
// fluxo do job é o de similar_accounts e get_tagged (discover-tools.ts): um pedido igual em andamento é acompanhado, um terminado há
// pouco responde do banco, e o resto começa um job e espera até wait_s. Textos, usernames e nomes são de terceiros: cortados e com
// o aviso de não confiável.
import {
  AUDIENCE_CACHE_MAX_AGE_MS, AUDIENCE_DEFAULT_PER_POST, AUDIENCE_DEFAULT_POSTS, AUDIENCE_MAX_PER_POST, AUDIENCE_MAX_POSTS, COMMENTS_CACHE_MAX_AGE_MS,
  COMMENTS_DEFAULT_LIMIT, COMMENTS_DEFAULT_THREADS, COMMENTS_LISTS, COMMENTS_MAX_LIMIT, COMMENTS_MAX_THREADS, COMMENTS_UNTRUSTED_NOTICE, COMPACT, FINAL_JOB_STATUSES, Method,
  commentsListResultSchema, postShortcodeFromInput,
} from '@insta/shared';
import type { CommentItem, Commenter, CommentsListKind, CommentsListResult } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { cutText } from './compact';
import { answer, badRequest, checkCommon, checkPaging, commonHints, guard, isInt, iso, num, run } from './discover-tools';
import type { CommonArgs, Ran } from './discover-tools';

const MAX_OFFSET = 1_000_000;
/** Pessoas no resumo de get_comments (view comments), por username. */
const TOP_COMMENTERS = 10;

type Row = { o: Record<string, unknown>; cut: number };
const parse = (x: unknown): CommentsListResult | null => commentsListResultSchema.safeParse(x).data ?? null;
const day = (s: number | null) => (s === null ? null : iso(s * 1_000));

function cutter(): { text(s: string | null): string | null; cut(): number } {
  let n = 0;
  return {
    text: (s) => {
      if (s === null) return null;
      const c = cutText(s);
      if (c.cut) n++;
      return c.text;
    },
    cut: () => n,
  };
}

function commentOut(c: CommentItem): Row {
  const t = cutter();
  const o: Record<string, unknown> = { id: c.id };
  if (c.parentId !== null) o.replyTo = c.parentId;
  o.user = t.text(c.username);
  o.text = t.text(c.text);
  o.likes = c.likes;
  o.at = day(c.createdAt);
  if ((c.replies ?? 0) > 0) o.replies = c.replies;
  if (c.byCreator) o.byCreator = true;
  return { o, cut: t.cut() };
}

function personOut(p: Commenter): Row {
  const t = cutter();
  const o: Record<string, unknown> = { username: t.text(p.username) };
  // A resposta de comentários não traz nome, privado nem seguidores: só vêm do que o banco já sabia.
  if (p.fullName !== null) o.fullName = t.text(p.fullName);
  if (p.isVerified === true) o.isVerified = true;
  if (p.isPrivate !== null) o.isPrivate = p.isPrivate;
  if (p.followers !== null) o.followers = p.followers;
  // postsLiked e score só com as curtidas lidas: score = os pesos x (posts em que comentou, posts que curtiu).
  Object.assign(o, { ...(p.score !== null ? { score: p.score, postsLiked: p.postsLiked } : {}), posts: p.posts, comments: p.comments, likes: p.likes, lastAt: day(p.lastAt) });
  return { o, cut: t.cut() };
}

/** O ranking de pessoas muda a cada página lida: enquanto o job não termina, a paginação por offset pularia e repetiria gente. */
const ranking = (r: Ran<CommentsListResult>, hints: string[]): { provisional: boolean } => {
  const provisional = r.source === 'partial' && !FINAL_JOB_STATUSES.includes(r.job.status);
  if (provisional) hints.push('A ordem das pessoas ainda muda enquanto o job lê: pagine (offset) só depois que ele terminar.');
  return { provisional };
};

const listing = (client: DaemonClient, list: CommentsListKind, offset: number, limit: number = COMPACT.maxLimit) => (jobId: string) =>
  client.rpc(Method.comments_list, { jobId, list, offset, limit });

// get_comments ----------------------------------------------------------------------------------------------------------

export interface GetCommentsArgs extends Omit<CommonArgs, 'handle'> {
  url: string;
  limit?: number | undefined;
  replies?: boolean | undefined;
  max_threads?: number | undefined;
  view?: string | undefined;
}

function commentsHints(r: Ran<CommentsListResult>, limit: number, threads: number | undefined): string[] {
  const summary = r.job.summary ?? null;
  const hints = commonHints(r, 'get_comments', 'post');
  const { totals } = r.list;
  const post = r.list.posts[0];
  const shown = post?.shown ?? null;
  const stop = summary?.['stop'];
  const repliesShown = post?.repliesShown ?? 0;
  if (stop === 'limit') hints.push('O teto (limit ' + limit + ') parou a coleta: há mais comentários. Aumente limit (até ' + COMMENTS_MAX_LIMIT + ').');
  if (stop === 'stalled') {
    hints.push('A lista de comentários não carregou (ou parou de carregar): confira a aba do Instagram (se a extensão acabou de ser atualizada, recarregue a aba com F5) e chame de novo com refresh: true.');
  }
  if (stop === 'disabled') hints.push('Os comentários deste post estão desligados.');
  if (stop === 'end' && shown !== null) {
    if (threads === undefined && repliesShown > 0) {
      hints.push('O total que o Instagram mostra (shown) inclui as respostas: ' + repliesShown + ' nos comentários lidos (repliesShown). replies: true abre as respostas.');
    }
    const reached = totals.comments + Math.max(repliesShown, totals.replies);
    if (reached < shown) {
      hints.push('A lista acabou com ' + reached + ' de ' + shown + ' (comentários lidos mais as respostas deles): o Instagram não entregou o resto (ocultos, filtrados ou apagados).');
    }
  }
  const missed = num(summary, 'threadsMissed') ?? 0;
  if (missed > 0) hints.push(missed + ' comentário(s) ficaram sem as respostas abertas ou com elas pela metade.');
  if (threads !== undefined && num(summary, 'threads') === threads) hints.push('Abriu as respostas de até ' + threads + ' comentários (max_threads); pode haver mais.');
  return hints;
}

/** get_comments: os comentários de um post (com respostas, se pedido) e quem comentou. */
export function getCommentsHandler(client: DaemonClient, args: GetCommentsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const shortcode = typeof args.url === 'string' ? postShortcodeFromInput(args.url) : null;
    if (shortcode === null) return badRequest('url inválida: use a URL do post ou reel (https://www.instagram.com/p/<shortcode>/) ou o shortcode.');
    const c = checkPaging(args, MAX_OFFSET);
    if (typeof c === 'string') return badRequest(c);
    const limit = args.limit ?? COMMENTS_DEFAULT_LIMIT;
    if (!isInt(limit, 1, COMMENTS_MAX_LIMIT)) return badRequest('limit precisa ser um inteiro de 1 a ' + COMMENTS_MAX_LIMIT + ' (padrão ' + COMMENTS_DEFAULT_LIMIT + ').');
    if (args.replies !== undefined && typeof args.replies !== 'boolean') return badRequest('replies é true ou false.');
    if (args.max_threads !== undefined && args.replies !== true) return badRequest('max_threads só vale com replies: true.');
    const threads = args.replies === true ? (args.max_threads ?? COMMENTS_DEFAULT_THREADS) : undefined;
    if (threads !== undefined && !isInt(threads, 1, COMMENTS_MAX_THREADS)) return badRequest('max_threads precisa ser um inteiro de 1 a ' + COMMENTS_MAX_THREADS + '.');
    const view = (args.view ?? 'comments') as CommentsListKind;
    if (!(COMMENTS_LISTS as readonly unknown[]).includes(view)) return badRequest('view é comments (padrão) ou commenters.');
    const r = await run<CommentsListResult>(client, {
      type: 'comments', params: { shortcode, limit, ...(threads !== undefined ? { threads } : {}) }, refresh: c.refresh, offset: c.offset, jobId: c.jobId, waitMs: c.waitMs,
      cacheMs: COMMENTS_CACHE_MAX_AGE_MS, visible: true, list: listing(client, view, c.offset), parse,
    });
    if ('error' in r) return r.error;
    const { totals } = r.list;
    const post = r.list.posts[0];
    const head: Record<string, unknown> = {
      shortcode,
      // shown = o total que o Instagram mostra, com as respostas; collected e replies = o que foi lido.
      counts: {
        shown: post?.shown ?? null, collected: totals.comments, repliesShown: post?.repliesShown ?? 0, replies: totals.replies,
        commenters: totals.commenters, byCreator: totals.byCreator,
      },
    };
    const hints = commentsHints(r, limit, threads);
    if (view === 'commenters') return answer(r, head, 'commenters', r.list.commenters.map(personOut), c.offset, COMMENTS_UNTRUSTED_NOTICE, hints, ranking(r, hints));
    if (c.offset === 0 && totals.commenters > 0) {
      const top = await listing(client, 'commenters', 0, TOP_COMMENTERS)(r.job.id);
      const people = top.ok ? (parse(top.result)?.commenters ?? []) : [];
      if (people.length > 0) head.topCommenters = people.map((p) => ({ user: p.username === null ? null : cutText(p.username).text, comments: p.comments }));
    }
    return answer(r, head, 'comments', r.list.comments.map(commentOut), c.offset, COMMENTS_UNTRUSTED_NOTICE, hints);
  });
}

// engaged_audience ------------------------------------------------------------------------------------------------------

export interface EngagedAudienceArgs extends CommonArgs {
  posts?: number | undefined;
  per_post?: number | undefined;
  likes?: boolean | undefined;
}

/** engaged_audience: quem comentou (e, com likes, curtiu) nos últimos posts de uma conta, com a frequência de cada pessoa. */
export function engagedAudienceHandler(client: DaemonClient, args: EngagedAudienceArgs): Promise<CallToolResult> {
  return guard(async () => {
    const c = checkCommon(args, MAX_OFFSET);
    if (typeof c === 'string') return badRequest(c);
    const posts = args.posts ?? AUDIENCE_DEFAULT_POSTS;
    if (!isInt(posts, 1, AUDIENCE_MAX_POSTS)) return badRequest('posts precisa ser um inteiro de 1 a ' + AUDIENCE_MAX_POSTS + ' (padrão ' + AUDIENCE_DEFAULT_POSTS + ').');
    const perPost = args.per_post ?? AUDIENCE_DEFAULT_PER_POST;
    if (!isInt(perPost, 1, AUDIENCE_MAX_PER_POST)) return badRequest('per_post precisa ser um inteiro de 1 a ' + AUDIENCE_MAX_PER_POST + ' (padrão ' + AUDIENCE_DEFAULT_PER_POST + ').');
    if (args.likes !== undefined && typeof args.likes !== 'boolean') return badRequest('likes é true ou false.');
    const likes = args.likes === true;
    const r = await run<CommentsListResult>(client, {
      type: 'audience', params: { handle: c.handle, posts, perPost, ...(likes ? { likes } : {}) }, refresh: c.refresh, offset: c.offset, jobId: c.jobId, waitMs: c.waitMs,
      cacheMs: AUDIENCE_CACHE_MAX_AGE_MS, visible: true, list: listing(client, 'commenters', c.offset), parse,
    });
    if ('error' in r) return r.error;
    const { totals } = r.list;
    const summary = r.job.summary ?? null;
    const hints = commonHints(r, 'engaged_audience');
    const stop = summary?.['stop'];
    const found = num(summary, 'found');
    if (stop === 'private') hints.push('PRIVATE: perfil privado que a conta ativa não segue; os posts não aparecem.');
    if (stop === 'stalled') {
      hints.push('A grade de posts não carregou inteira (' + (found ?? 0) + ' dos ' + posts + ' posts pedidos): confira a aba do Instagram e chame de novo com refresh: true.');
    }
    if (stop === 'end' && found !== undefined && found < posts) hints.push('A conta mostrou ' + found + ' posts, menos que os ' + posts + ' pedidos.');
    if ((num(summary, 'failed') ?? 0) > 0) hints.push(num(summary, 'failed') + ' post(s) não abriram ou pararam de carregar (veja readPosts): este resultado não vale como cache.');
    if ((num(summary, 'cut') ?? 0) > 0) hints.push(num(summary, 'cut') + ' post(s) pararam no teto de comentários (per_post ' + perPost + ') ou de rolagens: há mais comentários neles.');
    const short = r.list.posts.filter((p) => p.stop === 'end' && p.shown !== null && p.collected + p.repliesShown < p.shown);
    if (short.length > 0) {
      hints.push('Em ' + short.length + ' post(s) a lista acabou antes do total mostrado (collected mais repliesShown menor que shown, em readPosts): o Instagram não entregou o resto (ocultos, filtrados ou apagados).');
    }
    if (totals.commenters > 0) hints.push('Só comentários de primeiro nível: as respostas não são abertas (get_comments com replies: true abre as de um post).');
    const { weights } = r.list;
    if (weights !== null) {
      hints.push('A ordem é a de score = ' + weights.comment + ' x posts (em que a pessoa comentou) + ' + weights.like + ' x postsLiked (que curtiu); likes são as curtidas nos comentários dela.');
      const cut = num(summary, 'likesCut') ?? 0;
      const hidden = num(summary, 'likesHidden') ?? 0;
      const missed = num(summary, 'likesFailed') ?? 0;
      const noList = num(summary, 'likesNoList') ?? 0;
      if (cut > 0) hints.push('Em ' + cut + ' post(s) o Instagram entregou menos pessoas do que as curtidas mostradas (corta a lista em ~100): quem não aparece pode ter curtido.');
      if (hidden > 0) hints.push('Em ' + hidden + ' post(s) o criador esconde a contagem de curtidas (likes.shown null, em readPosts): não há total.');
      if (noList > 0) hints.push('Em ' + noList + ' post(s) não há um controle reconhecido que abra a lista de curtidas (NO_LIKES, em readPosts): nada foi clicado neles.');
      if (missed > 0) hints.push('Em ' + missed + ' post(s) a lista de curtidas não chegou (likes.stop, em readPosts): este resultado não vale como cache.');
    }
    const head = {
      handle: c.handle,
      likesRead: weights !== null,
      ...(weights !== null ? { weights } : {}),
      counts: {
        people: r.list.total, comments: totals.comments, byCreator: totals.byCreator, posts: r.list.posts.length,
        ...(weights !== null ? { commenters: totals.commenters, likers: totals.likers } : {}),
      },
      // Por post: o total que o Instagram mostra (com as respostas), os lidos e por que parou.
      readPosts: r.list.posts.map((p) => ({
        shortcode: p.shortcode, shown: p.shown, collected: p.collected, repliesShown: p.repliesShown, stop: p.stop, ...(p.code !== null ? { code: p.code } : {}),
        ...(p.likes !== null
          ? { likes: { shown: p.likes.shown, collected: p.likes.collected, stop: p.likes.stop, ...(p.likes.hidden ? { hiddenByCreator: true } : {}), ...(p.likes.code !== null ? { code: p.likes.code } : {}) } }
          : {}),
      })),
    };
    return answer(r, head, 'people', r.list.commenters.map(personOut), c.offset, COMMENTS_UNTRUSTED_NOTICE, hints, ranking(r, hints));
  });
}

// Métodos de leitura do /rpc (sessão 2.1): resolvidos pelo daemon só sobre o banco; nunca tocam no Instagram. Quem lê na
// aba são os jobs (tipo 'profile'); estes métodos só dizem o que o banco já sabe e de quando. Os textos vão inteiros (o MCP
// corta e marca como não confiáveis).
import {
  COMPACT, ErrorCode, Method, downloadListParamsSchema, POST_CACHE_MAX_AGE_MS, PROFILE_LATEST_POSTS, PROFILE_MAX_AGE_MS, POSTS_MAX_LIMIT, SEARCH_LIST_DEFAULT_LIMIT,
  normalizeSearchQuery, postGetParamsSchema, postsListParamsSchema, profileGetParamsSchema, rpcErr, rpcOk, searchGetParamsSchema, searchListParamsSchema,
  commentsListParamsSchema, connectionsListParamsSchema, likersListParamsSchema, similarListParamsSchema,
} from '@insta/shared';
import type {
  CommentItem, Commenter, CommentsListResult, Connection, ConnectionsListResult, DownloadListResult, Liker, LikersListResult, PostEntry, PostGetResult, PostListItem, PostsListResult, ProfileEntry, ProfileGetResult, ProfileUser, SearchGetResult, SearchListResult, SearchResultItem,
  SearchView, SimilarAccount, SimilarListResult,
} from '@insta/shared';
import type { PostRow, SearchRow, Store, UserRow } from './db/store';
import { jobView } from './jobs/methods';
import { AUDIENCE, audienceReadOf, audienceWithLikes } from './jobs/audience';
import { COMMENTS, commentsReadOf } from './jobs/comments';
import { connectionsReadOf, isConnectionKind } from './jobs/connections';
import { connectionsBudget } from './people/connections-budget';
import { DOWNLOAD, downloadEntries } from './jobs/download';
import { LIKERS, likersReadOf, likesOf } from './jobs/likers';
import { POSTS, resultMarks } from './jobs/posts';
import { SEARCH } from './jobs/search';
import { SIMILAR } from './jobs/similar';
import { TAGGED } from './jobs/tagged';
import { parseParams } from './methods';
import { postDetail, postListItem, rowChildrenMissing } from './post-rows';
import type { MethodHandler, MethodRegistry } from './methods';

const b = (v: number | null): boolean | null => (v === null ? null : v !== 0);
const n = (v: number | null): number | null => (v === null || v < 0 ? null : v);

/** closed: perfil privado que a conta não segue (code PRIVATE): sem últimos posts, mesmo que o banco tenha algum de antes. */
function userOf(store: Store, u: UserRow, closed: boolean): ProfileUser {
  return {
    id: u.id,
    username: u.username,
    fullName: u.full_name,
    biography: u.biography,
    followerCount: n(u.follower_count),
    followingCount: n(u.following_count),
    mediaCount: n(u.media_count),
    category: u.category,
    externalUrl: u.external_url,
    isBusiness: b(u.is_business),
    isVerified: b(u.is_verified),
    isPrivate: b(u.is_private),
    profileReadAt: u.profile_read_at,
    latestPosts: closed ? [] : store
      .latestPostsOf(u.id, PROFILE_LATEST_POSTS)
      .map((p) => p.shortcode)
      .filter((s): s is string => s !== null),
  };
}

/**
 * profile_get: para cada handle (minúsculas, sem repetição, na ordem), a última consulta (profile_lookups) e o usuário que
 * ela achou. fresh = consulta há menos de maxAgeMs (padrão 24 h); stale = mais velha; missing = nunca consultado.
 */
const profileGet: MethodHandler = (params, ctx) => {
  const p = parseParams(profileGetParamsSchema, params);
  if (!p.ok) return p.error;
  const maxAge = p.data.maxAgeMs ?? PROFILE_MAX_AGE_MS;
  const now = ctx.store.now();
  const lookups = new Map(ctx.store.profileLookups(p.data.handles).map((l) => [l.handle, l]));
  const profiles: ProfileEntry[] = p.data.handles.map((handle) => {
    const l = lookups.get(handle);
    if (!l) return { handle, state: 'missing', code: null, readAt: null, user: null };
    const row = l.user_id !== null ? ctx.store.getUser(l.user_id) : null;
    return {
      handle,
      state: now - l.read_at <= maxAge ? 'fresh' : 'stale',
      code: l.code,
      readAt: l.read_at,
      user: row ? userOf(ctx.store, row, l.code === ErrorCode.PRIVATE) : null,
    };
  });
  const result: ProfileGetResult = { profiles };
  return rpcOk(result);
};

/**
 * posts_list: os posts do resultado de um job 'posts' (job_items do tipo post, na ordem em que apareceram), lidos do banco
 * agora (o complemento e leituras depois do job já contam). Com params.since, os mais velhos ficam de fora (olderThanSince):
 * os de data conhecida mais velha e os que o cursor marcou (kind reels: a aba Reels não traz data; o complemento descobre
 * depois). isPinned = fixado na lista principal do job (cursor). Também o resultado de um job 'tagged' (get_tagged, sessão 4.4):
 * a data de qualquer tipo sem taken_at é a estimada pelo id (a aba de marcados não traz data). Job de outro tipo = BAD_REQUEST.
 */
const postsList: MethodHandler = (params, ctx) => {
  const p = parseParams(postsListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  const tagged = job.type === TAGGED;
  if (job.type !== POSTS && !tagged) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo posts nem tagged.');
  const since = (job.params as { since?: unknown } | null)?.since;
  // O resultado tem no máximo POSTS_MAX_LIMIT posts distintos (o teto do job): cabe numa leitura só.
  const rows = ctx.store.jobPosts(job.id, { limit: Math.max(POSTS_MAX_LIMIT, 1_000) });
  // Marcas do cursor do job: o fixado da lista principal e os que o complemento achou mais velhos que since.
  const marks = tagged ? null : resultMarks(job.cursor);
  const older = (r: (typeof rows)[number]) =>
    marks?.get(r.id)?.old === true || (typeof since === 'number' && r.taken_at !== null && r.taken_at < since);
  const kept = rows.filter((r) => !older(r));
  const offset = p.data.offset ?? 0;
  const limit = p.data.limit ?? COMPACT.defaultLimit;
  const users = new Map<string, string | null>();
  const owner = (id: string | null): string | null => {
    if (id === null) return null;
    if (!users.has(id)) users.set(id, ctx.store.getUser(id)?.username ?? null);
    return users.get(id) ?? null;
  };
  const posts: PostListItem[] = kept.slice(offset, offset + limit).map((r) => {
    const item = postListItem(r, owner(r.owner_id), ctx.store.getMedia(r.id), { anyType: tagged });
    // isPinned do banco é o da última forma lida (grade ou aba Reels); o do resultado é o da lista principal do job.
    const pinned = marks?.get(r.id)?.pinned;
    return pinned === undefined ? item : { ...item, isPinned: pinned };
  });
  const result: PostsListResult = {
    job: jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store),
    total: kept.length,
    olderThanSince: rows.length - kept.length,
    ageMs: job.finishedAt === null ? null : Math.max(0, ctx.store.now() - job.finishedAt),
    posts,
  };
  return rpcOk(result);
};

/** Ids dos coautores (posts.coauthor_ids, JSON) → usernames conhecidos no banco, na ordem. */
function coauthorNames(store: Store, json: string | null): string[] {
  if (json === null) return [];
  let ids: unknown;
  try {
    ids = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(ids)) return [];
  return ids.flatMap((id) => {
    const u = typeof id === 'string' ? store.getUser(id) : null;
    return u?.username ? [u.username] : [];
  });
}

/**
 * post_get (sessão 2.3): para cada shortcode (sem repetição, na ordem), a última consulta (post_lookups) e o post do banco,
 * com até params.comments comentários de primeiro nível. fresh = consulta há menos de 6 h com code null ou NOT_FOUND;
 * POST_UNAVAILABLE (transitório) e as mais velhas = stale; missing = nunca consultado por get_post (o post pode estar no banco
 * por outra leitura, e vem junto). Sessão 2.5: sem consulta fresca, o post que outra leitura (list_posts, busca) gravou há
 * menos de 6 h também é fresh (code null, readAt = updated_at), se está completo para valer por uma leitura de /p/: com data
 * e sem carrossel incompleto (um reel visto só na aba Reels não tem data; um carrossel da grade pode não ter os filhos).
 * Só o banco: nunca toca no Instagram.
 */
const postGet: MethodHandler = (params, ctx) => {
  const p = parseParams(postGetParamsSchema, params);
  if (!p.ok) return p.error;
  const now = ctx.store.now();
  const limit = p.data.comments ?? 0;
  const lookups = new Map(ctx.store.postLookups(p.data.shortcodes).map((l) => [l.shortcode, l]));
  const known = new Map(ctx.store.postsByShortcodes(p.data.shortcodes).map((r) => [r.shortcode, r]));
  const detail = (row: PostRow, commentsRead: boolean) => {
    const owner = row.owner_id ? ctx.store.getUser(row.owner_id) : null;
    return postDetail(row, owner, coauthorNames(ctx.store, row.coauthor_ids), ctx.store.getMedia(row.id), ctx.store.commentsOf(row.id, limit), commentsRead);
  };
  const posts: PostEntry[] = p.data.shortcodes.map((shortcode): PostEntry => {
    const l = lookups.get(shortcode);
    // Com consulta, o post dela (o shortcode pode ter passado a outro id); sem, o que o banco tiver com esse shortcode.
    const row = l ? (l.post_id !== null ? ctx.store.getPost(l.post_id) : null) : (known.get(shortcode) ?? null);
    const cacheable = l !== undefined && (l.code === null || l.code === ErrorCode.NOT_FOUND);
    if (l && cacheable && now - l.read_at <= POST_CACHE_MAX_AGE_MS) {
      return { shortcode, status: 'fresh', code: l.code, readAt: l.read_at, post: row ? detail(row, l.comments_read === 1) : null };
    }
    // Sem consulta fresca: o post gravado há pouco por outra leitura vale, se completo (o da consulta; sem post nela, o do shortcode).
    const recent = l?.post_id ? row : (known.get(shortcode) ?? null);
    if (
      recent !== null && recent.shortcode === shortcode && now - recent.updated_at <= POST_CACHE_MAX_AGE_MS && recent.taken_at !== null &&
      !rowChildrenMissing(recent, ctx.store.getMedia(recent.id))
    ) {
      // Comentários de amostra: os da consulta deste mesmo post, se ela os leu (só refresh lê de novo).
      return { shortcode, status: 'fresh', code: null, readAt: recent.updated_at, post: detail(recent, l?.post_id === recent.id && l.comments_read === 1) };
    }
    const post = row ? detail(row, l?.comments_read === 1) : null;
    if (!l) return { shortcode, status: 'missing', code: null, readAt: null, post };
    return { shortcode, status: 'stale', code: l.code, readAt: l.read_at, post };
  });
  const result: PostGetResult = { posts };
  return rpcOk(result);
};

// Busca (sessão 2.4) -----------------------------------------------------------------------------------------------------

function searchView(row: SearchRow, now: number): SearchView {
  return {
    id: row.id,
    type: row.type,
    query: row.query,
    kind: row.kind,
    limit: row.result_limit,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    code: row.code,
    stop: row.stop,
    seen: row.seen,
    resultCount: row.result_count,
    tagFound: b(row.tag_found),
    ageMs: row.finished_at === null ? null : Math.max(0, now - row.finished_at),
  };
}

/**
 * search_get: uma busca (searches, id = o job) e os resultados em ordem de posição, lidos do banco agora: usuários (com os
 * seguidores exatos do banco, quando um perfil foi lido, e os aproximados que a caixa mostrou), hashtags (nome e media_count)
 * e mídias (os campos de posts_list). O job da busca vem junto (status, progresso, resumo). Job de busca que ainda não gravou
 * nada = search null; nem busca nem job = NOT_FOUND. Só o banco: nunca toca no Instagram.
 */
const searchGet: MethodHandler = (params, ctx) => {
  const p = parseParams(searchGetParamsSchema, params);
  if (!p.ok) return p.error;
  const row = ctx.store.getSearch(p.data.id);
  const job = ctx.store.getJob(p.data.id);
  if (!row && (!job || job.type !== SEARCH)) return rpcErr(ErrorCode.NOT_FOUND, 'Busca não encontrada.');
  const now = ctx.store.now();
  const users = new Map<string, string | null>();
  const owner = (id: string | null): string | null => {
    if (id === null) return null;
    if (!users.has(id)) users.set(id, ctx.store.getUser(id)?.username ?? null);
    return users.get(id) ?? null;
  };
  const rows = row ? ctx.store.searchResults(row.id, { offset: p.data.offset ?? 0, limit: p.data.limit ?? COMPACT.defaultLimit }) : [];
  const results: SearchResultItem[] = rows.flatMap((x): SearchResultItem[] => {
    if (x.item_type === 'user' && x.user_id !== null) {
      const u = ctx.store.getUser(x.user_id);
      if (!u) return [];
      return [{
        position: x.position, itemType: 'user',
        user: {
          id: u.id, username: u.username, fullName: u.full_name, isVerified: b(u.is_verified), isPrivate: b(u.is_private), followers: n(u.follower_count),
          followersApprox: n(x.followers_approx),
        },
      }];
    }
    if (x.item_type === 'hashtag' && x.hashtag !== null) return [{ position: x.position, itemType: 'hashtag', hashtag: { name: x.hashtag, mediaCount: n(x.media_count) } }];
    if (x.item_type === 'post' && x.post_id !== null) {
      const post = ctx.store.getPost(x.post_id);
      if (!post) return [];
      return [{ position: x.position, itemType: 'post', post: postListItem(post, owner(post.owner_id), ctx.store.getMedia(post.id)) }];
    }
    return [];
  });
  const result: SearchGetResult = {
    search: row ? searchView(row, now) : null,
    job: job ? jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store) : null,
    total: row ? ctx.store.searchResultCount(row.id) : 0,
    results,
  };
  return rpcOk(result);
};

/**
 * search_list: buscas gravadas, mais novas primeiro, filtradas por tipo, texto (normalizado pelo tipo, quando há tipo) e kind:
 * o cache e o histórico de ig_search. Só o banco.
 */
const searchList: MethodHandler = (params, ctx) => {
  const p = parseParams(searchListParamsSchema, params);
  if (!p.ok) return p.error;
  let query: string | undefined;
  if (p.data.query !== undefined) {
    const q = p.data.type !== undefined ? normalizeSearchQuery(p.data.type, p.data.query) : p.data.query.trim();
    if (q === null) return rpcErr(ErrorCode.BAD_REQUEST, 'query inválida para o tipo.');
    query = q;
  }
  const now = ctx.store.now();
  const rows = ctx.store.listSearches({
    ...(p.data.type !== undefined ? { type: p.data.type } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(p.data.kind !== undefined ? { kind: p.data.kind } : {}),
    limit: p.data.limit ?? SEARCH_LIST_DEFAULT_LIMIT,
  });
  const result: SearchListResult = { searches: rows.map((r) => searchView(r, now)) };
  return rpcOk(result);
};

// Contas parecidas (sessão 4.4) -------------------------------------------------------------------------------------------

/**
 * similar_list: as contas do resultado de um job 'similar', na ordem em que apareceram, lidas do banco agora, com a profundidade
 * e a origem (os perfis deste job que as sugeriram). A 1ª sugestão gravada é sempre do perfil pedido: ele é a raiz. Só o
 * banco: nunca toca no Instagram. Job de outro tipo = BAD_REQUEST.
 */
const similarList: MethodHandler = (params, ctx) => {
  const p = parseParams(similarListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  if (job.type !== SIMILAR) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo similar.');
  const sources = new Map<string, string[]>();
  const rows = ctx.store.jobSuggestions(job.id);
  for (const r of rows) sources.set(r.dstId, [...(sources.get(r.dstId) ?? []), r.srcId]);
  const root = rows[0]?.srcId;
  const offset = p.data.offset ?? 0;
  const accounts: SimilarAccount[] = [...sources].slice(offset, offset + (p.data.limit ?? COMPACT.defaultLimit)).flatMap(([id, from]) => {
    const u = ctx.store.getUser(id);
    if (!u) return [];
    return [{
      id, username: u.username, fullName: u.full_name, isVerified: b(u.is_verified), isPrivate: b(u.is_private), followers: n(u.follower_count),
      depth: root !== undefined && from.includes(root) ? 1 : 2,
      from: from.flatMap((s) => ctx.store.getUser(s)?.username ?? []),
    }];
  });
  const result: SimilarListResult = {
    job: jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store),
    total: sources.size,
    ageMs: job.finishedAt === null ? null : Math.max(0, ctx.store.now() - job.finishedAt),
    accounts,
  };
  return rpcOk(result);
};

// Comentários (sessão 4.1) ------------------------------------------------------------------------------------------------

/**
 * comments_list: o resultado de um job 'comments' ou 'audience' (job_comments), lido do banco agora: os comentários na ordem lida ou
 * as pessoas distintas que comentaram (sem quem publicou cada post nem a conta do job 'audience'), da mais engajada para a menos,
 * com os totais e a parada de cada post (do cursor). Num job 'audience' com likes (sessão 4.2), entram também as que só curtiram, na
 * ordem da nota (os pesos da config). Só o banco: nunca toca no Instagram. Job de outro tipo = BAD_REQUEST.
 */
const commentsList: MethodHandler = (params, ctx) => {
  const p = parseParams(commentsListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  if (job.type !== COMMENTS && job.type !== AUDIENCE) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo comments nem audience.');
  const audience = job.type === AUDIENCE ? audienceReadOf(job.cursor) : null;
  const read = job.type === COMMENTS ? commentsReadOf(job.cursor) : null;
  const exclude = audience?.userId ?? null;
  const weights = job.type === AUDIENCE && audienceWithLikes(job.params) ? ctx.audienceWeights : null;
  const totals = ctx.store.jobCommentTotals(job.id, exclude);
  const liked = weights === null ? null : ctx.store.jobLikerTotals(job.id, exclude);
  const page = { offset: p.data.offset ?? 0, limit: p.data.limit ?? COMPACT.defaultLimit };
  const people = p.data.list === 'commenters';
  const comments: CommentItem[] = people ? [] : ctx.store.jobComments(job.id, page).map((r) => ({
    id: r.id, post: r.shortcode, parentId: r.parent_id, userId: r.user_id, username: r.username, text: r.text, createdAt: r.created_at, likes: n(r.like_count),
    replies: r.parent_id === null ? n(r.child_comment_count) : null, byCreator: r.by_creator !== 0,
  }));
  const commenters: Commenter[] = !people ? [] : ctx.store.jobCommenters(job.id, { ...page, exclude, weights }).map((r) => ({
    id: r.id, username: r.username, fullName: r.full_name, isVerified: b(r.is_verified), isPrivate: b(r.is_private), followers: n(r.follower_count),
    posts: r.posts, comments: r.comments, likes: r.likes, postsLiked: r.posts_liked, score: r.score, lastAt: r.last_at,
  }));
  const result: CommentsListResult = {
    job: jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store),
    ageMs: job.finishedAt === null ? null : Math.max(0, ctx.store.now() - job.finishedAt),
    totals: { ...totals, likers: liked?.likers ?? null },
    weights,
    posts: audience?.posts ?? (read === null ? [] : [{ shortcode: read.sc, shown: read.shown, collected: read.ids.length, repliesShown: read.repliesShown, replies: read.replies, stop: read.stop, code: read.code, likes: null }]),
    total: people ? totals.commenters + (liked?.onlyLiked ?? 0) : totals.comments + totals.replies,
    comments,
    commenters,
  };
  return rpcOk(result);
};

// Curtidas (sessão 4.2) ---------------------------------------------------------------------------------------------------

/**
 * likers_list: as pessoas do resultado de um job 'likers', na ordem do Instagram, sem quem publicou o post, com o que o post mostra e por
 * que a leitura parou (do cursor). Só o banco: nunca toca no Instagram. Job de outro tipo = BAD_REQUEST.
 */
const likersList: MethodHandler = (params, ctx) => {
  const p = parseParams(likersListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  if (job.type !== LIKERS) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo likers.');
  const read = likersReadOf(job.cursor);
  const likers: Liker[] = ctx.store.jobLikers(job.id, { offset: p.data.offset ?? 0, limit: p.data.limit ?? COMPACT.defaultLimit }).map((r) => ({
    id: r.id, username: r.username, fullName: r.full_name, isVerified: b(r.is_verified), isPrivate: b(r.is_private), followers: n(r.follower_count),
  }));
  const result: LikersListResult = {
    job: jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store),
    ageMs: job.finishedAt === null ? null : Math.max(0, ctx.store.now() - job.finishedAt),
    likes: read === null || (read.postId === null && read.stop === null) ? null : likesOf(read),
    total: ctx.store.jobLikerTotals(job.id).likers,
    likers,
  };
  return rpcOk(result);
};

// Seguidores e seguindo (sessão 4.3) --------------------------------------------------------------------------------------

/**
 * connections_list: as pessoas do resultado de um job 'followers' ou 'following', na ordem do Instagram, com o que o perfil mostra, por que a
 * leitura parou (do cursor) e o teto de pessoas do dia. Só o banco: nunca toca no Instagram. Job de outro tipo = BAD_REQUEST.
 */
const connectionsList: MethodHandler = (params, ctx) => {
  const p = parseParams(connectionsListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  if (!isConnectionKind(job.type)) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo followers nem following.');
  const people: Connection[] = ctx.store.jobConnections(job.id, job.type, { offset: p.data.offset ?? 0, limit: p.data.limit ?? COMPACT.defaultLimit }).map((r) => ({
    id: r.id, username: r.username, fullName: r.full_name, isVerified: b(r.is_verified), isPrivate: b(r.is_private), followers: n(r.follower_count),
  }));
  const result: ConnectionsListResult = {
    job: jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store),
    ageMs: job.finishedAt === null ? null : Math.max(0, ctx.store.now() - job.finishedAt),
    list: job.type,
    read: connectionsReadOf(job.cursor),
    budget: connectionsBudget(ctx.store, ctx.governor.config),
    total: ctx.store.jobConnectionTotal(job.id),
    people,
  };
  return rpcOk(result);
};

// Download de mídia (sessão 3.1) ---------------------------------------------------------------------------------------

/**
 * download_list: o resultado por post de um job 'download', do cursor dele (na ordem dos alvos): status, código, a pasta
 * (caminho absoluto) e os arquivos. Antes do primeiro passo, library e ffmpeg null e nenhum post. Só o banco: não toca no
 * Instagram nem no CDN. Job de outro tipo = BAD_REQUEST.
 */
const downloadList: MethodHandler = (params, ctx) => {
  const p = parseParams(downloadListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  if (job.type !== DOWNLOAD) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo download.');
  const view = downloadEntries(job.cursor);
  const offset = p.data.offset ?? 0;
  const limit = p.data.limit ?? COMPACT.defaultLimit;
  const result: DownloadListResult = {
    job: jobView(job, ['status', 'progress', 'summary', 'params', 'times'], ctx.store),
    library: view?.library ?? null,
    ffmpeg: view?.ffmpeg ?? null,
    total: view?.posts.length ?? 0,
    posts: view?.posts.slice(offset, offset + limit) ?? [],
  };
  return rpcOk(result);
};

export function registerReadMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.profile_get, profileGet)
    .register(Method.posts_list, postsList)
    .register(Method.post_get, postGet)
    .register(Method.search_get, searchGet)
    .register(Method.search_list, searchList)
    .register(Method.similar_list, similarList)
    .register(Method.comments_list, commentsList)
    .register(Method.likers_list, likersList)
    .register(Method.connections_list, connectionsList)
    .register(Method.download_list, downloadList);
}

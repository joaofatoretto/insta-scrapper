// Métodos de leitura do /rpc (sessão 2.1): resolvidos pelo daemon só sobre o banco; nunca tocam no Instagram. Quem lê na
// aba são os jobs (tipo 'profile'); estes métodos só dizem o que o banco já sabe e de quando. Os textos vão inteiros (o MCP
// corta e marca como não confiáveis).
import {
  COMPACT, ErrorCode, Method, POST_CACHE_MAX_AGE_MS, PROFILE_LATEST_POSTS, PROFILE_MAX_AGE_MS, POSTS_MAX_LIMIT, postGetParamsSchema, postsListParamsSchema,
  profileGetParamsSchema, rpcErr, rpcOk,
} from '@insta/shared';
import type { PostEntry, PostGetResult, PostListItem, PostsListResult, ProfileEntry, ProfileGetResult, ProfileUser } from '@insta/shared';
import type { Store, UserRow } from './db/store';
import { jobView } from './jobs/methods';
import { POSTS, resultMarks } from './jobs/posts';
import { parseParams } from './methods';
import { postDetail, postListItem } from './post-rows';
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
 * depois). isPinned = fixado na lista principal do job (cursor). Job de outro tipo = BAD_REQUEST.
 */
const postsList: MethodHandler = (params, ctx) => {
  const p = parseParams(postsListParamsSchema, params);
  if (!p.ok) return p.error;
  const job = ctx.store.getJob(p.data.jobId);
  if (!job) return rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.');
  if (job.type !== POSTS) return rpcErr(ErrorCode.BAD_REQUEST, 'O job não é do tipo posts.');
  const since = (job.params as { since?: unknown } | null)?.since;
  // O resultado tem no máximo POSTS_MAX_LIMIT posts distintos (o teto do job): cabe numa leitura só.
  const rows = ctx.store.jobPosts(job.id, { limit: Math.max(POSTS_MAX_LIMIT, 1_000) });
  // Marcas do cursor do job: o fixado da lista principal e os que o complemento achou mais velhos que since.
  const marks = resultMarks(job.cursor);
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
    const item = postListItem(r, owner(r.owner_id), ctx.store.getMedia(r.id));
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
 * por outra leitura, e vem junto). Só o banco: nunca toca no Instagram.
 */
const postGet: MethodHandler = (params, ctx) => {
  const p = parseParams(postGetParamsSchema, params);
  if (!p.ok) return p.error;
  const now = ctx.store.now();
  const limit = p.data.comments ?? 0;
  const lookups = new Map(ctx.store.postLookups(p.data.shortcodes).map((l) => [l.shortcode, l]));
  const known = new Map(ctx.store.postsByShortcodes(p.data.shortcodes).map((r) => [r.shortcode, r]));
  const posts: PostEntry[] = p.data.shortcodes.map((shortcode) => {
    const l = lookups.get(shortcode);
    // Com consulta, o post dela (o shortcode pode ter passado a outro id); sem, o que o banco tiver com esse shortcode.
    const row = l ? (l.post_id !== null ? ctx.store.getPost(l.post_id) : null) : (known.get(shortcode) ?? null);
    const owner = row?.owner_id ? ctx.store.getUser(row.owner_id) : null;
    const post = row
      ? postDetail(row, owner, coauthorNames(ctx.store, row.coauthor_ids), ctx.store.getMedia(row.id), ctx.store.commentsOf(row.id, limit), l?.comments_read === 1)
      : null;
    if (!l) return { shortcode, status: 'missing', code: null, readAt: null, post };
    const cacheable = l.code === null || l.code === ErrorCode.NOT_FOUND;
    return { shortcode, status: cacheable && now - l.read_at <= POST_CACHE_MAX_AGE_MS ? 'fresh' : 'stale', code: l.code, readAt: l.read_at, post };
  });
  const result: PostGetResult = { posts };
  return rpcOk(result);
};

export function registerReadMethods(registry: MethodRegistry): MethodRegistry {
  return registry.register(Method.profile_get, profileGet).register(Method.posts_list, postsList).register(Method.post_get, postGet);
}

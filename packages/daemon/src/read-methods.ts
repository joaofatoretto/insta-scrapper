// Métodos de leitura do /rpc (sessão 2.1): resolvidos pelo daemon só sobre o banco; nunca tocam no Instagram. Quem lê na
// aba são os jobs (tipo 'profile'); estes métodos só dizem o que o banco já sabe e de quando. Os textos vão inteiros (o MCP
// corta e marca como não confiáveis).
import { ErrorCode, Method, PROFILE_LATEST_POSTS, PROFILE_MAX_AGE_MS, profileGetParamsSchema, rpcOk } from '@insta/shared';
import type { ProfileEntry, ProfileGetResult, ProfileUser } from '@insta/shared';
import type { Store, UserRow } from './db/store';
import { parseParams } from './methods';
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

export function registerReadMethods(registry: MethodRegistry): MethodRegistry {
  return registry.register(Method.profile_get, profileGet);
}

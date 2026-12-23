// Leituras de um post do banco (posts e media) no formato do resultado de list_posts (sessão 2.2): tipo, views, música,
// carrossel incompleto. As mesmas regras de @insta/shared/ig (postTypeOf, viewsOf, childrenMissing), sobre as linhas.
import type { PostChild, PostComment, PostDetail, PostListItem, PostTypeValue } from '@insta/shared';
import { takenAtFromPostId } from '@insta/shared/ig';
import type { CommentRow, MediaRow, PostRow, UserRow } from './db/store';

/** media_type do banco → tipo do map_ig: vídeo = reel, carrossel, o resto (imagem ou desconhecido) = imagem. */
export function rowType(row: Pick<PostRow, 'media_type'>): PostTypeValue {
  if (row.media_type === 'video') return 'reel';
  if (row.media_type === 'carousel') return 'carousel';
  return 'image';
}

const n = (v: number | null): number | null => (v === null || v < 0 ? null : v);
const b = (v: number | null): boolean | null => (v === null ? null : v !== 0);

/** play_count, senão view_count, senão combined_view_count. */
export function rowViews(row: Pick<PostRow, 'play_count' | 'view_count' | 'combined_view_count'>): number | null {
  return n(row.play_count) ?? n(row.view_count) ?? n(row.combined_view_count);
}

/**
 * Carrossel sem os filhos no banco (só a linha da própria mídia, que vem quando a resposta não traz carousel_media) ou com
 * menos linhas que carousel_count. Fora de carrossel, false.
 */
export function rowChildrenMissing(row: Pick<PostRow, 'media_type' | 'carousel_count'>, media: readonly Pick<MediaRow, 'media_type'>[]): boolean {
  if (row.media_type !== 'carousel') return false;
  const hasChildren = media.length > 1 || media.some((m) => m.media_type !== 'carousel');
  if (!hasChildren) return true;
  return row.carousel_count !== null && media.length < row.carousel_count;
}

function jsonList(s: string | null): string[] | null {
  if (s === null) return null;
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

function music(s: string | null): PostListItem['music'] {
  if (s === null) return null;
  try {
    const v = JSON.parse(s) as Record<string, unknown> | null;
    if (typeof v !== 'object' || v === null) return null;
    const str = (x: unknown) => (typeof x === 'string' ? x : null);
    return { title: str(v['title']), artist: str(v['artist']), audioId: str(v['audioId']), original: v['original'] === true };
  } catch {
    return null;
  }
}

/**
 * Um post do banco no formato de posts_list (textos inteiros). anyType: estima a data sem taken_at também de imagem e carrossel
 * (o resultado de get_tagged, sessão 4.4: a aba de marcados não traz data de nenhum post).
 */
export function postListItem(row: PostRow, ownerUsername: string | null, media: readonly MediaRow[], opts: { anyType?: boolean } = {}): PostListItem {
  const type = rowType(row);
  // Reel sem taken_at (visto só na aba Reels): a data estimada pelo id, marcada. O banco nunca recebe a estimativa.
  const estimated = row.taken_at === null && (type === 'reel' || opts.anyType === true) ? takenAtFromPostId(row.id) : null;
  return {
    id: row.id,
    shortcode: row.shortcode,
    ownerUsername,
    type,
    productType: row.product_type,
    takenAt: row.taken_at ?? estimated,
    takenAtEstimated: row.taken_at === null && estimated !== null,
    caption: row.caption,
    hashtags: jsonList(row.hashtags),
    mentions: jsonList(row.mentions),
    videoDuration: row.video_duration,
    views: rowViews(row),
    playCount: n(row.play_count),
    viewCount: n(row.view_count),
    likes: n(row.like_count),
    comments: n(row.comment_count),
    shares: n(row.reshare_count),
    music: music(row.music),
    isPinned: b(row.is_pinned),
    isPaidPartnership: b(row.is_paid_partnership),
    mediaCount: type === 'carousel' ? n(row.carousel_count) ?? (media.length > 0 ? media.length : null) : 1,
    childrenMissing: rowChildrenMissing(row, media),
  };
}

/** Nome do local (coluna posts.location, JSON { id, name }), ou null. */
function locationName(s: string | null): string | null {
  if (s === null) return null;
  try {
    const v = JSON.parse(s) as Record<string, unknown> | null;
    return typeof v === 'object' && v !== null && typeof v['name'] === 'string' ? v['name'] : null;
  } catch {
    return null;
  }
}

/** Filhos do carrossel (linhas de media), sem URL de CDN: só tipo, tamanho e se há imagem e vídeo. Fora de carrossel, vazio. */
export function postChildren(row: Pick<PostRow, 'media_type'>, media: readonly MediaRow[]): PostChild[] {
  if (row.media_type !== 'carousel') return [];
  // Só a linha da própria mídia do carrossel (resposta sem carousel_media): nenhum filho conhecido.
  const kids = media.filter((m) => m.media_type !== 'carousel');
  return kids.map((m) => ({
    position: m.position,
    type: m.media_type,
    width: n(m.width),
    height: n(m.height),
    hasImage: m.image_url !== null,
    hasVideo: m.video_url !== null,
  }));
}

/** O que o banco sabe de um post para get_post (textos inteiros: quem corta é o MCP). */
export function postDetail(
  row: PostRow,
  owner: Pick<UserRow, 'id' | 'username' | 'full_name' | 'is_verified'> | null,
  coauthors: readonly string[],
  media: readonly MediaRow[],
  comments: readonly (CommentRow & { username: string | null })[],
  commentsRead: boolean,
): PostDetail {
  const base = postListItem(row, owner?.username ?? null, media);
  const { ownerUsername: _owner, ...rest } = base;
  const commentSample: PostComment[] = comments.map((c) => ({
    id: c.id,
    username: c.username,
    text: c.text,
    likes: n(c.like_count),
    createdAt: c.created_at,
    replies: n(c.child_comment_count),
    byOwner: owner !== null && c.user_id !== null && c.user_id === owner.id,
  }));
  return {
    ...rest,
    owner: { id: owner?.id ?? row.owner_id, username: owner?.username ?? null, fullName: owner?.full_name ?? null, isVerified: b(owner?.is_verified ?? null) },
    coauthors: [...coauthors],
    location: locationName(row.location),
    children: postChildren(row, media),
    viewsReadAt: row.views_read_at,
    commentSample,
    commentsRead,
  };
}

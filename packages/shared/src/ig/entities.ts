// Leitura de usuário, mídia e comentário a partir dos objetos das respostas. Cada parser diz quais campos a sua forma
// sempre traz (Need); os demais são opcionais. Nada fora destes campos é copiado para a saída.
import { type Need, type Obj, Reader, join, kindOf, mapItems } from './read';
import type { BioLink, ChildPaging, Comment, FriendshipStatus, Location, Media, MediaKind, Music, Post, User } from './models';
import { hashtagsOf, mentionsOf } from './caption';
import { dashDurationOf, dashRepresentationsOf } from './dash';

// Usuário ------------------------------------------------------------------------------------------------------------

export type UserKey =
  | 'id' | 'username' | 'full_name' | 'is_private' | 'is_verified' | 'is_business' | 'account_type' | 'category'
  | 'biography' | 'external_url' | 'bio_links' | 'follower_count' | 'following_count' | 'media_count'
  | 'total_clips_count' | 'mutual_followers_count' | 'profile_pic_url' | 'hd_profile_pic_url_info' | 'friendship_status';

export type FriendshipKey = 'following' | 'followed_by' | 'blocking' | 'incoming_request' | 'outgoing_request' | 'is_restricted';

/**
 * Need por campo; friendship: subcampos de friendship_status que a forma sempre traz (os outros são opcionais).
 * Perfil, cartão, curtidas e o dono no post aberto trazem os seis; o dono na grade, following e is_restricted;
 * no feed e na aba de reels, só following.
 */
export type UserSpec = Partial<Record<UserKey, Need>> & { friendship?: readonly FriendshipKey[] };

export const FRIENDSHIP_FULL: readonly FriendshipKey[] = [
  'following', 'followed_by', 'blocking', 'incoming_request', 'outgoing_request', 'is_restricted',
];

/** Campos que toda lista de usuários observada traz (curtidas, seguidores, busca, comentários, dono de mídia). */
export const USER_BASE: UserSpec = { id: 'req', username: 'req', full_name: 'req', is_verified: 'req', profile_pic_url: 'req' };

function readFriendship(r: Reader, o: Obj | null, base: string, need: Need, keys: readonly FriendshipKey[]): FriendshipStatus | null {
  const f = r.obj(o, 'friendship_status', base, need);
  if (f === null) return null;
  const p = join(base, 'friendship_status');
  const b = (k: FriendshipKey): boolean | null => r.bool(f, k, p, keys.includes(k) ? 'req' : 'opt');
  return {
    following: b('following'),
    followedBy: b('followed_by'),
    blocking: b('blocking'),
    incomingRequest: b('incoming_request'),
    outgoingRequest: b('outgoing_request'),
    isRestricted: b('is_restricted'),
  };
}

function readBioLinks(r: Reader, o: Obj | null, base: string, need: Need): BioLink[] | null {
  const list = r.arr(o, 'bio_links', base, need);
  if (list === null) return null;
  return mapItems(list, join(base, 'bio_links'), (v, p) => {
    const l = r.item(v, p);
    return l === null ? null : { url: r.str(l, 'url', p, 'req'), title: r.str(l, 'title', p, 'req') };
  });
}

/** Usuário de um objeto já conferido (null = ausente, aviso já dado). */
export function readUser(r: Reader, o: Obj | null, path: string, spec: UserSpec): User | null {
  if (o === null) return null;
  const n = (k: UserKey): Need => spec[k] ?? 'opt';
  // id: 'id' (string) é o padrão; 'pk' (string ou integer) quando id falta ou vem null.
  const id = o['id'] !== undefined && o['id'] !== null ? r.id(o, 'id', path, n('id')) : r.id(o, 'pk', path, n('id'));
  const hd = r.obj(o, 'hd_profile_pic_url_info', path, n('hd_profile_pic_url_info'));
  return {
    id,
    username: r.str(o, 'username', path, n('username')),
    fullName: r.str(o, 'full_name', path, n('full_name')),
    isPrivate: r.bool(o, 'is_private', path, n('is_private')),
    isVerified: r.bool(o, 'is_verified', path, n('is_verified')),
    isBusiness: r.bool(o, 'is_business', path, n('is_business')),
    accountType: r.num(o, 'account_type', path, n('account_type')),
    category: r.str(o, 'category', path, n('category')),
    biography: r.str(o, 'biography', path, n('biography')),
    externalUrl: r.str(o, 'external_url', path, n('external_url')),
    bioLinks: readBioLinks(r, o, path, n('bio_links')),
    followerCount: r.num(o, 'follower_count', path, n('follower_count')),
    followingCount: r.num(o, 'following_count', path, n('following_count')),
    mediaCount: r.num(o, 'media_count', path, n('media_count')),
    clipsCount: r.num(o, 'total_clips_count', path, n('total_clips_count')),
    mutualFollowersCount: r.num(o, 'mutual_followers_count', path, n('mutual_followers_count')),
    profilePicUrl: r.str(o, 'profile_pic_url', path, n('profile_pic_url')),
    hdProfilePicUrl: hd === null ? null : r.str(hd, 'url', join(path, 'hd_profile_pic_url_info'), 'req'),
    friendship: readFriendship(r, o, path, n('friendship_status'), spec.friendship ?? []),
  };
}

/** Usuário que é item de lista: outro tipo gera aviso e o item é pulado. */
export function readUserItem(r: Reader, v: unknown, path: string, spec: UserSpec): User | null {
  return readUser(r, r.item(v, path), path, spec);
}

// Mídia --------------------------------------------------------------------------------------------------------------

const KINDS: Record<number, MediaKind> = { 1: 'image', 2: 'video', 8: 'carousel' };

function readKind(r: Reader, o: Obj, path: string): MediaKind | null {
  const t = r.num(o, 'media_type', path, 'req');
  if (t === null) return null;
  const k = KINDS[t];
  if (k === undefined) {
    r.warn(join(path, 'media_type'), '1|2|8', 'integer');
    return null;
  }
  return k;
}

/** Maior candidato (largura x altura) de uma lista {url, width, height}[]; o primeiro em empate. */
function bestUrl(r: Reader, list: unknown[] | null, base: string): string | null {
  const found = mapItems(list, base, (v, p) => {
    const c = r.item(v, p);
    if (c === null) return null;
    const url = r.str(c, 'url', p, 'req');
    const area = (r.num(c, 'width', p, 'req') ?? 0) * (r.num(c, 'height', p, 'req') ?? 0);
    return url === null ? null : { url, area };
  });
  let best: { url: string; area: number } | null = null;
  for (const f of found) if (best === null || f.area > best.area) best = f;
  return best === null ? null : best.url;
}

function readImage(r: Reader, o: Obj, path: string, need: Need): string | null {
  const iv = r.obj(o, 'image_versions2', path, need);
  if (iv === null) return null;
  const p = join(path, 'image_versions2');
  return bestUrl(r, r.arr(iv, 'candidates', p, 'req'), join(p, 'candidates'));
}

function readVideo(r: Reader, o: Obj, path: string, need: Need): string | null {
  return bestUrl(r, r.arr(o, 'video_versions', path, need), join(path, 'video_versions'));
}

/** Manifesto DASH de um vídeo (video_dash_manifest; null fora de vídeo, sem ler o campo). */
function readManifest(r: Reader, o: Obj, path: string, kind: MediaKind | null): string | null {
  return kind === 'video' ? r.str(o, 'video_dash_manifest', path, 'opt') : null;
}

function readChild(r: Reader, v: unknown, path: string, size: Need): Media | null {
  const o = r.item(v, path);
  if (o === null) return null;
  const kind = readKind(r, o, path);
  const dash = dashRepresentationsOf(readManifest(r, o, path, kind));
  return {
    id: r.id(o, 'id', path, 'req'),
    kind,
    width: r.num(o, 'original_width', path, size),
    height: r.num(o, 'original_height', path, size),
    imageUrl: readImage(r, o, path, 'req'),
    videoUrl: readVideo(r, o, path, 'opt'),
    dashVideoUrl: dash.videoUrl,
    dashAudioUrl: dash.audioUrl,
    children: [],
  };
}

/**
 * clips_metadata objeto sempre traz music_info e original_sound_info (um deles null): música licenciada ou áudio original.
 * Os dois null: sem música (null).
 */
function readMusic(r: Reader, o: Obj, path: string, need: Need): Music | null {
  const cm = r.obj(o, 'clips_metadata', path, need);
  if (cm === null) return null;
  const p = join(path, 'clips_metadata');
  const mi = r.obj(cm, 'music_info', p, 'nullable');
  const os = r.obj(cm, 'original_sound_info', p, 'nullable');
  if (mi !== null) {
    const pi = join(p, 'music_info');
    const asset = r.obj(mi, 'music_asset_info', pi, 'req');
    const pa = join(pi, 'music_asset_info');
    return {
      title: r.str(asset, 'title', pa, 'req'),
      artist: r.str(asset, 'display_artist', pa, 'req'),
      audioId: r.id(asset, 'audio_cluster_id', pa, 'req'),
      original: false,
    };
  }
  if (os !== null) {
    const po = join(p, 'original_sound_info');
    const artist = r.obj(os, 'ig_artist', po, 'req');
    return {
      title: r.str(os, 'original_audio_title', po, 'req'),
      artist: r.str(artist, 'username', join(po, 'ig_artist'), 'req'),
      audioId: r.id(os, 'audio_asset_id', po, 'req'),
      original: true,
    };
  }
  return null;
}

function readLocation(r: Reader, o: Obj, path: string, need: Need): Location | null {
  const l = r.obj(o, 'location', path, need);
  if (l === null) return null;
  const p = join(path, 'location');
  return { id: r.id(l, 'pk', p, 'req'), name: r.str(l, 'name', p, 'req') };
}

/** Lista de ids de quem fixou a mídia: contém o dono = fixada no perfil dele; sem dono conhecido, lista não vazia. */
function readPinned(r: Reader, o: Obj, key: string, path: string, need: Need, ownerId: string | null): boolean | null {
  const list = r.arr(o, key, path, need);
  if (list === null) return null;
  const ids = mapItems(list, join(path, key), (v, p) => {
    if (typeof v === 'string') return v;
    r.warn(p, 'string', kindOf(v));
    return null;
  });
  return ownerId === null ? ids.length > 0 : ids.includes(ownerId);
}

/** Usuário mínimo de listas dentro da mídia (coautores, marcados): id, username, nome, verificado e foto. */
function readUserList(r: Reader, list: unknown[] | null, base: string): User[] {
  return mapItems(list, base, (v, p) => readUserItem(r, v, p, USER_BASE));
}

/** usertags.in[].user: contas marcadas na mídia. */
function readTagged(r: Reader, o: Obj, path: string, need: Need): User[] | null {
  const ut = r.obj(o, 'usertags', path, need);
  if (ut === null) return null;
  const p = join(path, 'usertags');
  return mapItems(r.arr(ut, 'in', p, 'req'), join(p, 'in'), (v, ip) =>
    readUser(r, r.obj(r.item(v, ip), 'user', ip, 'req'), join(ip, 'user'), USER_BASE));
}

/** Shortcode só com os caracteres da URL /p/<code>/; outro valor é aviso e fica null. */
const SHORTCODE = /^[A-Za-z0-9_-]+$/;

/** Campos de mídia que nem toda forma traz: cada parser diz quais a sua sempre traz. */
export type PostKey =
  | 'taken_at' | 'caption' | 'video_versions' | 'has_audio' | 'is_paid_partnership' | 'clips_metadata' | 'location'
  | 'reshare_count' | 'media_repost_count' | 'combined_view_count' | 'video_duration' | 'play_count'
  | 'timeline_pinned_user_ids' | 'clips_tab_pinned_user_ids' | 'coauthor_producers' | 'usertags' | 'has_liked'
  | 'carousel_media_count' | 'commenting_disabled_for_viewer';

/**
 * Need por campo; owner: subcampos de user.friendship_status que a forma sempre traz; childSize: o tamanho dos filhos do
 * carrossel (padrão 'req'; a aba de marcados não o traz).
 */
export type PostSpec = Partial<Record<PostKey, Need>> & { owner?: readonly FriendshipKey[]; childSize?: Need };

/** Mídia de qualquer forma observada (grade, aba de reels, post por shortcode, feed de reels, busca por palavra). */
export function readPost(r: Reader, v: unknown, path: string, spec: PostSpec): Post | null {
  const o = r.item(v, path);
  if (o === null) return null;
  const n = (k: PostKey): Need => spec[k] ?? 'opt';
  let shortcode = r.str(o, 'code', path, 'req');
  if (shortcode !== null && !SHORTCODE.test(shortcode)) {
    r.warn(join(path, 'code'), 'shortcode [A-Za-z0-9_-]', 'string');
    shortcode = null;
  }
  const id = r.id(o, 'id', path, 'req');
  const kind = readKind(r, o, path);
  const owner = readUser(r, r.obj(o, 'user', path, 'req'), join(path, 'user'), {
    ...USER_BASE, is_private: 'req', friendship: spec.owner ?? [],
  });
  const commentsDisabled = r.bool(o, 'comments_disabled', path, 'nullable');
  const disabledForViewer = r.bool(o, 'commenting_disabled_for_viewer', path, n('commenting_disabled_for_viewer'));
  const cap = r.obj(o, 'caption', path, n('caption'));
  const caption = cap === null ? null : r.str(cap, 'text', join(path, 'caption'), 'req');
  const carousel = r.arr(o, 'carousel_media', path, 'nullable');
  const children = mapItems(carousel, join(path, 'carousel_media'), (c, p) => readChild(r, c, p, spec.childSize ?? 'req'));
  if (kind === 'carousel' && carousel === null) r.warn(join(path, 'carousel_media'), 'array', 'null');
  const ownerId = owner?.id ?? null;
  // O post aberto por shortcode não traz video_duration: a duração sai do manifesto DASH do vídeo, quando há (dash.ts). Do
  // manifesto saem também as URLs DASH de vídeo e de áudio (download, sessão 3.1).
  const manifest = readManifest(r, o, path, kind);
  const dash = dashRepresentationsOf(manifest);
  let videoDuration = r.num(o, 'video_duration', path, n('video_duration'));
  if (videoDuration === null && kind === 'video') videoDuration = dashDurationOf(manifest);
  const timelinePinned = readPinned(r, o, 'timeline_pinned_user_ids', path, n('timeline_pinned_user_ids'), ownerId);
  const clipsPinned = readPinned(r, o, 'clips_tab_pinned_user_ids', path, n('clips_tab_pinned_user_ids'), ownerId);
  return {
    id,
    pk: r.id(o, 'pk', path, 'req'),
    shortcode,
    url: shortcode === null ? null : 'https://www.instagram.com/p/' + shortcode + '/',
    productType: r.str(o, 'product_type', path, 'req'),
    takenAt: r.num(o, 'taken_at', path, n('taken_at')),
    caption,
    hashtags: caption === null ? [] : hashtagsOf(caption),
    mentions: caption === null ? [] : mentionsOf(caption),
    owner,
    coauthors: readUserList(r, r.arr(o, 'coauthor_producers', path, n('coauthor_producers')), join(path, 'coauthor_producers')),
    taggedUsers: readTagged(r, o, path, n('usertags')) ?? [],
    likeCount: r.num(o, 'like_count', path, 'req'),
    commentCount: r.num(o, 'comment_count', path, 'req'),
    viewCount: r.num(o, 'view_count', path, 'nullable'),
    playCount: r.num(o, 'play_count', path, n('play_count')),
    combinedViewCount: r.num(o, 'combined_view_count', path, n('combined_view_count')),
    reshareCount: r.num(o, 'reshare_count', path, n('reshare_count')),
    repostCount: r.num(o, 'media_repost_count', path, n('media_repost_count')),
    countsHidden: r.bool(o, 'like_and_view_counts_disabled', path, 'req'),
    viewerHasLiked: r.bool(o, 'has_liked', path, n('has_liked')),
    commentsDisabled: commentsDisabled ?? disabledForViewer,
    videoDuration,
    hasAudio: r.bool(o, 'has_audio', path, n('has_audio')),
    music: readMusic(r, o, path, n('clips_metadata')),
    isPaidPartnership: r.bool(o, 'is_paid_partnership', path, n('is_paid_partnership')),
    isPinned: timelinePinned ?? clipsPinned,
    location: readLocation(r, o, path, n('location')),
    carouselCount: r.num(o, 'carousel_media_count', path, n('carousel_media_count')),
    media: {
      id,
      kind,
      width: r.num(o, 'original_width', path, 'req'),
      height: r.num(o, 'original_height', path, 'req'),
      imageUrl: readImage(r, o, path, 'req'),
      videoUrl: readVideo(r, o, path, n('video_versions')),
      dashVideoUrl: dash.videoUrl,
      dashAudioUrl: dash.audioUrl,
      children,
    },
  };
}

// Comentário ---------------------------------------------------------------------------------------------------------

const COMMENT_USER: UserSpec = { ...USER_BASE, is_private: 'req' };

/**
 * Paginação das respostas de um comentário de primeiro nível. Convenção da API (a sondagem só viu uma página):
 * has_more_tail_child_comments ↔ next_max_child_cursor (max_id), has_more_head_child_comments ↔ next_min_child_cursor (min_id).
 * Os cursores só vêm quando há respostas a pedir: são opcionais.
 */
function readChildPaging(r: Reader, o: Obj, path: string): ChildPaging {
  return {
    hasMoreTail: r.bool(o, 'has_more_tail_child_comments', path, 'req'),
    hasMoreHead: r.bool(o, 'has_more_head_child_comments', path, 'req'),
    maxCursor: r.str(o, 'next_max_child_cursor', path, 'opt'),
    minCursor: r.str(o, 'next_min_child_cursor', path, 'opt'),
  };
}

/** Usuário de um comentário na forma GraphQL (comments_media e respostas): sem full_name nem is_private. */
const COMMENT_GQL_USER: UserSpec = { id: 'req', username: 'req', is_verified: 'req', profile_pic_url: 'req' };

/**
 * Comentário na forma GraphQL: de primeiro nível (comments_media.comments_connection.edges[].node, embutido em /p/<sc>/ e nas
 * páginas seguintes) ou resposta (child: true, fetch__XIGComment.child_comments_connection.edges[].node: child_comment_count null e
 * parent_comment_id preenchido). pk, text, created_at, comment_like_count, child_comment_count, parent_comment_id e user. Não traz a
 * paginação das respostas nem as prévias (childPaging null, replies vazio).
 */
export function readGraphqlComment(r: Reader, v: unknown, path: string, child = false): Comment | null {
  const o = r.item(v, path);
  if (o === null) return null;
  return {
    id: r.id(o, 'pk', path, 'req'),
    text: r.str(o, 'text', path, 'req'),
    createdAt: r.num(o, 'created_at', path, 'req'),
    likeCount: r.num(o, 'comment_like_count', path, 'req'),
    childCommentCount: child ? null : r.num(o, 'child_comment_count', path, 'req'),
    childPaging: null,
    replies: [],
    parentId: r.id(o, 'parent_comment_id', path, child ? 'req' : 'nullable'),
    user: readUser(r, r.obj(o, 'user', path, 'req'), join(path, 'user'), COMMENT_GQL_USER),
  };
}

/**
 * Comentário de /comments/ (child: false) ou resposta (child: true: itens de /child_comments/ e preview_child_comments).
 * Respostas não trazem child_comment_count, paginação nem prévias; trazem parent_comment_id.
 */
export function readComment(r: Reader, v: unknown, path: string, child: boolean): Comment | null {
  const o = r.item(v, path);
  if (o === null) return null;
  return {
    id: r.id(o, 'pk', path, 'req'),
    text: r.str(o, 'text', path, 'req'),
    createdAt: r.num(o, 'created_at', path, 'req'),
    likeCount: r.num(o, 'comment_like_count', path, 'req'),
    childCommentCount: child ? null : r.num(o, 'child_comment_count', path, 'req'),
    childPaging: child ? null : readChildPaging(r, o, path),
    replies: child
      ? []
      : mapItems(r.arr(o, 'preview_child_comments', path, 'req'), join(path, 'preview_child_comments'), (c, p) => readComment(r, c, p, true)),
    parentId: child ? r.id(o, 'parent_comment_id', path, 'req') : null,
    user: readUser(r, r.obj(o, 'user', path, 'req'), join(path, 'user'), COMMENT_USER),
  };
}

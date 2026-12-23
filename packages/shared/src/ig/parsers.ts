// Um parser por tipo de resposta do Instagram (nomes citados em docs/endpoints.md). Entrada: o JSON já lido (unknown).
// Nunca lançam por formato: o que falta ou vem com outro tipo vira null e um aviso; raiz irreconhecível = value null.
import { type Obj, type ParseResult, Reader, join, kindOf, mapItems } from './read';
import {
  type PostSpec, type UserSpec, FRIENDSHIP_FULL, USER_BASE, readComment, readGraphqlComment, readPost, readUser, readUserItem,
} from './entities';
import type {
  ChildCommentPage, Comment, CommentReplies, CommentsMedia, FriendshipPage, HashtagHeader, Likers, Page, Post, TopSearch, TopSearchHashtag, TopSearchUser, User,
} from './models';
import { parseApproxCount } from './approx';

/** Roda o parser e garante que nada escapa: uma exceção inesperada vira value null e um aviso. */
function safe<T>(fn: (r: Reader) => T | null): ParseResult<T> {
  const r = new Reader();
  try {
    return r.result(fn(r));
  } catch {
    r.warn('$', 'parser sem exceção', 'exception');
    return r.result<T>(null);
  }
}

/** data.<key> de uma resposta GraphQL ({data, extensions}); falta = aviso. */
function gqlRoot(r: Reader, json: unknown, key: string): { node: Obj | null; path: string } {
  const data = r.obj(r.root(json), 'data', '', 'req');
  return { node: r.obj(data, key, 'data', 'req'), path: 'data.' + key };
}

/** Conexão Relay: edges[] e page_info {end_cursor, has_next_page}. Sem próxima página, nextCursor null. */
function connection(r: Reader, conn: Obj, path: string): { edges: unknown[] | null; nextCursor: string | null; hasMore: boolean | null } {
  const edges = r.arr(conn, 'edges', path, 'req');
  const pp = join(path, 'page_info');
  const pi = r.obj(conn, 'page_info', path, 'req');
  const hasMore = r.bool(pi, 'has_next_page', pp, 'req');
  const cursor = r.str(pi, 'end_cursor', pp, hasMore === true ? 'req' : 'opt');
  return { edges, nextCursor: hasMore === false ? null : cursor, hasMore };
}

/** Respostas REST (/api/v1/...) trazem status "ok"; outro valor é aviso (o valor não vai no aviso). */
function restRoot(r: Reader, json: unknown): Obj | null {
  const root = r.root(json);
  const status = r.str(root, 'status', '', 'req');
  if (status !== null && status !== 'ok') r.warn('status', '"ok"', 'string');
  return root;
}

/** Cursor de REST: obrigatório quando a resposta diz que há mais. */
function restCursor(r: Reader, o: Obj, key: string, hasMore: boolean | null): string | null {
  const c = r.str(o, key, '', hasMore === true ? 'req' : 'opt');
  return hasMore === false ? null : c;
}

// Formas de mídia: campos que cada resposta sempre traz (os demais são opcionais e ficam null quando faltam). ----------

/** Comum ao que tem a mídia inteira (grade, post aberto, feed de reels). */
const FULL_MEDIA: PostSpec = {
  taken_at: 'req', caption: 'nullable', video_versions: 'nullable', has_audio: 'nullable', is_paid_partnership: 'req',
  clips_metadata: 'nullable', location: 'nullable', coauthor_producers: 'req', usertags: 'nullable', has_liked: 'req',
  carousel_media_count: 'nullable', commenting_disabled_for_viewer: 'nullable',
};
const TIMELINE: PostSpec = {
  ...FULL_MEDIA, reshare_count: 'nullable', media_repost_count: 'req', combined_view_count: 'nullable', video_duration: 'nullable',
  timeline_pinned_user_ids: 'req', owner: ['following', 'is_restricted'],
};
/** A aba de reels é enxuta: sem legenda, data, vídeo, áudio nem has_liked; traz play_count. */
const REELS_TAB: PostSpec = {
  play_count: 'req', combined_view_count: 'nullable', clips_tab_pinned_user_ids: 'req', coauthor_producers: 'req', owner: ['following'],
};
const MEDIA_INFO: PostSpec = { ...FULL_MEDIA, owner: FRIENDSHIP_FULL };
/** O mesmo post embutido no HTML traz também reshare_count e media_repost_count. */
const EMBEDDED_POST: PostSpec = { ...MEDIA_INFO, reshare_count: 'nullable', media_repost_count: 'req' };
const KEYWORD: PostSpec = { taken_at: 'req', caption: 'nullable', video_versions: 'nullable', has_audio: 'nullable', carousel_media_count: 'nullable' };
const CLIPS_FEED: PostSpec = { ...FULL_MEDIA, reshare_count: 'nullable', media_repost_count: 'req', owner: ['following'] };

const PROFILE_USER: UserSpec = {
  ...USER_BASE, is_private: 'req', is_business: 'req', account_type: 'req', category: 'nullable', biography: 'req',
  external_url: 'nullable', bio_links: 'req', follower_count: 'req', following_count: 'req', media_count: 'req',
  total_clips_count: 'req', mutual_followers_count: 'nullable', hd_profile_pic_url_info: 'nullable', friendship_status: 'nullable',
  friendship: FRIENDSHIP_FULL,
};
const HOVER_USER: UserSpec = {
  ...USER_BASE, is_private: 'req', follower_count: 'req', following_count: 'req', media_count: 'req',
  hd_profile_pic_url_info: 'nullable', friendship_status: 'nullable', friendship: FRIENDSHIP_FULL,
};
const LIKER_USER: UserSpec = { ...USER_BASE, hd_profile_pic_url_info: 'nullable', friendship_status: 'nullable', friendship: FRIENDSHIP_FULL };
const LIST_USER: UserSpec = { ...USER_BASE, is_private: 'req' };
const SUGGESTED_USER: UserSpec = {
  ...USER_BASE, is_private: 'req', hd_profile_pic_url_info: 'nullable', friendship_status: 'nullable', friendship: FRIENDSHIP_FULL,
};
/** A aba de marcados: sem data, áudio, visualizações nem usertags; a legenda vem. O dono (user) é quem marcou a conta. */
const TAGGED_TAB: PostSpec = {
  caption: 'nullable', combined_view_count: 'nullable', video_duration: 'nullable', timeline_pinned_user_ids: 'req', coauthor_producers: 'req',
  carousel_media_count: 'nullable', owner: ['following'], childSize: 'opt',
};

/** Itens de mídia de edges[] (node direto ou node.media). */
function postsOf(r: Reader, edges: unknown[] | null, path: string, spec: PostSpec, inMedia: boolean): Post[] {
  return mapItems(edges, path, (e, p) => {
    const edge = r.item(e, p);
    const node = r.obj(edge, 'node', p, 'req');
    if (node === null) return null;
    const np = join(p, 'node');
    return inMedia ? readPost(r, r.obj(node, 'media', np, 'req'), join(np, 'media'), spec) : readPost(r, node, np, spec);
  });
}

function postPage(r: Reader, json: unknown, key: string, sub: string | null, spec: PostSpec, inMedia: boolean): Page<Post> | null {
  const root = gqlRoot(r, json, key);
  const conn = sub === null ? root.node : r.obj(root.node, sub, root.path, 'req');
  if (conn === null) return null;
  const path = sub === null ? root.path : join(root.path, sub);
  const c = connection(r, conn, path);
  if (c.edges === null) return null;
  return { items: postsOf(r, c.edges, join(path, 'edges'), spec, inMedia), nextCursor: c.nextCursor, hasMore: c.hasMore };
}

// Parsers -------------------------------------------------------------------------------------------------------------

/** PolarisProfilePageContentQuery → data.user. */
export function parseProfilePage(json: unknown): ParseResult<User> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'user');
    const user = readUser(r, node, path, PROFILE_USER);
    if (user === null || node === null) return user;
    // O perfil inteiro com null nestes dois diz "não tem" (visto numa conta pessoal, sem categoria), como o '' que outras contas trazem: vira ''
    // para o banco trocar o valor antigo, que um null (campo que a forma não traz) não troca.
    return { ...user, category: node['category'] === null ? '' : user.category, externalUrl: node['external_url'] === null ? '' : user.externalUrl };
  });
}

/** PolarisUserHoverCardContentV2Query (cartão ao passar o mouse) → data.xig_user_by_igid_v2.user_dict. */
export function parseUserHoverCard(json: unknown): ParseResult<User> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'xig_user_by_igid_v2');
    return readUser(r, r.obj(node, 'user_dict', path, 'req'), join(path, 'user_dict'), HOVER_USER);
  });
}

/** PolarisProfilePostsQuery e PolarisProfilePostsTabContentQuery_connection → grade do perfil (cursor: after). */
export function parseUserTimeline(json: unknown): ParseResult<Page<Post>> {
  return safe((r) => postPage(r, json, 'xdt_api__v1__feed__user_timeline_graphql_connection', null, TIMELINE, false));
}

/** PolarisProfileReelsTabContentQuery e ..._connection → aba de reels (data.fetch__XDTUserDict.clips_connection). */
export function parseUserClips(json: unknown): ParseResult<Page<Post>> {
  return safe((r) => postPage(r, json, 'fetch__XDTUserDict', 'clips_connection', REELS_TAB, true));
}

/**
 * PolarisPostActionLoadPostQueryShortcodeQuery (post aberto) e o JSON embutido no HTML de /p/<sc>/ (source 'embedded',
 * que também traz reshare_count e media_repost_count) → data.xdt_api__v1__media__shortcode__web_info.items[0].
 */
export function parseMediaInfo(json: unknown, source: 'network' | 'embedded' = 'network'): ParseResult<Post> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'xdt_api__v1__media__shortcode__web_info');
    const items = r.arr(node, 'items', path, 'req');
    if (items === null) return null;
    return readPost(r, items[0], join(path, 'items') + '[0]', source === 'embedded' ? EMBEDDED_POST : MEDIA_INFO);
  });
}

/** PolarisClipsTabDesktopPaginationQuery e o embutido em /reels/<sc>/ → data.xdt_api__v1__clips__home__connection_v2. */
export function parseClipsFeed(json: unknown): ParseResult<Page<Post>> {
  return safe((r) => postPage(r, json, 'xdt_api__v1__clips__home__connection_v2', null, CLIPS_FEED, true));
}

/** PolarisKeywordSearchExplorePageRelayQuery e ...PaginationQuery (hashtag e busca) → edges[].node.items[] achatados. */
export function parseKeywordSearch(json: unknown): ParseResult<Page<Post>> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'xdt_fbsearch__top_serp_graphql');
    if (node === null) return null;
    const c = connection(r, node, path);
    if (c.edges === null) return null;
    const items: Post[] = [];
    mapItems(c.edges, join(path, 'edges'), (e, p) => {
      const n = r.obj(r.item(e, p), 'node', p, 'req');
      const np = join(p, 'node');
      items.push(...mapItems(r.arr(n, 'items', np, 'req'), join(np, 'items'), (m, mp) => readPost(r, m, mp, KEYWORD)));
      return null;
    });
    return { items, nextCursor: c.nextCursor, hasMore: c.hasMore };
  });
}

/**
 * PolarisProfileTaggedTabContentQuery e ..._connection (aba de marcados, /<handle>/tagged/, sessão 4.4) →
 * data.xdt_api__v1__usertags__user_id__feed_connection: posts de outras contas em que o perfil foi marcado (cursor: after). A
 * resposta não diz de qual perfil é: quem a lê confere pela página.
 */
export function parseUserTagged(json: unknown): ParseResult<Page<Post>> {
  return safe((r) => postPage(r, json, 'xdt_api__v1__usertags__user_id__feed_connection', null, TAGGED_TAB, false));
}

/**
 * PolarisProfileSuggestedUsersWithPreloadableQuery (vem sozinha com toda página de perfil, sessão 4.4) →
 * data.xdt_api__v1__discover__chaining.users[]: as contas que o Instagram sugere a partir do perfil, na ordem dele (até ~80;
 * lista única, sem cursor). Vazia = nenhuma sugestão. A resposta não diz de qual perfil é: quem a lê confere pela página.
 */
export function parseSuggestedUsers(json: unknown): ParseResult<Page<User>> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'xdt_api__v1__discover__chaining');
    const users = r.arr(node, 'users', path, 'req');
    if (users === null) return null;
    return { items: mapItems(users, join(path, 'users'), (u, p) => readUserItem(r, u, p, SUGGESTED_USER)), nextCursor: null, hasMore: false };
  });
}

/**
 * PolarisPostLikedByListDialogQuery → data.fetch__XDTMediaDict.likers_connection.edges[].node.
 * Lista cortada (até 100 contas) e sem page_info: nextCursor e hasMore null (o Instagram não diz se há mais). mediaId: o post da lista.
 */
export function parseLikers(json: unknown): ParseResult<Likers> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'fetch__XDTMediaDict');
    const mediaId = r.id(node, 'id', path, 'req');
    const conn = r.obj(node, 'likers_connection', path, 'req');
    const cp = join(path, 'likers_connection');
    const edges = r.arr(conn, 'edges', cp, 'req');
    if (edges === null) return null;
    const items = mapItems(edges, join(cp, 'edges'), (e, p) =>
      readUser(r, r.obj(r.item(e, p), 'node', p, 'req'), join(p, 'node'), LIKER_USER));
    return { mediaId, items, nextCursor: null, hasMore: null };
  });
}

/**
 * GET /api/v1/friendships/:id/followers/ e /following/ (cursor: max_id = next_max_id).
 * limited: o Instagram cortou a lista (should_limit_list_of_followers|followings); sem kind, qualquer dos dois.
 */
export function parseFriendships(json: unknown, kind?: 'followers' | 'following'): ParseResult<FriendshipPage> {
  return safe((r) => {
    const root = restRoot(r, json);
    const users = r.arr(root, 'users', '', 'req');
    if (root === null || users === null) return null;
    const hasMore = r.bool(root, 'has_more', '', 'req');
    const lf = r.bool(root, 'should_limit_list_of_followers', '', 'req');
    const lg = r.bool(root, 'should_limit_list_of_followings', '', 'req');
    const limited = kind === 'followers' ? lf : kind === 'following' ? lg : lf === null && lg === null ? null : lf === true || lg === true;
    return {
      items: mapItems(users, 'users', (u, p) => readUserItem(r, u, p, LIST_USER)),
      nextCursor: restCursor(r, root, 'next_max_id', hasMore),
      hasMore,
      limited,
    };
  });
}

/** GET /api/v1/media/:id/comments/ → comentários de primeiro nível (cursor: min_id = next_min_id). */
export function parseComments(json: unknown): ParseResult<Page<Comment>> {
  return safe((r) => {
    const root = restRoot(r, json);
    const list = r.arr(root, 'comments', '', 'req');
    if (root === null || list === null) return null;
    const hasMore = r.bool(root, 'has_more_comments', '', 'req');
    return {
      items: mapItems(list, 'comments', (c, p) => readComment(r, c, p, false)),
      nextCursor: restCursor(r, root, 'next_min_id', hasMore),
      hasMore,
    };
  });
}

/**
 * PolarisPostCommentsContainerQuery (embutido no HTML de /p/<sc>/ numa carga do zero, sessão 2.3) e PolarisPostCommentsPaginationQuery
 * (pela rede, ao rolar a lista, sessão 4.1) → data.comments_media: uma página de comentários (comments_connection, 15 na primeira e
 * 10 nas seguintes; edges[].cursor null) e o id da mídia (comments_media.id: 'POLARIS_<pk>', visto ao vivo em 2026-12-19), que diz
 * de qual post são. Cursor: page_info.end_cursor (after).
 */
export function parseCommentsMedia(json: unknown): ParseResult<CommentsMedia> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'comments_media');
    if (node === null) return null;
    const mediaId = r.id(node, 'id', path, 'req');
    const conn = r.obj(node, 'comments_connection', path, 'req');
    if (conn === null) return null;
    const cp = join(path, 'comments_connection');
    const c = connection(r, conn, cp);
    if (c.edges === null) return null;
    const items = mapItems(c.edges, join(cp, 'edges'), (e, p) => readGraphqlComment(r, r.obj(r.item(e, p), 'node', p, 'req'), join(p, 'node')));
    return { mediaId, items, nextCursor: c.nextCursor, hasMore: c.hasMore };
  });
}

/**
 * PolarisPostChildCommentsQuery (abrir as respostas de um comentário em /p/<sc>/, sessão 4.1) → data.fetch__XIGComment: o id do
 * comentário de primeiro nível e child_comments_connection (13 respostas numa página só, visto; a paginação não foi vista).
 */
export function parseCommentReplies(json: unknown): ParseResult<CommentReplies> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'fetch__XIGComment');
    if (node === null) return null;
    const commentId = r.id(node, 'id', path, 'req');
    const conn = r.obj(node, 'child_comments_connection', path, 'req');
    if (conn === null) return null;
    const cp = join(path, 'child_comments_connection');
    const c = connection(r, conn, cp);
    if (c.edges === null) return null;
    const items = mapItems(c.edges, join(cp, 'edges'), (e, p) => readGraphqlComment(r, r.obj(r.item(e, p), 'node', p, 'req'), join(p, 'node'), true));
    return { commentId, items, nextCursor: c.nextCursor, hasMore: c.hasMore };
  });
}

/**
 * GET /api/v1/media/:id/comments/:id/child_comments/ → respostas de um comentário.
 * A sondagem só viu a última página (sem cursor no topo). Convenção da API, como no comentário pai:
 * has_more_tail_child_comments → next_max_child_cursor (max_id); senão has_more_head_child_comments → next_min_child_cursor
 * (min_id). Os cursores são opcionais; "há mais" sem o cursor da direção gera aviso.
 */
export function parseChildComments(json: unknown): ParseResult<ChildCommentPage> {
  return safe((r) => {
    const root = restRoot(r, json);
    const list = r.arr(root, 'child_comments', '', 'req');
    if (root === null || list === null) return null;
    const tail = r.bool(root, 'has_more_tail_child_comments', '', 'req');
    const head = r.bool(root, 'has_more_head_child_comments', '', 'req');
    const max = r.str(root, 'next_max_child_cursor', '', tail === true ? 'req' : 'opt');
    const min = r.str(root, 'next_min_child_cursor', '', tail !== true && head === true ? 'req' : 'opt');
    let nextCursor: string | null = null;
    let cursorParam: ChildCommentPage['cursorParam'] = null;
    if (tail === true) {
      nextCursor = max;
      cursorParam = max === null ? null : 'max_id';
    } else if (head === true) {
      nextCursor = min;
      cursorParam = min === null ? null : 'min_id';
    }
    return {
      items: mapItems(list, 'child_comments', (c, p) => readComment(r, c, p, true)),
      nextCursor,
      hasMore: tail === null && head === null ? null : tail === true || head === true,
      cursorParam,
    };
  });
}

/** Tipo do texto de contexto que traz a contagem de seguidores ("12,3 mi seguidores"); os outros não viram número. */
export const FOLLOW_COUNT_SNIPPET = 'typeahead_follow_count';

/** Ordem de position (sem position no fim), estável. */
function byPosition<T extends { position: number | null }>(list: T[]): T[] {
  return list
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.position ?? Number.MAX_SAFE_INTEGER) - (b.x.position ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
    .map((e) => e.x);
}

/**
 * PolarisSearchBoxRefetchableQuery (caixa Pesquisar) → data.xdt_api__v1__fbsearch__topsearch_connection. Usuários em ordem de
 * position, com a contagem aproximada de seguidores quando o contexto é do tipo FOLLOW_COUNT_SNIPPET (o texto em si nunca sai
 * daqui: o de seguidores em comum nomeia terceiros). Hashtags (texto começando com '#', sessão 2.4): nome, media_count e
 * position; o id delas é um número JSON acima do inteiro seguro (perde dígitos no JSON.parse) e não é lido. places[]: só o
 * tamanho (forma nunca observada; lista não vazia gera aviso).
 */
export function parseTopSearch(json: unknown): ParseResult<TopSearch> {
  return safe((r) => {
    const { node, path } = gqlRoot(r, json, 'xdt_api__v1__fbsearch__topsearch_connection');
    const users = r.arr(node, 'users', path, 'req');
    if (users === null) return null;
    const up = join(path, 'users');
    const userItems = mapItems(users, up, (u, p): TopSearchUser | null => {
      const item = r.item(u, p);
      const o = r.obj(item, 'user', p, 'req');
      const user = readUser(r, o, join(p, 'user'), USER_BASE);
      if (user === null) return null;
      const snippet = r.str(o, 'search_social_context_snippet_type', join(p, 'user'), 'opt');
      const context = r.str(o, 'search_social_context', join(p, 'user'), 'opt');
      return { position: r.num(item, 'position', p, 'opt'), user, followersApprox: snippet === FOLLOW_COUNT_SNIPPET ? parseApproxCount(context) : null };
    });
    const hashtags = r.arr(node, 'hashtags', path, 'req');
    const hp = join(path, 'hashtags');
    const tagItems = mapItems(hashtags, hp, (h, p): TopSearchHashtag | null => {
      const item = r.item(h, p);
      const tag = r.obj(item, 'hashtag', p, 'req');
      const tp = join(p, 'hashtag');
      const raw = r.str(tag, 'name', tp, 'req');
      if (raw === null) return null;
      const name = raw.startsWith('#') ? raw.slice(1) : raw;
      if (name === '') return null;
      return { name, mediaCount: r.num(tag, 'media_count', tp, 'opt'), position: r.num(item, 'position', p, 'opt') };
    });
    const places = r.arr(node, 'places', path, 'req');
    // Itens nunca observados (sempre vazios): avisa para mapear, sem ler.
    if (places !== null && places.length > 0) r.warn(join(path, 'places') + '[0]', 'não mapeado', kindOf(places[0]));
    return {
      users: byPosition(userItems),
      hashtags: byPosition(tagItems),
      hashtagCount: hashtags === null ? null : hashtags.length,
      placeCount: places === null ? null : places.length,
    };
  });
}

/**
 * PolarisHashtagHeaderActionButtonsQuery (vem com toda página de resultados /explore/search/keyword/, sessão 2.4) →
 * data.fetch__XDTTagInfo: { id } numa hashtag que existe; null numa palavra comum (e, supõe-se, numa hashtag inexistente,
 * escondida ou bloqueada). Chave ausente = value null e aviso.
 */
export function parseHashtagHeader(json: unknown): ParseResult<HashtagHeader> {
  return safe((r) => {
    const data = r.obj(r.root(json), 'data', '', 'req');
    if (data === null) return null;
    if (!Object.hasOwn(data, 'fetch__XDTTagInfo')) {
      r.warn('data.fetch__XDTTagInfo', 'object|null', 'missing');
      return null;
    }
    const info = r.obj(data, 'fetch__XDTTagInfo', 'data', 'nullable');
    if (info !== null) r.id(info, 'id', 'data.fetch__XDTTagInfo', 'req');
    return { tagFound: info !== null };
  });
}

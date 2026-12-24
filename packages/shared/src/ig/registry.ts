// Escolhe o parser de uma resposta capturada (friendlyName da GraphQL ou caminho REST) e do JSON embutido no HTML.
import { endpointOf } from '../endpoint';
import { parseCapturedBody } from '../shape';
import type { NetEntry } from '../methods';
import type { ChildCommentPage, Comment, CommentReplies, CommentsMedia, FriendshipPage, HashtagHeader, Likers, Page, Post, TopSearch, User } from './models';
import {
  parseChildComments, parseClipsFeed, parseCommentReplies, parseComments, parseCommentsMedia, parseFriendships, parseHashtagHeader, parseKeywordSearch, parseLikers,
  parseMediaInfo, parseProfilePage, parseSuggestedUsers, parseTopSearch, parseUserClips, parseUserHoverCard, parseUserTagged, parseUserTimeline,
} from './parsers';
import { IG_DATA_KEYS } from './embedded';
import { parseCommentCreate, parseCreatedThread, parseDirectInbox, parseDirectSend, parseDirectThread } from './direct';
import type { DirectInbox, DirectThread, SendResult } from './direct';
import { type ParseResult, isObj } from './read';

export { IG_DATA_KEYS };

/** O que cada tipo de resposta vira. */
export interface IgResults {
  profile: User;
  hoverCard: User;
  timeline: Page<Post>;
  clips: Page<Post>;
  mediaInfo: Post;
  clipsFeed: Page<Post>;
  keywordSearch: Page<Post>;
  topSearch: TopSearch;
  likers: Likers;
  followers: FriendshipPage;
  following: FriendshipPage;
  comments: Page<Comment>;
  childComments: ChildCommentPage;
  commentsMedia: CommentsMedia;
  commentReplies: CommentReplies;
  hashtagHeader: HashtagHeader;
  tagged: Page<Post>;
  suggested: Page<User>;
  directThread: DirectThread;
  createdThread: DirectThread;
  directInbox: DirectInbox;
  directSend: SendResult;
  commentCreate: SendResult;
}
export type IgKind = keyof IgResults;

/** Resultado com o tipo: { kind: 'profile', result: ParseResult<User> } etc. */
export type IgParsed = { [K in IgKind]: { kind: K; result: ParseResult<IgResults[K]> } }[IgKind];

const PARSERS: { [K in IgKind]: (json: unknown) => ParseResult<IgResults[K]> } = {
  profile: parseProfilePage,
  hoverCard: parseUserHoverCard,
  timeline: parseUserTimeline,
  clips: parseUserClips,
  mediaInfo: parseMediaInfo,
  clipsFeed: parseClipsFeed,
  keywordSearch: parseKeywordSearch,
  topSearch: parseTopSearch,
  likers: parseLikers,
  followers: (json) => parseFriendships(json, 'followers'),
  following: (json) => parseFriendships(json, 'following'),
  comments: parseComments,
  childComments: parseChildComments,
  commentsMedia: parseCommentsMedia,
  commentReplies: parseCommentReplies,
  hashtagHeader: parseHashtagHeader,
  tagged: parseUserTagged,
  suggested: parseSuggestedUsers,
  directThread: parseDirectThread,
  createdThread: parseCreatedThread,
  directInbox: parseDirectInbox,
  directSend: parseDirectSend,
  commentCreate: parseCommentCreate,
};

/** Friendly names (x-fb-friendly-name) das consultas GraphQL mapeadas; o doc_id muda sem aviso, o nome é a chave estável. */
export const IG_FRIENDLY_NAMES: Readonly<Record<string, IgKind>> = {
  PolarisProfilePageContentQuery: 'profile',
  PolarisUserHoverCardContentV2Query: 'hoverCard',
  PolarisProfilePostsQuery: 'timeline',
  PolarisProfilePostsTabContentQuery_connection: 'timeline',
  PolarisProfileReelsTabContentQuery: 'clips',
  PolarisProfileReelsTabContentQuery_connection: 'clips',
  PolarisPostActionLoadPostQueryShortcodeQuery: 'mediaInfo',
  PolarisClipsTabDesktopPaginationQuery: 'clipsFeed',
  PolarisKeywordSearchExplorePageRelayQuery: 'keywordSearch',
  PolarisKeywordSearchExplorePageRelayPaginationQuery: 'keywordSearch',
  PolarisSearchBoxRefetchableQuery: 'topSearch',
  PolarisPostLikedByListDialogQuery: 'likers',
  // Embutida em /p/<sc>/ (sessão 2.3); pela rede, a mesma forma se vier (não observado: a SPA usa o REST de comentários).
  PolarisPostCommentsContainerQuery: 'commentsMedia',
  // Páginas seguintes ao rolar a lista de comentários do post (sessão 4.1).
  PolarisPostCommentsPaginationQuery: 'commentsMedia',
  // Respostas de um comentário, ao clicar em "Ver N respostas" (sessão 4.1).
  PolarisPostChildCommentsQuery: 'commentReplies',
  // Cabeçalho da página de resultados de uma hashtag (sessão 2.4): só diz se a tag existe (fetch__XDTTagInfo null ou { id }).
  PolarisHashtagHeaderActionButtonsQuery: 'hashtagHeader',
  // Aba de marcados e contas sugeridas do perfil (sessão 4.4).
  PolarisProfileTaggedTabContentQuery: 'tagged',
  PolarisProfileTaggedTabContentQuery_connection: 'tagged',
  PolarisProfileSuggestedUsersWithPreloadableQuery: 'suggested',
  // Conversa aberta: na página /direct/t/<id>/ e na janela de conversa sobre o perfil (sessão 6.1).
  IGDThreadDetailQuery: 'directThread',
  IGDChatTabRootOffMsysQuery: 'directThread',
  // As listas de conversas e de solicitações (sessão 6.3).
  PolarisDirectInboxQuery: 'directInbox',
  PolarisDirectMessageRequestQuery: 'directInbox',
  // O que a página manda ao enviar uma mensagem ou publicar um comentário (sessão 6.1).
  IGDirectTextSendMutation: 'directSend',
  usePolarisCommentCreateMutation: 'commentCreate',
};

/** Caminhos REST (já redigidos por endpointOf, sem a query) e o tipo de cada um. */
const REST: readonly (readonly [RegExp, IgKind])[] = [
  [/^\/api\/v1\/media\/:(id|seg)\/comments\/$/, 'comments'],
  [/^\/api\/v1\/media\/:(id|seg)\/comments\/:(id|seg)\/child_comments\/$/, 'childComments'],
  [/^\/api\/v1\/friendships\/:(id|seg)\/followers\/$/, 'followers'],
  [/^\/api\/v1\/friendships\/:(id|seg)\/following\/$/, 'following'],
  [/^\/api\/v1\/direct_v2\/create_group_thread\/$/, 'createdThread'],
];

const GRAPHQL_PATHS = new Set(['/api/graphql', '/api/graphql/', '/graphql/query', '/graphql/query/']);

function pathOf(url: string): string {
  const e = endpointOf(url);
  const q = e.indexOf('?');
  return q < 0 ? e : e.slice(0, q);
}

/** Tipo da resposta pelo friendly name ou pelo caminho REST; null = não é uma resposta que os parsers conhecem. */
export function igKindOf(entry: Pick<NetEntry, 'url'> & { friendlyName?: string | undefined }): IgKind | null {
  if (entry.friendlyName !== undefined && Object.hasOwn(IG_FRIENDLY_NAMES, entry.friendlyName)) {
    return IG_FRIENDLY_NAMES[entry.friendlyName] ?? null;
  }
  const path = pathOf(entry.url);
  for (const [re, kind] of REST) if (re.test(path)) return kind;
  return null;
}

/** Tipo pela chave de data (primeira conhecida, na ordem de IG_DATA_KEYS). */
function kindOfData(data: unknown): IgKind | null {
  if (!isObj(data)) return null;
  for (const key of Object.keys(IG_DATA_KEYS)) if (Object.hasOwn(data, key)) return IG_DATA_KEYS[key] ?? null;
  return null;
}

/** Roda o parser de um tipo sobre o JSON já lido. */
export function parseAs<K extends IgKind>(kind: K, json: unknown): { kind: K; result: ParseResult<IgResults[K]> } {
  return { kind, result: PARSERS[kind](json) };
}

/**
 * Resposta capturada → resultado do parser certo. null = resposta que nenhum parser conhece (ruído).
 * GraphQL sem friendly name conhecido: tenta a chave de data. Corpo que não é JSON: value null e aviso. Nunca lança.
 * Entrada embedded (JSON embutido no HTML, sessão 1.6): o corpo é { data } e vai a parseEmbedded (mesma forma da resposta
 * GraphQL equivalente; o URL é o da página, não o de uma API).
 */
export function parseNetEntry(
  entry: Pick<NetEntry, 'url' | 'body'> & { friendlyName?: string | undefined; kind?: NetEntry['kind'] | undefined },
): IgParsed | null {
  if (entry.kind === 'embedded') return parseEmbeddedEntry(entry.body);
  let kind = igKindOf(entry);
  const isGraphql = GRAPHQL_PATHS.has(pathOf(entry.url));
  if (kind === null && !isGraphql) return null;
  let json: unknown;
  try {
    const body = parseCapturedBody(entry.body);
    if (body.format !== 'json') {
      if (kind === null) return null;
      return { kind, result: { value: null, warnings: [{ path: '$', expected: 'json', got: body.format }] } } as IgParsed;
    }
    json = body.value;
  } catch {
    return kind === null ? null : ({ kind, result: { value: null, warnings: [{ path: '$', expected: 'json', got: 'unparsable' }] } } as IgParsed);
  }
  if (kind === null) kind = kindOfData(isObj(json) ? json['data'] : undefined);
  return kind === null ? null : (parseAs(kind, json) as IgParsed);
}

/** Corpo de uma entrada embedded ({ data }) → parseEmbedded. Corpo ilegível ou sem chave conhecida = null. Nunca lança. */
function parseEmbeddedEntry(body: string): IgParsed | null {
  try {
    const parsed = parseCapturedBody(body);
    if (parsed.format !== 'json' || !isObj(parsed.value)) return null;
    return parseEmbedded(parsed.value['data']);
  } catch {
    return null;
  }
}

/**
 * JSON embutido no HTML numa carga do zero (script type="application/json", ...__bbox.result.data):
 * recebe o objeto data e manda a chave xdt_* conhecida ao parser certo. null = nenhuma chave conhecida.
 * Observado: /p/<sc>/ → xdt_api__v1__media__shortcode__web_info (mediaInfo) e comments_media (commentsMedia, primeira página de
 * comentários); /reels/<sc>/ → xdt_api__v1__clips__home__connection_v2 (clipsFeed).
 */
export function parseEmbedded(data: unknown): IgParsed | null {
  try {
    const kind = kindOfData(data);
    if (kind === null) return null;
    // O post embutido traz campos que a resposta de rede não traz (reshare_count, media_repost_count).
    if (kind === 'mediaInfo') return { kind, result: parseMediaInfo({ data }, 'embedded') };
    return parseAs(kind, { data }) as IgParsed;
  } catch {
    return null;
  }
}

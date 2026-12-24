// O único lugar do projeto que conhece o formato das respostas do Instagram (docs/endpoints.md).
// Sem APIs do Node: roda no navegador também. Saídas carregam conteúdo do Instagram (dado não confiável); avisos, nunca.
export type {
  BioLink, ChildCommentPage, ChildPaging, Comment, CommentReplies, CommentsMedia, FriendshipPage, FriendshipStatus, HashtagHeader, Likers, Location, Media, MediaKind, Music, Page,
  Post, TopSearch, TopSearchHashtag, TopSearchUser, User,
} from './models';
export { parseApproxCount } from './approx';
export type { JsonKind, ParseResult, ShapeWarning } from './read';
export { MAX_WARNINGS, kindOf } from './read';
export { hashtagsOf, mentionsOf } from './caption';
export type { PostType } from './post-view';
export { childrenMissing, postTypeOf, viewsOf } from './post-view';
export { IG_ID_EPOCH_MS, takenAtFromPostId } from './post-id';
export {
  FOLLOW_COUNT_SNIPPET, parseChildComments, parseClipsFeed, parseCommentReplies, parseComments, parseCommentsMedia, parseFriendships, parseHashtagHeader, parseKeywordSearch,
  parseLikers, parseMediaInfo, parseProfilePage, parseSuggestedUsers, parseTopSearch, parseUserClips, parseUserHoverCard, parseUserTagged, parseUserTimeline,
} from './parsers';
export type { IgKind, IgParsed, IgResults } from './registry';
export { IG_DATA_KEYS, IG_FRIENDLY_NAMES, igKindOf, parseAs, parseEmbedded, parseNetEntry } from './registry';
export type { EmbeddedData, ExtractOptions } from './embedded';
export { extractEmbeddedData, hasKnownDataKey, mightHoldEmbeddedData } from './embedded';
export { viewerIdOfBody, viewerIdOfData } from './viewer';
export type { DirectInbox, DirectMessage, DirectThread, InboxBox, InboxThread, SendResult } from './direct';
export { engagementOk, parseCommentCreate, parseCreatedThread, parseDirectInbox, parseDirectSend, parseDirectThread } from './direct';
export type { DashRepresentations } from './dash';
export { DASH_MAX_CHARS, DASH_SCAN_CHARS, dashDurationOf, dashRepresentationsOf } from './dash';

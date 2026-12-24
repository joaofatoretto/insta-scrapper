export { JobQueue, MIN_WAIT_MS, PAUSE_CODES, TAB_FREE_RPC_METHODS, WAIT_CODES } from './queue';
export type { JobBreaker, JobOpResult, JobQueueOptions } from './queue';
export { JobRegistry } from './registry';
export { jobSample, jobView, registerJobMethods } from './methods';
export { FINAL_STATUSES, JOB_RPC_METHODS, JOB_STATUSES, JobInterrupt } from './types';
export type {
  EdgeKind, JobItem, JobProgress, JobRecord, JobStatus, JobType, PauseReason, PostComment, PostLookup, ProfileLookup, SearchStep, StepContext, StepResult,
} from './types';
export { PROFILE_PROBE, profileBaseUrl, profileProbeJob, profileProbeParamsSchema } from './profile-probe';
export type { ProfileProbeParams } from './profile-probe';
export { MEDIA_PROBE, MEDIA_PROBE_MAX_URLS, MEDIA_WAIT_MS, mediaProbeJob, mediaProbeParamsSchema, mediaTarget, postInEntry } from './media-probe';
export type { MediaProbeParams, MediaTarget } from './media-probe';
export { PROFILE, PROFILE_POSTS_WAIT_MS, PROFILE_QUERY_WAIT_MS, profileJob, profileParamsSchema } from './profile';
export type { ProfileParams } from './profile';
export {
  POSTS, POSTS_BUDGET_CODES, POSTS_BUDGET_WAIT_MAX_MS, POSTS_MAX_EMPTY_SCROLLS, POSTS_PAGE_WAIT_MS, POSTS_RATIO_MAX, POSTS_RATIO_MIN, POSTS_REELS_WAIT_MS,
  POSTS_STALL_WAIT_MS, POSTS_UNKNOWN_RATIO, TABS, budgetEnd, checkVisible, defaultMaxScrolls, openList, postsJob, postsParamsSchema, profileMaxScrolls,
  resultMarks, scrollList, scrollWaitMs,
} from './posts';
export type { ListState, PostsParams, ScrollOutcome, Tab, TabSpec } from './posts';
export {
  VIEWS_FALLBACK_SCROLLS, VIEWS_REELS_PER_SCROLL, VIEWS_SCROLLS_PER_PAGE, VIEWS_SCROLL_SLACK, VIEWS_STOPS, viewsCeiling,
} from './post-views';
export type { ViewsStop } from './post-views';
export { POST, POST_COMMENTS_WAIT_MS, commentsInEntry, postJob, postParamsSchema } from './post';
export type { PostParams } from './post';
export {
  HASHTAG_HEADER_Q, KEYWORD_FIRST_Q, KEYWORD_NEXT_Q, SEARCH, SEARCH_BOX_WAIT_MS, SEARCH_FIRST_PAGE_WAIT_MS, SEARCH_HEADER_WAIT_MS, SEARCH_KEY_MARGIN_MS,
  SEARCH_SCROLL_STEPS, SEARCH_SETTLE_MS, TOP_SEARCH_Q, defaultSearchScrolls, findTopSearch, isReel, searchJob, searchParamsSchema,
} from './search';
export type { SearchParams } from './search';
export { SIMILAR, SUGGESTED_Q, SUGGESTED_WAIT_MS, similarJob, similarParamsSchema } from './similar';
export type { SimilarParams } from './similar';
export { TAGGED, TAGGED_MAX_REOPENS, TAGGED_TAB, defaultTaggedScrolls, taggedJob, taggedParamsSchema } from './tagged';
export type { TaggedParams } from './tagged';
export {
  COMMENTS, COMMENTS_MAX_REOPENS, COMMENTS_NEXT_Q, REPLIES_MAX_PAGES, REPLIES_Q, commentsJob, commentsParamsSchema, commentsReadOf, defaultCommentScrolls,
} from './comments';
export type { CommentsParams } from './comments';
export { LIKERS, LIKERS_MAX_REOPENS, LIKERS_Q, LIKERS_WAIT_MS, likersJob, likersParamsSchema, likersReadOf } from './likers';
export type { LikersParams } from './likers';
export {
  CONNECTIONS_MAX_REOPENS, CONNECTIONS_WAIT_MS, connectionsParamsSchema, connectionsReadOf, defaultConnectionScrolls, followersJob, followingJob, isConnectionKind,
} from './connections';
export type { ConnectionsParams } from './connections';
export { THREAD_WAIT_MS, engageJob, outboundJob } from './outbound';
export { browseJob } from './browse';
export { INBOX_LIST_WAIT_MS, inboxJob, threadJob } from './inbox';
export { AUDIENCE, audienceJob, audienceParamsSchema, audienceReadOf } from './audience';
export type { AudienceParams } from './audience';
export { DOWNLOAD, createDownloadJob, downloadEntries, downloadParamsSchema } from './download';
export { resolvePostTargets } from './targets';
export type { PostTarget, PostTargetParams, TargetRead } from './targets';
export type { DownloadJobOptions, DownloadParams } from './download';

import { JobRegistry } from './registry';
import { audienceJob } from './audience';
import { browseJob } from './browse';
import { commentsJob } from './comments';
import { followersJob, followingJob } from './connections';
import { inboxJob, threadJob } from './inbox';
import { likersJob } from './likers';
import { engageJob, outboundJob } from './outbound';
import { mediaProbeJob } from './media-probe';
import { postJob } from './post';
import { postsJob } from './posts';
import { profileJob } from './profile';
import { profileProbeJob } from './profile-probe';
import { searchJob } from './search';
import { similarJob } from './similar';
import { taggedJob } from './tagged';
import { createDownloadJob } from './download';
import type { DownloadJobOptions } from './download';

/**
 * Registro com os tipos de job embutidos: profile (get_profile), posts (list_posts), post (get_post), search (ig_search), similar
 * (similar_accounts), tagged (get_tagged), comments (get_comments), audience (engaged_audience), likers (get_likers), followers e following (get_followers e get_following), outbound e engage (draft_dm, send_approved e engage, sessão 6.1), browse (entre os envios de uma campanha, sessão 6.2), inbox e thread (check_inbox e read_thread, sessão 6.3), os de diagnóstico profile_probe e media_probe e, com opts.download (a pasta da biblioteca; o daemon sempre passa), download
 * (download_media, sessão 3.1).
 */
export function builtinJobRegistry(opts: { download?: DownloadJobOptions } = {}): JobRegistry {
  const r = new JobRegistry().register(profileJob).register(postsJob).register(postJob).register(searchJob).register(similarJob).register(taggedJob)
    .register(commentsJob).register(audienceJob).register(likersJob).register(followersJob).register(followingJob)
    .register(outboundJob).register(engageJob).register(browseJob).register(inboxJob).register(threadJob)
    .register(profileProbeJob).register(mediaProbeJob);
  if (opts.download) r.register(createDownloadJob(opts.download));
  return r;
}

// Exportação para o video-script (sessão 3.2).
export { VIDEO_SCRIPT_MARKERS, VideoScriptConfigError, looksLikeVideoScript, resolveVideoScriptDir } from './config';
export { exportToVideoScript, sourceOf } from './export';
export type { ExportRead, VideoScriptExportEnv } from './export';
export { buildAccount, buildMeta, carouselChildren, fetchedAtMs, isoSeconds, keepNewerMeta, mergeMeta, postUrl, postedAt, pyJson } from './meta';
export type { JsonObject, MetaInput } from './meta';
export { placeMedia, wantedVideoScriptFiles } from './media';
export type { MediaEnv, MediaFs, MediaOutcome, WantedFile } from './media';
export { VIDEO_SCRIPT_NOT_CONFIGURED_MESSAGE, registerVideoScriptMethods } from './method';
export type { VideoScriptContext } from './method';

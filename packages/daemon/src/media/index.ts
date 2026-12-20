// Download de mídia (sessão 3.1): o downloader do CDN, o limitador de concorrência, o ffmpeg/ffprobe e a escolha da versão.
export { DOWNLOAD_FAIL_CODES, DOWNLOAD_MAX_REDIRECTS, DOWNLOAD_USER_AGENT, PART_SUFFIX, downloadFile } from './download';
export type { DownloadFailCode, DownloadOptions, DownloadResult } from './download';
export { createLimiter } from './limiter';
export type { Limiter } from './limiter';
export { FFMPEG_TIMEOUT_MS, FFPROBE_TIMEOUT_MS, MediaToolError, createImageConverter, createMediaTools, parseMaxVolume, parseProbe } from './ffmpeg';
export type { ImageConverter, MediaToolErrorCode, MediaTools, MediaToolsOptions, MediaToolsStatus, ProbeResult } from './ffmpeg';
export { audioAfterMux, audioDecision, hasAudioOf, planAudio, planPostVideos, planVideo } from './plan';
export type { AudioDecision, AudioPlan, VideoPlan, VideoSourceRow } from './plan';
export {
  LIBRARY_FILE_NAME, LibraryConfigError, absoluteConfigPath, configFileKey, fileKey, libraryMetaSchema, metaFileSchema, postDir, postFolder, presentFiles, readMeta, resolveLibraryDir,
  writeMeta,
} from './library';
export type { LibraryMeta, MetaFile } from './library';
export { downloadPost, wantedFiles } from './post-download';
export type { PostDownloadEnv, PostDownloadOutcome } from './post-download';

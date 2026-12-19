export { JobQueue, MIN_WAIT_MS, PAUSE_CODES, WAIT_CODES } from './queue';
export type { JobBreaker, JobOpResult, JobQueueOptions } from './queue';
export { JobRegistry } from './registry';
export { jobSample, jobView, registerJobMethods } from './methods';
export { FINAL_STATUSES, JOB_RPC_METHODS, JOB_STATUSES, JobInterrupt } from './types';
export type { EdgeKind, JobItem, JobProgress, JobRecord, JobStatus, JobType, PauseReason, StepContext, StepResult } from './types';
export { PROFILE_PROBE, profileBaseUrl, profileProbeJob, profileProbeParamsSchema } from './profile-probe';
export type { ProfileProbeParams } from './profile-probe';
export { MEDIA_PROBE, MEDIA_PROBE_MAX_URLS, MEDIA_WAIT_MS, mediaProbeJob, mediaProbeParamsSchema, mediaTarget, postInEntry } from './media-probe';
export type { MediaProbeParams, MediaTarget } from './media-probe';

import { JobRegistry } from './registry';
import { mediaProbeJob } from './media-probe';
import { profileProbeJob } from './profile-probe';

/** Registro com os tipos de job embutidos (os de diagnóstico profile_probe e media_probe). */
export function builtinJobRegistry(): JobRegistry {
  return new JobRegistry().register(profileProbeJob).register(mediaProbeJob);
}

// Métodos job_* do /rpc (sessão 1.5, T3): resolvidos pelo daemon, só sobre o banco e a fila (não tocam no Instagram).
// job_start não tem tool MCP própria: o tipo 'profile' (sessão 2.1) é começado pela tool get_profile; profile_probe e
// media_probe são diagnóstico. As respostas trazem ids e campos curtos;
// caption e biography só quando pedidos em fields (o MCP corta e marca como não confiável).
import {
  COMPACT, ErrorCode, FINAL_JOB_STATUSES, JOB_GET_DEFAULT_FIELDS, JOB_LIST_DEFAULT_FIELDS, Method, jobGetParamsSchema, jobIdParamsSchema,
  jobListParamsSchema, jobStartParamsSchema, rpcErr, rpcOk,
} from '@insta/shared';
import type { JobGetResult, JobListResult, JobResult, JobSampleItem, JobView, RpcResponse } from '@insta/shared';
import type { Store } from '../db/store';
import { parseParams } from '../methods';
import type { MethodHandler, MethodRegistry } from '../methods';
import type { JobOpResult } from './queue';
import type { JobRecord } from './types';

type Field = 'status' | 'progress' | 'summary' | 'counts' | 'sample' | 'result_path' | 'params' | 'times' | 'caption' | 'biography';

/** Conta do Instagram do job (id e handle do banco local), ou null. Vai só na resposta (dado local, nunca em log). */
function accountOf(job: JobRecord, store: Store): { id: string; handle: string | null } | null {
  if (job.accountId === null) return null;
  return { id: job.accountId, handle: store.getAccount(job.accountId)?.username ?? null };
}

/** O job no fio, só com os campos pedidos (id, type, status e rev sempre; com 'status', também a conta). */
export function jobView(job: JobRecord, fields: readonly Field[], store: Store): JobView {
  const has = (f: Field) => fields.includes(f);
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    rev: job.rev,
    ...(has('status') ? { pauseReason: job.pauseReason, errorCode: job.errorCode, retryAt: job.retryAt, account: accountOf(job, store) } : {}),
    ...(has('progress') ? { progress: job.progress } : {}),
    ...(has('summary') ? { summary: job.summary } : {}),
    ...(has('counts') ? { counts: store.jobItemCounts(job.id) } : {}),
    ...(has('result_path') ? { resultPath: job.resultPath } : {}),
    ...(has('params') ? { params: job.params } : {}),
    ...(has('times') ? { createdAt: job.createdAt, startedAt: job.startedAt, updatedAt: job.updatedAt, finishedAt: job.finishedAt } : {}),
  };
}

const b = (v: number | null): boolean | null => (v === null ? null : v !== 0);

/** Amostra dos itens (ordem de chegada), com os campos curtos do banco. */
export function jobSample(store: Store, jobId: string, limit: number, texts: { caption: boolean; biography: boolean }): JobSampleItem[] {
  const out: JobSampleItem[] = [];
  for (const it of store.jobItems(jobId, { limit })) {
    if (it.kind === 'user') {
      const u = store.getUser(it.ref_id);
      if (!u) continue;
      out.push({
        kind: 'user', id: u.id, username: u.username, fullName: u.full_name, followerCount: u.follower_count, followingCount: u.following_count,
        mediaCount: u.media_count, isPrivate: b(u.is_private), isVerified: b(u.is_verified),
        ...(texts.biography ? { biography: u.biography } : {}),
      });
    } else if (it.kind === 'post') {
      const p = store.getPost(it.ref_id);
      if (!p) continue;
      out.push({
        kind: 'post', id: p.id, shortcode: p.shortcode, mediaType: p.media_type, takenAt: p.taken_at, likeCount: p.like_count,
        commentCount: p.comment_count, playCount: p.play_count, viewCount: p.view_count,
        ...(texts.caption ? { caption: p.caption } : {}),
      });
    } else {
      const [edge, srcId, dstId] = it.ref_id.split(':');
      if (edge && srcId && dstId) out.push({ kind: 'edge', edge, srcId, dstId });
    }
  }
  return out;
}

function opResponse(r: JobOpResult, store: Store): RpcResponse {
  if (!r.ok) return rpcErr(r.code, r.message, r.retryAt !== undefined ? { retryAt: r.retryAt } : {});
  const result: JobResult = { job: jobView(r.job, [...JOB_GET_DEFAULT_FIELDS, 'times'], store) };
  return rpcOk(result);
}

const notFound = () => rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado (confira o id em job_list).');

/** job_start: cria um job (tipo registrado e params do tipo). Disjuntor aberto = BLOCKED. */
const jobStart: MethodHandler = (params, ctx) => {
  const p = parseParams(jobStartParamsSchema, params);
  if (!p.ok) return p.error;
  return opResponse(ctx.jobs.start(p.data.type, p.data.params ?? {}), ctx.store);
};

/** job_get: o job, com wait_s opcional (volta quando o rev muda ou no prazo; job terminado volta na hora). */
const jobGet: MethodHandler = async (params, ctx) => {
  const p = parseParams(jobGetParamsSchema, params);
  if (!p.ok) return p.error;
  let job = ctx.jobs.get(p.data.id);
  if (!job) return notFound();
  const since = p.data.rev ?? job.rev;
  let changed: boolean | undefined;
  if (p.data.wait_s !== undefined) {
    if (job.rev === since && p.data.wait_s > 0 && !FINAL_JOB_STATUSES.includes(job.status)) {
      job = (await ctx.jobs.waitForChange(job.id, since, Math.round(p.data.wait_s * 1_000))) ?? job;
    }
    changed = job.rev !== since;
  }
  const fields = p.data.fields ?? JOB_GET_DEFAULT_FIELDS;
  const result: JobGetResult = { job: jobView(job, fields, ctx.store) };
  if (fields.includes('sample')) {
    result.sample = jobSample(ctx.store, job.id, p.data.limit ?? COMPACT.defaultLimit, {
      caption: fields.includes('caption'),
      biography: fields.includes('biography'),
    });
    result.sampleOf = ctx.store.jobItemTotal(job.id);
  }
  if (changed !== undefined) result.changed = changed;
  return rpcOk(result);
};

/** job_list: mais novos primeiro, filtro por status, limit (teto COMPACT.maxLimit). */
const jobList: MethodHandler = (params, ctx) => {
  const p = parseParams(jobListParamsSchema, params);
  if (!p.ok) return p.error;
  const limit = p.data.limit ?? COMPACT.defaultLimit;
  const list = ctx.jobs.list({ ...(p.data.status !== undefined ? { status: p.data.status } : {}), limit: limit + 1 });
  const fields = p.data.fields ?? JOB_LIST_DEFAULT_FIELDS;
  const result: JobListResult = { jobs: list.slice(0, limit).map((j) => jobView(j, fields, ctx.store)), more: list.length > limit };
  return rpcOk(result);
};

const jobCancel: MethodHandler = (params, ctx) => {
  const p = parseParams(jobIdParamsSchema, params);
  if (!p.ok) return p.error;
  return opResponse(ctx.jobs.cancel(p.data.id), ctx.store);
};

const jobResume: MethodHandler = (params, ctx) => {
  const p = parseParams(jobIdParamsSchema, params);
  if (!p.ok) return p.error;
  return opResponse(ctx.jobs.resume(p.data.id), ctx.store);
};

export function registerJobMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.job_start, jobStart)
    .register(Method.job_get, jobGet)
    .register(Method.job_list, jobList)
    .register(Method.job_cancel, jobCancel)
    .register(Method.job_resume, jobResume);
}

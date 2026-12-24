// Tools de job (sessão 1.5, T3): get_job, list_jobs, cancel_job, resume_job. Só falam com a fila e o banco do daemon
// (métodos job_*); não tocam no Instagram. Respostas compactas (compact.ts): nunca a lista inteira de itens.
import {
  COMPACT, ErrorCode, JOB_GET_DEFAULT_FIELDS, JOB_GET_FIELDS, JOB_ID_PATTERN, JOB_LIST_DEFAULT_FIELDS, JOB_LIST_FIELDS, JOB_STATUSES,
  JOB_WAIT_MAX_S, Method, UNTRUSTED_NOTICE, jobGetResultSchema, jobListResultSchema, jobResultSchema,
} from '@insta/shared';
import type { JobSampleItem, JobView } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { checkFields, checkLimit, cutStrings, cutText, fitList, toJson } from './compact';
import { HINTS } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

function failure(code: string, message: string): CallToolResult {
  const hint = HINTS[code];
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);

async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

const iso = (t: number | null | undefined) => (typeof t === 'number' ? new Date(t).toISOString() : t);

/** O que fazer com um job parado (pausado, esperando ou com falha). Nunca sugere contornar o disjuntor. */
export function jobHint(job: JobView): string | undefined {
  if (job.status === 'paused') {
    if (job.pauseReason === 'breaker') {
      return 'Pausado pelo disjuntor (' + (job.errorCode ?? 'BLOCKED') + '): o Instagram sinalizou bloqueio. Pare até o disjuntor fechar ' +
        '(veja ig_status); não tente contornar. Depois, retome com resume_job.';
    }
    if (job.pauseReason === 'restart') return 'O daemon reiniciou com o job rodando: retome com resume_job (continua de onde parou).';
    if (job.pauseReason === ErrorCode.ACCOUNT_CHANGED) {
      const who = job.account ? (job.account.handle !== null ? '@' + job.account.handle : 'id ' + job.account.id) : null;
      return 'A conta ativa na aba mudou desde que o job começou' + (who ? ' (o job é da conta ' + who + ')' : '') + '. Volte à conta do job ' +
        'pelo menu do perfil (opção de trocar de conta, sem digitar senha) e retome com resume_job (continua de onde parou; o passo ' +
        'interrompido não foi gravado), ou cancele com cancel_job.';
    }
    const code = job.pauseReason ?? job.errorCode ?? '';
    return (HINTS[code] ? HINTS[code] + ' ' : '') + (typeof job.retryAt === 'number' ? 'A partir de ' + iso(job.retryAt) : 'Depois') + ', retome com resume_job (continua de onde parou).';
  }
  if (job.status === 'waiting') {
    return 'Esperando o governador de ritmo (' + (job.errorCode ?? 'limite') + ') até ' + iso(job.retryAt ?? null) + ': volta sozinho, não precisa fazer nada.';
  }
  if (job.status === 'failed' && job.errorCode && HINTS[job.errorCode]) return HINTS[job.errorCode];
  return undefined;
}

/** Tetos de params e summary por job (JSON). Passou = vira o texto do JSON cortado com "…" e conta em truncated. */
export const JOB_FIELD_CAPS = { get: { params: 1_000, summary: 2_000 }, list: { params: 300, summary: 600 } } as const;

/** Job para a resposta: horários em ISO, params e summary dentro do teto e a dica, quando há. */
function viewOut(job: JobView, caps: { params: number; summary: number } = JOB_FIELD_CAPS.get, cut?: { fields: string[] }): Record<string, unknown> {
  const o: Record<string, unknown> = { ...job };
  for (const k of ['params', 'summary'] as const) {
    if (!(k in o) || o[k] === null || o[k] === undefined) continue;
    const json = JSON.stringify(o[k]);
    if (json.length > caps[k]) {
      o[k] = cutText(json, caps[k]).text;
      cut?.fields.push(k);
    }
  }
  for (const k of ['retryAt', 'createdAt', 'startedAt', 'updatedAt', 'finishedAt'] as const) if (k in o) o[k] = iso(o[k] as number | null);
  const hint = jobHint(job);
  if (hint) o.hint = hint;
  return o;
}

/** Um job em list_jobs: sem os campos null e sem rev (que só serve com get_job), e sem a conta quando ela já está no topo. */
function listed(o: Record<string, unknown>, sharedAccount: boolean): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(o).filter(([k, v]) => k !== 'rev' && (k === 'account' && sharedAccount ? v === null || v === undefined : v !== null && v !== undefined)),
  );
}

function checkId(id: unknown): string | null {
  return typeof id === 'string' && JOB_ID_PATTERN.test(id) ? id : null;
}

export interface GetJobArgs {
  id: string;
  wait_s?: number | undefined;
  rev?: number | undefined;
  fields?: string[] | undefined;
  limit?: number | undefined;
}

/** get_job: status, motivo de pausa, progresso, retry_at, resumo, contagens e uma amostra limitada. */
export function getJobHandler(client: DaemonClient, args: GetJobArgs): Promise<CallToolResult> {
  return guard(async () => {
    const id = checkId(args.id);
    if (!id) return badRequest('id de job inválido (um uuid, como list_jobs mostra).');
    const fields = checkFields(args.fields, JOB_GET_FIELDS, JOB_GET_DEFAULT_FIELDS);
    if (!fields.ok) return badRequest(fields.message);
    const limit = checkLimit(args.limit);
    if (!limit.ok) return badRequest(limit.message);
    if (args.wait_s !== undefined && (typeof args.wait_s !== 'number' || !(args.wait_s >= 0 && args.wait_s <= JOB_WAIT_MAX_S))) {
      return badRequest('wait_s vai de 0 a ' + JOB_WAIT_MAX_S + ' segundos.');
    }
    if (args.rev !== undefined && (typeof args.rev !== 'number' || !Number.isInteger(args.rev) || args.rev < 0)) return badRequest('rev é um inteiro >= 0.');
    const r = await client.rpc(Method.job_get, {
      id,
      fields: fields.value,
      limit: limit.value,
      ...(args.wait_s !== undefined ? { wait_s: args.wait_s } : {}),
      ...(args.rev !== undefined ? { rev: args.rev } : {}),
    });
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = jobGetResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    const g = parsed.data;
    const counter = { cut: 0 };
    const sample = (g.sample ?? []).map((it) => cutStrings(it as JobSampleItem & Record<string, unknown>, counter));
    const hasIgText = sample.some((it) => it.kind === 'user' || (it.kind === 'post' && typeof it.caption === 'string'));
    const cutFields = { fields: [] as string[] };
    const jobOut = viewOut(g.job, JOB_FIELD_CAPS.get, cutFields);
    const build = (n: number) => {
      const body: Record<string, unknown> = { job: jobOut };
      if (g.changed !== undefined) body.changed = g.changed;
      if (g.sample !== undefined) {
        body.sample = sample.slice(0, n);
        body.sampleOf = g.sampleOf ?? sample.length;
      }
      const truncated: Record<string, unknown> = {};
      if (counter.cut > 0) truncated.texts = counter.cut;
      if (cutFields.fields.length > 0) truncated.fields = cutFields.fields;
      if (n < sample.length) truncated.sample = { shown: n, of: sample.length };
      if (Object.keys(truncated).length > 0) body.truncated = truncated;
      if (hasIgText && n > 0) body.untrusted = UNTRUSTED_NOTICE;
      return body;
    };
    return out(withinCap(fitList(sample.length, build).text, g.job));
  });
}

/** Última garantia do teto: se nem sem a lista coube, só o essencial do job. */
function withinCap(text: string, job: JobView): string {
  if (text.length <= COMPACT.maxChars) return text;
  return toJson({ job: { id: job.id, type: job.type, status: job.status, rev: job.rev }, truncated: { all: true } });
}

export interface ListJobsArgs {
  status?: string | string[] | undefined;
  limit?: number | undefined;
  fields?: string[] | undefined;
}

/** list_jobs: jobs mais novos primeiro, com status e progresso (outros campos por fields). */
export function listJobsHandler(client: DaemonClient, args: ListJobsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const fields = checkFields(args.fields, JOB_LIST_FIELDS, JOB_LIST_DEFAULT_FIELDS);
    if (!fields.ok) return badRequest(fields.message);
    const limit = checkLimit(args.limit);
    if (!limit.ok) return badRequest(limit.message);
    const status = args.status === undefined ? undefined : Array.isArray(args.status) ? args.status : [args.status];
    if (status && (status.length === 0 || status.some((s) => !(JOB_STATUSES as readonly string[]).includes(s)))) {
      return badRequest('status desconhecido. Válidos: ' + JOB_STATUSES.join(', ') + '.');
    }
    const r = await client.rpc(Method.job_list, { fields: fields.value, limit: limit.value, ...(status ? { status } : {}) });
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = jobListResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    const cutFields = { fields: [] as string[] };
    const all = parsed.data.jobs;
    // Quase todo job é da mesma conta: ela vai uma vez, no topo, e só um job sem conta registrada diz account: null.
    const accounts = all.flatMap((j) => (j.account ? [j.account] : []));
    const shared = accounts.length > 1 && accounts.every((a) => a.id === accounts[0]!.id && a.handle === accounts[0]!.handle) ? accounts[0]! : null;
    const jobs = all.map((j) => listed(viewOut(j, JOB_FIELD_CAPS.list, cutFields), shared !== null));
    const fieldsCut = [...new Set(cutFields.fields)];
    const build = (n: number) => {
      const truncated: Record<string, unknown> = {};
      if (fieldsCut.length > 0) truncated.fields = fieldsCut;
      if (n < jobs.length) truncated.jobs = { shown: n, of: jobs.length };
      return { ...(shared !== null ? { account: shared } : {}), jobs: jobs.slice(0, n), more: parsed.data.more || n < jobs.length, ...(Object.keys(truncated).length > 0 ? { truncated } : {}) };
    };
    return out(fitList(jobs.length, build).text);
  });
}

function opHandler(client: DaemonClient, method: string, id: unknown): Promise<CallToolResult> {
  return guard(async () => {
    const ok = checkId(id);
    if (!ok) return badRequest('id de job inválido (um uuid, como list_jobs mostra).');
    const r = await client.rpc(method, { id: ok });
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = jobResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    return out(JSON.stringify({ job: viewOut(parsed.data.job) }));
  });
}

/** cancel_job: para o job (o que já foi gravado fica). Só muda a fila. */
export const cancelJobHandler = (client: DaemonClient, args: { id: string }) => opHandler(client, Method.job_cancel, args.id);

/** resume_job: retoma um job pausado do ponto salvo; recusa com o disjuntor aberto. Só muda a fila. */
export const resumeJobHandler = (client: DaemonClient, args: { id: string }) => opHandler(client, Method.job_resume, args.id);

export { COMPACT };

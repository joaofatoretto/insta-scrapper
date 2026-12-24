// Tools de mensagens e engajamento (sessão 6.1): draft_dm, send_approved e engage. Agem na conta pela aba, por jobs, no ritmo do governador. Aprovar
// não tem tool: é do usuário, num terminal (pnpm -s insta approve). O texto da mensagem não volta na resposta.
import {
  ENGAGE_ACTIONS, ENGAGE_JOB, ErrorCode, FOLLOW_ACTIONS, MESSAGE_MAX_CHARS, Method, OUTBOUND_JOB, OUTBOUND_WAIT_DEFAULT_S, OUTBOUND_WAIT_MAX_S, jobGetResultSchema, jobListResultSchema,
  jobResultSchema, messageText, outboundResultSchema, postShortcodeFromInput, profileHandleFromInput,
} from '@insta/shared';
import type { EngageAction, JobView, MessageView, OutboundAction, RpcResponse } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { toJson } from './compact';
import { badRequest, failure, guard, iso } from './discover-tools';
import { jobHint } from './job-tools';
import { isJob, readyToRead, waitJob } from './posts-tool';
import { HINTS, breakerOpenHint } from './tools';

const out = (value: unknown, isError = false): CallToolResult => ({ content: [{ type: 'text', text: toJson(value) }], ...(isError ? { isError: true } : {}) });
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const failed = (r: Extract<RpcResponse, { ok: false }>, hint = HINTS[r.error.code]) => failure(r.error.code, r.error.message, hint);
const APPROVE = (id: string) => 'Aprovar é do usuário, num terminal: pnpm -s insta approve ' + id + ' (mostra para quem é e o texto). Nunca aprove por ele.';

function waitOf(given: number | undefined): number | string {
  const s = given ?? OUTBOUND_WAIT_DEFAULT_S;
  return s >= 0 && s <= OUTBOUND_WAIT_MAX_S ? s * 1_000 : 'wait_s é de 0 a ' + OUTBOUND_WAIT_MAX_S + '.';
}
const textRule = 'text tem de 1 a ' + MESSAGE_MAX_CHARS + ' caracteres, sem caracteres de controle (quebras de linha valem).';

/** Acompanha o job igual que ainda anda, ou começa um. */
export async function runJob(client: DaemonClient, type: string, params: Record<string, string | boolean>, waitMs: number): Promise<JobView | CallToolResult> {
  const listed = await client.rpc(Method.job_list, { status: ['queued', 'running', 'waiting', 'paused'], fields: ['status', 'params'], limit: 100 });
  if (!listed.ok) return failed(listed);
  const jobs = jobListResultSchema.safeParse(listed.result).data?.jobs ?? [];
  let job = jobs.find((j) => {
    const p = j.params as Record<string, unknown> | null | undefined;
    return j.type === type && typeof p === 'object' && p !== null && Object.keys(params).every((k) => p[k] === params[k]);
  });
  if (job === undefined) {
    const started = await client.rpc(Method.job_start, { type, params });
    if (!started.ok) return failed(started, started.error.code === ErrorCode.BLOCKED ? breakerOpenHint(started.error.retryAt !== undefined ? { closesAt: started.error.retryAt } : {}) : undefined);
    job = jobResultSchema.safeParse(started.result).data?.job;
    if (job === undefined) return invalid();
  }
  const waited = await waitJob(client, job, waitMs);
  if (!isJob(waited)) return waited;
  const full = await client.rpc(Method.job_get, { id: waited.id, fields: ['status', 'summary'] });
  return full.ok ? (jobGetResultSchema.safeParse(full.result).data?.job ?? invalid()) : failed(full);
}

export function jobOut(j: JobView): Record<string, unknown> {
  return {
    id: j.id, status: j.status, ...(j.pauseReason ? { pauseReason: j.pauseReason } : {}), ...(j.errorCode ? { errorCode: j.errorCode } : {}),
    ...(typeof j.retryAt === 'number' ? { retryAt: iso(j.retryAt) } : {}),
  };
}
/** O que fazer com um job que não terminou (ou falhou). */
export function stateHints(j: JobView, tool: string): string[] {
  const h = jobHint(j);
  if (h !== undefined) return [h];
  return j.status === 'queued' || j.status === 'running' ? ['Ainda em andamento: acompanhe com get_job, ou chame ' + tool + ' de novo com os mesmos parâmetros (acompanha o mesmo job).'] : [];
}

const messageOf = (r: RpcResponse): MessageView | CallToolResult => (r.ok ? (outboundResultSchema.safeParse(r.result).data?.message ?? invalid()) : failed(r));
const isMessage = (x: MessageView | CallToolResult): x is MessageView => 'kind' in x;
const target = (m: MessageView) => (m.kind === 'dm' ? { to: m.handle } : { post: 'https://www.instagram.com/p/' + m.shortcode + '/' });

/** A mensagem na resposta, sem o texto. */
const messageOut = (m: MessageView): Record<string, unknown> => ({
  id: m.id, kind: m.kind, ...target(m), status: m.status, ...(m.code !== null ? { code: m.code } : {}), ...(m.confirmedBy !== null ? { confirmedBy: m.confirmedBy } : {}),
  ...(m.sentAt !== null ? { sentAt: iso(m.sentAt) } : {}),
});

async function onMessage(client: DaemonClient, m: MessageView, action: OutboundAction, waitMs: number, tool: string): Promise<CallToolResult> {
  const job = await runJob(client, OUTBOUND_JOB, { id: m.id, action }, waitMs);
  if (!isJob(job)) return job;
  const now = messageOf(await client.rpc(Method.outbound_get, { id: m.id }));
  if (!isMessage(now)) return now;
  const hints = stateHints(job, tool);
  if (action === 'draft' && job.status === 'done') hints.push('O texto está na caixa, sem enviar, até a aba mudar de página: o usuário pode ler ali e enviar ele mesmo.');
  const bad = job.status === 'failed';
  if (action === 'draft' && now.status === 'draft' && !bad) hints.push(APPROVE(m.id));
  return out({ ...messageOut(now), ...(action === 'draft' ? { inBox: job.status === 'done' } : {}), job: jobOut(job), ...(hints.length > 0 ? { hints } : {}) }, bad);
}

export interface DraftDmArgs {
  handle: string;
  text: string;
  wait_s?: number | undefined;
}

/** draft_dm: guarda a DM e deixa o texto na caixa da conversa, sem enviar. */
export function draftDmHandler(client: DaemonClient, args: DraftDmArgs): Promise<CallToolResult> {
  return guard(async () => {
    const handle = profileHandleFromInput(args.handle);
    if (handle === null) return badRequest('handle inválido: use "@handle", "handle" ou a URL do perfil.');
    const text = messageText(args.text);
    if (text === null) return badRequest(textRule);
    const waitMs = waitOf(args.wait_s);
    if (typeof waitMs === 'string') return badRequest(waitMs);
    const notReady = await readyToRead(client);
    if (notReady) return notReady;
    const r = await client.rpc(Method.outbound_create, { kind: 'dm', handle, text });
    if (!r.ok && r.error.code === ErrorCode.NOT_FOUND) return failed(r, 'get_profile lê o perfil (com refresh: true se já foi lido); depois, draft_dm de novo.');
    const m = messageOf(r);
    return isMessage(m) ? onMessage(client, m, 'draft', waitMs, 'draft_dm') : m;
  });
}

/** send_approved: envia uma mensagem que o usuário já aprovou, uma vez. */
export function sendApprovedHandler(client: DaemonClient, args: { id: string; wait_s?: number | undefined }): Promise<CallToolResult> {
  return guard(async () => {
    const waitMs = waitOf(args.wait_s);
    if (typeof waitMs === 'string') return badRequest(waitMs);
    const r = await client.rpc(Method.outbound_get, { id: args.id });
    if (!r.ok) return r.error.code === ErrorCode.BAD_REQUEST ? badRequest('id é o que draft_dm ou engage devolveu.') : failed(r, 'Confira o id na resposta de draft_dm ou engage.');
    const m = messageOf(r);
    if (!isMessage(m)) return m;
    if (m.campaign !== null && m.status !== 'sent') return failure(ErrorCode.CAMPAIGN_STOPPED, 'Esta mensagem é de uma campanha: quem a envia é o agendador, na hora certa.', HINTS[ErrorCode.CAMPAIGN_STOPPED]);
    if (m.status === 'draft') return failure(ErrorCode.NOT_APPROVED, 'A mensagem ainda não foi aprovada.', APPROVE(m.id));
    // Pedir de novo enquanto o job anda, ou depois de ele terminar, é perguntar como ficou.
    if (m.status === 'sent') return out({ ...messageOut(m), hints: ['Já foi enviada, uma vez. Não escreva outra igual nem parecida para a mesma pessoa sem o usuário pedir.'] });
    if (m.status === 'sending') return onMessage(client, m, 'send', waitMs, 'send_approved');
    if (m.status === 'uncertain') return failure(ErrorCode.SEND_UNCERTAIN, 'Um envio desta mensagem não teve resposta certa: ela não sai de novo.');
    if (m.status !== 'approved') return failure(ErrorCode.WRONG_STATUS, 'A mensagem está em ' + m.status + (m.code !== null ? ' (' + m.code + ')' : '') + ': não é enviada de novo.');
    const notReady = await readyToRead(client);
    return notReady ?? onMessage(client, m, 'send', waitMs, 'send_approved');
  });
}

export interface EngageArgs {
  action: string;
  handle?: string | undefined;
  url?: string | undefined;
  text?: string | undefined;
  wait_s?: number | undefined;
}

/** engage: seguir, deixar de seguir, curtir, descurtir, ou deixar um comentário na caixa do post. */
export function engageHandler(client: DaemonClient, args: EngageArgs): Promise<CallToolResult> {
  return guard(async () => {
    if (!(ENGAGE_ACTIONS as readonly string[]).includes(args.action)) return badRequest('action é um de ' + ENGAGE_ACTIONS.join(', ') + '.');
    const action = args.action as EngageAction;
    const waitMs = waitOf(args.wait_s);
    if (typeof waitMs === 'string') return badRequest(waitMs);
    const onPerson = (FOLLOW_ACTIONS as readonly string[]).includes(action);
    if ((args.handle !== undefined) !== onPerson || (args.url !== undefined) === onPerson) return badRequest(onPerson ? action + ' pede só handle.' : action + ' pede só url (do post).');
    if ((args.text !== undefined) !== (action === 'comment')) return badRequest('text vale só com comment, e comment pede text.');
    const where = onPerson ? profileHandleFromInput(args.handle!) : postShortcodeFromInput(args.url!);
    if (where === null) return badRequest(onPerson ? 'handle inválido: use "@handle", "handle" ou a URL do perfil.' : 'url inválida: a URL de um post ou reel, ou o shortcode.');
    if (action === 'comment') {
      const text = messageText(args.text!);
      if (text === null) return badRequest(textRule);
      const notReady = await readyToRead(client);
      if (notReady) return notReady;
      const m = messageOf(await client.rpc(Method.outbound_create, { kind: 'comment', shortcode: where, text }));
      return isMessage(m) ? onMessage(client, m, 'draft', waitMs, 'engage') : m;
    }
    const notReady = await readyToRead(client);
    if (notReady) return notReady;
    const job = await runJob(client, ENGAGE_JOB, onPerson ? { action, handle: where } : { action, shortcode: where }, waitMs);
    if (!isJob(job)) return job;
    const { before, after, changed } = job.summary ?? {};
    const hints = stateHints(job, 'engage');
    if (changed === false) hints.push('Já estava assim: nada foi clicado.');
    return out({ action, ...(onPerson ? { handle: where } : { post: 'https://www.instagram.com/p/' + where + '/' }), ...(job.status === 'done' ? { before, after, changed } : {}), job: jobOut(job), ...(hints.length > 0 ? { hints } : {}) }, job.status === 'failed');
  });
}

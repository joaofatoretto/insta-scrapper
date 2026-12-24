// Tools do inbox (sessão 6.3): check_inbox, read_thread e suppress. O daemon lê (jobs 'inbox' e 'thread') e liga as respostas aos leads; aqui ficam a validação e a
// resposta compacta. Conversas são de terceiros e privadas: aparecem só na resposta, cortadas, com o aviso de não confiável. Nenhuma tool tira alguém da supressão.
import {
  COMPACT, ErrorCode, FINAL_JOB_STATUSES, INBOX_JOB, INBOX_UNTRUSTED_NOTICE, INBOX_WAIT_DEFAULT_S, INBOX_WAIT_MAX_S, CONVERSATION_PATTERN, Method, SUPPRESSION_REASONS, THREAD_DEFAULT_MESSAGES,
  THREAD_MAX_MESSAGES, inboxGetResultSchema, jobResultSchema, profileHandleFromInput, suppressionResultSchema, threadGetResultSchema,
} from '@insta/shared';
import type { ConversationTarget, InboxConversation, InboxMessage, JobView, RpcResponse, SuppressionReason } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { checkLimit, fitList, toJson } from './compact';
import { badRequest, failure, guard, isInt, iso } from './discover-tools';
import { jobOut, runJob, stateHints } from './outreach-tools';
import { isJob, readyToRead, waitJob } from './posts-tool';
import { HINTS, breakerOpenHint } from './tools';

const out = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: toJson(value) }] });
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const failed = (r: Extract<RpcResponse, { ok: false }>, notFound: string): CallToolResult =>
  failure(r.error.code, r.error.message, r.error.code === ErrorCode.BLOCKED ? breakerOpenHint(r.error.retryAt !== undefined ? { closesAt: r.error.retryAt } : {}) : r.error.code === ErrorCode.NOT_FOUND ? notFound : HINTS[r.error.code]);
/** Respostas fora da lista numa resposta; as outras continuam novas para a próxima. */
const MISSED_SHOWN = 20;
const LIST_AGAIN = 'check_inbox lista as conversas de novo.';

function waitOf(given: number | undefined): number | string {
  const s = given ?? INBOX_WAIT_DEFAULT_S;
  return s >= 0 && s <= INBOX_WAIT_MAX_S ? s * 1_000 : 'wait_s é de 0 a ' + INBOX_WAIT_MAX_S + '.';
}

const messageOut = (m: InboxMessage): Record<string, unknown> => ({
  from: m.kind === 'notice' ? 'instagram' : m.from, ...(m.text !== null ? { text: m.text } : {}), ...(m.kind === 'media' ? { media: m.contentType ?? true } : {}), at: iso(m.at),
});

/** Uma conversa na resposta; os campos que não dizem nada ficam de fora. */
function conversationOut(c: Omit<InboxConversation, 'last'>): Record<string, unknown> {
  const who = c.people[0];
  return {
    conversation: c.conversation, ...(c.box !== 'inbox' ? { box: c.box } : {}),
    ...(c.isGroup ? { group: c.people.map((p) => p.handle) } : { ...(who?.id != null ? { id: who.id } : {}), handle: who?.handle ?? null, ...(who?.fullName ? { name: who.fullName } : {}) }),
    unread: c.unread, ...(c.lead !== null ? { lead: c.lead.status, ...(c.lead.suppressed.length > 0 ? { suppressed: c.lead.suppressed } : {}) } : c.messaged ? { messaged: true } : {}),
    ...(c.reply !== null ? { reply: { at: iso(c.reply.at), new: c.reply.isNew, ...(c.reply.cancelled > 0 ? { cancelled: c.reply.cancelled } : {}) } } : {}),
  };
}

export interface CheckInboxArgs {
  leads_only?: boolean | undefined;
  unread_only?: boolean | undefined;
  requests?: boolean | undefined;
  limit?: number | undefined;
  wait_s?: number | undefined;
}

/** check_inbox: a lista de conversas, sem abrir nenhuma, e as respostas dos leads. */
export function checkInboxHandler(client: DaemonClient, a: CheckInboxArgs, signal?: AbortSignal): Promise<CallToolResult> {
  return guard(async () => {
    const limit = checkLimit(a.limit);
    if (!limit.ok) return badRequest(limit.message);
    const waitMs = waitOf(a.wait_s);
    if (typeof waitMs === 'string') return badRequest(waitMs);
    const notReady = await readyToRead(client, { visible: false });
    if (notReady) return notReady;
    const job = await runJob(client, INBOX_JOB, { requests: a.requests !== false }, waitMs);
    if (!isJob(job)) return job;
    if (job.status !== 'done') return unfinished(job, 'check_inbox');
    const r = await client.rpc(Method.inbox_get, { job: job.id });
    if (!r.ok) return failed(r, LIST_AGAIN);
    const got = inboxGetResultSchema.safeParse(r.result).data;
    if (got === undefined) return invalid();
    const known = (c: InboxConversation) => c.lead !== null || c.messaged;
    // As respostas novas vêm primeiro, com qualquer filtro e fora do limit: uma que não aparecesse aqui passaria despercebida.
    const fresh = got.conversations.filter((c) => c.reply?.isNew === true);
    const rest = got.conversations.filter((c) => c.reply?.isNew !== true && (a.leads_only !== true || known(c)) && (a.unread_only !== true || c.unread));
    const list = [...fresh, ...rest.slice(0, Math.max(0, limit.value - fresh.length))];
    const missed = got.missed.slice(0, MISSED_SHOWN);
    const cancelled = got.conversations.reduce((n, c) => n + (c.reply?.cancelled ?? 0), 0);
    const hints: string[] = [];
    if (fresh.length + got.missed.length > 0) hints.push(fresh.length + got.missed.length + ' resposta(s) nova(s) (reply.new e missed): quem é lead passou a respondeu. Se alguém pediu para parar ou disse não, mostre a frase ao usuário e, com o sim dele, chame suppress.');
    if (missed.length > 0) hints.push('missed: respostas vistas antes, que ninguém mostrou ao usuário, de conversas que não estão mais nesta lista.');
    if (!got.boxes.some((b) => b.box === 'inbox')) hints.push('Só as solicitações: o job esperou demais entre as duas páginas. Chame check_inbox de novo.');
    if (cancelled > 0) hints.push(cancelled + ' mensagem(ns) de campanha que esperavam por quem respondeu não saem mais.');
    if (got.boxes.some((b) => b.hasMore)) hints.push('Há conversas mais antigas que não vieram: uma resposta fora desta lista não foi vista. O usuário a acha na tela do Instagram.');
    const warnings = job.summary?.['warnings'];
    if (typeof warnings === 'number' && warnings > 0) hints.push('A resposta do Instagram veio com partes que não se reconhecem (' + warnings + '): pode faltar uma conversa. Se repetir, o formato mudou (docs/endpoints.md, DMs).');
    if (got.boxes.some((b) => b.olderRequests)) hints.push('Há solicitações com mais de 30 dias, que a tela do Instagram esconde: só o usuário as vê, em "Ver todos".');
    if (list.some((c) => c.unread)) hints.push('Nenhuma conversa foi aberta. Para ler uma não lida, o usuário tem de pedir.');
    const build = (n: number) => ({
      counts: {
        conversations: got.conversations.length, unread: got.conversations.filter((c) => c.unread).length, leads: got.conversations.filter(known).length, newReplies: fresh.length + got.missed.length,
        boxes: Object.fromEntries(got.boxes.map((b) => [b.box, b.conversations])),
      },
      conversations: list.slice(0, n).map((c) => ({ ...conversationOut(c), last: c.last === null ? null : messageOut(c.last) })),
      ...(missed.length > 0 ? { missed: missed.map((m) => ({ conversation: m.conversation, id: m.id, handle: m.handle, lead: m.lead, at: iso(m.at) })) } : {}),
      ...(n < list.length ? { truncated: { conversations: { shown: n, of: list.length } } } : {}), untrusted: INBOX_UNTRUSTED_NOTICE, ...(hints.length > 0 ? { hints } : {}),
    });
    const { text, shown } = fitList(list.length, build, COMPACT.maxChars);
    if (signal?.aborted !== true) await markShown(client, [...list.slice(0, shown), ...missed.map((m) => ({ conversation: m.conversation, reply: { at: m.at, isNew: true, cancelled: 0 } }))]);
    return { content: [{ type: 'text', text }] };
  });
}

/** O usuário vai ver estas respostas: na próxima vez não são mais novas. Sem dar certo, só aparecem como novas de novo. */
async function markShown(client: DaemonClient, list: readonly Pick<InboxConversation, 'conversation' | 'reply'>[]): Promise<void> {
  const shown = list.flatMap((c) => (c.reply?.isNew === true ? [{ conversation: c.conversation, replyAt: c.reply.at }] : []));
  if (shown.length > 0) await client.rpc(Method.inbox_shown, { shown });
}

/** O job não chegou ao fim: por quê, e o que fazer. */
function unfinished(job: JobView, tool: string): CallToolResult {
  if (job.status === 'failed') return failure(job.errorCode ?? ErrorCode.INTERNAL, 'A leitura não terminou.', HINTS[job.errorCode ?? '']);
  const hints = stateHints(job, tool);
  return out({ job: jobOut(job), ...(hints.length > 0 ? { hints } : {}) });
}

function personTarget(a: { id?: string | undefined; conversation?: string | undefined; handle?: string | undefined }): ConversationTarget | string {
  const given = [a.id, a.conversation, a.handle].filter((x) => x !== undefined);
  if (given.length !== 1) return 'diga de quem com um só: a conversa, o handle ou, em suppress, o id.';
  if (a.conversation !== undefined) return CONVERSATION_PATTERN.test(a.conversation) ? { conversation: a.conversation } : 'conversation é o c_... que check_inbox mostrou.';
  if (a.id !== undefined) return /^[0-9]{1,32}$/.test(a.id) ? { userId: a.id } : 'id é o número que list_leads ou check_inbox mostra.';
  const handle = profileHandleFromInput(a.handle!);
  return handle === null ? 'handle inválido: use "@handle", "handle" ou a URL do perfil.' : { handle };
}

export interface ReadThreadArgs {
  conversation?: string | undefined;
  handle?: string | undefined;
  limit?: number | undefined;
  allow_unread?: boolean | undefined;
  wait_s?: number | undefined;
}

/** read_thread: as últimas mensagens de uma conversa; uma não lida só com a autorização do usuário. */
export function readThreadHandler(client: DaemonClient, a: ReadThreadArgs, signal?: AbortSignal): Promise<CallToolResult> {
  return guard(async () => {
    const target = personTarget({ conversation: a.conversation, handle: a.handle });
    if (typeof target === 'string') return badRequest(target);
    const limit = a.limit ?? THREAD_DEFAULT_MESSAGES;
    if (!isInt(limit, 1, THREAD_MAX_MESSAGES)) return badRequest('limit é um inteiro de 1 a ' + THREAD_MAX_MESSAGES + '.');
    const waitMs = waitOf(a.wait_s);
    if (typeof waitMs === 'string') return badRequest(waitMs);
    const notReady = await readyToRead(client, { visible: false });
    if (notReady) return notReady;
    const started = await client.rpc(Method.thread_start, { target, allowUnread: a.allow_unread === true, limit });
    if (!started.ok) return failed(started, LIST_AGAIN);
    const first = jobResultSchema.safeParse(started.result).data?.job;
    if (first === undefined) return invalid();
    const job = FINAL_JOB_STATUSES.includes(first.status) ? first : await waitJob(client, first, waitMs);
    if (!isJob(job)) return job;
    if (job.status === 'failed' && job.errorCode === ErrorCode.NOT_FOUND) return failure(ErrorCode.NOT_FOUND, 'A conversa não está na lista do inbox.', 'Se ela é antiga, só o usuário a acha na tela.');
    const r = await client.rpc(Method.thread_get, { job: job.id });
    // Já lida, com a aba ainda por voltar à lista (ou sem conseguir): a leitura vale.
    if (!r.ok && job.status !== 'done') return unfinished(job, 'read_thread');
    if (!r.ok) return failed(r, 'Chame read_thread de novo.');
    const t = threadGetResultSchema.safeParse(r.result).data;
    if (t === undefined) return invalid();
    const hints: string[] = [];
    if (t.conversation.unread) hints.push(t.opened ? 'Ela estava não lida, e foi aberta: agora aparece como lida.' : 'Ela continua não lida: o texto veio com a lista, sem abrir a conversa.');
    if (job.status !== 'done') hints.push('A aba ainda está nesta conversa, e marcaria como lida uma mensagem que chegasse agora. ' + (job.status === 'waiting' ? 'Ela volta à lista sozinha em ' + iso(job.retryAt ?? null) + '.'
      : job.status === 'paused' ? 'O job parou: depois de resolver, resume_job com ' + job.id + ' a leva de volta. ' + (stateHints(job, 'read_thread')[0] ?? '')
      : FINAL_JOB_STATUSES.includes(job.status) ? 'O job acabou sem levá-la de volta (' + (job.errorCode ?? job.status) + '): check_inbox a leva.' : 'O job ' + job.id + ' a está levando de volta à lista.'));
    if (t.conversation.reply?.isNew === true) hints.push('Uma resposta nova: se é lead, passou a respondeu, e nenhuma mensagem de campanha sai mais para ela.');
    if (t.conversation.reply !== null) hints.push('Se a pessoa pediu para parar ou disse não, mostre a frase ao usuário e, com o sim dele, chame suppress.');
    // Sem caber, saem as mais antigas.
    const build = (n: number) => ({
      ...conversationOut(t.conversation), readAt: iso(t.readAt), messages: t.messages.slice(t.messages.length - n).map(messageOut), ...(t.hasOlder || n < t.messages.length ? { older: true } : {}),
      ...(n < t.messages.length ? { truncated: { messages: { shown: n, of: t.messages.length } } } : {}), untrusted: INBOX_UNTRUSTED_NOTICE, ...(hints.length > 0 ? { hints } : {}),
    });
    if (signal?.aborted !== true) await markShown(client, [t.conversation]);
    return { content: [{ type: 'text', text: fitList(t.messages.length, build).text }] };
  });
}

export interface SuppressArgs {
  id?: string | undefined;
  conversation?: string | undefined;
  handle?: string | undefined;
  reason: string;
}

/** suppress: a pessoa nunca mais recebe, e o que esperava por ela é cancelado. */
export function suppressHandler(client: DaemonClient, a: SuppressArgs): Promise<CallToolResult> {
  return guard(async () => {
    const target = personTarget(a);
    if (typeof target === 'string') return badRequest(target);
    if (!(SUPPRESSION_REASONS as readonly string[]).includes(a.reason)) return badRequest('reason é um de ' + SUPPRESSION_REASONS.join(', ') + '.');
    const r = await client.rpc(Method.suppression_add, { target, reason: a.reason as SuppressionReason });
    if (!r.ok) return failed(r, LIST_AGAIN);
    const s = suppressionResultSchema.safeParse(r.result).data;
    if (s === undefined) return invalid();
    const hints = ['Só o usuário a tira da lista, num terminal: pnpm -s insta unsuppress ' + (s.userId ?? s.handle) + '.'];
    if (s.userId === null) hints.push('O banco não sabe de quem é este handle: vale por ele até a próxima leitura do perfil dizer.');
    else if (s.lead === null && s.handle === null) hints.push('O banco não conhece ninguém com este id: confira se é o certo.');
    return out({ ...(s.userId !== null ? { id: s.userId } : {}), ...(s.handle !== null ? { handle: s.handle } : {}), ...(s.lead !== null ? { lead: s.lead } : {}), suppressed: s.reasons, cancelled: s.cancelled, hints });
  });
}

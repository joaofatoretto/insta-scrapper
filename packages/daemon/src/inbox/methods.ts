// Métodos do inbox e da supressão no /rpc (sessão 6.3). inbox_get e thread_get respondem da memória (memory.ts); thread_start começa a leitura de uma conversa;
// inbox_seen, thread_target e thread_seen são só dos jobs 'inbox' e 'thread'. Nomes e textos de conversas saem só na resposta: nunca em log nem no banco.
//
// suppression_add é o lado seguro (a pessoa deixa de receber, e o que esperava por ela é cancelado) e tem tool; suppression_remove devolve a alguém a chance de
// receber, então não tem: é do usuário, num terminal, como outbound_approve.
import {
  ErrorCode, INBOX_PREVIEW_CHARS, Method, igStatusResultSchema, THREAD_JOB, THREAD_MESSAGE_CHARS, inboxGetParamsSchema, inboxShownParamsSchema, profileHandle, rpcErr, rpcOk, suppressionAddParamsSchema, suppressionGetParamsSchema,
  suppressionRemoveParamsSchema, threadJobParamsSchema, threadStartParamsSchema,
} from '@insta/shared';
import type { ConversationTarget, InboxConversation, InboxGetResult, InboxMessage, RpcResponse, SuppressionReason, SuppressionResult, ThreadGetResult } from '@insta/shared';
import type { DirectMessage, InboxThread } from '@insta/shared/ig';
import type { Store } from '../db/store';
import { jobView } from '../jobs/methods';
import { FINAL_STATUSES } from '../jobs/types';
import { Leads } from '../leads/leads';
import { suppress, suppressionOf, unsuppress } from '../leads/suppression';
import { igStatus, parseParams } from '../methods';
import type { MethodContext, MethodHandler, MethodRegistry } from '../methods';
import { resolvePeople } from '../people/sources';
import type { InboxPage, SeenReply, ThreadRead, ThreadTarget } from './memory';
import { isTracked, markShown, messagedFromHere, recordReply, stopWaiting, unshownReplies } from './replies';

/** Pessoas de um grupo mostradas. */
const GROUP_PEOPLE = 5;
/** Só um job os chama. */
export const INBOX_SEEN = 'inbox_seen';
export const THREAD_TARGET = 'thread_target';
export const THREAD_SEEN = 'thread_seen';
export const REPLY_SEEN = 'reply_seen';

const GONE = () => rpcErr(ErrorCode.NOT_FOUND, 'O que este job leu não está mais na memória (passou o tempo, ou o daemon reiniciou): leia de novo.');
const onlyJobs = () => rpcErr(ErrorCode.FORBIDDEN, 'Só um job chama este método.');

/** A outra pessoa, numa conversa a dois. */
export const partnerOf = (t: Pick<InboxThread, 'isGroup' | 'users'>): string | null => (!t.isGroup && t.users.length === 1 ? t.users[0]!.id : null);

function messageOut(m: DirectMessage, viewerId: string | null, max: number): InboxMessage {
  const chars = m.text === null ? [] : [...m.text];
  const cut = chars.length > max;
  return {
    from: m.kind === 'notice' || m.senderId === null ? null : m.senderId === viewerId ? 'me' : 'them',
    text: m.text === null || m.text === '' ? null : cut ? chars.slice(0, max - 1).join('') + '…' : m.text,
    cut, kind: m.kind, contentType: m.contentType, at: m.at,
  };
}

type Seen = Pick<InboxThread, 'isGroup' | 'users' | 'unread'> & { target: ThreadTarget; lastAt: number | null; reply: SeenReply | null };
function conversationOut(ctx: MethodContext, t: Seen): Omit<InboxConversation, 'last'> {
  const { store } = ctx;
  const id = partnerOf(t);
  const status = id === null ? null : new Leads(store).status(id);
  return {
    conversation: ctx.inbox.refOf(t.target), box: t.target.box, isGroup: t.isGroup,
    people: t.users.slice(0, GROUP_PEOPLE).map((u) => ({ id: u.id, handle: u.username, fullName: u.fullName })),
    unread: t.unread, lastAt: t.lastAt, reply: t.reply,
    lead: status === null ? null : { id: id!, status, suppressed: suppressionOf(store, { userId: id! }) }, messaged: id !== null && messagedFromHere(store, id),
  };
}

const targetOf = (t: InboxThread, page: InboxPage, accountId: string | null): ThreadTarget => ({ threadId: t.id, userId: partnerOf(t), accountId, box: page.box });

const inboxGet: MethodHandler = (params, ctx) => {
  const p = parseParams(inboxGetParamsSchema, params);
  if (!p.ok) return p.error;
  const read = ctx.inbox.inbox(p.data.job);
  if (read === null) return GONE();
  const accountId = ctx.store.getJob(p.data.job)?.accountId ?? null;
  const result: InboxGetResult = {
    conversations: read.pages.flatMap((page) => page.threads.map((t): InboxConversation => ({
      ...conversationOut(ctx, { ...t, target: targetOf(t, page, accountId ?? t.viewerId), reply: read.replies.get(t.id) ?? null }),
      last: t.messages[0] === undefined ? null : messageOut(t.messages[0], t.viewerId, INBOX_PREVIEW_CHARS),
    }))).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)),
    // Uma resposta que ninguém viu ainda, de uma conversa que não está nesta leitura (ou que nela não a mostra mais).
    missed: accountId === null ? [] : unshownReplies(ctx.store, accountId).filter((r) => !read.replies.has(r.threadId)).map((r) => ({
      conversation: ctx.inbox.guess({ threadId: r.threadId, userId: r.userId, accountId, box: 'inbox' }), id: r.userId, handle: ctx.store.getUser(r.userId)?.username ?? null,
      lead: new Leads(ctx.store).status(r.userId), at: r.at,
    })),
    boxes: read.pages.map((x) => ({ box: x.box, conversations: x.threads.length, unread: x.threads.filter((t) => t.unread).length, hasMore: x.hasMore, olderRequests: x.olderRequests })),
  };
  return rpcOk(result);
};

/** inbox_shown: estas conversas apareceram na resposta de uma tool; as respostas nelas deixam de ser novas. */
const inboxShown: MethodHandler = (params, ctx) => {
  const p = parseParams(inboxShownParamsSchema, params);
  if (!p.ok) return p.error;
  for (const { conversation, replyAt } of p.data.shown) {
    const t = ctx.inbox.target(conversation);
    if (t !== null && t.userId !== null && t.accountId !== null) markShown(ctx.store, t.userId, t.accountId, replyAt);
  }
  return rpcOk({});
};

const threadGet: MethodHandler = (params, ctx) => {
  const p = parseParams(inboxGetParamsSchema, params);
  if (!p.ok) return p.error;
  const t = ctx.inbox.thread(p.data.job);
  if (t === null) return GONE();
  const result: ThreadGetResult = {
    conversation: conversationOut(ctx, { ...t, lastAt: t.messages.at(-1)?.at ?? null }),
    readAt: t.at, messages: t.messages.map((m) => messageOut(m, t.viewerId, THREAD_MESSAGE_CHARS)), hasOlder: t.hasOlder, opened: t.opened,
  };
  return rpcOk(result);
};

/** A pessoa de quem fala: o id, se o banco sabe de quem é o handle, e o handle. */
function personOf(ctx: MethodContext, target: ConversationTarget): { userId: string | null; handle: string | null; thread: ThreadTarget | null } | RpcResponse {
  const { store } = ctx;
  const handleOf = (id: string) => store.getUser(id)?.username?.toLowerCase() ?? null;
  if ('conversation' in target) {
    const thread = ctx.inbox.target(target.conversation);
    if (thread === null) return rpcErr(ErrorCode.NOT_FOUND, 'Esta conversa não está mais na memória do daemon: liste o inbox de novo.');
    return { userId: thread.userId, handle: thread.userId === null ? null : handleOf(thread.userId), thread };
  }
  if ('userId' in target) return { userId: target.userId, handle: handleOf(target.userId), thread: null };
  const handle = profileHandle(target.handle);
  if (handle === null) return rpcErr(ErrorCode.BAD_REQUEST, 'handle inválido.');
  const r = resolvePeople(store, { handles: [handle] });
  return { userId: 'error' in r ? null : (r.people[0]?.id ?? null), handle, thread: null };
}

/** A conversa desta conta com esta pessoa, pela última mensagem ou resposta que o banco conhece. */
function knownThread(store: Store, userId: string, accountId: string | null): ThreadTarget {
  const row = store.db.sql.prepare(
    `SELECT thread_id AS threadId FROM (
       SELECT thread_id, last_at AS at FROM dm_replies WHERE user_id = ?1 AND account_id = ?2
       UNION ALL SELECT thread_id, sent_at AS at FROM messages WHERE kind = 'dm' AND user_id = ?1 AND account_id = ?2 AND status = 'sent' AND thread_id IS NOT NULL
     ) ORDER BY at DESC LIMIT 1`,
  ).get(userId, accountId) as { threadId: string } | undefined;
  return { threadId: row?.threadId ?? null, accountId, userId, box: 'inbox' };
}

/** thread_start: um job 'thread' para esta conversa, ou o igual que ainda anda. */
const threadStart: MethodHandler = async (params, ctx) => {
  const p = parseParams(threadStartParamsSchema, params);
  if (!p.ok) return p.error;
  const who = personOf(ctx, p.data.target);
  if ('ok' in who) return who;
  const { userId } = who;
  if (who.thread === null && (userId === null || !isTracked(ctx.store, userId))) {
    return rpcErr(ErrorCode.NOT_FOUND, 'Pelo handle ou pelo id só se lê a conversa de um lead, ou de quem já recebeu uma mensagem daqui. Para outra pessoa, use a conversa que o inbox mostrou.');
  }
  // Pela pessoa, é a conversa da conta ativa: a de outra conta não abre aqui.
  const st = who.thread === null ? await igStatus({}, ctx) : null;
  const active = st?.ok === true ? (igStatusResultSchema.safeParse(st.result).data?.account?.id ?? null) : null;
  const thread = who.thread ?? knownThread(ctx.store, userId!, active);
  const job = { conversation: who.thread === null ? ctx.inbox.guess(thread) : ctx.inbox.refOf(thread), allowUnread: p.data.allowUnread, limit: p.data.limit };
  const same = ctx.jobs.list({ status: ['queued', 'running', 'waiting', 'paused'], limit: 100 }).find((j) => {
    const x = threadJobParamsSchema.safeParse(j.params).data;
    return j.type === THREAD_JOB && x?.conversation === job.conversation && x.allowUnread === job.allowUnread && x.limit === job.limit;
  });
  if (same !== undefined) return rpcOk({ job: jobView(same, ['status'], ctx.store) });
  // Um job só se prende a uma conta que já rodou um aqui.
  const r = ctx.jobs.start(THREAD_JOB, job, thread.accountId !== null && ctx.store.getAccount(thread.accountId) !== null ? thread.accountId : null);
  return r.ok ? rpcOk({ job: jobView(r.job, ['status'], ctx.store) }) : rpcErr(r.code, r.message, r.retryAt !== undefined ? { retryAt: r.retryAt } : {});
};

const threadTarget: MethodHandler = (params, ctx) => {
  if (ctx.jobId === undefined) return onlyJobs();
  const t = ctx.inbox.target((params as { conversation: string }).conversation);
  return t === null ? rpcErr(ErrorCode.NOT_FOUND, 'A conversa não está mais na memória do daemon.') : rpcOk(t);
};

/** De quem é o inbox que se leu: a conta do job; sem ela, a que a resposta diz. null = as duas não batem, ou nenhuma se sabe. */
function accountOf(ctx: MethodContext, viewers: readonly (string | null)[]): string | null {
  const mine = (ctx.jobId === undefined ? null : ctx.store.getJob(ctx.jobId)?.accountId) ?? viewers[0] ?? null;
  return viewers.every((v) => v === mine) ? mine : null;
}
const WRONG_ACCOUNT = () => rpcErr(ErrorCode.ACCOUNT_CHANGED, 'As conversas lidas são de outra conta: nada foi gravado.');

/** O que um passo do job 'inbox' leu. fresh: a leitura recomeçou. */
export interface InboxSeen {
  fresh: boolean;
  pages: InboxPage[];
  /** Mensagens a mais de cada conversa, pelo id: as que a página baixou ao abrir a lista. */
  more: Record<string, DirectMessage[]>;
}

const inboxSeen: MethodHandler = (params, ctx) => {
  if (ctx.jobId === undefined) return onlyJobs();
  const { fresh, pages, more } = params as InboxSeen;
  const threads = pages.flatMap((x) => x.threads);
  const accountId = accountOf(ctx, threads.map((t) => t.viewerId));
  if (threads.length > 0 && accountId === null) return WRONG_ACCOUNT();
  const before = ctx.inbox.inbox(ctx.jobId);
  // A primeira lista já saiu da memória (o job esperou demais, ou o daemon reiniciou): as respostas dela estão no banco, e o resto fica de fora.
  const lost = !fresh && before === null;
  const replies = new Map(before?.replies);
  let stopped = 0;
  for (const t of threads) {
    const userId = partnerOf(t);
    if (userId === null) continue;
    const r = recordReply(ctx.store, { userId, accountId: accountId!, threadId: t.id, messages: [...t.messages, ...(more[t.id] ?? [])] });
    if (r === null) continue;
    stopped += r.cancelled;
    // Um passo repetido não esconde que a resposta é nova para quem pediu.
    const old = replies.get(t.id);
    replies.set(t.id, old === undefined ? r : { at: r.at, isNew: r.isNew || old.isNew, cancelled: r.cancelled + old.cancelled });
  }
  // Só o que a lista mostra: a última mensagem de cada uma, cortada.
  const kept = pages.map((x) => ({ ...x, threads: x.threads.map((t) => ({ ...t, messages: t.messages.slice(0, 1).map((m) => ({ ...m, text: m.text === null ? null : [...m.text].slice(0, INBOX_PREVIEW_CHARS + 1).join('') })) })) }));
  ctx.inbox.put(ctx.jobId, { inbox: { pages: [...(fresh || before === null ? [] : before.pages), ...kept], replies } });
  if (stopped > 0) ctx.campaigns?.release();
  return rpcOk({ replies: [...replies.values()].filter((r) => r.isNew).length, lost });
};

const threadSeen: MethodHandler = (params, ctx) => {
  if (ctx.jobId === undefined) return onlyJobs();
  const t = params as Omit<ThreadRead, 'reply' | 'at'> & { all: DirectMessage[] };
  const accountId = accountOf(ctx, [t.viewerId]);
  if (accountId === null) return WRONG_ACCOUNT();
  const { all, ...read } = t;
  const { userId, threadId } = t.target;
  const reply = userId === null || threadId === null ? null : recordReply(ctx.store, { userId, accountId, threadId, messages: all });
  ctx.inbox.put(ctx.jobId, { thread: { ...read, at: ctx.store.now(), target: { ...t.target, accountId }, reply } });
  if (reply !== null && reply.cancelled > 0) ctx.campaigns?.release();
  return rpcOk({});
};

/** reply_seen (sessão 6.5): o job de um follow-up abriu a conversa e viu nela a resposta. Grava só que houve e quando; ela fica nova até uma tool a mostrar. */
const replySeen: MethodHandler = (params, ctx) => {
  if (ctx.jobId === undefined) return onlyJobs();
  const { userId, threadId, viewerId, messages } = params as { userId: string; threadId: string; viewerId: string | null; messages: DirectMessage[] };
  const accountId = accountOf(ctx, [viewerId]);
  if (accountId === null) return WRONG_ACCOUNT();
  const r = recordReply(ctx.store, { userId, accountId, threadId, messages });
  if (r !== null && r.cancelled > 0) ctx.campaigns?.release();
  return rpcOk({});
};

// Supressão ---------------------------------------------------------------------------------------------------------------------

/** Um método sobre a supressão de uma pessoa: fn muda, e devolve quantas mensagens cancelou. one: precisa saber quem é; um handle de mais de uma pessoa não serve. */
function onPerson<T extends { target: ConversationTarget }>(parse: (x: unknown) => { ok: true; data: T } | { ok: false; error: RpcResponse }, fn: (ctx: MethodContext, who: { userId: string | null; handle: string | null }, p: T) => number, one = false): MethodHandler {
  return (params, ctx) => {
    const p = parse(params);
    if (!p.ok) return p.error;
    const who = personOf(ctx, p.data.target);
    if ('ok' in who) return who;
    const { userId, handle } = who;
    if (userId === null && handle === null) return rpcErr(ErrorCode.BAD_REQUEST, 'Esta conversa é um grupo: diga a pessoa.');
    const { store } = ctx;
    if (one && userId === null && store.usersByUsername(handle!).length > 0) return rpcErr(ErrorCode.BAD_REQUEST, 'Mais de uma pessoa do banco tem ou teve este handle: diga qual pelo id.');
    const cancelled = store.transaction(() => fn(ctx, who, p.data));
    if (cancelled > 0) ctx.campaigns?.release();
    const pending = store.db.sql.prepare("SELECT DISTINCT reason FROM suppressions WHERE person = '@' || ? ORDER BY reason");
    const result: SuppressionResult = {
      userId, handle, lead: userId === null ? null : new Leads(store).status(userId), cancelled,
      reasons: userId !== null ? suppressionOf(store, { userId }) : (pending.all(handle) as { reason: SuppressionReason }[]).map((r) => r.reason),
    };
    return rpcOk(result);
  };
}

const suppressionGet = onPerson((x) => parseParams(suppressionGetParamsSchema, x), () => 0, true);

const suppressionAdd = onPerson((x) => parseParams(suppressionAddParamsSchema, x), ({ store }, { userId, handle }, { target, reason }) => {
  // Dada pelo handle, vale por ele e por todos que o banco conhece com ele: o do banco pode estar velho, e o handle ser hoje de outra pessoa.
  const ids = suppress(store, 'handle' in target || userId === null ? { handle: handle! } : { userId }, reason);
  return ids.reduce((n, id) => n + stopWaiting(store, id, ErrorCode.SUPPRESSED, true), 0);
});

const suppressionRemove = onPerson((x) => parseParams(suppressionRemoveParamsSchema, x), ({ store }, { userId, handle }, { reason }) => {
  const reasons: SuppressionReason[] = reason !== undefined ? [reason] : ['opt_out', 'declined', 'blocked', 'customer'];
  // A entrada que ainda espera pelo handle sai junto só se ele é desta pessoa e de mais ninguém.
  const alone = handle !== null && store.usersByUsername(handle).every((u) => u.id === userId);
  for (const r of reasons) {
    if (userId !== null) unsuppress(store, { userId }, r);
    if (alone) unsuppress(store, { handle: handle! }, r);
  }
  return 0;
}, true);

export function registerInboxMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.inbox_get, inboxGet)
    .register(Method.inbox_shown, inboxShown)
    .register(Method.thread_start, threadStart)
    .register(Method.thread_get, threadGet)
    .register(INBOX_SEEN, inboxSeen)
    .register(THREAD_TARGET, threadTarget)
    .register(THREAD_SEEN, threadSeen)
    .register(REPLY_SEEN, replySeen)
    .register(Method.suppression_get, suppressionGet)
    .register(Method.suppression_add, suppressionAdd)
    .register(Method.suppression_remove, suppressionRemove);
}

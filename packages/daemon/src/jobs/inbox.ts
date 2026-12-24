// Jobs 'inbox' e 'thread' (sessão 6.3): a lista de conversas e uma conversa. Só leitura: nenhum clique, e nada do que se lê vai para os itens, o cursor ou o
// resumo do job (que vão ao banco): vai para a memória do daemon, por inbox_seen e thread_seen, que também ligam as respostas aos leads.
//
// inbox { requests }: carrega /direct/inbox/ e, com requests, /direct/requests/. Abrir a lista não abre nem marca nenhuma conversa.
// thread { conversation, allowUnread, limit }: carrega a lista onde a conversa está e vê nela se está lida. Não lida, ou fora da lista (não dá para saber), sem
// allowUnread = THREAD_UNREAD, sem mostrar nada. A página baixa junto com a lista as mensagens das conversas visíveis: com elas, não é preciso abrir a conversa, e
// nada nela muda. Só sem elas, e só com allowUnread, a conversa é aberta; o passo seguinte leva a aba de volta à lista, porque parada numa conversa ela marcaria
// como lida a próxima mensagem.
import { ErrorCode, INBOX_JOB, THREAD_JOB, igStatusResultSchema, inboxJobParamsSchema, threadJobParamsSchema } from '@insta/shared';
import type { InboxJobParams, NetEntry, ThreadJobParams } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { DirectInbox, DirectThread, InboxThread } from '@insta/shared/ig';
import { z } from 'zod';
import type { InboxPage, ThreadTarget } from '../inbox/memory';
import type { InboxSeen } from '../inbox/methods';
import { findInPage, missingCode, navigateTo } from './capture';
import type { CaptureAt } from './capture';
import { JobInterrupt } from './types';
import type { JobType, StepContext, StepResult } from './types';

/** Espera pela lista, depois de a página carregar. */
export const INBOX_LIST_WAIT_MS = 20_000;
/** Espera pelas mensagens que a página baixa sozinha, uma consulta por conversa visível. */
export const INBOX_THREADS_WAIT_MS = 6_000;
/** Espera pelas mensagens de uma conversa que foi aberta. */
export const THREAD_OPEN_WAIT_MS = 15_000;

const PAGES = {
  inbox: { url: 'https://www.instagram.com/direct/inbox/', query: 'PolarisDirectInboxQuery' },
  requests: { url: 'https://www.instagram.com/direct/requests/', query: 'PolarisDirectMessageRequestQuery' },
} as const;

const threadIn = (e: NetEntry): DirectThread | null => {
  const p = parseNetEntry(e);
  return p !== null && p.kind === 'directThread' ? p.result.value : null;
};

/** Lê a lista principal e entrega o que viu à memória do daemon, que grava as respostas: o começo do job 'inbox', e de um follow-up (sessão 6.5). */
export async function readInbox(ctx: StepContext, which: keyof typeof PAGES, fresh: boolean): Promise<{ threads: InboxThread[]; more: ReadonlyMap<string, DirectThread>; warnings: number; replies: number; lost: boolean }> {
  const list = await openList(ctx, which);
  const threads = list.pages.flatMap((p) => p.threads);
  const more = await prefetched(ctx, list.at, new Set(threads.filter((t) => !t.isGroup).map((t) => t.id)));
  const seen: InboxSeen = { fresh, pages: list.pages, more: Object.fromEntries([...more].map(([id, t]) => [id, t.messages!])) };
  const { replies, lost } = (await ctx.call('inbox_seen', seen)) as { replies: number; lost: boolean };
  return { threads, more, warnings: list.warnings, replies, lost };
}

/** Carrega uma das listas e a lê. A aba tem de continuar nela: com uma conversa aberta sozinha, ela já teria sido marcada como lida. */
async function openList(ctx: StepContext, which: keyof typeof PAGES): Promise<{ at: CaptureAt; pages: InboxPage[]; warnings: number }> {
  const { url, query } = PAGES[which];
  const at = await navigateTo(ctx, url, { load: true });
  let warnings = 0;
  const got = await findInPage(ctx, at, (e): DirectInbox | null => {
    if (e.friendlyName !== query) return null;
    const p = parseNetEntry(e);
    if (p === null || p.kind !== 'directInbox') return null;
    warnings = p.result.warnings.length;
    return p.result.value;
  }, INBOX_LIST_WAIT_MS);
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  const path = st.success && st.data.url !== null ? new URL(st.data.url).pathname : null;
  if (path !== null && path.replace(/\/$/, '') !== new URL(url).pathname.replace(/\/$/, '')) throw new JobInterrupt(ErrorCode.WRONG_PAGE);
  if (got === null || got.main === null) throw new JobInterrupt(await missingCode(ctx, ErrorCode.INBOX_UNAVAILABLE));
  const pages: InboxPage[] = [{ box: which, ...got.main }];
  if (got.hidden !== null) pages.push({ box: 'hidden', ...got.hidden });
  return { at, pages, warnings };
}

/** As mensagens que a página baixou destas conversas; espera até todas chegarem, ou o prazo. */
async function prefetched(ctx: StepContext, at: CaptureAt, ids: ReadonlySet<string>): Promise<Map<string, DirectThread>> {
  const found = new Map<string, DirectThread>();
  if (ids.size === 0) return found;
  await findInPage(ctx, at, (e) => {
    const t = threadIn(e);
    if (t !== null && t.id !== null && ids.has(t.id) && t.messages !== null) found.set(t.id, t);
    return found.size === ids.size ? true : null;
  }, INBOX_THREADS_WAIT_MS);
  return found;
}

/** Da primeira lista à segunda: só contagens. */
const inboxCursorSchema = z.object({ next: z.literal('requests'), conversations: z.number(), unread: z.number(), warnings: z.number() }).strict();

export const inboxJob: JobType<InboxJobParams> = {
  type: INBOX_JOB,
  paramsSchema: inboxJobParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const from = inboxCursorSchema.safeParse(job.cursor).data ?? null;
    const which = from === null ? 'inbox' : 'requests';
    const { threads, warnings, replies, lost } = await readInbox(ctx, which, from === null);
    const progress = (done: number) => ({ done, total: null, unit: 'conversas' });
    const counts = {
      conversations: (from?.conversations ?? 0) + threads.length, unread: (from?.unread ?? 0) + threads.filter((t) => t.unread).length, warnings: (from?.warnings ?? 0) + warnings,
    };
    if (which === 'inbox' && job.params.requests) return { cursor: { next: 'requests', ...counts }, progress: progress(counts.conversations) };
    return { cursor: null, progress: { ...progress(counts.conversations), total: counts.conversations }, done: { ...counts, replies, ...(lost ? { partial: true } : {}) } };
  },
};

/** A conversa foi aberta e a aba está nela: falta voltar à lista. code: a leitura não deu certo, e por quê. */
const threadCursorSchema = z.object({ back: z.literal(true), messages: z.number(), unread: z.boolean(), code: z.string().nullable() }).strict();

export const threadJob: JobType<ThreadJobParams> = {
  type: THREAD_JOB,
  paramsSchema: threadJobParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const { allowUnread, limit } = job.params;
    const read = threadCursorSchema.safeParse(job.cursor).data;
    if (read !== undefined) {
      // Um passo à parte: se o governador pedir para esperar, o job espera e volta sozinho, em vez de deixar a aba na conversa.
      await navigateTo(ctx, PAGES.inbox.url, { load: true });
      if (read.code !== null) throw new JobInterrupt(read.code);
      return { cursor: null, progress: { done: read.messages, total: read.messages, unit: 'mensagens' }, done: { messages: read.messages, unread: read.unread, opened: true } };
    }
    const asked = (await ctx.call('thread_target', { conversation: job.params.conversation })) as ThreadTarget;
    const list = await openList(ctx, asked.box === 'inbox' ? 'inbox' : 'requests');
    const isIt = (t: InboxThread) => (asked.threadId !== null ? t.id === asked.threadId : !t.isGroup && t.users.length === 1 && t.users[0]!.id === asked.userId);
    const page = list.pages.find((p) => p.threads.some(isIt));
    const row = page?.threads.find(isIt) ?? null;
    const threadId = asked.threadId ?? row?.id ?? null;
    if (threadId === null) throw new JobInterrupt(ErrorCode.NOT_FOUND);
    // Fora da lista (antiga demais, ou noutra caixa), não dá para saber se está lida: conta como não lida.
    let unread = row === null || row.unread;
    if (unread && !allowUnread) throw new JobInterrupt(ErrorCode.THREAD_UNREAD);
    let thread = row === null ? null : ((await prefetched(ctx, list.at, new Set([threadId]))).get(threadId) ?? null);
    const opened = thread === null;
    // Abrir leva alguns segundos, e uma mensagem que chegasse neles seria marcada como lida: sem a autorização, nem uma conversa lida é aberta.
    if (opened && !allowUnread) throw new JobInterrupt(ErrorCode.THREAD_UNREAD);
    const at = opened ? await navigateTo(ctx, 'https://www.instagram.com/direct/t/' + threadId + '/', { load: true }) : list.at;
    try {
      thread ??= await findInPage(ctx, at, (e) => {
        const t = threadIn(e);
        return t !== null && t.id === threadId && t.messages !== null ? t : null;
      }, THREAD_OPEN_WAIT_MS);
      if (thread === null) throw new JobInterrupt(await missingCode(ctx, ErrorCode.INBOX_UNAVAILABLE));
      // Chegou uma mensagem depois da lista.
      if (thread.unread !== false) unread = true;
      if (unread && !allowUnread) throw new JobInterrupt(ErrorCode.THREAD_UNREAD);
      // A pessoa pedida é a desta conversa.
      const partner = !thread.isGroup && thread.users.length === 1 ? thread.users[0]!.id : null;
      if (asked.userId !== null && partner !== asked.userId) throw new JobInterrupt(ErrorCode.WRONG_PERSON);
      const all = [...thread.messages!].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      const messages = all.slice(-limit);
      await ctx.call('thread_seen', {
        target: { threadId, userId: partner, accountId: asked.accountId, box: page?.box ?? asked.box }, isGroup: thread.isGroup, viewerId: thread.viewerId, unread, opened, messages, all,
        users: row?.users ?? thread.users.map((u) => ({ ...u, fullName: null })), hasOlder: thread.hasOlder !== false || messages.length < all.length,
      });
      const progress = { done: messages.length, total: messages.length, unit: 'mensagens' };
      if (opened) return { cursor: { back: true, messages: messages.length, unread, code: null }, progress };
      return { cursor: null, progress, done: { messages: messages.length, unread, opened } };
    } catch (err) {
      // Também sem dar certo a aba sai da conversa que se abriu, e só então o job falha.
      if (!opened || ctx.signal.aborted || !(err instanceof JobInterrupt)) throw err;
      return { cursor: { back: true, messages: 0, unread, code: err.code }, progress: { done: 0, total: null, unit: 'mensagens' } };
    }
  },
};

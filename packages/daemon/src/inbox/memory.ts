// O que se leu do inbox (sessão 6.3): conversas de terceiros, só na memória do daemon e por pouco tempo. Nada daqui vai para o banco, um log ou um arquivo; ao
// reiniciar, some, e quem quer ver lê de novo. A referência de uma conversa (c_...) é sorteada: é ela que os params de um job guardam, no lugar do id.
import { randomBytes } from 'node:crypto';
import type { InboxBoxName } from '@insta/shared';
import type { DirectMessage, InboxThread } from '@insta/shared/ig';
import type { Clock } from '../governor/clock';

/** Uma conversa a ler. threadId null = só se sabe com quem é. */
export interface ThreadTarget {
  threadId: string | null;
  /** A outra pessoa; null = um grupo, ou não se sabe. */
  userId: string | null;
  /** A conta de quem é o inbox. */
  accountId: string | null;
  box: InboxBoxName;
}

/** Uma resposta que conta: quando foi, se é a primeira vez que se vê, e quantas mensagens de campanha deixaram de sair por ela. */
export interface SeenReply {
  at: number;
  isNew: boolean;
  cancelled: number;
}

export interface InboxPage {
  box: InboxBoxName;
  threads: InboxThread[];
  hasMore: boolean;
  olderRequests: boolean;
}
export interface InboxRead {
  pages: InboxPage[];
  /** Pelo id da conversa. */
  replies: Map<string, SeenReply>;
}

export interface ThreadRead {
  target: ThreadTarget;
  users: InboxThread['users'];
  isGroup: boolean;
  viewerId: string | null;
  unread: boolean;
  opened: boolean;
  /** Quando se leu (epoch ms). */
  at: number;
  messages: DirectMessage[];
  hasOlder: boolean;
  reply: SeenReply | null;
}

/** Quanto tempo o que foi lido fica na memória, e quantas leituras. */
export const INBOX_TTL_MS = 15 * 60_000;
/** Quanto tempo vale a referência de uma conversa que ninguém pediu nem listou de novo. */
export const CONVERSATION_TTL_MS = 24 * 3_600_000;
const MAX_READS = 10;
const MAX_REFS = 2_000;

type Read = { inbox: InboxRead } | { thread: ThreadRead };

export class InboxMemory {
  readonly #clock: Clock;
  readonly #refs = new Map<string, { at: number; target: ThreadTarget }>();
  readonly #reads = new Map<string, { at: number; read: Read }>();

  readonly #timer: ReturnType<typeof setInterval>;

  constructor(clock: Clock) {
    this.#clock = clock;
    // Some no prazo mesmo que ninguém pergunte mais nada.
    this.#timer = setInterval(() => this.#sweep(), 60_000);
    this.#timer.unref();
  }

  /** Esquece tudo. */
  close(): void {
    clearInterval(this.#timer);
    this.#refs.clear();
    this.#reads.clear();
  }

  /** A referência desta conversa, como acabou de ser vista: a mesma, se ela já tem uma. */
  refOf(t: ThreadTarget): string {
    for (const [ref, { target: x }] of this.#refs) {
      if (x.accountId === t.accountId && (t.threadId !== null ? x.threadId === t.threadId : x.threadId === null && x.userId === t.userId)) {
        this.#refs.set(ref, { at: this.#clock.now(), target: t });
        return ref;
      }
    }
    if (this.#refs.size >= MAX_REFS) this.#refs.delete(this.#refs.keys().next().value!);
    const ref = 'c_' + randomBytes(6).toString('hex');
    this.#refs.set(ref, { at: this.#clock.now(), target: t });
    return ref;
  }

  /** A referência da conversa com uma pessoa nesta conta, pelo que o banco sabe dela: a última que se viu no inbox vale mais (diz em que caixa está). */
  guess(t: ThreadTarget): string {
    const seen = [...this.#refs].filter(([, { target: x }]) => x.accountId === t.accountId && (t.threadId !== null ? x.threadId === t.threadId : x.userId === t.userId));
    return seen.sort((a, b) => b[1].at - a[1].at)[0]?.[0] ?? this.refOf(t);
  }

  target(ref: string): ThreadTarget | null {
    this.#sweep();
    return this.#refs.get(ref)?.target ?? null;
  }

  put(jobId: string, read: Read): void {
    this.#sweep();
    this.#reads.delete(jobId);
    if (this.#reads.size >= MAX_READS) this.#reads.delete(this.#reads.keys().next().value!);
    this.#reads.set(jobId, { at: this.#clock.now(), read });
  }

  inbox(jobId: string): InboxRead | null {
    const r = this.#get(jobId);
    return r !== null && 'inbox' in r ? r.inbox : null;
  }

  thread(jobId: string): ThreadRead | null {
    const r = this.#get(jobId);
    return r !== null && 'thread' in r ? r.thread : null;
  }

  #get(jobId: string): Read | null {
    this.#sweep();
    return this.#reads.get(jobId)?.read ?? null;
  }

  #sweep(): void {
    const old = this.#clock.now() - INBOX_TTL_MS;
    for (const [id, r] of this.#reads) if (r.at < old) this.#reads.delete(id);
    const day = this.#clock.now() - CONVERSATION_TTL_MS;
    for (const [ref, r] of this.#refs) if (r.at < day) this.#refs.delete(ref);
  }
}

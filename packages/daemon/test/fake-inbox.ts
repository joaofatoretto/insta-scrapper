// O inbox simulado (sessão 6.3): as conversas que a aba de fake-outbound-tab.ts baixa ao abrir a lista, as solicitações ou uma conversa. Abrir uma conversa a marca
// como lida, como no Instagram. Pessoas, ids e textos inventados.
import { TEST_ACCOUNT } from '../src/testing';
import type { FakeOutboundTab } from './fake-outbound-tab';
import { fixtureText } from './fake-ig-tab';

export interface FakeMessage { from: string; text: string | null; at: number; type?: string; content?: string }
export interface FakeThread {
  id: string;
  user: { id: string; username: string };
  /** Da mais velha à mais nova. */
  messages: FakeMessage[];
  /** Até quando a conta leu (epoch ms). */
  readUntil: number;
  box?: 'inbox' | 'requests' | 'hidden';
  /** A página não baixa as mensagens dela com a lista. */
  far?: boolean;
  /** Nem está na lista. */
  unlisted?: boolean;
  /** Quantas mensagens a lista mostra (padrão 1). */
  shown?: number;
}
const MINE = '7000000000000009';
const fbid = (id: string) => '7' + id;
const KEY = 'get_slide_mailbox_for_iris_subscription';

export class FakeInbox {
  threads: FakeThread[] = [];
  viewerId = TEST_ACCOUNT.id;
  hasMore = false;
  /** Conversas abertas, na ordem. */
  readonly opened: string[] = [];

  constructor(tab: FakeOutboundTab) {
    tab.pages = (url) => this.#load(new URL(url).pathname);
  }

  #base(t: FakeThread) {
    return {
      id: t.id, viewer_id: this.viewerId, is_group: false, marked_as_unread: false, last_activity_timestamp_ms: String(t.messages.at(-1)!.at),
      slide_read_receipts: [{ participant_fbid: fbid(t.user.id), watermark_timestamp_ms: '0' }, { participant_fbid: MINE, watermark_timestamp_ms: String(t.readUntil) }],
      users: [{ id: t.user.id, pk: t.user.id, username: t.user.username, full_name: 'Nome ' + t.user.username, interop_messaging_user_fbid: fbid(t.user.id) }],
    };
  }

  #messages(t: FakeThread, n: number) {
    return t.messages.slice(-n).reverse().map((m) => ({
      node: {
        sender_fbid: m.from === t.user.id ? fbid(m.from) : MINE, sender: { igid: m.from, id: 'x' }, timestamp_ms: String(m.at), text_body: m.text, content_type: m.type ?? 'TEXT', message_id: 'mid.$' + m.at,
        content: { __typename: m.content ?? 'SlideMessageText', text_body: m.text },
      },
    }));
  }

  #detail(t: FakeThread) {
    const j = JSON.parse(fixtureText('direct-thread'));
    Object.assign(j.data.get_slide_thread_nullable.as_ig_direct_thread, this.#base(t), { slide_messages: { edges: this.#messages(t, 20), page_info: { has_next_page: t.messages.length > 20 } } });
    return { body: JSON.stringify(j), friendlyName: 'IGDThreadDetailQuery' };
  }

  #box(box: FakeThread['box']) {
    const edges = this.threads.filter((t) => (t.box ?? 'inbox') === box && t.unlisted !== true).map((t) => ({ node: { as_ig_direct_thread: { ...this.#base(t), slide_messages: { edges: this.#messages(t, t.shown ?? 1).map(({ node: { sender: _s, message_id: _m, ...node } }) => ({ node })) } } } }));
    return { threads_by_folder: { edges, page_info: { has_next_page: box === 'inbox' && this.hasMore } }, older_requests: { edges: [] } };
  }

  #load(path: string): { body: string; friendlyName: string }[] {
    if (path === '/direct/inbox/') {
      return [
        { body: JSON.stringify({ data: { [KEY]: this.#box('inbox') } }), friendlyName: 'PolarisDirectInboxQuery' },
        ...this.threads.filter((t) => (t.box ?? 'inbox') === 'inbox' && t.far !== true && t.unlisted !== true).map((t) => this.#detail(t)),
      ];
    }
    if (path === '/direct/requests/') return [{ body: JSON.stringify({ data: { [KEY]: this.#box('requests'), spamMailbox: this.#box('hidden') } }), friendlyName: 'PolarisDirectMessageRequestQuery' }];
    const t = this.threads.find((x) => path === '/direct/t/' + x.id + '/');
    if (t === undefined) return [];
    this.opened.push(t.id);
    const r = this.#detail(t);
    t.readUntil = t.messages.at(-1)!.at;
    return [r];
  }
}

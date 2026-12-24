// Aba do Instagram simulada para os jobs 'outbound' e 'engage' (sessão 6.1). Pessoas, conversas e textos inventados. Carregar um perfil ou um post
// do zero troca o pageId, esvazia o buffer e fecha a conversa; thread_open traz a conversa; box_type continua o que está na caixa; box_submit
// "entrega" o texto (delivered: o que a outra pessoa receberia) e a página recebe a resposta do Instagram.
import { FakeExtensionError, fakeTabStatus, TEST_ACCOUNT } from '../src/testing';
import type { FakeHandler } from '../src/testing';
import { code, commentsBody, postBody } from './fake-comments-tab';
import { PROFILE_Q, fixtureText, postPk } from './fake-ig-tab';

export const PERSON = { id: '2000000001', username: 'pessoa_exemplo' };
export const OTHER = { id: '2000000002', username: 'pessoa_exemplo_dois' };
export const AUTHOR = { id: '1000000001', username: 'conta_exemplo' };
export const SC = code(1);
export { code };

/** with: só na conversa com este handle (padrão: em todas). */
type Msg = { from: string; text: string; at?: number; with?: string };
interface Entry { seq: number; kind: 'embedded' | 'xhr'; method: 'GET' | 'POST'; url: string; status: number; friendlyName?: string; startedAt: number; endedAt: number; body: string }
const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
const DM_SEND = 'IGDirectTextSendMutation';
const COMMENT_SEND = 'usePolarisCommentCreateMutation';

export class FakeOutboundTab {
  readonly calls: { method: string; params: any }[] = [];
  /** Quem tem cada handle agora. */
  readonly handles: Record<string, string> = { [PERSON.username]: PERSON.id, [OTHER.username]: OTHER.id };
  /** O que chegou de verdade do outro lado, na ordem. */
  readonly delivered: string[] = [];
  /** Para quem foi cada uma. */
  readonly to: string[] = [];
  /** A conversa como já estava. */
  history: Msg[] = [];
  /** Os comentários que o post já tem. */
  comments: Msg[] = [];
  /** Estado da tela da conversa, e o que a resposta do Instagram muda nela. */
  state = 'ready';
  thread: Record<string, unknown> = {};
  created: Record<string, unknown> = {};
  /** Quem está do outro lado da conversa que abre (padrão: a pessoa do perfil). */
  partner: { id: string; username: string } | null = null;
  /** O perfil não tem o botão. */
  noButton = false;
  box = '';
  /** O que o envio faz: ok; silent = entrega, sem resposta do Instagram; refused = o Instagram diz que não; drop = entrega e a extensão some sem responder; lost = a extensão some antes de clicar; no_click = recusa antes do clique. */
  send: 'ok' | 'silent' | 'refused' | 'drop' | 'lost' | 'no_click' = 'ok';
  shown = true;
  /** A resposta do Instagram a seguir. */
  engage: 'ok' | 'refused' | 'silent' = 'ok';
  follow = 'follow';
  liked = false;
  /** O que mais uma página baixa ao carregar (o inbox, sessão 6.3). */
  pages: ((url: string) => { body: string; friendlyName: string }[]) | null = null;
  /** Chamado antes de responder cada método. */
  before: ((method: string, n: number) => void | Promise<void>) | null = null;
  url = 'https://www.instagram.com/';
  /** A conta ativa e se a aba está visível. */
  account = TEST_ACCOUNT;
  visible = true;
  #page = 0;
  #seq = 0;
  #buffer: Entry[] = [];

  get pageId(): string {
    return 'abcdef0123456789abcdef0123456' + this.#page.toString(16).padStart(3, '0');
  }
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  of(method: string): any[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  #push(body: string, friendlyName?: string, url = 'https://www.instagram.com/api/graphql', kind: Entry['kind'] = 'xhr'): void {
    this.#buffer.push({ seq: ++this.#seq, kind, method: 'POST', url, status: 200, ...(friendlyName !== undefined ? { friendlyName } : {}), startedAt: 1_766_000_000_000, endedAt: 1_766_000_000_300, body });
  }

  #threadBody(p: { id: string; username: string }): string {
    const j = JSON.parse(fixtureText('direct-thread'));
    const t = j.data.get_slide_thread_nullable.as_ig_direct_thread;
    const tpl = t.slide_messages.edges[0];
    t.viewer_id = TEST_ACCOUNT.id;
    t.users = [{ ...t.users[0], id: p.id, pk: p.id, username: p.username }];
    t.slide_messages.edges = [...this.history.filter((m) => m.with === undefined || m.with === p.username), ...this.delivered.filter((_, i) => this.to[i] === p.username).map((text): Msg => ({ from: TEST_ACCOUNT.id, text }))].map((m, i) => ({
      ...tpl, node: { ...tpl.node, message_id: 'mid.$' + i, text_body: m.text, content: { ...tpl.node.content, text_body: m.text }, ...(m.at !== undefined ? { timestamp_ms: String(m.at) } : {}), sender: { ...tpl.node.sender, igid: m.from } },
    }));
    Object.assign(t, this.thread);
    return JSON.stringify(j);
  }

  #open(p: { id: string; username: string }): void {
    const who = this.partner ?? p;
    const c = JSON.parse(fixtureText('created-thread'));
    c.users = [{ ...c.users[0], id: who.id, pk: who.id, username: who.username }];
    this.#push(JSON.stringify({ ...c, ...this.created }), undefined, 'https://www.instagram.com/api/v1/direct_v2/create_group_thread/');
    this.#push(this.#threadBody(who), 'IGDChatTabRootOffMsysQuery');
  }

  async #answer(method: string, params: any): Promise<unknown> {
    this.calls.push({ method, params });
    await this.before?.(method, this.count(method));
    const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? this.#seq);
    const common = { pageId: this.pageId, visible: true, ms: 5 };
    const segs = new URL(this.url).pathname.split('/').filter((s) => s !== '');
    switch (method) {
      case 'net_responses':
        return { pageId: this.pageId, entries: this.#buffer.filter((e) => e.seq > after), nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS };
      case 'net_wait': {
        const e = this.#buffer.find((x) => x.seq > after && (params.filter.friendlyName === undefined || x.friendlyName === params.filter.friendlyName));
        if (!e) throw new FakeExtensionError('TIMEOUT', 'nada novo');
        return { pageId: this.pageId, entry: e };
      }
      case 'navigate': {
        this.url = params.url;
        this.#page++;
        this.#seq = 0;
        this.#buffer = [];
        this.box = '';
        for (const r of this.pages?.(params.url) ?? []) this.#push(r.body, r.friendlyName);
        const [a, b] = new URL(params.url).pathname.split('/').filter((s) => s !== '');
        if (a === 'p' && b !== undefined) {
          this.#push(postBody({ n: 1, pages: [[]], owner: AUTHOR }), undefined, this.url, 'embedded');
          const comments = this.comments.map((c, i) => ({ id: '700000010' + i, user: { id: c.from, username: 'pessoa_' + i }, text: c.text, likes: 0, replies: 0, at: 1_765_000_000 }));
          this.#push(commentsBody(postPk(1), comments, false), undefined, this.url, 'embedded');
        }
        const id = a === undefined ? undefined : this.handles[a];
        if (id !== undefined) {
          const j = JSON.parse(fixtureText('profile-page'));
          Object.assign(j.data.user, { username: a, id, pk: id });
          this.#push(JSON.stringify(j), PROFILE_Q);
        }
        return { method: 'location', ms: 300, totalMs: 900, pageId: this.pageId };
      }
      case 'thread_open': {
        if (params.via === 'profile' && this.noButton) throw new FakeExtensionError('NO_CONTROL');
        this.#open({ id: this.handles[params.handle]!, username: params.handle });
        return { ...common, state: this.state };
      }
      case 'box_type': {
        if (!params.text.startsWith(this.box)) throw new FakeExtensionError('BOX_NOT_EMPTY');
        const typed = params.text.length - this.box.length;
        this.box = params.text;
        return { ...common, typed };
      }
      case 'box_submit': return this.#submit(params, common);
      case 'follow_set': {
        const before = this.follow;
        if (segs[0] !== params.handle) throw new FakeExtensionError('WRONG_PAGE');
        this.follow = params.action === 'follow' ? 'following' : 'follow_back';
        this.#push('{"data":{"outra_coisa":{}}}', 'PolarisFeedTimelineRootV2Query');
        if (this.engage !== 'silent') this.#push(JSON.stringify(this.engage === 'ok' ? { data: { xdt_create_friendship: { id: 'x' } } } : { data: { xdt_create_friendship: null }, errors: [{ message: 'x' }] }), 'usePolarisFollowMutation');
        return { ...common, before, after: this.follow };
      }
      case 'like_set': {
        const before = this.liked;
        this.liked = params.action === 'like';
        return { ...common, before, after: this.liked };
      }
    }
    throw new FakeExtensionError('UNKNOWN_METHOD');
  }

  #submit(params: any, common: { pageId: string; visible: boolean; ms: number }): unknown {
    if (this.send === 'no_click') return { outcome: 'refused', code: 'BOX_MISMATCH' };
    if (this.send === 'lost') throw new FakeExtensionError('CONTENT_SCRIPT_UNAVAILABLE');
    if (params.text !== this.box) return { outcome: 'refused', code: 'BOX_MISMATCH' };
    const afterSeq = this.#seq;
    const dm = 'thread' in params.box;
    const field = dm ? 'xig_direct_text_send_with_slide_messaging_response' : 'xig_comment_create';
    if (this.send === 'refused') {
      this.#push(JSON.stringify({ data: { [field]: null }, errors: [{ message: 'erro inventado', code: 1_675_004 }] }), dm ? DM_SEND : COMMENT_SEND);
      return { outcome: 'clicked', ...common, cleared: true, shown: true, afterSeq };
    }
    this.delivered.push(this.box);
    this.to.push(dm ? params.box.thread : params.box.post);
    this.box = '';
    if (this.send === 'ok') {
      const ok = dm ? { message_id: 'mid.$enviada', timestamp_ms: '1766000100000', id: 'x' } : { __typename: 'XIGCommentCreateMutationSuccessResponse', comment: { pk: '7000000900', created_at: 1_766_000_100, text: params.text } };
      this.#push(JSON.stringify({ data: { [field]: ok } }), dm ? DM_SEND : COMMENT_SEND);
    }
    if (this.send === 'drop') throw new FakeExtensionError('TIMEOUT', 'sem resposta');
    return { outcome: 'clicked', ...common, cleared: true, shown: this.shown, afterSeq };
  }

  handlers(): Record<string, FakeHandler> {
    const h: Record<string, FakeHandler> = { ig_status: () => ({ ...fakeTabStatus(this.account), visible: this.visible, url: this.url }) };
    for (const m of ['net_responses', 'net_wait', 'navigate', 'thread_open', 'box_type', 'box_submit', 'follow_set', 'like_set']) h[m] = (p) => this.#answer(m, p);
    return h;
  }
}

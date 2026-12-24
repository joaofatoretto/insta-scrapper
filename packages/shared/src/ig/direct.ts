// Conversas (sessão 6.1): a conversa que a página baixa ao abrir (IGDThreadDetailQuery em /direct/t/<id>/ e IGDChatTabRootOffMsysQuery na
// janela de conversa do perfil, com a mesma forma) e a resposta do botão "Enviar mensagem" (POST /api/v1/direct_v2/create_group_thread/).
// Formas vistas ao vivo em 2026-12-23. O texto das mensagens é de terceiros: dado não confiável.
import { mapItems, Reader, isObj } from './read';
import type { Obj, ParseResult } from './read';

export interface DirectMessage {
  id: string | null;
  /** O id do Instagram de quem escreveu; null = aviso do próprio Instagram. */
  senderId: string | null;
  text: string | null;
  /** Epoch ms. */
  at: number | null;
  /** notice: um aviso que o Instagram põe na conversa ("curtiu uma mensagem"), mesmo com o nome de alguém; media: foto, áudio, post... */
  kind: 'text' | 'media' | 'notice';
  /** O tipo como o Instagram o chama (TEXT, MESSAGE_INLINE_SHARE...); null = não diz. */
  contentType: string | null;
}

export interface DirectThread {
  id: string | null;
  /** A conta que está vendo. */
  viewerId: string | null;
  isGroup: boolean;
  /** Com quem é a conversa (sem a própria conta). */
  users: { id: string | null; username: string | null }[];
  /** O Instagram diz que dá para escrever a esta pessoa ('REACHABLE' é o único valor visto); null = não diz. */
  reachable: boolean | null;
  /** A conversa está nas solicitações, à espera de a conta aceitar. */
  pending: boolean;
  /** A conta já mandou o que podia antes de a pessoa aceitar o convite; null = esta resposta não diz. */
  requestLimit: boolean | null;
  /** As mais novas, na ordem da resposta; null = esta resposta não traz. */
  messages: DirectMessage[] | null;
  /** Há mensagens mais antigas que estas; null = esta resposta não diz. */
  hasOlder: boolean | null;
  /** Não lida pela conta; na dúvida, true. null = esta resposta não fala disso. */
  unread: boolean | null;
}

/** Uma conversa da lista (sessão 6.3). */
export interface InboxThread {
  id: string;
  viewerId: string | null;
  isGroup: boolean;
  /** Com quem é (sem a própria conta). */
  users: { id: string | null; username: string | null; fullName: string | null }[];
  /** Não lida pela conta. Na dúvida, true. */
  unread: boolean;
  /** Epoch ms da última atividade. */
  lastAt: number | null;
  /** Só as mais novas, da mais nova à mais velha. */
  messages: DirectMessage[];
}
export interface InboxBox {
  threads: InboxThread[];
  /** Há mais conversas que estas. */
  hasMore: boolean;
  /** Há solicitações com mais de 30 dias, que a tela não mostra. */
  olderRequests: boolean;
}
/** main: a lista da página (o inbox, ou as solicitações); hidden: as solicitações ocultas. null = a resposta não traz. */
export interface DirectInbox {
  main: InboxBox | null;
  hidden: InboxBox | null;
}

const ms = (s: string | null): number | null => (s !== null && /^[0-9]{1,16}$/.test(s) ? Number(s) : null);

/** O texto, a hora e o tipo de uma mensagem; quem a escreveu vem de quem chama. */
function messageOf(r: Reader, n: Obj, base: string, id: string | null, senderId: string | null): DirectMessage {
  const type = r.str(r.obj(n, 'content', base, 'opt'), '__typename', base + '.content', 'opt');
  const text = r.str(n, 'text_body', base, 'opt');
  const contentType = r.str(n, 'content_type', base, 'opt');
  return {
    id, senderId, text, at: ms(r.str(n, 'timestamp_ms', base, 'opt')),
    kind: type === 'SlideMessageAdminText' ? 'notice' : type === 'SlideMessageText' || (type === null && text !== null) ? 'text' : 'media',
    contentType: contentType !== null && /^[A-Z][A-Z0-9_]{0,59}$/.test(contentType) ? contentType : null,
  };
}

/** Os ids do Messenger das outras pessoas da conversa → o id do Instagram. null = falta algum, e não dá para saber quem é quem. */
function fbidsOf(r: Reader, t: Obj, base: string): Map<string, string | null> | null {
  const users = r.arr(t, 'users', base, 'opt') ?? [];
  const out = new Map<string, string | null>();
  for (const [i, v] of users.entries()) {
    const at = base + '.users[' + i + ']';
    const u = isObj(v) ? v : null;
    const fbid = r.id(u, 'interop_messaging_user_fbid', at, 'opt');
    if (fbid === null) return null;
    out.set(fbid, r.id(u, 'pk', at, 'opt') ?? r.id(u, 'id', at, 'opt'));
  }
  return out.size === 0 ? null : out;
}

/**
 * Não lida pela conta? Só não é quando tudo diz isso: não está marcada como não lida, e o único recibo de leitura que não é das outras pessoas (o da conta)
 * alcança a última atividade. Quem escreveu a última não conta: uma resposta automática sai sem ninguém ter lido. Qualquer dúvida = não lida.
 */
function unreadOf(r: Reader, t: Obj, base: string, others: Map<string, string | null> | null, newest: number | null): boolean {
  const marked = r.bool(t, 'marked_as_unread', base, 'opt');
  const receipts = r.arr(t, 'slide_read_receipts', base, 'opt') ?? [];
  if (marked !== false || others === null || newest === null) return true;
  const mine = receipts.filter((v) => !others.has(String(isObj(v) ? v['participant_fbid'] : '')));
  const own = mine.length === 1 && isObj(mine[0]) ? mine[0] : null;
  const until = own === null || r.id(own, 'participant_fbid', base, 'opt') === null ? null : ms(r.str(own, 'watermark_timestamp_ms', base + '.slide_read_receipts[]', 'opt'));
  return until === null || until < newest;
}

const newestOf = (t: Obj, messages: readonly DirectMessage[]): number | null => {
  const last = typeof t['last_activity_timestamp_ms'] === 'string' ? ms(t['last_activity_timestamp_ms']) : null;
  const all = [last, ...messages.map((m) => m.at)].filter((x): x is number => x !== null);
  return all.length === 0 ? null : Math.max(...all);
};

function usersOf(r: Reader, list: unknown[] | null, base: string): DirectThread['users'] {
  return mapItems(list, base, (v, p) => {
    const u = r.item(v, p);
    return u === null ? null : { id: r.id(u, 'pk', p, 'opt') ?? r.id(u, 'id', p, 'req'), username: r.str(u, 'username', p, 'req') };
  });
}

/** data.get_slide_thread_nullable.as_ig_direct_thread. */
export function parseDirectThread(json: unknown): ParseResult<DirectThread> {
  const r = new Reader();
  const root = r.root(json);
  const holder = r.obj(r.obj(root, 'data', '', 'req'), 'get_slide_thread_nullable', 'data', 'nullable');
  const base = 'data.get_slide_thread_nullable.as_ig_direct_thread';
  const t = r.obj(holder, 'as_ig_direct_thread', 'data.get_slide_thread_nullable', 'nullable');
  if (t === null) return r.result<DirectThread>(null);
  const reach = r.str(t, 'reachability_status', base, 'opt');
  const at = base + '.slide_messages';
  const slide = r.obj(t, 'slide_messages', base, 'req');
  const edges = r.arr(slide, 'edges', at, 'req');
  const messages = edges === null ? null : mapItems(edges, at + '.edges', (v, p) => {
    const n = r.obj(r.item(v, p), 'node', p, 'req');
    return n === null ? null : messageOf(r, n, p + '.node', r.str(n, 'message_id', p + '.node', 'opt'), r.id(r.obj(n, 'sender', p + '.node', 'opt'), 'igid', p + '.node.sender', 'opt'));
  });
  return r.result<DirectThread>({
    id: r.id(t, 'id', base, 'req'),
    viewerId: r.id(t, 'viewer_id', base, 'req'),
    isGroup: r.bool(t, 'is_group', base, 'req') !== false,
    users: usersOf(r, r.arr(t, 'users', base, 'req'), base + '.users'),
    reachable: reach === null ? null : reach === 'REACHABLE',
    pending: r.str(t, 'system_folder', base, 'opt')?.toUpperCase() === 'PENDING',
    requestLimit: null,
    messages,
    hasOlder: r.bool(r.obj(slide, 'page_info', at, 'opt'), 'has_next_page', at + '.page_info', 'opt'),
    unread: unreadOf(r, t, base, fbidsOf(r, t, base), newestOf(t, messages ?? [])),
  });
}

/** Uma conversa da lista. Nela as mensagens só trazem o id do Messenger de quem escreveu: o das outras pessoas está em users, e, numa conversa a dois, o que sobra é a conta. */
function inboxThread(r: Reader, t: Obj, base: string): InboxThread | null {
  const id = r.id(t, 'id', base, 'req');
  if (id === null) return null;
  const viewerId = r.id(t, 'viewer_id', base, 'req');
  const isGroup = r.bool(t, 'is_group', base, 'req') !== false;
  const others = fbidsOf(r, t, base);
  const at = base + '.slide_messages';
  const messages = mapItems(r.arr(r.obj(t, 'slide_messages', base, 'req'), 'edges', at, 'req'), at + '.edges', (v, p) => {
    const n = r.obj(r.item(v, p), 'node', p, 'req');
    if (n === null) return null;
    const from = r.id(n, 'sender_fbid', p + '.node', 'opt');
    const sender = from === null || others === null ? null : others.has(from) ? others.get(from)! : isGroup || others.size !== 1 ? null : viewerId;
    return messageOf(r, n, p + '.node', null, sender);
  }).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const newest = newestOf(t, messages);
  return {
    id, viewerId, isGroup, unread: unreadOf(r, t, base, others, newest), lastAt: newest, messages,
    users: mapItems(r.arr(t, 'users', base, 'req'), base + '.users', (v, p) => {
      const u = r.item(v, p);
      return u === null ? null : { id: r.id(u, 'pk', p, 'opt') ?? r.id(u, 'id', p, 'req'), username: r.str(u, 'username', p, 'req'), fullName: r.str(u, 'full_name', p, 'opt') };
    }),
  };
}

function inboxBox(r: Reader, box: Obj | null, base: string): InboxBox | null {
  if (box === null) return null;
  const folder = r.obj(box, 'threads_by_folder', base, 'req');
  const listed = r.arr(folder, 'edges', base + '.threads_by_folder', 'req');
  // Sem a lista não é uma caixa vazia: é um formato que não se conhece.
  if (listed === null) return null;
  const page = r.obj(folder, 'page_info', base + '.threads_by_folder', 'opt');
  const found = new Map<string, InboxThread>();
  const add = (list: unknown[] | null, at: string, thread: (v: Obj) => unknown) => {
    for (const [i, v] of (list ?? []).entries()) {
      const t = isObj(v) ? thread(v) : null;
      const x = isObj(t) ? inboxThread(r, t, at + '[' + i + ']') : null;
      if (x !== null && !found.has(x.id)) found.set(x.id, x);
      else if (x === null) r.warn(at + '[' + i + ']', 'object', 'missing');
    }
  };
  const ofNode = (v: Obj) => (isObj(v['node']) ? v['node']['as_ig_direct_thread'] : null);
  add(listed, base + '.threads_by_folder.edges', ofNode);
  const system = 'threads_by_system_folder_and_ig_inbox_folder';
  add(r.arr(r.obj(box, system, base, 'opt'), 'edges', base + '.' + system, 'opt'), base + '.' + system + '.edges', ofNode);
  // As fixadas: nunca vistas com conteúdo, e podem não estar nas outras duas.
  add(r.arr(box, 'pinned_threads_v2', base, 'opt'), base + '.pinned_threads_v2', (v) => v['as_ig_direct_thread'] ?? ofNode(v));
  const older = r.obj(box, 'older_requests', base, 'opt');
  return {
    threads: [...found.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)),
    // Sem a paginação, não dá para dizer que acabou.
    hasMore: r.bool(page, 'has_next_page', base + '.threads_by_folder.page_info', 'opt') !== false,
    olderRequests: (r.arr(older, 'edges', base + '.older_requests', 'opt') ?? []).length > 0,
  };
}

/** PolarisDirectInboxQuery (o inbox) e PolarisDirectMessageRequestQuery (as solicitações, com as ocultas em spamMailbox). Vista ao vivo em 2026-12-23. */
export function parseDirectInbox(json: unknown): ParseResult<DirectInbox> {
  const r = new Reader();
  const data = r.obj(r.root(json), 'data', '', 'req');
  if (data === null) return r.result<DirectInbox>(null);
  const key = 'get_slide_mailbox_for_iris_subscription';
  const main = inboxBox(r, r.obj(data, key, 'data', 'opt'), 'data.' + key);
  const hidden = inboxBox(r, r.obj(data, 'spamMailbox', 'data', 'opt'), 'data.spamMailbox');
  if (main === null && hidden === null) {
    r.warn('data.' + key, 'object', 'missing');
    return r.result<DirectInbox>(null);
  }
  return r.result<DirectInbox>({ main, hidden });
}

/** O que o Instagram respondeu a um envio. */
export interface SendResult {
  /** true = foi (veio o id); false = ele diz que não foi. */
  ok: boolean;
  id: string | null;
  /** Epoch ms. */
  at: number | null;
}

/**
 * O id em data.<field>.<...>: veio = foi. Com errors[] e o campo inteiro null = não foi (é como o próprio Instagram decide mostrar "Mensagem
 * não enviada"). Qualquer outra forma, também um campo pela metade com erros ao lado = null: não dá para saber, e quem chama nunca trata isso
 * como "não foi".
 */
function sendResult(json: unknown, field: string, read: (r: Reader, o: Record<string, unknown>, base: string) => { id: string | null; at: number | null }): ParseResult<SendResult> {
  const r = new Reader();
  const root = r.root(json);
  const o = r.obj(r.obj(root, 'data', '', 'req'), field, 'data', 'req');
  const got = o === null ? null : read(r, o, 'data.' + field);
  if (got !== null && got.id !== null) return r.result<SendResult>({ ok: true, ...got });
  const errors = root?.['errors'];
  const data = root?.['data'];
  const nothing = data === null || (isObj(data) && data[field] === null);
  return r.result<SendResult>(nothing && Array.isArray(errors) && errors.length > 0 ? { ok: false, id: null, at: null } : null);
}

/** IGDirectTextSendMutation: a DM enviada. */
export const parseDirectSend = (json: unknown): ParseResult<SendResult> =>
  sendResult(json, 'xig_direct_text_send_with_slide_messaging_response', (r, o, base) => ({ id: r.str(o, 'message_id', base, 'req'), at: ms(r.str(o, 'timestamp_ms', base, 'opt')) }));

/** usePolarisCommentCreateMutation: o comentário publicado. Forma tirada do código do Instagram; nunca vista ao vivo. */
export const parseCommentCreate = (json: unknown): ParseResult<SendResult> =>
  sendResult(json, 'xig_comment_create', (r, o, base) => {
    const c = r.obj(o, 'comment', base, 'opt');
    const at = r.num(c, 'created_at', base + '.comment', 'opt');
    return { id: r.id(c, 'pk', base + '.comment', 'opt'), at: at === null ? null : at * 1_000 };
  });

/** Os pedidos que a página faz ao seguir, deixar de seguir, curtir e descurtir (vistos ao vivo em 2026-12-23; o de curtir, pelo de descurtir). */
const FOLLOW_REQUEST = /^usePolaris(?:Unf|F)ollowMutation$/;
const LIKE_REQUEST = /^usePolarisLikeMedia[A-Za-z]*Mutation$/;

/**
 * O Instagram aceitou o clique em seguir ou curtir? null = esta resposta não é de um, ou não diz. true: veio algum dado sem errors[]; false: só
 * errors[].
 */
export function engagementOk(entry: { friendlyName?: string | undefined; status: number; body: string }, what: 'follow' | 'like'): boolean | null {
  if (!(what === 'follow' ? FOLLOW_REQUEST : LIKE_REQUEST).test(entry.friendlyName ?? '') || entry.status !== 200) return null;
  let json: unknown;
  try {
    json = JSON.parse(entry.body);
  } catch {
    return null;
  }
  if (!isObj(json)) return null;
  const got = isObj(json['data']) && Object.values(json['data']).some((v) => v !== null);
  if (got) return true;
  return Array.isArray(json['errors']) && json['errors'].length > 0 ? false : null;
}

/** A conversa como o botão do perfil a cria ou acha: diz o que a outra consulta não diz (pending e o limite do convite). */
export function parseCreatedThread(json: unknown): ParseResult<DirectThread> {
  const r = new Reader();
  const t = r.root(json);
  if (t === null || !isObj(json)) return r.result<DirectThread>(null);
  if (t['users'] === undefined && t['thread_v2_id'] === undefined) {
    r.warn('users', 'array', 'missing');
    return r.result<DirectThread>(null);
  }
  return r.result<DirectThread>({
    id: r.id(t, 'thread_v2_id', '', 'opt'),
    viewerId: r.id(t, 'viewer_id', '', 'opt'),
    isGroup: r.bool(t, 'is_group', '', 'req') !== false,
    users: usersOf(r, r.arr(t, 'users', '', 'req'), 'users'),
    reachable: null,
    pending: r.bool(t, 'pending', '', 'opt') === true,
    requestLimit: r.bool(t, 'has_reached_message_request_limit', '', 'opt'),
    messages: null,
    hasOlder: null,
    unread: null,
  });
}

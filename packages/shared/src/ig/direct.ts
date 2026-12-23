// Conversas (sessão 6.1): a conversa que a página baixa ao abrir (IGDThreadDetailQuery em /direct/t/<id>/ e IGDChatTabRootOffMsysQuery na
// janela de conversa do perfil, com a mesma forma) e a resposta do botão "Enviar mensagem" (POST /api/v1/direct_v2/create_group_thread/).
// Formas vistas ao vivo em 2026-12-23. O texto das mensagens é de terceiros: dado não confiável.
import { mapItems, Reader, isObj } from './read';
import type { ParseResult } from './read';

export interface DirectMessage {
  id: string | null;
  /** O id do Instagram de quem escreveu; null = aviso do próprio Instagram. */
  senderId: string | null;
  text: string | null;
  /** Epoch ms. */
  at: number | null;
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
}

const ms = (s: string | null): number | null => (s !== null && /^[0-9]{1,16}$/.test(s) ? Number(s) : null);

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
  const edges = r.arr(r.obj(t, 'slide_messages', base, 'req'), 'edges', at, 'req');
  return r.result<DirectThread>({
    id: r.id(t, 'id', base, 'req'),
    viewerId: r.id(t, 'viewer_id', base, 'req'),
    isGroup: r.bool(t, 'is_group', base, 'req') !== false,
    users: usersOf(r, r.arr(t, 'users', base, 'req'), base + '.users'),
    reachable: reach === null ? null : reach === 'REACHABLE',
    pending: r.str(t, 'system_folder', base, 'opt')?.toUpperCase() === 'PENDING',
    requestLimit: null,
    messages: edges === null ? null : mapItems(edges, at + '.edges', (v, p) => {
      const e = r.item(v, p);
      const n = r.obj(e, 'node', p, 'req');
      if (n === null) return null;
      const sender = r.obj(n, 'sender', p + '.node', 'opt');
      return {
        id: r.str(n, 'message_id', p + '.node', 'opt'), senderId: r.id(sender, 'igid', p + '.node.sender', 'opt'),
        text: r.str(n, 'text_body', p + '.node', 'opt'), at: ms(r.str(n, 'timestamp_ms', p + '.node', 'opt')),
      };
    }),
  });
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
  });
}

// Aba do Instagram simulada para os jobs 'comments' e 'audience' (sessão 4.1). Posts, comentários, pessoas e textos inventados, montados
// de embedded-post.json, comments-media.json e user-timeline.json. Como visto ao vivo: carregar /p/<sc>/ do zero troca o pageId, esvazia o
// buffer (a numeração recomeça) e deixa nele a mídia e a 1ª página de comentários, embutidas; cada rolagem de post_comments traz a página
// seguinte (PolarisPostCommentsPaginationQuery); replies_open traz as respostas (PolarisPostChildCommentsQuery), uma página por clique.
import { rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { FakeExtensionError, fakeIgStatusResult, fakeTabStatus } from '../src/testing';
import { GRID_FIRST, GRID_NEXT, OWNER_HANDLE, OWNER_ID, PROFILE_Q, fixtureText, postPk, timelineBody } from './fake-ig-tab';

export { OWNER_HANDLE, OWNER_ID };
export const COMMENTS_FIRST = 'PolarisPostCommentsContainerQuery';
export const COMMENTS_NEXT = 'PolarisPostCommentsPaginationQuery';
export const REPLIES = 'PolarisPostChildCommentsQuery';
export const LIKERS_LIST = 'PolarisPostLikedByListDialogQuery';

/** Post inventado n: id, shortcode e caminho. */
export const pid = (n: number, owner = OWNER_ID): string => postPk(n) + '_' + owner;
export const code = (n: number): string => 'EXEMPLO' + String(n).padStart(2, '0');
export const pathOf = (n: number): string => '/p/' + code(n) + '/';
/** Comentário inventado n (7000000101...) e pessoa inventada n (2000000001...). */
export const cid = (n: number): string => '7' + String(n).padStart(9, '0');
export const uid = (n: number): string => '2' + String(n).padStart(9, '0');
export const handleOf = (n: number): string => 'pessoa_exemplo_' + n;
export const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);

export interface FakeComment {
  id: string;
  user: { id: string; username: string };
  text: string;
  likes: number;
  /** child_comment_count. */
  replies: number;
  at: number;
}
/** Comentário n, da pessoa n (ou by), com curtidas, respostas e texto quando pedidos. */
export function cm(n: number, over: Partial<Omit<FakeComment, 'id' | 'user'>> & { by?: number | FakeComment['user'] } = {}): FakeComment {
  const { by = n, ...rest } = over;
  const user = typeof by === 'number' ? { id: uid(by), username: handleOf(by) } : by;
  return { id: cid(n), user, text: 'Comentário inventado ' + n, likes: 0, replies: 0, at: 1_765_000_000 + n, ...rest };
}
export const cms = (a: number, b: number): FakeComment[] => range(a, b).map((n) => cm(n));
export const OWNER = { id: OWNER_ID, username: OWNER_HANDLE };

export interface FakePost {
  n: number;
  /** Páginas da lista; a 1ª vem embutida. A última diz has_next_page false (a não ser com endless). */
  pages: FakeComment[][];
  /** comment_count (padrão: comentários mais respostas). */
  shown?: number | null;
  endless?: boolean;
  disabled?: boolean;
  owner?: FakeComment['user'];
  coauthors?: FakeComment['user'][];
  /** Páginas de respostas por id de comentário. */
  replies?: Record<string, FakeComment[][]>;
  /** O post não abre: notice = "Esta página não está disponível"; silent = nada vem. */
  gone?: 'notice' | 'silent';
  /** A mídia vem, a 1ª página de comentários não. */
  noFirstPage?: boolean;
  /** As curtidas (sessão 4.2); ausente = 5 mostradas e nenhuma lista. */
  likes?: FakeLikes;
}

export interface FakeLikes {
  /** like_count; com hidden, o número de enfeite do Instagram. */
  shown: number;
  /** like_and_view_counts_disabled. */
  hidden?: boolean;
  /** Quem a lista traz (uma página só); ausente = o post não tem o controle (NO_LIKES). */
  people?: FakeComment['user'][];
  /** O clique não traz a resposta. */
  silent?: boolean;
}
/** Pessoas inventadas a..b, com o handle delas. */
export const people = (a: number, b: number): FakeComment['user'][] => range(a, b).map((n) => ({ id: uid(n), username: handleOf(n) }));

const userNode = (u: FakeComment['user']) => ({
  fbid_v2: '9' + u.id.slice(1), id: u.id, is_unpublished: false, is_verified: false, pk: u.id, profile_pic_url: 'https://cdn.example/' + u.id + '.jpg', username: u.username,
});

function commentNode(c: FakeComment, parentId: string | null): Record<string, unknown> {
  const tpl = JSON.parse(fixtureText('comments-media')).comments_media.comments_connection.edges[0].node;
  return {
    ...tpl, id: c.id, pk: c.id, text: c.text, created_at: c.at, comment_like_count: c.likes, child_comment_count: parentId === null ? c.replies : null,
    parent_comment_id: parentId, user: userNode(c.user),
  };
}

/** Uma página de comentários do post pk (embutida ou da rolagem: a mesma forma). */
export function commentsBody(pk: string, items: readonly FakeComment[], hasNext: boolean): string {
  const media = JSON.parse(fixtureText('comments-media')).comments_media;
  media.id = 'POLARIS_' + pk;
  media.comments_connection.edges = items.map((c) => ({ cursor: null, node: commentNode(c, null) }));
  media.comments_connection.page_info = { ...media.comments_connection.page_info, has_next_page: hasNext, end_cursor: hasNext ? 'cursor_inventado' : null };
  return JSON.stringify({ data: { comments_media: media } });
}

/** As respostas de um comentário. */
export function repliesBody(commentId: string, items: readonly FakeComment[], hasNext: boolean): string {
  return JSON.stringify({
    data: {
      fetch__XIGComment: {
        id: commentId,
        child_comments_connection: {
          edges: items.map((c) => ({ cursor: null, node: commentNode(c, commentId) })),
          page_info: { end_cursor: hasNext ? 'cursor_inventado' : null, has_next_page: hasNext },
        },
      },
    },
  });
}

/** A lista de quem curtiu o post pk: uma página, sem cursor. */
export function likersBody(mediaId: string, users: readonly FakeComment['user'][]): string {
  const j = JSON.parse(fixtureText('likers'));
  const media = j.data.fetch__XDTMediaDict;
  const tpl = media.likers_connection.edges[0];
  media.id = mediaId;
  media.likers_connection.edges = users.map((u) => ({ ...tpl, node: { ...tpl.node, id: u.id, pk: u.id, username: u.username, full_name: 'Pessoa Exemplo' } }));
  return JSON.stringify(j);
}

const shownOf = (p: FakePost): number | null =>
  p.shown !== undefined ? p.shown : p.pages.flat().reduce((s, c) => s + 1 + c.replies, 0);

export function postBody(p: FakePost): string {
  const data = JSON.parse(fixtureText('embedded-post'));
  const item = data.xdt_api__v1__media__shortcode__web_info.items[0];
  const owner = p.owner ?? OWNER;
  Object.assign(item, {
    id: pid(p.n, owner.id), pk: postPk(p.n), code: code(p.n), comment_count: shownOf(p), comments_disabled: p.disabled ?? null,
    like_count: p.likes?.shown ?? 5, like_and_view_counts_disabled: p.likes?.hidden ?? false,
    user: { ...item.user, id: owner.id, pk: owner.id, username: owner.username },
    coauthor_producers: (p.coauthors ?? []).map((u) => ({ ...item.user, id: u.id, pk: u.id, username: u.username })),
  });
  return JSON.stringify({ data });
}

export interface GridPost {
  n: number;
  /** comment_count na grade. */
  comments?: number;
  pinned?: boolean;
  /** like_count na grade. */
  likes?: number;
  /** like_and_view_counts_disabled. */
  hidden?: boolean;
}
/** Uma página da grade de conta_exemplo. */
export function gridBody(items: readonly GridPost[], hasNext: boolean): string {
  const j = JSON.parse(timelineBody(items.map((x) => ({ n: x.n, ...(x.pinned ? { pinned: true } : {}) })), hasNext));
  j.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges.forEach((e: any, i: number) => Object.assign(e.node, { code: code(items[i]!.n), comment_count: items[i]!.comments ?? 10, ...(items[i]!.likes !== undefined ? { like_count: items[i]!.likes } : {}), like_and_view_counts_disabled: items[i]!.hidden ?? false }));
  return JSON.stringify(j);
}

const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
type Refusal = { code: string; message: string; retryAt?: number };
type Answer = { ok: true; result: unknown } | ({ ok: false } & Refusal);
interface Entry { seq: number; kind: 'embedded' | 'xhr'; method: 'GET' | 'POST'; url: string; status: number; friendlyName: string; startedAt: number; endedAt: number; body: string }

export interface FakeCommentsTabOptions {
  posts?: FakePost[];
  /** Corpo do perfil (qualquer handle); null = a consulta não vem. */
  profile?: string | null;
  /** "Esta página não está disponível" no perfil. */
  profileNotice?: boolean;
  grid?: string[];
}

export class FakeCommentsTab {
  readonly calls: { method: string; params: any }[] = [];
  visible = true;
  /** scroll e replies_open com a aba em segundo plano: nada se move nem chega. */
  hidden = false;
  /** Recusa de um método a partir da n-ésima chamada dele (1, 2, ...). */
  readonly refuse: Record<string, (Refusal & { from: number }) | undefined> = {};
  /** Chamados antes de cada gesto, com o número dele. */
  beforeScroll: ((n: number) => void) | null = null;
  beforeReplies: ((n: number) => void) | null = null;
  beforeLikes: ((n: number) => void) | null = null;
  /** Rolagens do diálogo de curtidas até o fim dele. */
  dialogScrolls = 2;
  /** Chamado depois de cada navegação (a página já carregou). */
  afterNavigate: ((n: number) => void) | null = null;
  /** O clique nas respostas não traz a resposta. */
  silentReplies = false;
  url = 'https://www.instagram.com/';
  readonly posts = new Map<string, FakePost>();
  readonly #o: FakeCommentsTabOptions;
  readonly #count = new Map<string, number>();
  #page = 0;
  #seq = 0;
  #buffer: Entry[] = [];
  /** Respostas que só chegam no próximo net_wait. */
  #late: Entry[] = [];
  /** Páginas já baixadas neste documento, por lista. */
  #served = new Map<string, number>();

  constructor(opts: FakeCommentsTabOptions) {
    this.#o = opts;
    for (const p of opts.posts ?? []) this.posts.set(code(p.n), p);
  }

  get pageId(): string {
    return 'abcdef0123456789abcdef01234567' + this.#page.toString(16).padStart(2, '0');
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  paths(): string[] {
    return this.calls.filter((c) => c.method === 'navigate').map((c) => new URL(c.params.url).pathname);
  }

  /** Outro documento: pageId novo, buffer vazio, numeração do começo. O endereço fica. */
  reload(): void {
    this.#page++;
    this.#seq = 0;
    this.#buffer = [];
    this.#late = [];
    this.#served.clear();
    this.#load();
  }

  /** O buffer cheio empurrou para fora tudo o que tinha (a página é a mesma). */
  evict(): void {
    this.#buffer = [];
  }

  /** A pessoa vai a outra página pela SPA: o mesmo documento e buffer. */
  goTo(path: string): void {
    this.url = 'https://www.instagram.com' + path;
  }

  /** Uma resposta de rede chega agora (de qualquer post). */
  arrive(friendlyName: string, body: string): void {
    this.#push(this.#entry('xhr', friendlyName, body));
  }
  /** Uma resposta de rede que chega só na próxima espera (net_wait). */
  arriveLate(friendlyName: string, body: string): void {
    this.#late.push(this.#entry('xhr', friendlyName, body));
  }

  #entry(kind: Entry['kind'], friendlyName: string, body: string): Entry {
    const url = kind === 'embedded' ? this.url : 'https://www.instagram.com/api/graphql';
    return { seq: 0, kind, method: kind === 'embedded' ? 'GET' : 'POST', url, status: 200, friendlyName, startedAt: 1_766_000_000_000, endedAt: 1_766_000_000_300, body };
  }
  #push(e: Entry): void {
    this.#buffer.push({ ...e, seq: ++this.#seq });
  }

  #segments(): string[] {
    return new URL(this.url).pathname.split('/').filter((s) => s !== '');
  }
  #open(): FakePost | null {
    const [a, sc = ''] = this.#segments();
    return a === 'p' ? (this.posts.get(sc) ?? null) : null;
  }
  #hasNext(p: FakePost, i: number): boolean {
    return i < p.pages.length - 1 || p.endless === true;
  }

  /** O que a página baixa ao carregar. */
  #load(): void {
    const [a] = this.#segments();
    if (a === 'p') {
      const p = this.#open();
      if (p === null || p.gone !== undefined) return;
      this.#push(this.#entry('embedded', 'PolarisPostRootQuery', postBody(p)));
      if (p.noFirstPage) return;
      this.#push(this.#entry('embedded', COMMENTS_FIRST, commentsBody(postPk(p.n), p.pages[0] ?? [], this.#hasNext(p, 0))));
      this.#served.set(code(p.n), 1);
    } else if (a !== undefined) {
      if (this.#o.profile) this.#push(this.#entry('xhr', PROFILE_Q, this.#o.profile));
      if (this.#o.grid?.[0] !== undefined) {
        this.#push(this.#entry('xhr', GRID_FIRST, this.#o.grid[0]));
        this.#served.set('grid', 1);
      }
    }
  }

  #likes(params: any, n: number): Answer {
    this.beforeLikes?.(n);
    const p = this.#open();
    if (p === null || code(p.n) !== params.shortcode) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
    if (p.likes?.people === undefined) return { ok: false, code: 'NO_LIKES', message: 'sem controle' };
    const result = { pageId: this.pageId, visible: !this.hidden, ms: 5 };
    if (this.hidden || p.likes.silent) return { ok: true, result };
    this.#served.set('dialog', 0);
    this.arrive(LIKERS_LIST, likersBody(pid(p.n, (p.owner ?? OWNER).id), p.likes.people));
    return { ok: true, result };
  }

  #scroll(params: any, n: number): Answer {
    this.beforeScroll?.(n);
    const p = this.#open();
    if (params.target === 'post_likers') {
      const done = this.#served.get('dialog');
      if (p === null || done === undefined) return { ok: false, code: 'WRONG_PAGE', message: 'sem diálogo' };
      this.#served.set('dialog', done + 1);
      const atBottom = done + 1 >= this.dialogScrolls;
      return { ok: true, result: { pageId: this.pageId, moved: this.hidden ? 0 : 2_400, atBottom, visible: !this.hidden, steps: params.steps ?? 1, ms: 5 } };
    }
    const onGrid = this.#segments().length === 1;
    if (params.target === 'post_comments' ? p === null : params.target !== 'profile_grid' || !onGrid) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
    const base = { pageId: this.pageId, atBottom: false, steps: params.steps ?? 1, ms: 5 };
    if (this.hidden) return { ok: true, result: { ...base, moved: 0, visible: false } };
    const key = p !== null ? code(p.n) : 'grid';
    const i = this.#served.get(key) ?? 0;
    const pages = p !== null ? p.pages : (this.#o.grid ?? []);
    if (i > 0 && i < pages.length) {
      this.#served.set(key, i + 1);
      if (p !== null) this.arrive(COMMENTS_NEXT, commentsBody(postPk(p.n), p.pages[i]!, this.#hasNext(p, i)));
      else this.arrive(GRID_NEXT, this.#o.grid![i]!);
    }
    return { ok: true, result: { ...base, moved: 1_600, visible: true } };
  }

  #replies(params: any, n: number): Answer {
    this.beforeReplies?.(n);
    const p = this.#open();
    if (p === null || code(p.n) !== params.shortcode) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
    const onScreen = p.pages.slice(0, this.#served.get(code(p.n)) ?? 0).flat().some((c) => c.id === params.commentId);
    const pages = p.replies?.[params.commentId] ?? [];
    const key = 'r:' + params.commentId;
    const i = this.#served.get(key) ?? 0;
    // Sem o comentário na tela, sem respostas ou com todas abertas: não há botão.
    if (!onScreen || i >= pages.length) return { ok: false, code: 'NO_REPLIES', message: 'sem botão' };
    const result = { pageId: this.pageId, visible: !this.hidden, ms: 5 };
    if (this.hidden || this.silentReplies) return { ok: true, result };
    this.#served.set(key, i + 1);
    this.arrive(REPLIES, repliesBody(params.commentId, pages[i]!, i < pages.length - 1));
    return { ok: true, result };
  }

  answer(method: string, params: any): Answer {
    this.calls.push({ method, params });
    const n = (this.#count.get(method) ?? 0) + 1;
    this.#count.set(method, n);
    const no = this.refuse[method];
    if (no !== undefined && n >= no.from) {
      const { from: _from, ...err } = no;
      return { ok: false, ...err };
    }
    const from = (dflt: number) => (params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? dflt));
    if (method === 'net_responses') {
      const entries = this.#buffer.filter((e) => e.seq > from(0));
      return { ok: true, result: { pageId: this.pageId, entries, nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS } };
    }
    if (method === 'net_wait') {
      const after = from(this.#seq);
      for (const e of this.#late.splice(0)) this.#push(e);
      const name = params.filter.friendlyName as string | undefined;
      const e = this.#buffer.find((x) => x.seq > after && (name === undefined || x.friendlyName === name));
      return e ? { ok: true, result: { pageId: this.pageId, entry: e } } : { ok: false, code: 'TIMEOUT', message: 'nada novo' };
    }
    if (method === 'navigate') {
      // Sem load, a aba que já está lá não navega de novo: a mesma página e o que o buffer ainda guarda.
      if (params.load !== true && this.url === params.url) return { ok: true, result: { method: 'already', ms: 0, totalMs: 20, pageId: this.pageId } };
      this.url = params.url;
      this.reload();
      this.afterNavigate?.(n);
      return { ok: true, result: { method: 'location', ms: 300, totalMs: 900, pageId: this.pageId } };
    }
    if (method === 'scroll') return this.#scroll(params, n);
    if (method === 'replies_open') return this.#replies(params, n);
    if (method === 'likes_open') return this.#likes(params, n);
    return { ok: false, code: 'UNKNOWN_METHOD', message: 'x' };
  }

  #status() {
    const [a, sc = ''] = this.#segments();
    const missing = a === 'p' ? this.posts.get(sc) === undefined || this.posts.get(sc)!.gone === 'notice' : a !== undefined && this.#o.profileNotice === true;
    return { visible: this.visible, url: this.url, ...(missing ? { pageNotice: 'unavailable' as const } : {}) };
  }

  /** Para a fila com dispatch falso. */
  readonly dispatch = (method: string, params: any): RpcResponse => {
    if (method === 'ig_status') return rpcOk({ ...fakeIgStatusResult(), ...this.#status() });
    const a = this.answer(method, params);
    return a.ok ? rpcOk(a.result) : rpcErr(a.code, a.message, a.retryAt !== undefined ? { retryAt: a.retryAt } : {});
  };

  /** Para connectFakeExtension (daemon de teste). */
  handlers(): Record<string, (p: unknown) => unknown> {
    const h: Record<string, (p: unknown) => unknown> = { ig_status: () => ({ ...fakeTabStatus(), ...this.#status() }) };
    for (const m of ['net_responses', 'navigate', 'net_wait', 'scroll', 'replies_open', 'likes_open']) {
      h[m] = (p) => {
        const a = this.answer(m, p);
        if (!a.ok) throw new FakeExtensionError(a.code, a.message);
        return a.result;
      };
    }
    return h;
  }
}

// Aba do Instagram simulada para os jobs 'followers' e 'following' (sessão 4.3). Perfis, pessoas e ids inventados, montados de
// profile-page.json e followers.json. Carregar /<handle>/ do zero troca o pageId, esvazia o buffer, fecha o diálogo e traz a consulta do
// perfil; connections_open abre o diálogo e a página pede a 1ª página da lista (REST, sem friendly name); cada rolagem do diálogo pede a
// seguinte, com max_id = o next_max_id da anterior.
import { FakeExtensionError, fakeTabStatus } from '../src/testing';
import type { FakeHandler } from '../src/testing';
import { OWNER_HANDLE, OWNER_ID, PROFILE_Q, fixtureText } from './fake-ig-tab';

export { OWNER_HANDLE, OWNER_ID };
export const OTHER_HANDLE = 'conta_exemplo_dois';
export const OTHER_ID = '1000000002';
/** Pessoa inventada n (2000000001...). */
export const uid = (n: number): string => '2' + String(n).padStart(9, '0');
export const handleOf = (n: number): string => 'pessoa_' + n;
export const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);

export type ListName = 'followers' | 'following';
export const targetOf = (list: ListName): string => 'profile_' + list;

export interface FakeProfile {
  handle: string;
  id: string;
  /** Quem a lista traz, na ordem do Instagram. */
  followers?: number[];
  following?: number[];
  /** O total que o perfil mostra; padrão: o tamanho da lista. */
  shownFollowers?: number;
  shownFollowing?: number;
  isPrivate?: boolean;
  /** A conta ativa segue este perfil. */
  followed?: boolean;
  /** A lista acaba depois de N pessoas, com has_more false e o aviso de limite do Instagram. */
  limitAfter?: number;
  /** A lista acaba depois de N pessoas, sem aviso. */
  cutAfter?: number;
}

/** Campos da pessoa n trocados (nome longo, privado...). */
export type PersonOver = (n: number) => Record<string, unknown>;

/** O caminho e a query do pedido da lista. */
export function listUrl(userId: string, list: ListName, opts: { maxId?: string | null; query?: string } = {}): string {
  return 'https://www.instagram.com/api/v1/friendships/' + userId + '/' + list + '/?count=12' + (opts.maxId ? '&max_id=' + opts.maxId : '') +
    (opts.query !== undefined ? '&query=' + opts.query : '') + '&search_surface=follow_list_page';
}

/** Uma página da lista. next null = a última. */
export function listBody(ns: readonly number[], opts: { list?: ListName; next?: string | null; limited?: boolean; over?: PersonOver } = {}): string {
  const j = JSON.parse(fixtureText('followers'));
  const tpl = j.users[0];
  const next = opts.next ?? null;
  return JSON.stringify({
    big_list: true, page_size: 12, status: 'ok', has_more: next !== null, ...(next !== null ? { next_max_id: next } : {}),
    should_limit_list_of_followers: opts.limited === true && opts.list !== 'following',
    should_limit_list_of_followings: opts.limited === true && opts.list === 'following',
    users: ns.map((n) => ({ ...tpl, id: uid(n), pk: uid(n), pk_id: uid(n), strong_id__: uid(n), username: handleOf(n), full_name: 'Pessoa Exemplo ' + n, ...opts.over?.(n) })),
  });
}

function profileBody(p: FakeProfile): string {
  const j = JSON.parse(fixtureText('profile-page'));
  Object.assign(j.data.user, {
    username: p.handle, id: p.id, pk: p.id, is_private: p.isPrivate ?? false,
    follower_count: p.shownFollowers ?? p.followers?.length ?? 0, following_count: p.shownFollowing ?? p.following?.length ?? 0,
  });
  j.data.user.friendship_status.following = p.followed ?? false;
  return JSON.stringify(j);
}

const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
interface Entry { seq: number; kind: 'xhr'; method: 'GET' | 'POST'; url: string; status: number; friendlyName?: string; startedAt: number; endedAt: number; body: string }
export interface Dialog { handle: string; list: ListName; next: string | null; pages: number }

export class FakeConnectionsTab {
  readonly calls: { method: string; params: any }[] = [];
  readonly profiles = new Map<string, FakeProfile>();
  url = 'https://www.instagram.com/';
  /** O diálogo aberto, de qual perfil e de qual lista. */
  dialog: Dialog | null = null;
  pageSize = 12;
  /** Aba em segundo plano: o clique e a rolagem não movem nem trazem nada. */
  hidden = false;
  /** Páginas que cada abertura do diálogo traz antes de parar de carregar. */
  stallAfter = Number.POSITIVE_INFINITY;
  over: PersonOver | undefined;
  /** Recusa de um método a partir da n-ésima chamada dele. */
  readonly refuse: Record<string, { from: number; code: string } | undefined> = {};
  /** Chamados antes e depois de cada rolagem (com o número dela), e depois de cada carga. */
  beforeScroll: ((n: number) => void | Promise<void>) | null = null;
  afterScroll: ((n: number) => void | Promise<void>) | null = null;
  afterNavigate: ((n: number) => void) | null = null;
  #page = 0;
  #seq = 0;
  #buffer: Entry[] = [];

  constructor(profiles: FakeProfile[]) {
    for (const p of profiles) this.profiles.set(p.handle, p);
  }

  get pageId(): string {
    return 'abcdef0123456789abcdef0123456' + this.#page.toString(16).padStart(3, '0');
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  /** Rolagens por alvo. */
  scrolls(target: string): number {
    return this.calls.filter((c) => c.method === 'scroll' && c.params.target === target).length;
  }
  /** [navigate, connections_open, scroll]. */
  gestures(): number[] {
    return [this.count('navigate'), this.count('connections_open'), this.count('scroll')];
  }

  /** Outro documento: pageId novo, buffer vazio, diálogo fechado. O endereço fica, e a consulta do perfil volta. */
  reload(): void {
    this.#page++;
    this.#seq = 0;
    this.#buffer = [];
    this.dialog = null;
    const p = this.#profile();
    if (p !== null) this.#push('https://www.instagram.com/graphql/query', profileBody(p), PROFILE_Q);
  }

  /** A pessoa vai, pela SPA (mesmo documento e buffer), a outro perfil e abre uma lista dele. */
  showList(handle: string, list: ListName): void {
    this.url = 'https://www.instagram.com/' + handle + '/';
    this.#open(list);
  }

  /** Uma resposta de rede chega agora (de qualquer lista). */
  arrive(url: string, body: string): void {
    this.#push(url, body);
  }

  #push(url: string, body: string, friendlyName?: string): void {
    this.#buffer.push({
      seq: ++this.#seq, kind: 'xhr', method: friendlyName === undefined ? 'GET' : 'POST', url, status: 200, ...(friendlyName !== undefined ? { friendlyName } : {}),
      startedAt: 1_766_000_000_000, endedAt: 1_766_000_000_300, body,
    });
  }

  #segments(): string[] {
    return new URL(this.url).pathname.split('/').filter((s) => s !== '');
  }
  #profile(): FakeProfile | null {
    const segs = this.#segments();
    return segs.length === 1 ? (this.profiles.get(segs[0]!) ?? null) : null;
  }

  /** A página seguinte à pessoa do cursor ('c<n>'), na lista como está agora. */
  #serve(p: FakeProfile, d: Dialog, maxId: string | null): void {
    const full = p[d.list] ?? [];
    const end = Math.min(full.length, p.limitAfter ?? p.cutAfter ?? full.length);
    const from = maxId === null ? 0 : full.indexOf(Number(maxId.slice(1))) + 1;
    const ns = full.slice(from, Math.min(end, from + this.pageSize));
    const next = from + ns.length < end ? 'c' + ns[ns.length - 1] : null;
    d.next = next;
    d.pages++;
    this.#push(listUrl(p.id, d.list, { maxId }), listBody(ns, { list: d.list, next, limited: next === null && p.limitAfter !== undefined, ...(this.over ? { over: this.over } : {}) }));
  }

  #open(list: ListName): void {
    const p = this.#profile()!;
    this.dialog = { handle: p.handle, list, next: null, pages: 0 };
    this.#serve(p, this.dialog, null);
  }

  async #answer(method: string, params: any): Promise<unknown> {
    this.calls.push({ method, params });
    const n = this.count(method);
    const no = this.refuse[method];
    if (no !== undefined && n >= no.from) throw new FakeExtensionError(no.code, 'recusa inventada');
    const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : params.afterSeq;
    if (method === 'net_responses') {
      return { pageId: this.pageId, entries: this.#buffer.filter((e) => e.seq > (after ?? 0)), nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS };
    }
    if (method === 'net_wait') {
      const { friendlyName, path } = params.filter as { friendlyName?: string; path?: string };
      const e = this.#buffer.find((x) => x.seq > (after ?? this.#seq) && (friendlyName === undefined || x.friendlyName === friendlyName) &&
        (path === undefined || new URL(x.url).pathname.startsWith(path)));
      if (!e) throw new FakeExtensionError('TIMEOUT', 'nada novo');
      return { pageId: this.pageId, entry: e };
    }
    if (method === 'navigate') {
      if (params.load !== true && this.url === params.url) return { method: 'already', ms: 0, totalMs: 20, pageId: this.pageId };
      this.url = params.url;
      this.reload();
      this.afterNavigate?.(n);
      return { method: 'location', ms: 300, totalMs: 900, pageId: this.pageId };
    }
    if (method === 'connections_open') {
      const p = this.#profile();
      if (p === null || p.handle !== params.handle) throw new FakeExtensionError('WRONG_PAGE', 'página errada');
      if (!this.hidden) this.#open(params.list);
      return { pageId: this.pageId, visible: !this.hidden, ms: 5 };
    }
    if (method === 'likes_open') return { pageId: this.pageId, visible: true, ms: 5 };
    // scroll
    await this.beforeScroll?.(n);
    const p = this.#profile();
    const d = this.dialog;
    if (p === null || d === null || d.handle !== p.handle || params.target !== targetOf(d.list)) throw new FakeExtensionError('WRONG_PAGE', 'sem o diálogo');
    if (!this.hidden && d.next !== null && d.pages < this.stallAfter) this.#serve(p, d, d.next);
    await this.afterScroll?.(n);
    return { pageId: this.pageId, moved: this.hidden ? 0 : 1_200, atBottom: false, visible: !this.hidden, steps: params.steps ?? 1, ms: 5 };
  }

  /** Para connectFakeExtension (daemon de teste). */
  handlers(): Record<string, FakeHandler> {
    const h: Record<string, FakeHandler> = {
      ig_status: () => ({ ...fakeTabStatus(), url: this.url, ...(this.#segments().length === 1 && this.#profile() === null ? { pageNotice: 'unavailable' } : {}) }),
    };
    for (const m of ['net_responses', 'navigate', 'net_wait', 'scroll', 'connections_open', 'likes_open']) h[m] = (p) => this.#answer(m, p);
    return h;
  }
}

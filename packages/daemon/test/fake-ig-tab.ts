// Aba do Instagram simulada para o job 'posts' (sessão 2.2): perfil, grade e aba Reels com páginas inventadas, montadas a
// partir dos fixtures user-timeline.json e user-clips.json (a forma real, os valores inventados). Navegar abre a aba (a 1ª
// página só chega na primeira vez: depois é o cache do Relay); rolar traz a página seguinte; recarregar troca o pageId e
// esvazia o buffer. Serve à fila com dispatch falso (dispatch) e à extensão simulada do daemon de teste (handlers).
import { readFileSync } from 'node:fs';
import { rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { FakeExtensionError, fakeIgStatusResult, fakeTabStatus } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
export const fixtureText = (name: string): string => readFileSync(new URL(name + '.json', FIXTURES), 'utf8');

export const OWNER_ID = '1000000001';
export const OWNER_HANDLE = 'conta_exemplo';
export const PROFILE_Q = 'PolarisProfilePageContentQuery';
export const GRID_FIRST = 'PolarisProfilePostsQuery';
export const GRID_NEXT = 'PolarisProfilePostsTabContentQuery_connection';
export const REELS_FIRST = 'PolarisProfileReelsTabContentQuery';
export const REELS_NEXT = 'PolarisProfileReelsTabContentQuery_connection';

/** pk inventado do post n (19 dígitos) e o id da mídia ('<pk>_<dono>'). */
export const postPk = (n: number): string => '3000000000000' + String(n).padStart(6, '0');
export const postId = (n: number): string => postPk(n) + '_' + OWNER_ID;
export const shortcodeOf = (n: number): string => 'INVENTADO' + n;

export interface GridItem {
  n: number;
  type?: 'image' | 'reel' | 'carousel';
  /** taken_at (segundos); padrão 1_765_000_000 + n. */
  taken?: number;
  pinned?: boolean;
  /** combined_view_count (só reels; padrão o do fixture). */
  cvc?: number | null;
  caption?: string | null;
}
export interface ReelItem {
  n: number;
  pinned?: boolean;
  /** play_count; padrão 1000 * n. */
  play?: number;
}

/** Página da grade (PolarisProfilePostsQuery ou ..._connection). */
export function timelineBody(items: GridItem[], hasNext: boolean): string {
  const j = JSON.parse(fixtureText('user-timeline'));
  const conn = j.data.xdt_api__v1__feed__user_timeline_graphql_connection;
  const tpl: Record<string, unknown> = { image: conn.edges[0], reel: conn.edges[1], carousel: conn.edges[2] };
  conn.edges = items.map((it) => {
    const e = structuredClone(tpl[it.type ?? 'image']) as { node: Record<string, any> };
    const node = e.node;
    Object.assign(node, { id: postId(it.n), pk: postPk(it.n), code: shortcodeOf(it.n), taken_at: it.taken ?? 1_765_000_000 + it.n });
    node.timeline_pinned_user_ids = it.pinned ? [OWNER_ID] : [];
    if (it.cvc !== undefined) node.combined_view_count = it.cvc;
    if (it.caption !== undefined) node.caption = it.caption === null ? null : { ...node.caption, text: it.caption };
    return e;
  });
  conn.page_info = { ...conn.page_info, has_next_page: hasNext, end_cursor: hasNext ? 'cursor_inventado_' + items.length : null };
  return JSON.stringify(j);
}

/** Página da aba Reels (PolarisProfileReelsTabContentQuery ou ..._connection). */
export function clipsBody(items: ReelItem[], hasNext: boolean): string {
  const j = JSON.parse(fixtureText('user-clips'));
  const conn = j.data.fetch__XDTUserDict.clips_connection;
  const tpl = conn.edges[0];
  conn.edges = items.map((it) => {
    const e = structuredClone(tpl) as { node: { media: Record<string, any> } };
    Object.assign(e.node.media, { id: postId(it.n), pk: postPk(it.n), code: shortcodeOf(it.n), play_count: it.play ?? 1_000 * it.n });
    e.node.media.clips_tab_pinned_user_ids = it.pinned ? [OWNER_ID] : [];
    return e;
  });
  conn.page_info = { has_next_page: hasNext, end_cursor: hasNext ? 'cursor_inventado_reels_' + items.length : null };
  return JSON.stringify(j);
}

/** Perfil do fixture (conta_exemplo, 1000000001), com privacidade, amizade e total de reels quando pedidos. */
export function profileBody(opts: { isPrivate?: boolean; following?: boolean; clipsCount?: number } = {}): string {
  const j = JSON.parse(fixtureText('profile-page'));
  if (opts.isPrivate !== undefined) j.data.user.is_private = opts.isPrivate;
  if (opts.following !== undefined) j.data.user.friendship_status.following = opts.following;
  if (opts.clipsCount !== undefined) j.data.user.total_clips_count = opts.clipsCount;
  return JSON.stringify(j);
}

const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
type Answer = { ok: true; result: unknown } | { ok: false; code: string; message: string; retryAt?: number };
interface Entry { seq: number; kind: 'fetch'; method: 'POST'; url: string; status: number; friendlyName: string; startedAt: number; endedAt: number; body: string }

export interface FakeIgTabOptions {
  /** Corpo do perfil; null = a consulta não vem (perfil inexistente ou indisponível). */
  profile?: string | null;
  /** Aviso "Esta página não está disponível" (ig_status.pageNotice). */
  notice?: boolean;
  grid?: string[];
  reels?: string[];
}

export class FakeIgTab {
  readonly calls: { method: string; params: any }[] = [];
  /** ig_status.visible. */
  visible = true;
  /** scroll volta visible false e moved 0 (aba em segundo plano) e não traz página. */
  scrollHidden = false;
  /** scroll recusado (governador ou guarda local). */
  scrollError: { code: string; message: string; retryAt?: number } | null = null;
  /** scroll sempre recusado com WRONG_PAGE (a lista nunca está onde se espera). */
  alwaysWrongPage = false;
  /** Chamado antes de cada scroll (ex.: recarregar a aba no meio). */
  beforeScroll: ((n: number) => void) | null = null;
  #pageNo = 0;
  #seq = 0;
  #buffer: Entry[] = [];
  #tab: 'grid' | 'reels' | 'post' | null = null;
  #served = { profile: false, grid: 0, reels: 0 };
  #scrolls = 0;
  readonly #o: Required<FakeIgTabOptions>;

  constructor(opts: FakeIgTabOptions = {}) {
    this.#o = { profile: profileBody(), notice: false, grid: [], reels: [], ...opts };
  }

  get pageId(): string {
    return 'abcdef0123456789abcdef01234567' + this.#pageNo.toString(16).padStart(2, '0');
  }

  /** A aba recarregou: outra página, buffer vazio, sem cache do Relay. */
  reload(): void {
    this.#pageNo++;
    this.#buffer = [];
    this.#served = { profile: false, grid: 0, reels: 0 };
    this.#tab = null;
  }

  /** A pessoa (ou um clique) leva a aba a outra página da SPA sem recarregar: um post aberto, por exemplo. */
  goTo(tab: 'grid' | 'reels' | 'post'): void {
    this.#tab = tab;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  #push(friendlyName: string, body: string): void {
    this.#buffer.push({
      seq: ++this.#seq, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/graphql/query', status: 200, friendlyName,
      startedAt: Date.now() - 5, endedAt: Date.now(), body,
    });
  }

  #status() {
    return { visible: this.visible, ...(this.#o.notice ? { pageNotice: 'unavailable' as const } : {}) };
  }

  answer(method: string, params: any): Answer {
    this.calls.push({ method, params });
    const ok = (result: unknown): Answer => ({ ok: true, result });
    if (method === 'net_responses') {
      const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? 0);
      const entries = this.#buffer.filter((e) => e.seq > after);
      return ok({ pageId: this.pageId, entries, nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS });
    }
    if (method === 'navigate') {
      const segs = new URL(params.url).pathname.split('/').filter((s) => s !== '');
      this.#tab = segs[1] === 'reels' ? 'reels' : 'grid';
      if (!this.#served.profile) {
        if (this.#o.profile !== null) this.#push(PROFILE_Q, this.#o.profile);
        this.#served.profile = true;
      }
      const pages = this.#tab === 'grid' ? this.#o.grid : this.#o.reels;
      if (this.#served[this.#tab] === 0 && pages[0] !== undefined) {
        this.#push(this.#tab === 'grid' ? GRID_FIRST : REELS_FIRST, pages[0]);
        this.#served[this.#tab] = 1;
      }
      return ok({ method: 'click', ms: 300, totalMs: 900, pageId: this.pageId });
    }
    if (method === 'net_wait') {
      const name = params.filter.friendlyName as string;
      const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? this.#seq);
      const e = this.#buffer.find((x) => x.seq > after && x.friendlyName === name);
      return e ? ok({ pageId: this.pageId, entry: e }) : { ok: false, code: 'TIMEOUT', message: 'nada novo' };
    }
    if (method === 'scroll') {
      this.beforeScroll?.(++this.#scrolls);
      if (this.scrollError) return { ok: false, ...this.scrollError };
      // Como a extensão: a aba precisa estar na lista pedida (grade em /<handle>/, aba Reels em /<handle>/reels/).
      const want = params.target === 'profile_reels' ? 'reels' : 'grid';
      if (this.alwaysWrongPage || (this.#tab ?? 'grid') !== want) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
      if (this.scrollHidden) return ok({ pageId: this.pageId, moved: 0, atBottom: false, visible: false, steps: 1, ms: 5 });
      const tab = want;
      const pages = tab === 'grid' ? this.#o.grid : this.#o.reels;
      const i = this.#served[tab];
      if (i > 0 && i < pages.length) {
        this.#push(tab === 'grid' ? GRID_NEXT : REELS_NEXT, pages[i]!);
        this.#served[tab] = i + 1;
      }
      return ok({ pageId: this.pageId, moved: 800, atBottom: false, visible: true, steps: 1, ms: 5 });
    }
    return { ok: false, code: 'UNKNOWN_METHOD', message: 'x' };
  }

  /** Para a fila com dispatch falso: ig_status com a extensão conectada e o disjuntor fechado. */
  readonly dispatch = (method: string, params: any): RpcResponse => {
    if (method === 'ig_status') return rpcOk({ ...fakeIgStatusResult(), ...this.#status() });
    const a = this.answer(method, params);
    return a.ok ? rpcOk(a.result) : rpcErr(a.code, a.message, a.retryAt !== undefined ? { retryAt: a.retryAt } : {});
  };

  /** Para connectFakeExtension (daemon de teste): erros viram FakeExtensionError. */
  handlers(): Record<string, (p: unknown) => unknown> {
    const h: Record<string, (p: unknown) => unknown> = { ig_status: () => ({ ...fakeTabStatus(), ...this.#status() }) };
    for (const m of ['net_responses', 'navigate', 'net_wait', 'scroll']) {
      h[m] = (p) => {
        const a = this.answer(m, p);
        if (!a.ok) throw new FakeExtensionError(a.code, a.message);
        return a.result;
      };
    }
    return h;
  }
}

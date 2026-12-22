// Aba do Instagram simulada para o job 'posts' (sessão 2.2): perfil, grade e aba Reels com páginas inventadas, montadas a
// partir dos fixtures user-timeline.json e user-clips.json (a forma real, os valores inventados). Navegar abre a aba (a 1ª
// página só chega na primeira vez: depois é o cache do Relay); rolar traz a página seguinte; recarregar troca o pageId e
// esvazia o buffer. Serve à fila com dispatch falso (dispatch) e à extensão simulada do daemon de teste (handlers).
// FakeSearchTab (sessão 2.4): a caixa de busca e a página de resultados, montadas de top-search.json e keyword-search.json;
// desde a sessão 2.7 também as sugestões da caixa (search_open inspect e link).
import { readFileSync } from 'node:fs';
import { rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { parseUserTimeline } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import { FakeExtensionError, fakeIgStatusResult, fakeTabStatus } from '../src/testing';
import type { FakeCdn } from '../src/testing';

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
  /** pk explícito (padrão postPk(n)): os ids crescem com o tempo, a aba vai do mais novo ao mais velho. */
  pk?: string;
  /** Dono (padrão conta_exemplo, 1000000001). */
  owner?: { id: string; username: string };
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
    const pk = it.pk ?? postPk(it.n);
    const ownerId = it.owner?.id ?? OWNER_ID;
    Object.assign(e.node.media, { id: pk + '_' + ownerId, pk, code: shortcodeOf(it.n), play_count: it.play ?? 1_000 * it.n });
    if (it.owner) Object.assign(e.node.media.user, { id: it.owner.id, pk: it.owner.id, username: it.owner.username });
    e.node.media.clips_tab_pinned_user_ids = it.pinned ? [ownerId] : [];
    return e;
  });
  conn.page_info = { has_next_page: hasNext, end_cursor: hasNext ? 'cursor_inventado_reels_' + items.length : null };
  return JSON.stringify(j);
}

/** Perfil do fixture (conta_exemplo, 1000000001), com privacidade, amizade, total de posts e de reels quando pedidos. */
export function profileBody(opts: { isPrivate?: boolean; following?: boolean; clipsCount?: number; mediaCount?: number } = {}): string {
  const j = JSON.parse(fixtureText('profile-page'));
  if (opts.isPrivate !== undefined) j.data.user.is_private = opts.isPrivate;
  if (opts.following !== undefined) j.data.user.friendship_status.following = opts.following;
  if (opts.clipsCount !== undefined) j.data.user.total_clips_count = opts.clipsCount;
  if (opts.mediaCount !== undefined) j.data.user.media_count = opts.mediaCount;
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
  /** Páginas da aba Reels por handle (sessão 2.5: donos diferentes); handle fora daqui = reels. */
  reelsOf?: Record<string, string[]>;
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
  /**
   * Rolagens (1, 2, ...) cuja página chega atrasada (sessão 2.9): depois da espera do net_wait, a tempo do próximo
   * net_responses.
   */
  lateScrolls = new Set<number>();
  #pageNo = 0;
  #seq = 0;
  #buffer: Entry[] = [];
  #late: { friendlyName: string; body: string }[] = [];
  #tab: 'grid' | 'reels' | 'post' | null = null;
  #handle = '';
  #profileServed = false;
  /** Páginas já servidas por lista ('grid', 'reels' ou 'reels:<handle>'). */
  #served = new Map<string, number>();
  #scrolls = 0;
  readonly #o: Required<FakeIgTabOptions>;

  constructor(opts: FakeIgTabOptions = {}) {
    this.#o = { profile: profileBody(), notice: false, grid: [], reels: [], reelsOf: {}, ...opts };
  }

  get pageId(): string {
    return 'abcdef0123456789abcdef01234567' + this.#pageNo.toString(16).padStart(2, '0');
  }

  /** A aba recarregou: outra página, buffer vazio, sem cache do Relay. */
  reload(): void {
    this.#pageNo++;
    this.#buffer = [];
    this.#profileServed = false;
    this.#served = new Map();
    this.#tab = null;
  }

  /** A pessoa (ou um clique) leva a aba a outra página da SPA sem recarregar: um post aberto, por exemplo. */
  goTo(tab: 'grid' | 'reels' | 'post'): void {
    this.#tab = tab;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  #list(tab: 'grid' | 'reels'): { key: string; pages: string[] } {
    if (tab === 'grid') return { key: 'grid', pages: this.#o.grid };
    const own = this.#o.reelsOf[this.#handle];
    return own ? { key: 'reels:' + this.#handle, pages: own } : { key: 'reels', pages: this.#o.reels };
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
      for (const l of this.#late.splice(0)) this.#push(l.friendlyName, l.body);
      const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? 0);
      const entries = this.#buffer.filter((e) => e.seq > after);
      return ok({ pageId: this.pageId, entries, nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS });
    }
    if (method === 'navigate') {
      const segs = new URL(params.url).pathname.split('/').filter((s) => s !== '');
      this.#tab = segs[1] === 'reels' ? 'reels' : 'grid';
      this.#handle = segs[0] ?? '';
      if (!this.#profileServed) {
        if (this.#o.profile !== null) this.#push(PROFILE_Q, this.#o.profile);
        this.#profileServed = true;
      }
      const { key, pages } = this.#list(this.#tab);
      if ((this.#served.get(key) ?? 0) === 0 && pages[0] !== undefined) {
        this.#push(this.#tab === 'grid' ? GRID_FIRST : REELS_FIRST, pages[0]);
        this.#served.set(key, 1);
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
      const n = ++this.#scrolls;
      this.beforeScroll?.(n);
      if (this.scrollError) return { ok: false, ...this.scrollError };
      // Como a extensão: a aba precisa estar na lista pedida (grade em /<handle>/, aba Reels em /<handle>/reels/).
      const want = params.target === 'profile_reels' ? 'reels' : 'grid';
      if (this.alwaysWrongPage || (this.#tab ?? 'grid') !== want) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
      if (this.scrollHidden) return ok({ pageId: this.pageId, moved: 0, atBottom: false, visible: false, steps: 1, ms: 5 });
      const tab = want;
      const { key, pages } = this.#list(tab);
      const i = this.#served.get(key) ?? 0;
      if (i > 0 && i < pages.length) {
        const name = tab === 'grid' ? GRID_NEXT : REELS_NEXT;
        if (this.lateScrolls.has(n)) this.#late.push({ friendlyName: name, body: pages[i]! });
        else this.#push(name, pages[i]!);
        this.#served.set(key, i + 1);
      }
      return ok({ pageId: this.pageId, moved: 800, atBottom: false, visible: true, steps: params.steps ?? 1, ms: 5 });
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

// Busca (sessão 2.4) -------------------------------------------------------------------------------------------------------

export const TOP_Q = 'PolarisSearchBoxRefetchableQuery';
export const KW_FIRST = 'PolarisKeywordSearchExplorePageRelayQuery';
export const KW_NEXT = 'PolarisKeywordSearchExplorePageRelayPaginationQuery';
export const TAG_HEADER = 'PolarisHashtagHeaderActionButtonsQuery';
/** Dono inventado das mídias da página de resultados (o do fixture keyword-search). */
export const KW_OWNER_ID = '1000000005';
export const kwPostId = (n: number): string => postPk(n) + '_' + KW_OWNER_ID;

export interface KwItem {
  n: number;
  /** reel (clips), image (feed), carousel (carousel_container) ou video (vídeo que não é clips). Padrão reel. */
  type?: 'reel' | 'image' | 'carousel' | 'video';
  /** product_type null (forma sem o campo). */
  noProductType?: boolean;
}

/** Página de resultados (PolarisKeywordSearchExplorePageRelayQuery ou ...PaginationQuery): grupos de 3 mídias por edge. */
export function keywordBody(items: KwItem[], hasNext: boolean): string {
  const j = JSON.parse(fixtureText('keyword-search'));
  const conn = j.data.xdt_fbsearch__top_serp_graphql;
  const image = conn.edges[0].node.items[0];
  const reel = conn.edges[0].node.items[1];
  const edgeTpl = conn.edges[0];
  const media = items.map((it) => {
    const type = it.type ?? 'reel';
    const m = structuredClone(type === 'reel' || type === 'video' ? reel : image) as Record<string, any>;
    Object.assign(m, { id: kwPostId(it.n), pk: postPk(it.n), code: shortcodeOf(it.n), taken_at: 1_765_000_000 + it.n });
    if (type === 'video') m.product_type = 'feed';
    if (type === 'carousel') Object.assign(m, { media_type: 8, product_type: 'carousel_container', carousel_media_count: 2 });
    if (it.noProductType) delete m.product_type;
    return m;
  });
  const edges = [];
  for (let i = 0; i < media.length; i += 3) {
    const e = structuredClone(edgeTpl) as { cursor: string | null; node: { items: unknown[] } };
    e.node.items = media.slice(i, i + 3);
    e.cursor = 'cursor_inventado_' + i;
    edges.push(e);
  }
  conn.edges = edges;
  conn.page_info = { end_cursor: hasNext ? 'cursor_inventado_kw_' + items.length : null, has_next_page: hasNext };
  return JSON.stringify(j);
}

export interface TopUser {
  n: number;
  position?: number;
  /** Texto de contexto e o tipo dele (padrão: "2,6 mi seguidores", typeahead_follow_count). */
  context?: string;
  snippet?: string;
}

/** Resposta da caixa de busca: usuários conta_exemplo_<n> (id 20000000<n>) e hashtags. */
export function topSearchBody(users: TopUser[], hashtags: { name: string; mediaCount?: number; position?: number }[] = []): string {
  const j = JSON.parse(fixtureText('top-search'));
  const conn = j.data.xdt_api__v1__fbsearch__topsearch_connection;
  const tpl = conn.users[0];
  conn.users = users.map((u, i) => {
    const x = structuredClone(tpl) as { position: number; user: Record<string, unknown> };
    x.position = u.position ?? i;
    Object.assign(x.user, {
      id: topUserId(u.n), pk: topUserId(u.n), username: 'conta_exemplo_' + u.n, full_name: 'Conta Exemplo ' + u.n,
      search_social_context: u.context ?? '2,6 mi seguidores', search_social_context_snippet_type: u.snippet ?? 'typeahead_follow_count',
    });
    return x;
  });
  conn.hashtags = hashtags.map((h, i) => ({
    position: h.position ?? i, hashtag: { id: 70000000000000000 + i, media_count: h.mediaCount ?? 1_000, name: h.name, search_result_subtitle: 'posts' },
  }));
  return JSON.stringify(j);
}
export const topUserId = (n: number): string => '20000000' + String(n).padStart(2, '0');

/** Uma resposta da caixa: o corpo e quando começou em relação à última tecla (ms; negativo = antes). late = só chega na espera. */
export interface TopAnswer {
  body: string;
  startOffset: number;
  late?: boolean;
}

export interface FakeSearchTabOptions {
  /** URL da aba no começo (ig_status.url). Padrão a página inicial. */
  url?: string;
  /** Onde a caixa de busca existe: em /explore/ (padrão), em toda página, ou em nenhuma. */
  box?: 'explore' | 'always' | 'never';
  /** Respostas da caixa para cada digitação (padrão: nenhuma). */
  top?: TopAnswer[];
  /** Páginas de resultados: a 1ª chega ao abrir a página (se firstPage), as outras uma por rolagem. */
  pages?: string[];
  /** A 1ª página chega ao abrir (padrão true). */
  firstPage?: boolean;
  /** Corpo do cabeçalho da hashtag (PolarisHashtagHeaderActionButtonsQuery) ao abrir a página; null = não vem. */
  header?: string | null;
  /**
   * Sugestão-alvo da caixa (search_open, sessão 2.7) depois de digitar: exact = na 1ª contagem (o link dos resultados do texto,
   * ou o item da hashtag exata se o texto começa com '#'); late = só na 2ª contagem (a lista desenha depois); none = nunca.
   */
  suggest?: 'exact' | 'late' | 'none';
  /** search_open link responde este erro (SEARCH_NOT_OPENED, WRONG_PAGE, NO_RESULTS_LINK...) sem abrir nada; null = abre. */
  openError?: string | null;
  /** Extensão anterior à 2.7: search_open responde UNKNOWN_METHOD. */
  noOpen?: boolean;
}

/** Diagnóstico de search_open no formato (contagens inventadas), com ou sem a sugestão-alvo. */
export function fakeOpenDiag(target: 'results' | 'tag' | null): Record<string, unknown> {
  return {
    inputs: 1, visibleInputs: 1, valueMatches: true, inputFocused: true, links: 6, resultsExact: target === 'results' ? 1 : 0, resultsOther: 0,
    tagExact: target === 'tag' ? 1 : 0, tagOther: 2, profile: 2, post: 0, location: 1, other: 0, seeAll: 0, seeAllLinks: 0, seeAllLinkClass: 'none',
    target: target === null ? null : { kind: target, tag: 'a', role: 'link', containerRole: 'none', inDialog: false, nearInput: 4 },
    focusCalled: false, queryTextExact: 0, queryTextContains: 0, queryRow: null, nearClickables: 6, nearNoHref: 0,
    inputInForm: false, formHasSubmit: false, willSubmit: false,
  };
}

/**
 * Aba simulada da busca: a caixa (search_type digita e a página responde com a consulta da caixa, com startedAt em volta da
 * última tecla) e a página de resultados (navegar traz a 1ª página e o cabeçalho; rolar, a seguinte). Mesmo formato de
 * FakeIgTab (dispatch para a fila, handlers para a extensão simulada).
 */
export class FakeSearchTab {
  readonly calls: { method: string; params: any }[] = [];
  visible = true;
  scrollHidden = false;
  scrollError: { code: string; message: string; retryAt?: number } | null = null;
  alwaysWrongPage = false;
  beforeScroll: ((n: number) => void) | null = null;
  /** Rolagens (1, 2, ...) cuja página chega depois da espera do net_wait, a tempo do próximo net_responses (sessão 2.9). */
  lateScrolls = new Set<number>();
  url: string;
  #pageNo = 0;
  #seq = 0;
  #buffer: Entry[] = [];
  #late: Entry[] = [];
  #lateScroll: Entry[] = [];
  #served = 0;
  #scrolls = 0;
  /** Texto na caixa (search_type), até a página mudar; e as contagens das sugestões desde a última digitação. */
  #typed: string | null = null;
  #inspects = 0;
  readonly #o: Required<FakeSearchTabOptions>;

  constructor(opts: FakeSearchTabOptions = {}) {
    this.#o = {
      url: 'https://www.instagram.com/', box: 'explore', top: [], pages: [], firstPage: true, header: null, suggest: 'none', openError: null, noOpen: false,
      ...opts,
    };
    this.url = this.#o.url;
  }

  get pageId(): string {
    return 'abcdef0123456789abcdef01234567' + this.#pageNo.toString(16).padStart(2, '0');
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** Muda as páginas de resultados ou as respostas da caixa no meio do teste. */
  set(opts: Partial<FakeSearchTabOptions>): void {
    Object.assign(this.#o, opts);
  }

  /** A aba recarregou: outra página, buffer vazio. */
  reload(): void {
    this.#pageNo++;
    this.#buffer = [];
    this.#served = 0;
    this.#typed = null;
  }

  /** Na página de resultados: a 1ª página (se firstPage) e o cabeçalho chegam. */
  #openResults(): void {
    if (this.#o.firstPage && this.#o.pages[0] !== undefined) {
      this.#push(this.#entry(KW_FIRST, this.#o.pages[0]));
      this.#served = 1;
    }
    if (this.#o.header !== null) this.#push(this.#entry(TAG_HEADER, this.#o.header));
  }

  #entry(friendlyName: string, body: string, startedAt = Date.now() - 5): Entry {
    return { seq: 0, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/graphql/query', status: 200, friendlyName, startedAt, endedAt: Math.max(startedAt, Date.now()), body };
  }

  #push(e: Entry): void {
    this.#buffer.push({ ...e, seq: ++this.#seq });
  }

  #onResults(): boolean {
    return new URL(this.url).pathname === '/explore/search/keyword/';
  }

  answer(method: string, params: any): Answer {
    this.calls.push({ method, params });
    const ok = (result: unknown): Answer => ({ ok: true, result });
    if (method === 'net_responses') {
      for (const e of this.#lateScroll.splice(0)) this.#push(e);
      const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? 0);
      const entries = this.#buffer.filter((e) => e.seq > after);
      return ok({ pageId: this.pageId, entries, nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS });
    }
    if (method === 'navigate') {
      // Como a extensão com location: página nova (outro pageId, buffer vazio).
      this.url = params.url;
      this.reload();
      if (this.#onResults()) this.#openResults();
      return ok({ method: 'location', ms: 300, totalMs: 900, pageId: this.pageId });
    }
    if (method === 'search_type') {
      const path = new URL(this.url).pathname;
      const hasBox = this.#o.box === 'always' || (this.#o.box === 'explore' && path === '/explore/');
      if (!hasBox) return { ok: false, code: 'NO_SEARCH_BOX', message: 'sem caixa' };
      const lastKeyAt = Date.now();
      this.#typed = String(params.query);
      this.#inspects = 0;
      this.#late = [];
      for (const t of this.#o.top) {
        const e = this.#entry(TOP_Q, t.body, lastKeyAt + t.startOffset);
        if (t.late) this.#late.push(e);
        else this.#push(e);
      }
      return ok({ pageId: this.pageId, typed: String(params.query).length, lastKeyAt, focused: true, visible: this.visible, cleared: false, ms: 50 });
    }
    if (method === 'search_open') {
      if (this.#o.noOpen) return { ok: false, code: 'UNKNOWN_METHOD', message: 'Método desconhecido.' };
      const typed = this.#typed;
      const kind = typed !== null && typed.startsWith('#') ? 'tag' as const : 'results' as const;
      const suggest = this.#o.suggest;
      if (params.how === 'inspect') {
        this.#inspects++;
        const target = typed !== null && (suggest === 'exact' || (suggest === 'late' && this.#inspects >= 2)) ? kind : null;
        const at = this.#onResults() ? 'results' : new URL(this.url).pathname === '/explore/' ? 'explore' : 'other';
        return ok({ pageId: this.pageId, method: 'none', arrived: false, at, ms: 0, totalMs: 20, diag: fakeOpenDiag(target) });
      }
      if (typed === null || typed !== params.query) return { ok: false, code: 'NO_SEARCH_BOX', message: 'sem caixa com o texto' };
      if (this.#o.openError !== null) return { ok: false, code: this.#o.openError, message: 'recusa' };
      if (suggest === 'none') return { ok: false, code: 'NO_RESULTS_LINK', message: 'sem sugestão' };
      // Troca de rota da SPA: o mesmo pageId e o mesmo buffer; a 1ª página chega depois do clique.
      this.url = 'https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(typed);
      this.#typed = null;
      this.#openResults();
      return ok({ pageId: this.pageId, method: 'link', arrived: true, at: 'results', ms: 110, totalMs: 1_900, diag: fakeOpenDiag(kind) });
    }
    if (method === 'net_wait') {
      for (const e of this.#late.splice(0)) this.#push(e);
      const name = params.filter.friendlyName as string | undefined;
      const after = params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? this.#seq);
      const e = this.#buffer.find((x) => x.seq > after && (name === undefined || x.friendlyName === name));
      return e ? ok({ pageId: this.pageId, entry: e }) : { ok: false, code: 'TIMEOUT', message: 'nada novo' };
    }
    if (method === 'scroll') {
      const n = ++this.#scrolls;
      this.beforeScroll?.(n);
      if (this.scrollError) return { ok: false, ...this.scrollError };
      if (this.alwaysWrongPage || params.target !== 'search_results' || !this.#onResults()) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
      if (this.scrollHidden) return ok({ pageId: this.pageId, moved: 0, atBottom: false, visible: false, steps: params.steps ?? 1, ms: 5 });
      const pages = this.#o.pages;
      if (this.#served > 0 && this.#served < pages.length) {
        const e = this.#entry(KW_NEXT, pages[this.#served]!);
        if (this.lateScrolls.has(n)) this.#lateScroll.push(e);
        else this.#push(e);
        this.#served++;
      }
      return ok({ pageId: this.pageId, moved: 800, atBottom: false, visible: true, steps: params.steps ?? 1, ms: 5 });
    }
    return { ok: false, code: 'UNKNOWN_METHOD', message: 'x' };
  }

  #status() {
    return { visible: this.visible, url: this.url };
  }

  readonly dispatch = (method: string, params: any): RpcResponse => {
    if (method === 'ig_status') return rpcOk({ ...fakeIgStatusResult(), ...this.#status() });
    const a = this.answer(method, params);
    return a.ok ? rpcOk(a.result) : rpcErr(a.code, a.message, a.retryAt !== undefined ? { retryAt: a.retryAt } : {});
  };

  handlers(): Record<string, (p: unknown) => unknown> {
    const h: Record<string, (p: unknown) => unknown> = { ig_status: () => ({ ...fakeTabStatus(), ...this.#status() }) };
    for (const m of ['net_responses', 'navigate', 'net_wait', 'scroll', 'search_type', 'search_open']) {
      h[m] = (p) => {
        const a = this.answer(m, p);
        if (!a.ok) throw new FakeExtensionError(a.code, a.message);
        return a.result;
      };
    }
    return h;
  }
}

// Download de mídia (sessão 3.1) -----------------------------------------------------------------------------------------

/** Dono inventado sem username (o job download não consegue reler). */
export const OTHER_OWNER = '1000000077';

/** Bytes inventados (padrão conhecido) de um tamanho. */
export function fakeBytes(n: number, seed = 7): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
}

/**
 * Página da grade com as URLs da mídia apontando para o CDN falso: /<shortcode>/m.jpg e m.mp4 (a mídia do post) e c<i>.jpg e
 * c<i>.mp4 (filhos do carrossel), com o oe pedido. noHandle: os posts de n em noHandle ficam com um dono sem username.
 */
export function cdnPage(cdn: FakeCdn, items: GridItem[], oe: (n: number) => string, opts: { hasNext?: boolean; noHandle?: number[] } = {}): string {
  const j = JSON.parse(timelineBody(items, opts.hasNext ?? false));
  const edges = j.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges as { node: any }[];
  edges.forEach((e, i) => {
    const n = items[i]!.n;
    const node = e.node;
    const url = (file: string) => cdn.url('/' + node.code + '/' + file) + '?_nc_ht=x&oe=' + oe(n);
    const fix = (m: any, label: string) => {
      for (const c of m.image_versions2?.candidates ?? []) c.url = url(label + '.jpg');
      for (const v of m.video_versions ?? []) v.url = url(label + '.mp4');
    };
    fix(node, 'm');
    (node.carousel_media ?? []).forEach((c: any, k: number) => fix(c, 'c' + k));
    if (opts.noHandle?.includes(n)) {
      node.user = { ...node.user, id: OTHER_OWNER, pk: OTHER_OWNER, username: null };
      node.owner_id = OTHER_OWNER;
      node.id = node.pk + '_' + OTHER_OWNER;
    }
  });
  return JSON.stringify(j);
}

/** Os posts da página, como o parser os dá. */
export const postsOf = (body: string): Post[] => parseUserTimeline(JSON.parse(body)).value!.items;

/** Arquivos do CDN falso de um shortcode (corpos diferentes por arquivo). */
export function serve(cdn: FakeCdn, code: string, extra: { imageType?: string } = {}): void {
  const files: [string, number, string][] = [
    ['m.jpg', 300, extra.imageType ?? 'image/jpeg'], ['m.mp4', 2_000, 'video/mp4'], ['c0.jpg', 310, 'image/jpeg'], ['c1.jpg', 320, 'image/jpeg'],
    ['c1.mp4', 2_100, 'video/mp4'],
  ];
  files.forEach(([f, size, type], i) => cdn.files.set('/' + code + '/' + f, { body: fakeBytes(size, code.length * 10 + i), contentType: type }));
}


// Aba do Instagram simulada para os jobs 'similar' e 'tagged' (sessão 4.4): páginas de perfil e abas de marcados inventadas, montadas
// de profile-page.json, user-timeline.json, suggested-users.json e user-tagged.json. As respostas de
// sugeridas e de marcados não dizem de quem são: levam o targetId que a extensão copia do pedido (NET_TARGET_VARIABLES). Um perfil já visto no mesmo documento não refaz as consultas (cache do Relay).
import { rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { FakeExtensionError, fakeIgStatusResult, fakeTabStatus } from '../src/testing';
import { fixtureText, postPk } from './fake-ig-tab';

export const ROOT_ID = '1000000001';
export const ROOT_HANDLE = 'conta_exemplo';
export const SUGGESTED = 'PolarisProfileSuggestedUsersWithPreloadableQuery';
export const TAGGED_FIRST = 'PolarisProfileTaggedTabContentQuery';
export const TAGGED_NEXT = 'PolarisProfileTaggedTabContentQuery_connection';
const PROFILE_Q = 'PolarisProfilePageContentQuery';

/** Conta sugerida n: id, handle e (para n em privates) privada. */
export const suggestedId = (n: number): string => '5' + String(n).padStart(9, '0');
export const suggestedHandle = (n: number): string => 'conta_sugerida_' + n;
/** Dono (inventado) do post marcado n: três posts por dono. */
export const taggerId = (n: number): string => '6' + String(Math.ceil(n / 3)).padStart(9, '0');
export const taggedId = (n: number): string => postPk(n) + '_' + taggerId(n);
export const taggedCode = (n: number): string => 'MARCADO' + n;

export function profileOfBody(handle: string, id: string, isPrivate = false): string {
  const j = JSON.parse(fixtureText('profile-page'));
  Object.assign(j.data.user, { id, pk: id, username: handle, is_private: isPrivate });
  return JSON.stringify(j);
}

export function suggestedBody(ns: readonly number[], opts: { privates?: readonly number[]; fullName?: string } = {}): string {
  const j = JSON.parse(fixtureText('suggested-users'));
  const root = j.data.xdt_api__v1__discover__chaining;
  const tpl = root.users[0];
  root.users = ns.map((n) => ({
    ...structuredClone(tpl), id: suggestedId(n), pk: suggestedId(n), username: suggestedHandle(n), full_name: opts.fullName ?? 'Sugerida Exemplo ' + n,
    is_private: opts.privates?.includes(n) === true,
  }));
  return JSON.stringify(j);
}

/** Página da aba de marcados: imagem, reel e carrossel alternados. */
export function taggedBody(ns: readonly number[], hasNext: boolean, caption?: string): string {
  const j = JSON.parse(fixtureText('user-tagged'));
  const conn = j.data.xdt_api__v1__usertags__user_id__feed_connection;
  const tpl = conn.edges;
  conn.edges = ns.map((n) => {
    const e = structuredClone(tpl[(n - 1) % 3]);
    Object.assign(e.node, { id: taggedId(n), pk: postPk(n), code: taggedCode(n) });
    Object.assign(e.node.user, { id: taggerId(n), pk: taggerId(n), username: 'conta_marcou_' + taggerId(n).slice(-3) });
    if (caption !== undefined) e.node.caption = { pk: '1', text: caption };
    return e;
  });
  conn.page_info = { ...conn.page_info, has_next_page: hasNext, end_cursor: hasNext ? 'cursor_inventado' : null };
  return JSON.stringify(j);
}

export interface FakeProfile {
  id: string;
  isPrivate?: boolean;
  /** Corpo da lista de sugeridas; ausente = a resposta nunca chega. */
  suggested?: string;
  /** As sugeridas só chegam depois da próxima navegação (resposta atrasada). */
  suggestedLate?: boolean;
  /** Perfil do cache, mas a lista de sugeridas é pedida de novo com este corpo. */
  suggestedAgain?: string;
  /** Páginas da aba de marcados. */
  tagged?: string[];
}

const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };
type Answer = { ok: true; result: unknown } | { ok: false; code: string; message: string; retryAt?: number };
interface Entry { seq: number; kind: 'fetch'; method: 'POST'; url: string; status: number; friendlyName: string; startedAt: number; endedAt: number; body: string; targetId?: string }

export class FakeDiscoverTab {
  readonly calls: { method: string; params: any }[] = [];
  visible = true;
  scrollHidden = false;
  scrollError: { code: string; message: string; retryAt?: number } | null = null;
  /** navigate recusado a partir da n-ésima navegação (1, 2, ...). */
  navigateError: { from: number; code: string; message: string; retryAt?: number } | null = null;
  beforeScroll: ((n: number) => void) | null = null;
  /** scroll recusado com WRONG_PAGE a partir da n-ésima rolagem. */
  wrongPageFrom = Number.POSITIVE_INFINITY;
  /** Extensão anterior à sessão 4.4: nenhuma resposta leva targetId. */
  noTargetId = false;
  #t = 1_766_000_000_000;
  #page = 0;
  #seq = 0;
  #buffer: Entry[] = [];
  #late: Entry[] = [];
  #handle = '';
  #tab = '';
  #seen = new Set<string>();
  #served = new Map<string, number>();
  #navs = 0;
  #scrolls = 0;

  constructor(readonly profiles: Record<string, FakeProfile>) {}

  get pageId(): string {
    return 'abcdef0123456789abcdef01234567' + this.#page.toString(16).padStart(2, '0');
  }

  /** A aba recarregou: outro documento, buffer e cache vazios. */
  reload(): void {
    this.#page++;
    this.#buffer = [];
    this.#seen.clear();
    this.#served.clear();
    this.#handle = '';
  }

  /** A pessoa saiu da aba de marcados (um post aberto) sem recarregar. */
  leave(): void {
    this.#tab = 'post';
  }

  /** Abre uma página fora do job (o que o usuário ou outro job já viu neste documento). */
  visit(handle: string, tab = ''): void {
    this.answer('navigate', { url: 'https://www.instagram.com/' + handle + '/' + tab });
    this.calls.length = 0;
    this.#navs = 0;
  }

  paths(): string[] {
    return this.calls.filter((c) => c.method === 'navigate').map((c) => new URL(c.params.url).pathname);
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** A URL da aba (ig_status). */
  get url(): string {
    return 'https://www.instagram.com/' + (this.#handle === '' ? '' : this.#handle + '/' + (this.#tab === '' ? '' : this.#tab + '/'));
  }

  #entry(friendlyName: string, body: string, offset: number, ms: number, targetId?: string): Entry {
    const startedAt = this.#t + offset;
    return {
      seq: 0, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/api/graphql', status: 200, friendlyName, startedAt, endedAt: startedAt + ms, body,
      ...(targetId !== undefined && !this.noTargetId ? { targetId } : {}),
    };
  }

  #push(e: Entry): void {
    this.#buffer.push({ ...e, seq: ++this.#seq });
  }

  #navigate(url: string): Answer {
    const n = ++this.#navs;
    if (this.navigateError !== null && n >= this.navigateError.from) {
      const { from: _from, ...err } = this.navigateError;
      return { ok: false, ...err };
    }
    const [handle = '', tab = ''] = new URL(url).pathname.split('/').filter((s) => s !== '');
    this.#t += 3_000;
    this.#handle = handle;
    this.#tab = tab;
    const late = this.#late.splice(0);
    const p = this.profiles[handle];
    if (p !== undefined) {
      const cached = this.#seen.has(handle);
      // As sugeridas começam junto com o perfil, alguns ms antes: a ordem de início não é garantida.
      if (!cached) this.#push(this.#entry(PROFILE_Q, profileOfBody(handle, p.id, p.isPrivate), 0, 200));
      for (const e of late) this.#push(e);
      const body = cached ? p.suggestedAgain : p.suggested;
      if (body !== undefined) {
        const e = this.#entry(SUGGESTED, body, cached ? 0 : -4, 1_500, p.id);
        if (p.suggestedLate && !cached) this.#late.push(e);
        else this.#push(e);
      }
      if (!cached && tab === '') this.#push(this.#entry('PolarisProfilePostsQuery', this.#grid(handle, p.id), 3, 600));
      if (tab === 'tagged' && p.tagged?.[0] !== undefined && !this.#served.has(handle)) {
        this.#push(this.#entry(TAGGED_FIRST, p.tagged[0], 6, 700, p.id));
        this.#served.set(handle, 1);
      }
      this.#seen.add(handle);
    }
    this.#t += 2_000;
    return { ok: true, result: { method: 'click', ms: 300, totalMs: 900, pageId: this.pageId } };
  }

  #grid(handle: string, id: string): string {
    return fixtureText('user-timeline').replaceAll('1000000001', id).replaceAll('"conta_exemplo"', JSON.stringify(handle));
  }

  #scroll(params: any): Answer {
    const n = ++this.#scrolls;
    this.beforeScroll?.(n);
    if (this.scrollError) return { ok: false, ...this.scrollError };
    if (params.target !== 'profile_tagged' || this.#tab !== 'tagged' || n >= this.wrongPageFrom) return { ok: false, code: 'WRONG_PAGE', message: 'página errada' };
    const base = { pageId: this.pageId, atBottom: false, steps: params.steps ?? 1, ms: 5 };
    if (this.scrollHidden) return { ok: true, result: { ...base, moved: 0, visible: false } };
    const pages = this.profiles[this.#handle]?.tagged ?? [];
    const i = this.#served.get(this.#handle) ?? 0;
    this.#t += 1_000;
    if (i > 0 && i < pages.length) {
      this.#push(this.#entry(TAGGED_NEXT, pages[i]!, 0, 300, this.profiles[this.#handle]!.id));
      this.#served.set(this.#handle, i + 1);
    }
    return { ok: true, result: { ...base, moved: 1_600, visible: true } };
  }

  answer(method: string, params: any): Answer {
    this.calls.push({ method, params });
    const from = (dflt: number) => (params.pageId !== undefined && params.pageId !== this.pageId ? 0 : (params.afterSeq ?? dflt));
    if (method === 'net_responses') {
      const entries = this.#buffer.filter((e) => e.seq > from(0));
      return { ok: true, result: { pageId: this.pageId, entries, nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS } };
    }
    if (method === 'net_wait') {
      const name = params.filter.friendlyName as string | undefined;
      const e = this.#buffer.find((x) => x.seq > from(this.#seq) && (name === undefined || x.friendlyName === name));
      return e ? { ok: true, result: { pageId: this.pageId, entry: e } } : { ok: false, code: 'TIMEOUT', message: 'nada novo' };
    }
    if (method === 'navigate') return this.#navigate(params.url);
    if (method === 'scroll') return this.#scroll(params);
    return { ok: false, code: 'UNKNOWN_METHOD', message: 'x' };
  }

  #status() {
    return { visible: this.visible, url: this.url, ...(this.profiles[this.#handle] === undefined && this.#handle !== '' ? { pageNotice: 'unavailable' as const } : {}) };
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

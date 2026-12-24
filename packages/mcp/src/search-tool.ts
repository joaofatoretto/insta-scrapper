// Tool ig_search (sessão 2.4): a busca do Instagram por um job 'search' (a aba digita na caixa de busca ou abre e rola a página
// de resultados como pessoa; cada navegação e digitação é um page_view e cada rolagem um list_scroll, pelo governador). O
// mesmo pedido terminado há menos de 6 h, com um resultado de verdade, responde do banco (search_list e search_get); um job
// ativo igual é acompanhado; id lê uma busca gravada (só o banco). Resposta compacta (compact.ts): textos cortados, teto de
// caracteres com offset, o aviso de não confiável e o histórico das buscas iguais anteriores.
import {
  COMPACT, ErrorCode, JOB_ID_PATTERN, Method, SEARCH_ACCOUNTS_DEFAULT_LIMIT, SEARCH_CACHE_MAX_AGE_MS, SEARCH_HISTORY_MAX, SEARCH_KIND_DEFAULT, SEARCH_KINDS,
  SEARCH_LIST_MAX_LIMIT, SEARCH_MEDIA_DEFAULT_LIMIT, SEARCH_MEDIA_MAX_LIMIT, SEARCH_POST_DEFAULT_FIELDS, SEARCH_POST_FIELDS, SEARCH_TYPES,
  SEARCH_UNTRUSTED_NOTICE, SEARCH_WAIT_DEFAULT_S, searchJobParamsSchema, SEARCH_WAIT_MAX_S, jobListResultSchema, jobResultSchema, normalizeSearchQuery, searchCacheable,
  searchGetResultSchema, searchListResultSchema, searchMaxLimit,
} from '@insta/shared';
import type { JobView, ListPostsField, SearchGetResult, SearchKind, SearchType, SearchView } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { checkFields, cutText, fitList } from './compact';
import { jobHint } from './job-tools';
import { isJob, postOut, readyToRead, waitJob } from './posts-tool';
import { HINTS, breakerOpenHint } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
function failure(code: string, message: string, hint: string | undefined = HINTS[code]): CallToolResult {
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const iso = (t: number | null | undefined) => (typeof t === 'number' ? new Date(t).toISOString() : null);

export interface SearchArgs {
  type?: string | undefined;
  query?: string | undefined;
  kind?: string | undefined;
  limit?: number | undefined;
  fields?: string[] | undefined;
  offset?: number | undefined;
  refresh?: boolean | undefined;
  id?: string | undefined;
  wait_s?: number | undefined;
}

/** Os params do job (o que o daemon grava, já normalizado): a chave do reaproveitamento e do cache. */
interface JobParams {
  type: SearchType;
  query: string;
  kind?: SearchKind;
  limit: number;
}

type Checked =
  | { ok: true; mode: 'id'; id: string; fields: ListPostsField[]; offset: number }
  | { ok: true; mode: 'search'; params: JobParams; fields: ListPostsField[]; offset: number; refresh: boolean; waitMs: number }
  | { ok: false; result: CallToolResult };

function check(args: SearchArgs): Checked {
  const bad = (m: string): Checked => ({ ok: false, result: badRequest(m) });
  const fields = checkFields(args.fields, SEARCH_POST_FIELDS, SEARCH_POST_DEFAULT_FIELDS);
  if (!fields.ok) return bad(fields.message);
  const offset = args.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > SEARCH_MEDIA_MAX_LIMIT) {
    return bad('offset precisa ser um inteiro de 0 a ' + SEARCH_MEDIA_MAX_LIMIT + '.');
  }
  if (args.id !== undefined) {
    if (typeof args.id !== 'string' || !JOB_ID_PATTERN.test(args.id)) return bad('id é o id de uma busca (uuid), como search.id ou history[].id.');
    const extra = (['type', 'query', 'kind', 'limit', 'refresh', 'wait_s'] as const).filter((k) => args[k] !== undefined);
    if (extra.length > 0) return bad('com id, ig_search só lê a busca gravada: tire ' + extra.join(', ') + ' (valem só fields e offset).');
    return { ok: true, mode: 'id', id: args.id, fields: fields.value, offset };
  }
  const type = args.type;
  if (typeof type !== 'string' || !(SEARCH_TYPES as readonly string[]).includes(type)) return bad('type é ' + SEARCH_TYPES.join(', ') + ' (obrigatório sem id).');
  const t = type as SearchType;
  if (args.query === undefined) return bad('query é obrigatório sem id.');
  const query = normalizeSearchQuery(t, args.query);
  if (query === null) {
    return bad(
      t === 'hashtag'
        ? 'query de hashtag: um nome com ou sem #, só letras, dígitos e _ (sem espaço), até 60 caracteres.'
        : 'query: 1 a 60 caracteres, sem quebra de linha nem caractere de controle.',
    );
  }
  let kind: SearchKind | undefined;
  if (t === 'accounts') {
    if (args.kind !== undefined) return bad('kind vale só para hashtag e keyword (accounts busca contas).');
  } else {
    const k = args.kind ?? SEARCH_KIND_DEFAULT;
    if (!(SEARCH_KINDS as readonly string[]).includes(k)) return bad('kind é ' + SEARCH_KINDS.join(' ou ') + ' (padrão ' + SEARCH_KIND_DEFAULT + ').');
    kind = k as SearchKind;
  }
  const max = searchMaxLimit(t);
  const def = t === 'accounts' ? SEARCH_ACCOUNTS_DEFAULT_LIMIT : SEARCH_MEDIA_DEFAULT_LIMIT;
  const limit = args.limit ?? def;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > max) {
    return bad('limit em ' + t + ' precisa ser um inteiro de 1 a ' + max + ' (padrão ' + def + ').');
  }
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return bad('refresh é true ou false.');
  const w = args.wait_s ?? SEARCH_WAIT_DEFAULT_S;
  if (typeof w !== 'number' || !(w >= 0 && w <= SEARCH_WAIT_MAX_S)) return bad('wait_s vai de 0 a ' + SEARCH_WAIT_MAX_S + ' segundos.');
  const params: JobParams = { type: t, query, ...(kind !== undefined ? { kind } : {}), limit };
  return { ok: true, mode: 'search', params, fields: fields.value, offset, refresh: args.refresh === true, waitMs: Math.round(w * 1_000) };
}

/** Os mesmos params (o que o daemon gravou; nunca com maxScrolls daqui). */
function sameParams(given: unknown, want: JobParams): boolean {
  if (typeof given !== 'object' || given === null) return false;
  const g = given as Record<string, unknown>;
  return g['type'] === want.type && g['query'] === want.query && (g['kind'] ?? null) === (want.kind ?? null) && g['limit'] === want.limit &&
    g['maxScrolls'] === undefined;
}

const ACTIVE_STATUSES = ['queued', 'running', 'waiting', 'paused'] as const;

/** Job 'search' ativo com os mesmos params (um não pausado tem preferência), ou null. */
async function activeJob(client: DaemonClient, want: JobParams): Promise<{ job: JobView | null } | { error: CallToolResult }> {
  const r = await client.rpc(Method.job_list, { status: [...ACTIVE_STATUSES], fields: ['status', 'progress', 'params'], limit: COMPACT.maxLimit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = jobListResultSchema.safeParse(r.result);
  if (!parsed.success) return { error: invalid() };
  const same = parsed.data.jobs.filter((j) => j.type === 'search' && sameParams(j.params, want));
  return { job: same.find((j) => j.status !== 'paused') ?? same[0] ?? null };
}

/** Buscas gravadas com o mesmo tipo, texto e kind (mais novas primeiro). */
async function sameSearches(client: DaemonClient, p: JobParams, limit: number): Promise<{ list: SearchView[] } | { error: CallToolResult }> {
  const r = await client.rpc(Method.search_list, { type: p.type, query: p.query, ...(p.kind !== undefined ? { kind: p.kind } : {}), limit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = searchListResultSchema.safeParse(r.result);
  return parsed.success ? { list: parsed.data.searches } : { error: invalid() };
}

/** A busca terminada vale como cache: mesmo limit, terminada há menos de 6 h (relógio do daemon) e com um resultado de verdade. */
export function cacheableSearch(s: SearchView, limit: number): boolean {
  return s.limit === limit && s.finishedAt !== null && s.ageMs !== null && s.ageMs <= SEARCH_CACHE_MAX_AGE_MS && searchCacheable(s);
}

async function searchGet(client: DaemonClient, id: string, offset: number): Promise<{ ok: true; got: SearchGetResult } | { ok: false; result: CallToolResult }> {
  const r = await client.rpc(Method.search_get, { id, offset, limit: COMPACT.maxLimit });
  if (!r.ok) return { ok: false, result: failure(r.error.code, r.error.message, r.error.code === ErrorCode.NOT_FOUND ? 'Confira o id (search.id ou history[].id de uma resposta de ig_search).' : HINTS[r.error.code]) };
  const parsed = searchGetResultSchema.safeParse(r.result);
  return parsed.success ? { ok: true, got: parsed.data } : { ok: false, result: invalid() };
}

const num = (s: Record<string, unknown> | null | undefined, k: string): number | undefined => (typeof s?.[k] === 'number' ? (s[k] as number) : undefined);
const COUNT_KEYS = ['results', 'seen', 'reels', 'carousels', 'images', 'users', 'hashtags'] as const;

interface Ctx {
  source: 'read' | 'cache' | 'partial' | 'stored';
  job: JobView | null;
  reused: boolean;
  fields: readonly ListPostsField[];
  offset: number;
  history: SearchView[];
  /** Os params pedidos (para a busca que o job ainda não gravou). */
  params: JobParams | null;
}

/** Dicas pelo resumo e pela linha da busca (só números e códigos) e pelo estado do job. */
function hintsOf(view: { type: SearchType; kind: SearchKind | null; limit: number; code: string | null; stop: string | null; seen: number; results: number },
  summary: Record<string, unknown> | null, c: Ctx, viewsMissing: boolean): string[] {
  const h: string[] = [];
  const job = c.job;
  if (c.reused) h.push('Já havia um job fazendo esta busca com os mesmos parâmetros: ig_search acompanhou esse job em vez de começar outro.');
  if (c.source === 'partial' && job) {
    const jh = jobHint(job);
    if (jh) h.push(jh);
    if (job.status === 'paused') h.push('Para começar outra busca com os mesmos parâmetros em vez de retomar, cancele este job com cancel_job (o que ele já gravou fica).');
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      h.push(
        'A busca continua no job ' + job.id + ' (vêm os resultados já coletados): chame ig_search de novo com os mesmos parâmetros (acompanha o ' +
          'mesmo job, sem nova visita) ou acompanhe com get_job.',
      );
    }
  }
  const media = view.type !== 'accounts';
  if (view.code === ErrorCode.EMPTY) {
    if (!media) h.push('EMPTY: a caixa de busca não sugeriu nenhuma conta para este texto. ' + HINTS[ErrorCode.EMPTY]);
    else if (view.seen > 0) {
      h.push(
        'EMPTY: a página mostrou ' + view.seen + ' mídias e nenhuma é do kind ' + view.kind + '.' +
          (view.kind === 'posts' ? ' Resultados de busca são quase só reels: tente kind reels.' : ' Tente kind posts.'),
      );
    } else h.push('EMPTY: a página de resultados veio vazia. ' + HINTS[ErrorCode.EMPTY]);
  }
  if (view.code === ErrorCode.HASHTAG_UNAVAILABLE) h.push('HASHTAG_UNAVAILABLE: ' + HINTS[ErrorCode.HASHTAG_UNAVAILABLE]);
  if (view.code === ErrorCode.SEARCH_UNAVAILABLE) h.push('SEARCH_UNAVAILABLE: ' + HINTS[ErrorCode.SEARCH_UNAVAILABLE]);
  if (view.stop === 'budget') {
    const code = view.code;
    h.push(
      (code
        ? 'O orçamento de rolagens acabou (' + code + (code === ErrorCode.LOCAL_CAP ? ', o teto da própria extensão' : ', o teto do dia do governador') + ')'
        : 'O teto de rolagens deste job (maxScrolls) acabou') +
        (typeof summary?.['retryAt'] === 'number' ? ' e volta em ' + iso(summary['retryAt'] as number) : '') +
        ': vêm os resultados já coletados (veja ig_limits). Para mais, peça de novo depois; um limit menor cabe em menos rolagens.',
    );
  }
  if (view.stop === 'stalled' && view.code !== ErrorCode.SEARCH_UNAVAILABLE) {
    h.push('A lista parou de carregar com a aba visível: confira a aba do Instagram (aviso, tela diferente) e chame de novo com refresh: true.');
  }
  if (view.stop === 'end' && view.results > 0 && view.results < view.limit && (c.source !== 'partial')) {
    h.push(
      media
        ? 'A página mostrou só ' + view.results + ' resultados do kind ' + view.kind + ' (a lista acabou, ' + view.seen + ' mídias vistas): não há mais para esta busca.'
        : 'A caixa de busca mostrou só ' + view.results + ' resultados (ela sugere poucos por texto): um texto mais específico traz outras contas.',
    );
  }
  if (media && view.type === 'keyword' && view.kind === 'posts' && view.code !== ErrorCode.EMPTY) {
    h.push('kind posts numa busca por palavra costuma trazer poucos: os resultados por palavra são quase só reels.');
  }
  if (viewsMissing) {
    h.push('views vêm null na busca (a página de resultados não traz a contagem): para as views, use list_posts (kind reels) do dono, ou get_post com views: true.');
  }
  return h;
}

/** Monta a resposta a partir de search_get. */
function answer(got: SearchGetResult, c: Ctx): CallToolResult {
  const job = c.job ?? got.job;
  const summary = (got.job?.summary ?? job?.summary ?? null) as Record<string, unknown> | null;
  const s = got.search;
  const p = c.params;
  const type = (s?.type ?? p?.type)!;
  const kind = s ? s.kind : (p?.kind ?? null);
  const limit = s?.limit ?? p?.limit ?? 0;
  const code = s?.code ?? (typeof summary?.['code'] === 'string' ? (summary['code'] as string) : null);
  const stop = s?.stop ?? (typeof summary?.['stop'] === 'string' ? (summary['stop'] as string) : null);
  const counts: Record<string, number> = {};
  for (const k of COUNT_KEYS) {
    const v = num(summary, k);
    if (v !== undefined) counts[k] = v;
  }
  counts.results ??= got.total;
  if (s) counts.seen ??= s.seen;
  const searchO: Record<string, unknown> = {
    id: s?.id ?? job?.id ?? null, type, query: s?.query ?? p?.query ?? null, kind, at: iso(s ? (s.finishedAt ?? s.startedAt) : null), source: c.source,
    code, stop, ...(type === 'hashtag' && s ? { tagFound: s.tagFound } : {}), counts,
  };
  let jobO: Record<string, unknown> | null = null;
  if (job && (c.source === 'partial' || c.reused)) {
    jobO = { id: job.id, status: job.status };
    if (c.reused) jobO.reused = true;
    if (job.pauseReason) jobO.pauseReason = job.pauseReason;
    if (job.errorCode) jobO.errorCode = job.errorCode;
    if (job.retryAt !== undefined && job.retryAt !== null) jobO.retryAt = iso(job.retryAt);
    if (job.progress) jobO.progress = job.progress;
  }
  type Item = { kind: 'account' | 'hashtag' | 'post'; o: Record<string, unknown>; cut: number };
  let viewsMissing = false;
  const items: Item[] = got.results.map((x): Item => {
    if (x.itemType === 'user') {
      let cut = 0;
      const t = (v: string | null) => {
        if (v === null) return null;
        const r = cutText(v);
        if (r.cut) cut++;
        return r.text;
      };
      const u = x.user;
      const o: Record<string, unknown> = { username: t(u.username), fullName: t(u.fullName), isVerified: u.isVerified };
      if (u.followers !== null) o.followers = u.followers;
      else o.followersApprox = u.followersApprox;
      return { kind: 'account', o, cut };
    }
    if (x.itemType === 'hashtag') {
      const r = cutText(x.hashtag.name, 64);
      return { kind: 'hashtag', o: { name: r.text, mediaCount: x.hashtag.mediaCount }, cut: r.cut ? 1 : 0 };
    }
    const po = postOut(x.post, c.fields);
    if (c.fields.includes('views') && x.post.views === null) viewsMissing = true;
    const { shortcode, type: pt, ...rest } = po.o;
    return { kind: 'post', o: { shortcode, type: pt, url: x.post.shortcode === null ? null : 'https://www.instagram.com/p/' + x.post.shortcode + '/', ...rest }, cut: po.cut };
  });
  const view = { type, kind, limit, code, stop, seen: s?.seen ?? num(summary, 'seen') ?? 0, results: counts.results ?? got.total };
  const hints = hintsOf(view, summary, { ...c, job }, viewsMissing);
  const history = c.history.slice(0, SEARCH_HISTORY_MAX).map((hh) => ({ id: hh.id, at: iso(hh.finishedAt ?? hh.startedAt), results: hh.resultCount }));
  const total = got.total;
  const build = (n: number) => {
    const shown = items.slice(0, n);
    const body: Record<string, unknown> = { search: searchO };
    if (jobO) body.job = jobO;
    if (type === 'accounts') {
      body.accounts = shown.filter((i) => i.kind === 'account').map((i) => i.o);
      const tags = shown.filter((i) => i.kind === 'hashtag');
      if (tags.length > 0 || (typeof searchO.query === 'string' && searchO.query.startsWith('#'))) body.hashtags = tags.map((i) => i.o);
    } else body.posts = shown.map((i) => i.o);
    if (history.length > 0) body.history = history;
    const truncated: Record<string, unknown> = {};
    const texts = shown.reduce((acc, i) => acc + i.cut, 0);
    if (texts > 0) truncated.texts = texts;
    if (c.offset > 0 || c.offset + n < total) truncated.results = { shown: n, of: total, ...(c.offset + n < total ? { nextOffset: c.offset + n } : {}) };
    if (Object.keys(truncated).length > 0) body.truncated = truncated;
    if (n > 0) body.untrusted = SEARCH_UNTRUSTED_NOTICE;
    if (hints.length > 0) body.hints = hints;
    return body;
  };
  return out(fitList(items.length, build).text);
}

/** Params de um job 'search' (já normalizados pelo daemon), ou null se fora do formato. */
function jobParamsOf(job: JobView | null | undefined): JobParams | null {
  const p = searchJobParamsSchema.safeParse(job?.params);
  if (!p.success) return null;
  return { type: p.data.type, query: p.data.query, ...(p.data.kind !== undefined ? { kind: p.data.kind } : {}), limit: p.data.limit };
}

/** ig_search: busca de contas (caixa), de hashtag ou por palavra, por um job 'search' (acompanhado, do cache de 6 h, ou novo). */
export async function searchHandler(client: DaemonClient, args: SearchArgs): Promise<CallToolResult> {
  try {
    const c = check(args);
    if (!c.ok) return c.result;
    if (c.mode === 'id') {
      const got = await searchGet(client, c.id, c.offset);
      if (!got.ok) return got.result;
      const s = got.got.search;
      let history: SearchView[] = [];
      if (s) {
        const same = await sameSearches(client, { type: s.type, query: s.query, ...(s.kind !== null ? { kind: s.kind } : {}), limit: s.limit }, SEARCH_HISTORY_MAX + 1);
        if ('error' in same) return same.error;
        history = same.list.filter((x) => x.id !== s.id && x.startedAt <= s.startedAt);
      }
      const done = got.got.job?.status === 'done' || (s !== null && s.finishedAt !== null);
      return answer(got.got, {
        // Job que ainda não gravou a busca (search null): tipo, texto, kind e limit vêm dos params do job.
        source: done ? 'stored' : 'partial', job: got.got.job, reused: false, fields: c.fields, offset: c.offset, history,
        params: s ? null : jobParamsOf(got.got.job),
      });
    }
    const p = c.params;
    const found = await activeJob(client, p);
    if ('error' in found) return found.error;
    const same = await sameSearches(client, p, SEARCH_LIST_MAX_LIMIT);
    if ('error' in same) return same.error;
    let job: JobView;
    let reused = false;
    if (found.job) {
      // O mesmo pedido enquanto o job anda (mesmo com refresh: ele está buscando agora): acompanha, sem começar outro.
      job = found.job;
      reused = true;
    } else {
      const cached = c.refresh ? undefined : same.list.find((x) => cacheableSearch(x, p.limit));
      if (cached) {
        // Terminada há menos de 6 h com um resultado de verdade: responde do banco, sem tocar no Instagram.
        const got = await searchGet(client, cached.id, c.offset);
        if (!got.ok) return got.result;
        return answer(got.got, {
          source: 'cache', job: got.got.job, reused: false, fields: c.fields, offset: c.offset, history: same.list.filter((x) => x.id !== cached.id), params: p,
        });
      }
      const notReady = await readyToRead(client);
      if (notReady) return notReady;
      const started = await client.rpc(Method.job_start, { type: 'search', params: p });
      if (!started.ok) {
        const e = started.error;
        if (e.code === ErrorCode.BLOCKED) return failure(e.code, e.message, breakerOpenHint(e.retryAt !== undefined ? { closesAt: e.retryAt } : {}));
        return failure(e.code, e.message);
      }
      const parsed = jobResultSchema.safeParse(started.result);
      if (!parsed.success) return invalid();
      job = parsed.data.job;
    }
    const waited = await waitJob(client, job, c.waitMs);
    if (!isJob(waited)) return waited;
    job = waited;
    const got = await searchGet(client, job.id, c.offset);
    if (!got.ok) return got.result;
    const latest = got.got.job ? { ...job, ...got.got.job } : job;
    const source = latest.status === 'done' ? 'read' : 'partial';
    return answer(got.got, { source, job: latest, reused, fields: c.fields, offset: c.offset, history: same.list.filter((x) => x.id !== job.id), params: p });
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

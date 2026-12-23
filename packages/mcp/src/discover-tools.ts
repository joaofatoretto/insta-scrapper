// Tools similar_accounts e get_tagged (sessão 4.4): as contas que o Instagram sugere a partir de um perfil (job 'similar') e os
// posts em que uma conta foi marcada (job 'tagged'), para achar mais criadores do nicho. As duas seguem o fluxo de list_posts:
// um pedido igual em andamento é acompanhado, um terminado há pouco com um resultado de verdade responde do banco, e o resto começa
// um job e espera até wait_s. Resposta compacta (compact.ts): textos cortados, teto de caracteres com offset e o aviso de não
// confiável.
import {
  COMPACT, DISCOVER_WAIT_DEFAULT_S, DISCOVER_WAIT_MAX_S, ErrorCode, JOB_ID_PATTERN, Method, POSTS_LIST_MAX_LIMIT, POSTS_UNTRUSTED_NOTICE, SIMILAR_CACHE_MAX_AGE_MS,
  SIMILAR_DEFAULT_LIMIT, SIMILAR_DEFAULT_PROFILES, SIMILAR_DEPTHS, SIMILAR_MAX_ACCOUNTS, SIMILAR_MAX_PROFILES, SIMILAR_UNTRUSTED_NOTICE,
  TAGGED_CACHE_MAX_AGE_MS, TAGGED_DEFAULT_FIELDS, TAGGED_DEFAULT_LIMIT, TAGGED_FIELDS, TAGGED_MAX_LIMIT, jobListResultSchema, jobResultSchema,
  postsListResultSchema, profileHandleFromInput, similarListResultSchema,
} from '@insta/shared';
import type { JobView, Liker, PostsListResult, RpcResponse, SimilarAccount, SimilarDepth, SimilarListResult } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { checkFields, cutText, fitList } from './compact';
import { jobHint } from './job-tools';
import { isJob, postOut, readyToRead, waitJob } from './posts-tool';
import { HINTS, breakerOpenHint } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
export function failure(code: string, message: string, hint: string | undefined = HINTS[code]): CallToolResult {
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
export const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
export const iso = (t: number | null | undefined) => (typeof t === 'number' ? new Date(t).toISOString() : null);

export async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

// O job das duas tools --------------------------------------------------------------------------------------------------

const ACTIVE_STATUSES = ['queued', 'running', 'waiting', 'paused'] as const;
/** Paradas e códigos que não são um resultado (o orçamento acabou, a lista não carregou, o perfil não abriu): nunca valem como cache. */
const TRANSIENT_STOPS: readonly unknown[] = ['budget', 'stalled'];
const TRANSIENT_CODES: readonly unknown[] = [ErrorCode.PROFILE_UNAVAILABLE, ErrorCode.POST_UNAVAILABLE, ErrorCode.SUGGESTIONS_UNAVAILABLE];

/** failed (job audience): posts que não abriram ou pararam de carregar, e likesFailed: listas de curtidas que não chegaram: outra leitura pode trazê-los. */
export function cacheableDiscovery(summary: Record<string, unknown> | null | undefined): boolean {
  return summary !== null && summary !== undefined && !((num(summary, 'failed') ?? 0) > 0) && !((num(summary, 'likesFailed') ?? 0) > 0) && !TRANSIENT_STOPS.includes(summary['stop']) && !TRANSIENT_CODES.includes(summary['code']);
}

/** Os mesmos params, chave por chave (o que o daemon gravou; um a mais, como maxScrolls pelo /rpc, é outro pedido). */
function sameParams(given: unknown, want: Record<string, unknown>): boolean {
  if (typeof given !== 'object' || given === null) return false;
  const g = given as Record<string, unknown>;
  return Object.keys(g).length === Object.keys(want).length && Object.keys(want).every((k) => g[k] === want[k]);
}

export interface Listed {
  job: JobView;
  ageMs: number | null;
}
interface Plan<L extends Listed> {
  type: 'similar' | 'tagged' | 'comments' | 'audience' | 'likers' | 'followers' | 'following';
  params: Record<string, unknown>;
  refresh: boolean;
  offset: number;
  /** A resposta de um job certo (a próxima página de uma lista): só o banco, sem começar nada. */
  jobId: string | null;
  waitMs: number;
  cacheMs: number;
  /** A leitura rola uma lista: precisa da aba visível. */
  visible: boolean;
  list(jobId: string): Promise<RpcResponse>;
  parse(result: unknown): L | null;
}
export interface Ran<L> {
  list: L;
  job: JobView;
  source: 'read' | 'cache' | 'partial';
  reused: boolean;
}

export async function run<L extends Listed>(client: DaemonClient, p: Plan<L>): Promise<Ran<L> | { error: CallToolResult }> {
  const listed = async (id: string): Promise<{ list: L } | { error: CallToolResult }> => {
    const r = await p.list(id);
    if (!r.ok) return { error: failure(r.error.code, r.error.message) };
    const list = p.parse(r.result);
    return list === null ? { error: invalid() } : { list };
  };
  if (p.jobId !== null) {
    const got = await listed(p.jobId);
    if ('error' in got) return got;
    if (got.list.job.type !== p.type || !sameParams(got.list.job.params, p.params)) return { error: badRequest('job_id é de outro pedido: repita os parâmetros da resposta que o trouxe.') };
    return { list: got.list, job: got.list.job, source: got.list.job.status === 'done' ? 'cache' : 'partial', reused: false };
  }
  const r = await client.rpc(Method.job_list, { status: [...ACTIVE_STATUSES, 'done'], fields: ['status', 'progress', 'params', 'summary'], limit: COMPACT.maxLimit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const jobs = jobListResultSchema.safeParse(r.result);
  if (!jobs.success) return { error: invalid() };
  const same = jobs.data.jobs.filter((j) => j.type === p.type && sameParams(j.params, p.params));
  const active = same.filter((j) => j.status !== 'done');
  let job = active.find((j) => j.status !== 'paused') ?? active[0] ?? null;
  const reused = job !== null;
  if (job === null) {
    // Sem job_id, a próxima página é a do mesmo job que responderia a primeira; senão a de um que parou antes (budget) e chega até ela.
    const cached = p.refresh ? undefined
      : same.find((j) => cacheableDiscovery(j.summary)) ?? (p.offset > 0 ? same.find((j) => (num(j.summary, 'collected') ?? 0) + (num(j.summary, 'likesCollected') ?? 0) > p.offset) : undefined);
    if (cached) {
      const got = await listed(cached.id);
      if ('error' in got) return got;
      if (got.list.ageMs !== null && got.list.ageMs <= p.cacheMs) return { list: got.list, job: { ...cached, ...got.list.job }, source: 'cache', reused: false };
    }
    const notReady = await readyToRead(client, { visible: p.visible });
    if (notReady) return { error: notReady };
    const started = await client.rpc(Method.job_start, { type: p.type, params: p.params });
    if (!started.ok) {
      const e = started.error;
      return { error: failure(e.code, e.message, e.code === ErrorCode.BLOCKED ? breakerOpenHint(e.retryAt !== undefined ? { closesAt: e.retryAt } : {}) : HINTS[e.code]) };
    }
    const parsed = jobResultSchema.safeParse(started.result);
    if (!parsed.success) return { error: invalid() };
    job = parsed.data.job;
  }
  const waited = await waitJob(client, job, p.waitMs);
  if (!isJob(waited)) return { error: waited };
  const got = await listed(waited.id);
  if ('error' in got) return got;
  return { list: got.list, job: { ...waited, ...got.list.job }, source: got.list.job.status === 'done' ? 'read' : 'partial', reused };
}

function jobOut(r: Ran<Listed>): Record<string, unknown> {
  const { job, source, reused } = r;
  const summary = job.summary ?? null;
  const o: Record<string, unknown> = { id: job.id, status: job.status };
  if (reused) o.reused = true;
  for (const k of ['stop', 'code'] as const) if (typeof summary?.[k] === 'string') o[k] = summary[k];
  if (source === 'partial') {
    if (job.pauseReason) o.pauseReason = job.pauseReason;
    if (job.errorCode) o.errorCode = job.errorCode;
    if (job.retryAt !== undefined && job.retryAt !== null) o.retryAt = iso(job.retryAt);
    if (job.progress) o.progress = job.progress;
  }
  return o;
}

/** Dicas comuns: o job em andamento, o perfil (ou post) que não abriu e o orçamento. */
export function commonHints(r: Ran<Listed>, tool: string, page: 'perfil' | 'post' = 'perfil'): string[] {
  const h: string[] = [];
  const { job } = r;
  const summary = job.summary ?? null;
  if (r.reused) h.push('Já havia um job com os mesmos parâmetros: ' + tool + ' acompanhou esse job em vez de começar outro.');
  if (r.source === 'partial') {
    const jh = jobHint(job);
    if (jh) h.push(jh);
    if (job.status === 'paused') h.push('Para começar outra leitura com os mesmos parâmetros em vez de retomar, cancele este job com cancel_job (o que ele já gravou fica).');
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      h.push(
        'A leitura continua no job ' + job.id + ' (vem o que já foi coletado): chame ' + tool + ' de novo com os mesmos parâmetros (acompanha o ' +
          'mesmo job, sem nova visita) ou acompanhe com get_job.',
      );
    }
  }
  const stop = summary?.['stop'];
  const code = typeof summary?.['code'] === 'string' ? (summary['code'] as string) : null;
  if (stop === 'not_found') {
    h.push('NOT_FOUND: o Instagram mostrou "Esta página não está disponível" (' + (page === 'post' ? 'o post não existe ou foi apagado' : 'o perfil não existe, ou o handle mudou') + ').');
  }
  const unavailable = page === 'post' ? ErrorCode.POST_UNAVAILABLE : ErrorCode.PROFILE_UNAVAILABLE;
  if (stop === 'unavailable') h.push(unavailable + ': ' + (HINTS[unavailable] ?? 'chame de novo daqui a pouco.'));
  if (stop === 'budget') {
    const retryAt = typeof summary?.['retryAt'] === 'number' ? ' e volta em ' + iso(summary['retryAt'] as number) : '';
    h.push(
      (code !== null ? 'O orçamento acabou (' + code + ')' + retryAt : 'O teto de rolagens deste job (maxScrolls) acabou') +
        ': vem o que já foi coletado (veja ig_limits).',
    );
  }
  return h;
}

/** Uma pessoa de uma lista (quem curtiu, seguidores, seguindo), com os textos cortados; o que o banco não sabe não sai. */
export function personOut(p: Omit<Liker, 'id'>): { o: Record<string, unknown>; cut: number } {
  let cut = 0;
  const text = (s: string | null) => {
    if (s === null) return null;
    const c = cutText(s);
    if (c.cut) cut++;
    return c.text;
  };
  const o: Record<string, unknown> = { username: text(p.username), fullName: text(p.fullName) };
  if (p.isVerified === true) o.isVerified = true;
  if (p.isPrivate !== null) o.isPrivate = p.isPrivate;
  if (p.followers !== null) o.followers = p.followers;
  return { o, cut };
}

/** provisional: a ordem da lista ainda muda (ranking de um job em andamento): sem nextOffset. O corpo comum: a lista cabe no teto de caracteres, com truncated (textos cortados e a próxima página) e as dicas. */
export function answer(
  r: Ran<Listed & { total: number }>, head: Record<string, unknown>, key: 'accounts' | 'posts' | 'comments' | 'commenters' | 'people' | 'likers', items: { o: Record<string, unknown>; cut: number }[],
  offset: number, notice: string, hints: string[], opts: { provisional?: boolean } = {},
): CallToolResult {
  const { total } = r.list;
  const build = (n: number) => {
    const shown = items.slice(0, n);
    const body: Record<string, unknown> = { ...head, source: r.source, job: jobOut(r), [key]: shown.map((x) => x.o) };
    const truncated: Record<string, unknown> = {};
    const texts = shown.reduce((s, x) => s + x.cut, 0);
    if (texts > 0) truncated.texts = texts;
    if (offset > 0 || offset + n < total) truncated[key] = { shown: n, of: total, ...(offset + n < total && opts.provisional !== true ? { nextOffset: offset + n } : {}) };
    if (Object.keys(truncated).length > 0) body.truncated = truncated;
    if (n > 0) body.untrusted = notice;
    if (hints.length > 0) body.hints = hints;
    return body;
  };
  return out(fitList(items.length, build).text);
}

export const num = (s: Record<string, unknown> | null | undefined, k: string): number | undefined => (typeof s?.[k] === 'number' ? (s[k] as number) : undefined);
function countsOf(summary: Record<string, unknown> | null | undefined, keys: readonly string[], collected: number): Record<string, number> {
  const counts: Record<string, number> = { collected };
  for (const k of keys) {
    const v = num(summary, k);
    if (v !== undefined) counts[k] = v;
  }
  return counts;
}

// Entradas comuns -------------------------------------------------------------------------------------------------------

export interface CommonArgs {
  handle: string;
  job_id?: string | undefined;
  offset?: number | undefined;
  refresh?: boolean | undefined;
  wait_s?: number | undefined;
}
interface Common {
  handle: string;
  jobId: string | null;
  offset: number;
  refresh: boolean;
  waitMs: number;
}
export const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function checkCommon(args: CommonArgs, maxOffset: number): Common | string {
  const handle = typeof args.handle === 'string' ? profileHandleFromInput(args.handle) : null;
  if (handle === null) return 'handle inválido: use "@handle", "handle" ou a URL do perfil (https://www.instagram.com/<handle>/).';
  const paging = checkPaging(args, maxOffset);
  return typeof paging === 'string' ? paging : { handle, ...paging };
}

/** offset, job_id, refresh e wait_s, comuns às tools que seguem um job. */
export function checkPaging(args: Omit<CommonArgs, 'handle'>, maxOffset: number): Omit<Common, 'handle'> | string {
  const offset = args.offset ?? 0;
  if (!isInt(offset, 0, maxOffset)) return 'offset precisa ser um inteiro de 0 a ' + maxOffset + '.';
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return 'refresh é true ou false.';
  if (args.job_id !== undefined && !JOB_ID_PATTERN.test(args.job_id)) return 'job_id é o job.id da resposta anterior (uuid).';
  if (args.job_id !== undefined && args.refresh === true) return 'job_id lê um resultado gravado: tire refresh.';
  const w = args.wait_s ?? DISCOVER_WAIT_DEFAULT_S;
  if (typeof w !== 'number' || !(w >= 0 && w <= DISCOVER_WAIT_MAX_S)) return 'wait_s vai de 0 a ' + DISCOVER_WAIT_MAX_S + ' segundos.';
  return { jobId: args.job_id ?? null, offset, refresh: args.refresh === true, waitMs: Math.round(w * 1_000) };
}

// similar_accounts ------------------------------------------------------------------------------------------------------

export interface SimilarAccountsArgs extends CommonArgs {
  depth?: number | undefined;
  limit?: number | undefined;
  max_profiles?: number | undefined;
}

function accountOut(a: SimilarAccount): { o: Record<string, unknown>; cut: number } {
  let cut = 0;
  const text = (s: string | null) => {
    if (s === null) return null;
    const c = cutText(s);
    if (c.cut) cut++;
    return c.text;
  };
  const o: Record<string, unknown> = { username: text(a.username), fullName: text(a.fullName), isVerified: a.isVerified, isPrivate: a.isPrivate };
  if (a.followers !== null) o.followers = a.followers;
  o.depth = a.depth;
  o.from = a.from.map((h) => text(h));
  return { o, cut };
}

/** similar_accounts: as contas que o Instagram sugere a partir de um perfil, com a origem de cada uma. */
export function similarAccountsHandler(client: DaemonClient, args: SimilarAccountsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const c = checkCommon(args, SIMILAR_MAX_ACCOUNTS);
    if (typeof c === 'string') return badRequest(c);
    const depth = (args.depth ?? 1) as SimilarDepth;
    if (!(SIMILAR_DEPTHS as readonly unknown[]).includes(depth)) return badRequest('depth é 1 (padrão) ou 2.');
    if (depth === 2 && args.limit === undefined) return badRequest('depth 2 exige limit: o teto total de contas (1 a ' + SIMILAR_MAX_ACCOUNTS + ').');
    const limit = args.limit ?? SIMILAR_DEFAULT_LIMIT;
    if (!isInt(limit, 1, SIMILAR_MAX_ACCOUNTS)) return badRequest('limit precisa ser um inteiro de 1 a ' + SIMILAR_MAX_ACCOUNTS + '.');
    if (depth === 1 && args.max_profiles !== undefined) return badRequest('max_profiles só vale com depth 2.');
    const maxProfiles = args.max_profiles ?? SIMILAR_DEFAULT_PROFILES;
    if (!isInt(maxProfiles, 1, SIMILAR_MAX_PROFILES)) return badRequest('max_profiles precisa ser um inteiro de 1 a ' + SIMILAR_MAX_PROFILES + '.');
    const r = await run<SimilarListResult>(client, {
      type: 'similar', params: { handle: c.handle, depth, limit, ...(depth === 2 ? { maxProfiles } : {}) }, refresh: c.refresh, offset: c.offset, jobId: c.jobId, waitMs: c.waitMs,
      cacheMs: SIMILAR_CACHE_MAX_AGE_MS, visible: false,
      list: (jobId) => client.rpc(Method.similar_list, { jobId, offset: c.offset, limit: COMPACT.maxLimit }),
      parse: (x) => similarListResultSchema.safeParse(x).data ?? null,
    });
    if ('error' in r) return r.error;
    const summary = r.job.summary ?? null;
    const hints = commonHints(r, 'similar_accounts');
    const code = summary?.['code'];
    const stop = summary?.['stop'];
    for (const k of [ErrorCode.NO_SUGGESTIONS, ErrorCode.SUGGESTIONS_UNAVAILABLE]) if (code === k) hints.push(k + ': ' + HINTS[k]);
    if (stop === 'limit') {
      hints.push(
        'O teto total (limit ' + limit + ') parou a coleta: há mais sugeridas.' +
          (depth === 2 && num(summary, 'profiles') === 1 ? ' As do perfil pedido já o encheram e nenhuma sugerida foi aberta: aumente limit.' : ''),
      );
    }
    if (stop === 'profiles') hints.push('Abriu as ' + maxProfiles + ' primeiras sugeridas públicas (max_profiles); há mais a abrir.');
    if (r.list.accounts.some((a) => a.followers === null)) {
      hints.push('A lista de sugeridas não traz seguidores: followers só vem nas contas cujo perfil já foi lido (get_profile lê, um page_view cada).');
    }
    const head = { handle: c.handle, depth, counts: countsOf(summary, ['seen', 'profiles', 'missing', 'withoutSuggestions'], r.list.total) };
    return answer(r, head, 'accounts', r.list.accounts.map(accountOut), c.offset, SIMILAR_UNTRUSTED_NOTICE, hints);
  });
}

// get_tagged ------------------------------------------------------------------------------------------------------------

export interface GetTaggedArgs extends CommonArgs {
  limit?: number | undefined;
  fields?: string[] | undefined;
}

/** get_tagged: os posts em que a conta foi marcada (de outras contas), da aba de marcados do perfil. */
export function getTaggedHandler(client: DaemonClient, args: GetTaggedArgs): Promise<CallToolResult> {
  return guard(async () => {
    const c = checkCommon(args, TAGGED_MAX_LIMIT);
    if (typeof c === 'string') return badRequest(c);
    const limit = args.limit ?? TAGGED_DEFAULT_LIMIT;
    if (!isInt(limit, 1, TAGGED_MAX_LIMIT)) return badRequest('limit precisa ser um inteiro de 1 a ' + TAGGED_MAX_LIMIT + ' (padrão ' + TAGGED_DEFAULT_LIMIT + ').');
    const fields = checkFields(args.fields, TAGGED_FIELDS, TAGGED_DEFAULT_FIELDS);
    if (!fields.ok) return badRequest(fields.message);
    const r = await run<PostsListResult>(client, {
      type: 'tagged', params: { handle: c.handle, limit }, refresh: c.refresh, offset: c.offset, jobId: c.jobId, waitMs: c.waitMs, cacheMs: TAGGED_CACHE_MAX_AGE_MS, visible: true,
      list: (jobId) => client.rpc(Method.posts_list, { jobId, offset: c.offset, limit: POSTS_LIST_MAX_LIMIT }),
      parse: (x) => postsListResultSchema.safeParse(x).data ?? null,
    });
    if ('error' in r) return r.error;
    const summary = r.job.summary ?? null;
    const hints = commonHints(r, 'get_tagged');
    const stop = summary?.['stop'];
    if (stop === 'private') hints.push('PRIVATE: perfil privado que a conta ativa não segue; as marcações não aparecem.');
    if (stop === 'stalled') hints.push('A aba de marcados não carregou (ou parou de carregar) com a aba visível: confira a aba do Instagram (se a extensão acabou de ser atualizada, recarregue a aba com F5) e chame de novo com refresh: true.');
    if (stop === 'end' && r.list.total === 0) hints.push('Nenhum post marcado visível: ninguém marcou a conta, ou ela esconde as marcações.');
    if (r.list.posts.some((p) => p.takenAtEstimated)) {
      hints.push('A aba de marcados não traz a data: takenAt é estimado pelo id do post (takenAtEstimated: true); get_post traz a real (um page_view cada).');
    }
    if (fields.value.includes('views') && r.list.posts.some((p) => p.views === null)) {
      hints.push('views vêm null: a aba de marcados não traz a contagem. Use list_posts (kind reels) do dono ou get_post com views: true.');
    }
    const head = { handle: c.handle, counts: countsOf(summary, ['reels', 'carousels', 'images', 'owners'], r.list.total) };
    return answer(r, head, 'posts', r.list.posts.map((p) => postOut(p, fields.value)), c.offset, POSTS_UNTRUSTED_NOTICE, hints);
  });
}

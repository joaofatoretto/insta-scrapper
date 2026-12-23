// Tool list_posts (sessão 2.2): os reels, a grade ou ambos de uma conta, por um job 'posts' (a aba navega e rola o perfil
// como pessoa; cada navegação é um page_view e cada rolagem um list_scroll, pelo governador). Sempre é um job, mas um limit
// de uma tela costuma voltar completo na mesma chamada; o resto volta com o id do job (chamar de novo com os mesmos
// parâmetros acompanha o mesmo job). O mesmo pedido terminado há menos de 6 h responde do banco (posts_list). Resposta
// compacta (compact.ts): legenda só quando pedida e cortada, teto de caracteres e o aviso de não confiável.
import {
  COMPACT, ErrorCode, FINAL_JOB_STATUSES, JOB_WAIT_MAX_S, LIST_POSTS_DEFAULT_FIELDS, LIST_POSTS_FIELDS, Method, POSTS_CACHE_MAX_AGE_MS,
  POSTS_DEFAULT_LIMIT, POSTS_KINDS, POSTS_LIST_MAX_LIMIT, POSTS_MAX_LIMIT, POSTS_UNTRUSTED_NOTICE, POSTS_WAIT_DEFAULT_S, POSTS_WAIT_MAX_S,
  igStatusResultSchema, jobGetResultSchema, jobListResultSchema, jobResultSchema, postsListResultSchema, profileHandleFromInput,
} from '@insta/shared';
import type { JobView, ListPostsField, PostListItem, PostsKind, PostsListResult } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { checkFields, cutText, fitList } from './compact';
import { jobHint } from './job-tools';
import { HINTS, breakerOpenHint } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

function failure(code: string, message: string, hint: string | undefined = HINTS[code]): CallToolResult {
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const iso = (t: number | null | undefined) => (typeof t === 'number' ? new Date(t).toISOString() : null);

/** Itens por lista de texto (hashtags, menções) na resposta. */
const MAX_LIST_ITEMS = 30;
/** Caracteres por item dessas listas. */
const LIST_ITEM_CHARS = 64;

export interface ListPostsArgs {
  handle: string;
  kind?: string | undefined;
  limit?: number | undefined;
  since?: string | undefined;
  skip_pinned?: boolean | undefined;
  fields?: string[] | undefined;
  offset?: number | undefined;
  refresh?: boolean | undefined;
  wait_s?: number | undefined;
}

/** Os params do job (o que o daemon grava): a chave do reaproveitamento. */
interface JobParams {
  handle: string;
  kind: PostsKind;
  limit: number;
  since?: number;
  skipPinned: boolean;
}

type Checked =
  | { ok: true; params: JobParams; fields: ListPostsField[]; offset: number; refresh: boolean; waitMs: number }
  | { ok: false; result: CallToolResult };

/** "YYYY-MM-DD" (meia-noite UTC) ou ISO 8601 com hora → epoch em segundos; null = inválido. */
export function sinceToEpoch(s: string): number | null {
  const t = s.trim();
  let ms: number;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) ms = Date.parse(t + 'T00:00:00Z');
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/.test(t)) ms = Date.parse(t);
  else return null;
  if (!Number.isFinite(ms) || ms < 0) return null;
  // Data que não existe (2026-02-30) vira outra no Date.parse: confere o dia.
  if (/^\d{4}-\d{2}-\d{2}/.test(t) && !/[+-]\d{2}:?\d{2}$/.test(t) && new Date(ms).toISOString().slice(0, 10) !== t.slice(0, 10)) return null;
  return Math.floor(ms / 1_000);
}

function check(args: ListPostsArgs): Checked {
  const bad = (m: string): Checked => ({ ok: false, result: badRequest(m) });
  const handle = typeof args.handle === 'string' ? profileHandleFromInput(args.handle) : null;
  if (handle === null) return bad('handle inválido: use "@handle", "handle" ou a URL do perfil (https://www.instagram.com/<handle>/).');
  const kind = args.kind ?? 'all';
  if (!(POSTS_KINDS as readonly string[]).includes(kind)) return bad('kind é ' + POSTS_KINDS.join(', ') + ' (padrão all).');
  const limit = args.limit ?? POSTS_DEFAULT_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > POSTS_MAX_LIMIT) {
    return bad('limit precisa ser um inteiro de 1 a ' + POSTS_MAX_LIMIT + ' (padrão ' + POSTS_DEFAULT_LIMIT + ').');
  }
  let since: number | undefined;
  if (args.since !== undefined) {
    const s = typeof args.since === 'string' ? sinceToEpoch(args.since) : null;
    if (s === null) return bad('since é uma data "YYYY-MM-DD" (UTC) ou ISO 8601 com hora e fuso (ex.: 2026-12-01T00:00:00Z).');
    since = s;
  }
  if (args.skip_pinned !== undefined && typeof args.skip_pinned !== 'boolean') return bad('skip_pinned é true ou false.');
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return bad('refresh é true ou false.');
  const fields = checkFields(args.fields, LIST_POSTS_FIELDS, LIST_POSTS_DEFAULT_FIELDS);
  if (!fields.ok) return bad(fields.message);
  const offset = args.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > POSTS_MAX_LIMIT) {
    return bad('offset precisa ser um inteiro de 0 a ' + POSTS_MAX_LIMIT + '.');
  }
  const w = args.wait_s ?? POSTS_WAIT_DEFAULT_S;
  if (typeof w !== 'number' || !(w >= 0 && w <= POSTS_WAIT_MAX_S)) return bad('wait_s vai de 0 a ' + POSTS_WAIT_MAX_S + ' segundos.');
  const params: JobParams = { handle, kind: kind as PostsKind, limit, ...(since !== undefined ? { since } : {}), skipPinned: args.skip_pinned === true };
  return { ok: true, params, fields: fields.value, offset, refresh: args.refresh === true, waitMs: Math.round(w * 1_000) };
}

/** Os mesmos params (o que o daemon gravou pode não trazer skipPinned, e nunca traz maxScrolls daqui). */
function sameParams(given: unknown, want: JobParams): boolean {
  if (typeof given !== 'object' || given === null) return false;
  const g = given as Record<string, unknown>;
  return (
    g['handle'] === want.handle && g['kind'] === want.kind && g['limit'] === want.limit && (g['since'] ?? null) === (want.since ?? null) &&
    (g['skipPinned'] === true) === want.skipPinned && g['maxScrolls'] === undefined
  );
}

/**
 * Antes de ler: extensão, aba, login e disjuntor (e, para uma leitura que rola uma lista, a aba visível). Algo faltando = o erro
 * (nada começa).
 */
export async function readyToRead(client: DaemonClient, opts: { visible?: boolean } = {}): Promise<CallToolResult | null> {
  const r = await client.rpc(Method.ig_status);
  if (!r.ok) return failure(r.error.code, r.error.message);
  const parsed = igStatusResultSchema.safeParse(r.result);
  if (!parsed.success) return invalid();
  const s = parsed.data;
  if (s.breaker.open) return failure(ErrorCode.BLOCKED, 'O disjuntor está aberto: nenhuma leitura começa.', breakerOpenHint(s.breaker));
  if (!s.extensionConnected) return failure(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  if (!s.tabOpen) return failure(ErrorCode.NO_IG_TAB, 'Nenhuma aba do Instagram aberta.');
  if (!s.loggedIn) return failure(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram não está logada.');
  // A rolagem não carrega a lista com a aba em segundo plano (visto ao vivo): nada começa.
  if (opts.visible !== false && s.visible === false) return failure(ErrorCode.TAB_HIDDEN, 'A aba do Instagram não está visível; nenhuma leitura começa.');
  return null;
}

const ACTIVE_STATUSES = ['queued', 'running', 'waiting', 'paused'] as const;

/**
 * Códigos do resumo de um job 'posts' terminado que dizem que o resultado não vale como cache: dependem do estado da aba ou
 * do momento, não da conta. PROFILE_UNAVAILABLE = a consulta do perfil não veio e não havia o aviso de página inexistente
 * (cache do Relay com o content script recém-recarregado, idade, bloqueio do dono: visto ao vivo que some ao navegar de
 * outra página). NOT_FOUND (o Instagram mostrou "página não disponível") e PRIVATE (perfil fechado para a conta) são
 * resultados da conta e continuam valendo como cache.
 */
export const POSTS_TRANSIENT_CODES: readonly string[] = [ErrorCode.PROFILE_UNAVAILABLE];
/**
 * Paradas que não são um resultado: o orçamento de rolagens acabou ('budget') ou a lista parou de carregar ('stalled')
 * antes de chegar ao limit, ao fim da lista ou a since. Valem para a coleta (stop) e para o complemento (complementStop:
 * sem ele, faltam views ou legendas). Um job assim não responde como cache: o próximo pedido lê de novo.
 */
export const POSTS_TRANSIENT_STOPS: readonly string[] = ['budget', 'stalled'];

/** O job terminado tem um resultado de verdade (pode responder como cache): resumo presente e sem parada ou código transitório. */
export function cacheableSummary(summary: Record<string, unknown> | null | undefined): boolean {
  if (summary === null || summary === undefined) return false;
  const { stop, complementStop, code } = summary;
  if (typeof code === 'string' && POSTS_TRANSIENT_CODES.includes(code)) return false;
  if (typeof stop === 'string' && POSTS_TRANSIENT_STOPS.includes(stop)) return false;
  if (typeof complementStop === 'string' && POSTS_TRANSIENT_STOPS.includes(complementStop)) return false;
  return true;
}

/**
 * Job 'posts' com os mesmos params: um ativo (não pausado antes) ou o terminado (done) mais novo com um resultado de
 * verdade (cacheableSummary); um terminado sem resultado (PROFILE_UNAVAILABLE, budget, stalled) é pulado, e um mais velho
 * bom ainda pode servir (dentro das 6 h).
 */
async function findJob(client: DaemonClient, want: JobParams): Promise<{ active: JobView | null; cached: JobView | null } | { error: CallToolResult }> {
  const r = await client.rpc(Method.job_list, { status: [...ACTIVE_STATUSES, 'done'], fields: ['status', 'progress', 'params', 'times', 'summary'], limit: COMPACT.maxLimit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = jobListResultSchema.safeParse(r.result);
  if (!parsed.success) return { error: invalid() };
  const same = parsed.data.jobs.filter((j) => j.type === 'posts' && sameParams(j.params, want));
  const active = same.filter((j) => (ACTIVE_STATUSES as readonly string[]).includes(j.status));
  // A idade (pelo relógio do daemon) vem de posts_list: aqui só o mais novo terminado.
  const cached = same.find((j) => j.status === 'done' && cacheableSummary(j.summary)) ?? null;
  return { active: active.find((j) => j.status !== 'paused') ?? active[0] ?? null, cached };
}

export const isJob = (x: JobView | CallToolResult): x is JobView => typeof (x as JobView).rev === 'number' && typeof (x as JobView).id === 'string';

/** Espera o job terminar (ou pausar, ou esperar o governador) até o prazo, em esperas de até JOB_WAIT_MAX_S. */
export async function waitJob(client: DaemonClient, job: JobView, waitMs: number): Promise<JobView | CallToolResult> {
  const deadline = Date.now() + waitMs;
  let cur = job;
  for (;;) {
    if (FINAL_JOB_STATUSES.includes(cur.status) || cur.status === 'paused' || cur.status === 'waiting') return cur;
    const left = deadline - Date.now();
    if (left <= 0) return cur;
    const r = await client.rpc(Method.job_get, { id: cur.id, rev: cur.rev, wait_s: Math.min(JOB_WAIT_MAX_S, left / 1_000), fields: ['status', 'progress'] });
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = jobGetResultSchema.safeParse(r.result);
    if (!parsed.success) return invalid();
    cur = parsed.data.job;
  }
}

async function postsList(client: DaemonClient, jobId: string, offset: number): Promise<{ ok: true; list: PostsListResult } | { ok: false; result: CallToolResult }> {
  const r = await client.rpc(Method.posts_list, { jobId, offset, limit: POSTS_LIST_MAX_LIMIT });
  if (!r.ok) return { ok: false, result: failure(r.error.code, r.error.message) };
  const parsed = postsListResultSchema.safeParse(r.result);
  return parsed.success ? { ok: true, list: parsed.data } : { ok: false, result: invalid() };
}

/** Um post para a resposta e quantos textos dele foram cortados. */
export function postOut(p: PostListItem, fields: readonly ListPostsField[]): { o: Record<string, unknown>; cut: number } {
  let cut = 0;
  const text = (s: string | null, max: number = COMPACT.textChars) => {
    if (s === null) return null;
    const c = cutText(s, max);
    if (c.cut) cut++;
    return c.text;
  };
  const list = (l: string[] | null) => {
    if (l === null) return null;
    if (l.length > MAX_LIST_ITEMS) cut++;
    return l.slice(0, MAX_LIST_ITEMS).map((s) => text(s, LIST_ITEM_CHARS));
  };
  const o: Record<string, unknown> = { shortcode: p.shortcode, type: p.type };
  for (const f of fields) {
    if (f === 'takenAt') {
      o.takenAt = p.takenAt === null ? null : iso(p.takenAt * 1_000);
      // Data estimada pelo id (reel visto só na aba Reels): marcada; a chave só aparece quando vale.
      if (p.takenAtEstimated) o.takenAtEstimated = true;
    } else if (f === 'views') o.views = p.views;
    else if (f === 'likes') o.likes = p.likes;
    else if (f === 'comments') o.comments = p.comments;
    else if (f === 'duration') o.duration = p.videoDuration;
    else if (f === 'pinned') o.pinned = p.isPinned;
    else if (f === 'caption') o.caption = text(p.caption);
    else if (f === 'hashtags') o.hashtags = list(p.hashtags);
    else if (f === 'mentions') o.mentions = list(p.mentions);
    else if (f === 'shares') o.shares = p.shares;
    else if (f === 'music') o.music = p.music === null ? null : { title: text(p.music.title), artist: text(p.music.artist), original: p.music.original };
    else if (f === 'paidPartnership') o.paidPartnership = p.isPaidPartnership;
    else if (f === 'productType') o.productType = p.productType;
    else if (f === 'owner') o.owner = text(p.ownerUsername);
    else if (f === 'url') o.url = p.shortcode === null ? null : 'https://www.instagram.com/p/' + p.shortcode + '/';
    else if (f === 'media') o.media = { count: p.mediaCount, childrenMissing: p.childrenMissing };
  }
  return { o, cut };
}

const num = (s: Record<string, unknown> | null | undefined, k: string): number | undefined => (typeof s?.[k] === 'number' ? (s[k] as number) : undefined);
const COUNT_KEYS = ['collected', 'reels', 'carousels', 'images', 'withViews', 'withoutViews', 'skippedPinned', 'childrenMissing', 'undated', 'olderThanSince'] as const;

/** Dicas pelo resumo (só números e códigos) e pelo estado do job. */
function hintsOf(job: JobView, summary: Record<string, unknown> | null | undefined, partial: boolean, reused: boolean, kind: PostsKind): string[] {
  const h: string[] = [];
  if (reused) h.push('Já havia um job lendo estes posts com os mesmos parâmetros: list_posts acompanhou esse job em vez de começar outro.');
  if (partial) {
    const jh = jobHint(job);
    if (jh) h.push(jh);
    if (job.status === 'paused') {
      h.push('Para começar outra leitura com os mesmos parâmetros em vez de retomar, cancele este job com cancel_job (o que ele já gravou fica).');
    }
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      h.push(
        'A leitura continua no job ' + job.id + ' (vêm os posts já coletados): chame list_posts de novo com os mesmos parâmetros (acompanha o ' +
          'mesmo job, sem nova visita) ou acompanhe com get_job.',
      );
    }
  }
  const stop = summary?.['stop'];
  const code = typeof summary?.['code'] === 'string' ? (summary['code'] as string) : null;
  if (stop === 'private') h.push('PRIVATE: perfil privado que a conta ativa não segue; não há posts visíveis.');
  if (stop === 'not_found') h.push('NOT_FOUND: o Instagram mostrou "Esta página não está disponível" (o perfil não existe, ou o handle mudou).');
  if (stop === 'unavailable') h.push('PROFILE_UNAVAILABLE: ' + HINTS[ErrorCode.PROFILE_UNAVAILABLE]);
  if (stop === 'since') h.push('Parou na data since: o resto da lista é mais velho.');
  if (stop === 'budget' || summary?.['complementStop'] === 'budget') {
    h.push(
      (code
        ? 'O orçamento de rolagens acabou (' + code + (code === ErrorCode.LOCAL_CAP ? ', o teto da própria extensão' : ', o teto do dia do governador') + ')'
        : 'O teto de rolagens deste job (maxScrolls) acabou') +
        (typeof summary?.['retryAt'] === 'number' ? ' e volta em ' + iso(summary['retryAt'] as number) : '') +
        ': o resultado vem com o que foi coletado (veja ig_limits). Para mais posts, peça de novo depois que o orçamento voltar; um limit ' +
        'menor cabe em menos rolagens.',
    );
  }
  if (stop === 'stalled' || summary?.['complementStop'] === 'stalled') {
    h.push('A lista parou de carregar com a aba visível: confira a aba do Instagram (aviso, tela diferente) e chame de novo com refresh: true.');
  }
  const without = num(summary, 'withoutViews') ?? 0;
  if (without > 0) {
    h.push(
      without + ' posts sem views: ' + (kind === 'posts'
        ? 'a grade quase nunca traz a contagem dos reels; kind all ou reels a lê da aba Reels.'
        : 'a aba Reels não os mostrou (fora dela, ou além do que foi rolado), e a grade quase nunca traz a contagem.'),
    );
  }
  const missing = num(summary, 'childrenMissing') ?? 0;
  if (missing > 0) h.push(missing + ' carrosséis sem todos os filhos (media.childrenMissing): complete com get_post pelo shortcode.');
  const undated = num(summary, 'undated') ?? 0;
  if (kind === 'reels' && undated > 0) {
    h.push(
      undated + ' reels sem data nem legenda: a aba Reels não traz, e a grade não os mostrou (reels fora da grade, ou a leitura da grade ' +
        'parou antes de chegar a eles). Continuam no resultado, com a data estimada pelo id do post (takenAtEstimated: true); get_post pelo ' +
        'shortcode traz a data real, a legenda e o vídeo (um page view cada).',
    );
  }
  const older = num(summary, 'olderThanSince') ?? 0;
  if (older > 0) {
    h.push(
      older + ' reels coletados eram mais velhos que since e ficaram de fora (pela data que a grade mostrou, ou por virem depois do último ' +
        'reel que a grade mostrou antes de passar de since).',
    );
  }
  return h;
}

/** Monta a resposta com posts_list; source 'read' | 'cache' | 'partial'. */
function answer(
  list: PostsListResult, job: JobView, source: 'read' | 'cache' | 'partial', reused: boolean, params: JobParams, fields: readonly ListPostsField[],
  offset: number,
): CallToolResult {
  const summary = list.job.summary ?? null;
  const posts = list.posts.map((p) => postOut(p, fields));
  const counts: Record<string, number> = {};
  for (const k of COUNT_KEYS) {
    const v = num(summary, k);
    if (v !== undefined) counts[k] = v;
  }
  if (summary === null) counts.collected = list.total + list.olderThanSince;
  const jobO: Record<string, unknown> = { id: job.id, status: job.status };
  if (reused) jobO.reused = true;
  for (const k of ['stop', 'complementStop', 'code'] as const) if (typeof summary?.[k] === 'string') jobO[k] = summary[k];
  if (source === 'partial') {
    if (job.pauseReason) jobO.pauseReason = job.pauseReason;
    if (job.errorCode) jobO.errorCode = job.errorCode;
    if (job.retryAt !== undefined && job.retryAt !== null) jobO.retryAt = iso(job.retryAt);
    if (job.progress) jobO.progress = job.progress;
  }
  const hints = hintsOf(job, summary, source === 'partial', reused, params.kind);
  const build = (n: number) => {
    const shown = posts.slice(0, n);
    const body: Record<string, unknown> = { handle: params.handle, kind: params.kind, source, job: jobO, counts, posts: shown.map((p) => p.o) };
    const truncated: Record<string, unknown> = {};
    const texts = shown.reduce((s, p) => s + p.cut, 0);
    if (texts > 0) truncated.texts = texts;
    if (offset > 0 || offset + n < list.total) {
      truncated.posts = { shown: n, of: list.total, ...(offset + n < list.total ? { nextOffset: offset + n } : {}) };
    }
    if (Object.keys(truncated).length > 0) body.truncated = truncated;
    if (n > 0) body.untrusted = POSTS_UNTRUSTED_NOTICE;
    if (hints.length > 0) body.hints = hints;
    return body;
  };
  return out(fitList(posts.length, build).text);
}

/** list_posts: os posts de uma conta por um job 'posts' (acompanhado, reaproveitado ou do cache de 6 h). */
export async function listPostsHandler(client: DaemonClient, args: ListPostsArgs): Promise<CallToolResult> {
  try {
    const c = check(args);
    if (!c.ok) return c.result;
    const found = await findJob(client, c.params);
    if ('error' in found) return found.error;
    let job: JobView;
    let reused = false;
    let source: 'read' | 'partial' = 'read';
    if (found.active) {
      // O mesmo pedido enquanto o job anda (mesmo com refresh: ele está lendo agora): acompanha, sem começar outro.
      job = found.active;
      reused = true;
    } else {
      if (found.cached && !c.refresh) {
        // Terminado há menos de 6 h (relógio do daemon): responde dele, sem tocar no Instagram.
        const got = await postsList(client, found.cached.id, c.offset);
        if (!got.ok) return got.result;
        if (got.list.ageMs !== null && got.list.ageMs <= POSTS_CACHE_MAX_AGE_MS && cacheableSummary(got.list.job.summary)) return answer(got.list, { ...found.cached, ...got.list.job }, 'cache', false, c.params, c.fields, c.offset);
      }
      const notReady = await readyToRead(client);
      if (notReady) return notReady;
      const started = await client.rpc(Method.job_start, { type: 'posts', params: c.params });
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
    const got = await postsList(client, job.id, c.offset);
    if (!got.ok) return got.result;
    const list = got.list;
    const status = list.job.status;
    if (status !== 'done') source = 'partial';
    // O status mais novo é o de posts_list (o job pode ter andado entre a espera e a leitura).
    return answer(list, { ...job, ...list.job }, source, reused, c.params, c.fields, c.offset);
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

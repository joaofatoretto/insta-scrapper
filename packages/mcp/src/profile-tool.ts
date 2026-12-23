// Tool get_profile (sessão 2.1): perfis por @handle, handle ou URL. O que foi lido há menos de 24 h vem do banco
// (profile_get, sem tocar no Instagram); o resto é lido por um job 'profile' (a aba navega até o perfil, um page_view pelo
// governador). A tool espera o job até wait_s e responde do banco; se ele não terminar a tempo, devolve o que já está
// fresco e o id do job. Resposta compacta (compact.ts): textos cortados, teto de caracteres e o aviso de não confiável.
import {
  COMPACT, ErrorCode, FINAL_JOB_STATUSES, JOB_WAIT_MAX_S, Method, PROFILE_FIELDS, PROFILE_MAX_HANDLES, PROFILE_WAIT_DEFAULT_S,
  PROFILE_UNTRUSTED_NOTICE, PROFILE_WAIT_MAX_S, igStatusResultSchema, jobGetResultSchema, jobListResultSchema, jobResultSchema,
  profileGetResultSchema, profileHandleFromInput,
} from '@insta/shared';
import type { JobView, ProfileEntry, ProfileField } from '@insta/shared';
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

/** Códigos por handle que vão em errors (PRIVATE não é erro: o perfil vem com isPrivate e code PRIVATE). */
const ERROR_CODES: readonly string[] = [ErrorCode.NOT_FOUND, ErrorCode.PROFILE_UNAVAILABLE];
const ERROR_HINTS: Record<string, string> = {
  [ErrorCode.NOT_FOUND]: 'NOT_FOUND: o Instagram mostrou "Esta página não está disponível" (o perfil não existe, ou o handle mudou).',
  [ErrorCode.PROFILE_UNAVAILABLE]: 'PROFILE_UNAVAILABLE: ' + HINTS[ErrorCode.PROFILE_UNAVAILABLE],
};
const PRIVATE_HINT = 'code PRIVATE: perfil privado que a conta ativa não segue; vêm só os dados do perfil, sem os últimos posts.';

export interface GetProfileArgs {
  handles: string | string[];
  refresh?: boolean | undefined;
  fields?: string[] | undefined;
  wait_s?: number | undefined;
}

type Checked = { ok: true; handles: string[]; refresh: boolean; fields: ProfileField[]; waitMs: number } | { ok: false; result: CallToolResult };

function check(args: GetProfileArgs): Checked {
  const bad = (m: string): Checked => ({ ok: false, result: badRequest(m) });
  const list: unknown[] = typeof args.handles === 'string' ? [args.handles] : Array.isArray(args.handles) ? args.handles : [];
  if (list.length === 0 || list.length > PROFILE_MAX_HANDLES) return bad('handles precisa ser um handle ou uma lista de 1 a ' + PROFILE_MAX_HANDLES + '.');
  const parsed = list.map((h) => (typeof h === 'string' ? profileHandleFromInput(h) : null));
  const wrong = parsed.flatMap((h, i) => (h === null ? [i + 1] : []));
  if (wrong.length > 0) {
    const where = wrong.slice(0, 10).join(', ') + (wrong.length > 10 ? ' e mais ' + (wrong.length - 10) : '');
    return bad(
      (wrong.length === 1 ? 'Entrada inválida na posição ' : 'Entradas inválidas nas posições ') + where + ' de handles: use "@handle", ' +
        '"handle" ou a URL do perfil (https://www.instagram.com/<handle>/).',
    );
  }
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return bad('refresh é true ou false.');
  const fields = checkFields(args.fields, PROFILE_FIELDS, PROFILE_FIELDS);
  if (!fields.ok) return bad(fields.message);
  const w = args.wait_s ?? PROFILE_WAIT_DEFAULT_S;
  if (typeof w !== 'number' || !(w >= 0 && w <= PROFILE_WAIT_MAX_S)) return bad('wait_s vai de 0 a ' + PROFILE_WAIT_MAX_S + ' segundos.');
  return { ok: true, handles: [...new Set(parsed as string[])], refresh: args.refresh === true, fields: fields.value, waitMs: Math.round(w * 1_000) };
}

async function profileGet(client: DaemonClient, handles: string[]): Promise<ProfileEntry[] | CallToolResult> {
  const r = await client.rpc(Method.profile_get, { handles });
  if (!r.ok) return failure(r.error.code, r.error.message);
  const parsed = profileGetResultSchema.safeParse(r.result);
  return parsed.success ? parsed.data.profiles : invalid();
}

/** Antes de ler: extensão, aba, login e disjuntor. Algo faltando = o erro (nada começa). */
async function readyToRead(client: DaemonClient): Promise<CallToolResult | null> {
  const r = await client.rpc(Method.ig_status);
  if (!r.ok) return failure(r.error.code, r.error.message);
  const parsed = igStatusResultSchema.safeParse(r.result);
  if (!parsed.success) return invalid();
  const s = parsed.data;
  if (s.breaker.open) return failure(ErrorCode.BLOCKED, 'O disjuntor está aberto: nenhuma leitura começa.', breakerOpenHint(s.breaker));
  if (!s.extensionConnected) return failure(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  if (!s.tabOpen) return failure(ErrorCode.NO_IG_TAB, 'Nenhuma aba do Instagram aberta.');
  if (!s.loggedIn) return failure(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram não está logada.');
  return null;
}

/** Status de um job que ainda pode terminar (o que get_profile reaproveita em vez de começar outro). */
const ACTIVE_STATUSES = ['queued', 'running', 'waiting', 'paused'] as const;

/**
 * Job 'profile' ativo cujos handles cobrem todos os que faltam ler (o pedido repetido enquanto a leitura anda não começa
 * outro job nem repete visitas). Entre os que cobrem, um que não está pausado vem antes; senão o mais novo.
 */
async function coveringJob(client: DaemonClient, toRead: readonly string[], refresh: boolean): Promise<{ job: JobView | null } | { error: CallToolResult }> {
  const r = await client.rpc(Method.job_list, { status: [...ACTIVE_STATUSES], fields: ['status', 'progress', 'params'], limit: COMPACT.maxLimit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = jobListResultSchema.safeParse(r.result);
  if (!parsed.success) return { error: invalid() };
  const covering = parsed.data.jobs.filter((j) => {
    if (j.type !== 'profile') return false;
    const { handles: hs, enrich } = (j.params ?? {}) as { handles?: unknown; enrich?: unknown };
    // Um enriquecimento parado (o teto dele, ou uma pausa) não segura um pedido direto de perfil; e ele não relê quem já leu (refresh).
    if (enrich === true && (refresh || j.status === 'waiting' || j.status === 'paused')) return false;
    return Array.isArray(hs) && toRead.every((h) => hs.includes(h));
  });
  return { job: covering.find((j) => j.status !== 'paused') ?? covering[0] ?? null };
}

const isJob = (x: JobView | CallToolResult): x is JobView => typeof (x as JobView).rev === 'number' && typeof (x as JobView).id === 'string';

/** Espera o job terminar (ou pausar, ou esperar o governador) até o prazo, em esperas de até JOB_WAIT_MAX_S. */
async function waitJob(client: DaemonClient, job: JobView, waitMs: number): Promise<JobView | CallToolResult> {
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

/** Um perfil para a resposta e quantos textos dele (dos campos que vão na resposta) foram cortados. */
function profileOut(e: ProfileEntry, source: 'cache' | 'read', fields: readonly ProfileField[]): { o: Record<string, unknown>; cut: number } {
  const u = e.user!;
  let cutCount = 0;
  const cut = (f: ProfileField, s: string | null) => {
    if (s === null) return null;
    const c = cutText(s, COMPACT.textChars);
    if (c.cut && fields.includes(f)) cutCount++;
    return c.text;
  };
  const all: Record<ProfileField, unknown> = {
    fullName: cut('fullName', u.fullName),
    biography: cut('biography', u.biography),
    followers: u.followerCount,
    following: u.followingCount,
    posts: u.mediaCount,
    category: cut('category', u.category),
    externalUrl: cut('externalUrl', u.externalUrl),
    isBusiness: u.isBusiness,
    isVerified: u.isVerified,
    isPrivate: u.isPrivate,
    latestPosts: u.latestPosts,
    readAt: iso(e.readAt),
    source,
  };
  const o: Record<string, unknown> = { handle: e.handle, id: u.id };
  for (const f of fields) o[f] = all[f];
  if (e.code === ErrorCode.PRIVATE) o.code = ErrorCode.PRIVATE;
  return { o, cut: cutCount };
}

function jobOut(job: JobView, reused: boolean): Record<string, unknown> {
  const o: Record<string, unknown> = { id: job.id, status: job.status };
  if (reused) o.reused = true;
  if (job.pauseReason) o.pauseReason = job.pauseReason;
  if (job.errorCode) o.errorCode = job.errorCode;
  if (job.retryAt !== undefined && job.retryAt !== null) o.retryAt = iso(job.retryAt);
  if (job.progress) o.progress = job.progress;
  return o;
}

/**
 * Monta a resposta. before: profile_get antes de ler; toRead: os handles mandados ao job (vazio = tudo do banco). Um handle
 * lido pelo job só conta quando a consulta dele é nova (readAt mudou); com refresh, o valor velho não é devolvido.
 */
function answer(
  after: ProfileEntry[], before: ProfileEntry[], toRead: readonly string[], fields: readonly ProfileField[], job: JobView | null, reused = false,
): CallToolResult {
  const prev = new Map(before.map((e) => [e.handle, e]));
  const reading = new Set(toRead);
  const profiles: { o: Record<string, unknown>; cut: number; handle: string }[] = [];
  const errors: { handle: string; code: string }[] = [];
  const pending: string[] = [];
  let anyPrivate = false;
  for (const e of after) {
    const old = prev.get(e.handle);
    const changed = e.readAt !== null && e.readAt !== (old?.readAt ?? null);
    if (e.state !== 'fresh' || (reading.has(e.handle) && !changed)) {
      pending.push(e.handle);
      continue;
    }
    const source = reading.has(e.handle) ? 'read' : 'cache';
    if (e.code !== null && ERROR_CODES.includes(e.code)) errors.push({ handle: e.handle, code: e.code });
    else if (e.user === null) errors.push({ handle: e.handle, code: ErrorCode.PROFILE_UNAVAILABLE });
    else {
      if (e.code === ErrorCode.PRIVATE) anyPrivate = true;
      profiles.push({ ...profileOut(e, source, fields), handle: e.handle });
    }
  }
  const hints: string[] = [];
  for (const code of new Set(errors.map((x) => x.code))) if (ERROR_HINTS[code]) hints.push(ERROR_HINTS[code]);
  if (anyPrivate) hints.push(PRIVATE_HINT);
  if (job && pending.length > 0) {
    const h = jobHint(job);
    if (h) hints.push(h);
    if (reused) hints.push('Já havia um job lendo estes perfis: get_profile acompanhou esse job em vez de começar outro.');
    hints.push(
      'A leitura de ' + pending.length + (pending.length === 1 ? ' perfil' : ' perfis') + ' continua no job ' + job.id + ': acompanhe com get_job ' +
        '(wait_s espera mudar) e, quando ele terminar, chame get_profile de novo com os mesmos handles (os perfis lidos vêm do banco, sem nova visita).',
    );
  }
  const build = (n: number) => {
    const shown = profiles.slice(0, n);
    const body: Record<string, unknown> = { profiles: shown.map((p) => p.o) };
    if (errors.length > 0) body.errors = errors;
    if (pending.length > 0) body.pending = pending;
    if (job && (pending.length > 0 || job.status !== 'done')) body.job = jobOut(job, reused);
    const truncated: Record<string, unknown> = {};
    const texts = shown.reduce((s, p) => s + p.cut, 0);
    if (texts > 0) truncated.texts = texts;
    if (n < profiles.length) {
      truncated.profiles = { shown: n, of: profiles.length };
      // Os que ficaram de fora (só os handles, que são o que o pedido mandou): peça-os de novo, em menos por vez.
      truncated.omitted = profiles.slice(n).map((p) => p.handle);
    }
    if (Object.keys(truncated).length > 0) body.truncated = truncated;
    if (n > 0) body.untrusted = PROFILE_UNTRUSTED_NOTICE;
    if (hints.length > 0) body.hints = hints;
    return body;
  };
  return out(fitList(profiles.length, build).text);
}

/** get_profile: perfis do banco (lidos há menos de 24 h) ou lidos agora por um job; em lote tende a devolver o id do job. */
export async function getProfileHandler(client: DaemonClient, args: GetProfileArgs): Promise<CallToolResult> {
  try {
    const c = check(args);
    if (!c.ok) return c.result;
    const before = await profileGet(client, c.handles);
    if (!Array.isArray(before)) return before;
    const toRead = c.refresh ? c.handles : before.filter((e) => e.state !== 'fresh').map((e) => e.handle);
    if (toRead.length === 0) return answer(before, before, [], c.fields, null);
    // Um job ativo que já cobre estes handles é acompanhado no lugar de um novo (pausado: volta na hora, com a dica).
    const cover = await coveringJob(client, toRead, c.refresh);
    if ('error' in cover) return cover.error;
    if (cover.job) {
      const waitedCover = await waitJob(client, cover.job, c.waitMs);
      if (!isJob(waitedCover)) return waitedCover;
      const afterCover = await profileGet(client, c.handles);
      if (!Array.isArray(afterCover)) return afterCover;
      return answer(afterCover, before, toRead, c.fields, waitedCover, true);
    }
    const notReady = await readyToRead(client);
    if (notReady) return notReady;
    const started = await client.rpc(Method.job_start, { type: 'profile', params: { handles: toRead } });
    if (!started.ok) {
      const e = started.error;
      if (e.code === ErrorCode.BLOCKED) return failure(e.code, e.message, breakerOpenHint(e.retryAt !== undefined ? { closesAt: e.retryAt } : {}));
      return failure(e.code, e.message);
    }
    const job = jobResultSchema.safeParse(started.result);
    if (!job.success) return invalid();
    const waited = await waitJob(client, job.data.job, c.waitMs);
    if (!isJob(waited)) return waited;
    const after = await profileGet(client, c.handles);
    if (!Array.isArray(after)) return after;
    return answer(after, before, toRead, c.fields, waited);
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

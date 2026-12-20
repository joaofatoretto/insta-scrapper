// Tool download_media (sessão 3.1): baixa a mídia de posts que já estão no banco (vídeo com áudio, imagens, capa, áudio) para a
// biblioteca local, por um job 'download' do daemon. O download vai direto ao CDN, sem a conta (não passa pelo governador nem
// pela aba); só a releitura de URLs vencidas (uma por criador) abre o perfil na aba, pelo governador e pelo disjuntor, como o
// list_posts. A tool espera o job até wait_s (como list_posts) e responde com download_list: a pasta da biblioteca, o resumo e,
// por post, a pasta e os arquivos (caminhos locais). Sem texto do Instagram na resposta além do shortcode.
import {
  COMPACT, DOWNLOAD_DEFAULT_TYPES, DOWNLOAD_LIST_MAX_LIMIT, DOWNLOAD_MAX_POSTS, DOWNLOAD_TYPES, DOWNLOAD_WAIT_DEFAULT_S, DOWNLOAD_WAIT_MAX_S,
  ErrorCode, JOB_ID_PATTERN, Method, downloadListResultSchema, jobListResultSchema, jobResultSchema, postShortcodeFromInput,
  profileHandleFromInput,
} from '@insta/shared';
import type { DownloadListResult, DownloadPost, DownloadType, JobView } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { fitList } from './compact';
import { jobHint } from './job-tools';
import { isJob, waitJob } from './posts-tool';
import { HINTS, breakerOpenHint } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
function failure(code: string, message: string, hint: string | undefined = HINTS[code]): CallToolResult {
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const iso = (t: number | null | undefined) => (typeof t === 'number' ? new Date(t).toISOString() : null);

/** Teto de caracteres da resposta (os caminhos são longos). */
export const DOWNLOAD_MAX_CHARS = 16_000;
/** Id de post ('<pk>_<dono>'): vai como está; o resto é URL ou shortcode. */
const POST_ID = /^[0-9]{1,32}_[0-9]{1,32}$/;

export interface DownloadMediaArgs {
  items?: string[] | undefined;
  handle?: string | undefined;
  job_id?: string | undefined;
  limit?: number | undefined;
  types?: string[] | undefined;
  wait_s?: number | undefined;
  offset?: number | undefined;
}

/** Os params do job (o que o daemon grava): a chave do reaproveitamento. */
interface JobParams {
  posts?: string[];
  handle?: string;
  jobId?: string;
  limit?: number;
  types: DownloadType[];
}

type Checked = { ok: true; params: JobParams; offset: number; waitMs: number } | { ok: false; result: CallToolResult };

function check(args: DownloadMediaArgs): Checked {
  const bad = (m: string): Checked => ({ ok: false, result: badRequest(m) });
  const given = [args.items, args.handle, args.job_id].filter((x) => x !== undefined).length;
  if (given !== 1) return bad('Diga o que baixar com um (e só um) de: items (URLs, shortcodes ou ids de post), handle ou job_id.');
  let target: Pick<JobParams, 'posts' | 'handle' | 'jobId'>;
  if (args.items !== undefined) {
    const list: unknown[] = Array.isArray(args.items) ? args.items : [];
    if (list.length === 0 || list.length > DOWNLOAD_MAX_POSTS) return bad('items precisa ser uma lista de 1 a ' + DOWNLOAD_MAX_POSTS + ' posts.');
    const parsed = list.map((x) => (typeof x !== 'string' ? null : POST_ID.test(x.trim()) ? x.trim() : postShortcodeFromInput(x)));
    const wrong = parsed.flatMap((s, i) => (s === null ? [i + 1] : []));
    if (wrong.length > 0) {
      const where = wrong.slice(0, 10).join(', ') + (wrong.length > 10 ? ' e mais ' + (wrong.length - 10) : '');
      return bad(
        (wrong.length === 1 ? 'Entrada inválida na posição ' : 'Entradas inválidas nas posições ') + where + ' de items: use a URL do post ou reel ' +
          '(https://www.instagram.com/p/<shortcode>/, /reel/<shortcode>/), o shortcode ou o id do post.',
      );
    }
    target = { posts: [...new Set(parsed as string[])] };
  } else if (args.handle !== undefined) {
    const h = typeof args.handle === 'string' ? profileHandleFromInput(args.handle) : null;
    if (h === null) return bad('handle inválido: use "@handle", "handle" ou a URL do perfil (https://www.instagram.com/<handle>/).');
    target = { handle: h };
  } else {
    if (typeof args.job_id !== 'string' || !JOB_ID_PATTERN.test(args.job_id)) return bad('job_id é o id (uuid) de um job, como list_jobs mostra.');
    target = { jobId: args.job_id };
  }
  if (args.limit !== undefined) {
    if (target.posts) return bad('limit vale só com handle ou job_id (com items, vão todos os itens).');
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > DOWNLOAD_MAX_POSTS) {
      return bad('limit precisa ser um inteiro de 1 a ' + DOWNLOAD_MAX_POSTS + ' (padrão ' + DOWNLOAD_MAX_POSTS + ').');
    }
  }
  let types: DownloadType[] = [...DOWNLOAD_DEFAULT_TYPES];
  if (args.types !== undefined) {
    const t = Array.isArray(args.types) ? args.types : [];
    const unknown = t.filter((x) => !(DOWNLOAD_TYPES as readonly unknown[]).includes(x));
    if (t.length === 0 || unknown.length > 0) return bad('types é uma lista com ' + DOWNLOAD_TYPES.join(', ') + ' (padrão ' + DOWNLOAD_DEFAULT_TYPES.join(', ') + ').');
    types = DOWNLOAD_TYPES.filter((x) => t.includes(x));
  }
  const offset = args.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > DOWNLOAD_MAX_POSTS) {
    return bad('offset precisa ser um inteiro de 0 a ' + DOWNLOAD_MAX_POSTS + '.');
  }
  const w = args.wait_s ?? DOWNLOAD_WAIT_DEFAULT_S;
  if (typeof w !== 'number' || !(w >= 0 && w <= DOWNLOAD_WAIT_MAX_S)) return bad('wait_s vai de 0 a ' + DOWNLOAD_WAIT_MAX_S + ' segundos.');
  const params: JobParams = { ...target, ...(args.limit !== undefined ? { limit: args.limit } : {}), types };
  return { ok: true, params, offset, waitMs: Math.round(w * 1_000) };
}

/** JSON com as chaves em ordem (para comparar params). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v === 'object' && v !== null) {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical((v as Record<string, unknown>)[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

const ACTIVE_STATUSES = ['queued', 'running', 'waiting', 'paused'] as const;

/** Job 'download' ativo com os mesmos params (não pausado antes): acompanhar em vez de começar outro. */
async function findActive(client: DaemonClient, want: JobParams): Promise<{ job: JobView | null } | { error: CallToolResult }> {
  const r = await client.rpc(Method.job_list, { status: [...ACTIVE_STATUSES], fields: ['status', 'progress', 'params'], limit: COMPACT.maxLimit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = jobListResultSchema.safeParse(r.result);
  if (!parsed.success) return { error: invalid() };
  const key = canonical(want);
  const same = parsed.data.jobs.filter((j) => j.type === 'download' && canonical(j.params) === key);
  return { job: same.find((j) => j.status !== 'paused') ?? same[0] ?? null };
}

async function downloadList(client: DaemonClient, jobId: string, offset: number): Promise<{ ok: true; list: DownloadListResult } | { ok: false; result: CallToolResult }> {
  const r = await client.rpc(Method.download_list, { jobId, offset, limit: DOWNLOAD_LIST_MAX_LIMIT });
  if (!r.ok) return { ok: false, result: failure(r.error.code, r.error.message) };
  const parsed = downloadListResultSchema.safeParse(r.result);
  return parsed.success ? { ok: true, list: parsed.data } : { ok: false, result: invalid() };
}

/** Um post na resposta: shortcode (ou o id), status, código, pasta e arquivos (nome, bytes e o áudio dos vídeos). */
function postOut(p: DownloadPost): Record<string, unknown> {
  const o: Record<string, unknown> = p.shortcode !== null ? { shortcode: p.shortcode } : { postId: p.postId };
  o.status = p.status;
  if (p.code !== null) o.code = p.code;
  if (p.dir !== null) o.dir = p.dir;
  if (p.files.length > 0) o.files = p.files.map((f) => ({ name: f.name, bytes: f.bytes, ...(f.audio !== null ? { audio: f.audio } : {}) }));
  return o;
}

const num = (s: Record<string, unknown> | null | undefined, k: string): number => (typeof s?.[k] === 'number' ? (s[k] as number) : 0);
const COUNT_KEYS = ['posts', 'downloaded', 'skipped', 'nothingToDownload', 'partial', 'failed', 'files', 'filesSkipped', 'bytes', 'withoutAudio', 'silentAudio'] as const;

/** Dicas pelo resumo (números e códigos) e pelo estado do job. */
function hintsOf(job: JobView, summary: Record<string, unknown> | null | undefined, partial: boolean, reused: boolean, ffmpeg: string | null): string[] {
  const h: string[] = [];
  if (reused) h.push('Já havia um download com os mesmos parâmetros: download_media acompanhou esse job em vez de começar outro.');
  if (partial) {
    const jh = jobHint(job);
    if (jh) h.push(jh);
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      h.push('O download continua no job ' + job.id + ': chame download_media de novo com os mesmos parâmetros (acompanha o mesmo job) ou acompanhe com get_job.');
    }
  }
  const codes = (summary?.['codes'] ?? {}) as Record<string, number>;
  if ((codes['NOT_IN_DB'] ?? 0) > 0 || summary?.['code'] === 'NOT_IN_DB') {
    h.push(
      'NOT_IN_DB: o post (ou a conta, ou o job) não está no banco. Leia antes: list_posts com o handle do criador (muitos posts) ou get_post ' +
        '(avulsos), e chame download_media de novo. download_media nunca lê o Instagram para achar um post.',
    );
  }
  if (num(summary, 'nothingToDownload') > 0) {
    h.push(num(summary, 'nothingToDownload') + ' posts sem nada dos types pedidos (NOTHING_TO_DOWNLOAD: ex.: video numa imagem): peça outros types se quiser algo deles.');
  }
  if ((codes['PROBE_FAILED'] ?? 0) > 0) h.push('PROBE_FAILED: o ffprobe não leu o vídeo baixado (arquivo inválido); ele não ficou na pasta. Tente de novo mais tarde.');
  if ((codes['NO_MEDIA'] ?? 0) > 0) h.push('NO_MEDIA: carrossel sem os filhos no banco (veio da grade incompleto): get_post pelo shortcode completa; depois baixe de novo.');
  const expired = (codes['EXPIRED'] ?? 0) + (codes['EXPIRED_NOT_SEEN'] ?? 0) + (codes['EXPIRED_NO_HANDLE'] ?? 0);
  if (expired > 0) {
    h.push(
      expired + ' posts com URL vencida não foram baixados mesmo depois da releitura do criador (EXPIRED: venceu de novo; EXPIRED_NOT_SEEN: o ' +
        'post não reapareceu na grade do perfil; EXPIRED_NO_HANDLE: o dono não tem handle no banco). A releitura só lê a grade: reels ' +
        'escondidos da grade e filhos de carrossel que a grade não traz não voltam por ela; para esses poucos, get_post pelo shortcode ' +
        'atualiza as URLs (depois, download_media de novo). O que já está na pasta não precisa de URL.',
    );
  }
  const reread = summary?.['reread'] as { creators?: number } | undefined;
  if ((reread?.creators ?? 0) > 0) {
    h.push('URLs vencidas: ' + reread!.creators + ' criador(es) relidos no perfil pela conta (como list_posts, pelo governador de ritmo).');
  }
  if (ffmpeg === 'missing') h.push('ffmpeg/ffprobe não encontrados no WSL: o áudio dos vídeos não foi conferido nem juntado (instale com sudo apt install ffmpeg).');
  else if (num(summary, 'withoutAudio') > 0) h.push(num(summary, 'withoutAudio') + ' vídeos ficaram sem o áudio esperado (audio: missing nos arquivos).');
  if (num(summary, 'silentAudio') > 0) {
    h.push(num(summary, 'silentAudio') + ' vídeos sem som audível (audio: silent): o post diz que não tem áudio, ou a faixa de áudio que o Instagram pôs é muda.');
  }
  return h;
}

function answer(list: DownloadListResult, job: JobView, reused: boolean, offset: number): CallToolResult {
  const summary = list.job.summary ?? null;
  const partial = list.job.status !== 'done';
  const jobO: Record<string, unknown> = { id: job.id, status: list.job.status };
  if (reused) jobO.reused = true;
  if (partial) {
    if (job.pauseReason) jobO.pauseReason = job.pauseReason;
    if (job.errorCode) jobO.errorCode = job.errorCode;
    if (job.retryAt !== undefined && job.retryAt !== null) jobO.retryAt = iso(job.retryAt);
    if (list.job.progress) jobO.progress = list.job.progress;
  }
  const counts: Record<string, unknown> = {};
  if (summary !== null) {
    for (const k of COUNT_KEYS) counts[k] = num(summary, k);
    counts.reread = summary['reread'] ?? { creators: 0, posts: 0 };
    if (summary['codes'] && Object.keys(summary['codes'] as object).length > 0) counts.codes = summary['codes'];
  } else counts.posts = list.total;
  const hints = hintsOf({ ...job, ...list.job }, summary, partial, reused, list.ffmpeg);
  const posts = list.posts.map(postOut);
  const build = (n: number) => {
    const body: Record<string, unknown> = { library: list.library, ffmpeg: list.ffmpeg, job: jobO, counts, posts: posts.slice(0, n) };
    if (offset > 0 || offset + n < list.total) {
      body.truncated = { posts: { shown: n, of: list.total, ...(offset + n < list.total ? { nextOffset: offset + n } : {}) } };
    }
    if (hints.length > 0) body.hints = hints;
    return body;
  };
  return out(fitList(posts.length, build, DOWNLOAD_MAX_CHARS).text);
}

/** download_media: começa (ou acompanha) um job 'download' e responde com a pasta, o resumo e os arquivos por post. */
export async function downloadMediaHandler(client: DaemonClient, args: DownloadMediaArgs): Promise<CallToolResult> {
  try {
    const c = check(args);
    if (!c.ok) return c.result;
    const found = await findActive(client, c.params);
    if ('error' in found) return found.error;
    let job: JobView;
    let reused = false;
    if (found.job) {
      job = found.job;
      reused = true;
    } else {
      const started = await client.rpc(Method.job_start, { type: 'download', params: c.params });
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
    const got = await downloadList(client, job.id, c.offset);
    if (!got.ok) return got.result;
    return answer(got.list, job, reused, c.offset);
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

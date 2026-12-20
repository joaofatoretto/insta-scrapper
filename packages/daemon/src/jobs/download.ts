// Job 'download' (sessão 3.1, T3 e T4): baixa a mídia de posts que estão no banco para a biblioteca, direto do CDN, sem a
// conta (nada passa pelo governador nem pela extensão). Passos:
// 1. Resolve os alvos no banco: ids ou shortcodes (params.posts), os posts de um dono (params.handle, mais novos primeiro) ou o
//    resultado de um job (params.jobId). Alvo que não está no banco = falho NOT_IN_DB (o job não lê nada para isso).
// 2. Um post por passo (seus arquivos, 2 downloads por vez): media/post-download.ts. O que já está na pasta é pulado.
// 3. URLs vencidas: depois da 1ª passada, para cada criador com vencidos (uma vez por criador por job), o passo do job 'posts'
//    roda aqui dentro (cursor aninhado; itens e consultas vão no StepResult, gravados pelo runner com read_by e pelo governador
//    como no list_posts), com untilId = o vencido mais velho: a grade para ao passar dele. Depois, só os vencidos desse criador
//    são tentados de novo; vencido de novo = EXPIRED; não reapareceu = EXPIRED_NOT_SEEN; dono sem handle = EXPIRED_NO_HANDLE.
//    Nunca um get_post por post.
// Os passos de CDN não usam a aba (usesTab false: o runner não confere a conta); a releitura usa (conferida como sempre). O
// disjuntor vale para todos. Resumo só com números e códigos; o resultado por post (pastas e arquivos) fica no cursor e sai
// pelo método download_list.
import {
  DOWNLOAD_DEFAULT_TYPES, DOWNLOAD_FILE_KINDS, DOWNLOAD_MAX_POSTS, DOWNLOAD_TYPES, AUDIO_STATES, ErrorCode, JOB_ID_PATTERN, POSTS_MAX_LIMIT,
  profileHandle,
} from '@insta/shared';
import type { DownloadPost, DownloadPostStatus, DownloadType } from '@insta/shared';
import { z } from 'zod';
import { POST_ID_PATTERN, SHORTCODE_PATTERN } from '../db/store';
import type { PostRow } from '../db/store';
import { createMediaTools } from '../media/ffmpeg';
import type { MediaTools } from '../media/ffmpeg';
import { postDir, postFolder } from '../media/library';
import { createLimiter } from '../media/limiter';
import { downloadPost } from '../media/post-download';
import { postsJob, postsParamsSchema } from './posts';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

export const DOWNLOAD = 'download';

/** O que o job precisa do daemon (createDaemon monta com os padrões). */
export interface DownloadJobOptions {
  /** Pasta da biblioteca (absoluta): resolveLibraryDir. */
  libraryDir: string;
  /** ffmpeg/ffprobe (padrão createMediaTools()). */
  tools?: MediaTools;
  /** Lista branca das URLs do download (padrão isCdnUrl; testes: 127.0.0.1). */
  allowUrl?: (u: URL) => boolean;
  fetch?: typeof globalThis.fetch;
  /** Downloads ao mesmo tempo (padrão DOWNLOAD_CONCURRENCY). */
  concurrency?: number;
  /** Prazo de cada arquivo (ms). */
  fileTimeoutMs?: number;
}

const handleSchema = z.string().max(30).refine((h) => profileHandle(h) !== null, 'handle inválido').transform((h) => profileHandle(h)!);

export const downloadParamsSchema = z
  .object({
    /** Ids de post ou shortcodes (o MCP converte as URLs). */
    posts: z.array(z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/)).min(1).max(DOWNLOAD_MAX_POSTS).optional(),
    /** Os posts deste dono no banco, mais novos primeiro. */
    handle: handleSchema.optional(),
    /** Os posts do resultado deste job, na ordem dele. */
    jobId: z.string().regex(JOB_ID_PATTERN).optional(),
    /** Com handle ou jobId: quantos posts (padrão DOWNLOAD_MAX_POSTS). */
    limit: z.number().int().min(1).max(DOWNLOAD_MAX_POSTS).optional(),
    types: z.array(z.enum(DOWNLOAD_TYPES)).min(1).max(DOWNLOAD_TYPES.length).optional(),
  })
  .strict()
  .refine((p) => [p.posts, p.handle, p.jobId].filter((x) => x !== undefined).length === 1, 'um alvo: posts, handle ou jobId')
  .refine((p) => p.limit === undefined || p.posts === undefined, 'limit só com handle ou jobId');
export type DownloadParams = z.infer<typeof downloadParamsSchema>;

const count = z.number().int().nonnegative();
const ENTRY_STATUSES = ['pending', 'expired', 'downloaded', 'skipped', 'partial', 'failed'] as const;
const entrySchema = z.object({
  id: z.string().max(64).nullable(),
  sc: z.string().max(64).nullable(),
  owner: z.string().max(32).nullable(),
  st: z.enum(ENTRY_STATUSES),
  code: z.string().max(64).nullable(),
  /** Pasta do post na biblioteca. */
  d: z.string().max(64).nullable(),
  /** Arquivos da pasta (nome, tipo, bytes, áudio). */
  f: z.array(z.object({ n: z.string().max(64), k: z.enum(DOWNLOAD_FILE_KINDS), b: count, a: z.enum(AUDIO_STATES).nullable() })).max(500),
  /** Neste job: arquivos baixados, pulados (já na pasta), bytes e vídeos sem o áudio esperado. */
  nf: count,
  ns: count,
  by: count,
  wa: count,
  /** Vídeos baixados sem som audível ('silent'); opcional (cursores de antes). */
  sa: count.optional(),
});
type Entry = z.infer<typeof entrySchema>;

const cursorSchema = z.object({
  phase: z.enum(['pass', 'reread', 'retry', 'end']),
  library: z.string().min(1).max(4_096),
  ffmpeg: z.enum(['ok', 'missing']),
  types: z.array(z.enum(DOWNLOAD_TYPES)).min(1),
  posts: z.array(entrySchema).max(DOWNLOAD_MAX_POSTS),
  /** Próximo índice da 1ª passada. */
  next: count,
  /** Donos com vencidos que ainda serão relidos, na ordem. */
  creators: z.array(z.string().max(32)).max(DOWNLOAD_MAX_POSTS),
  /**
   * Releitura em andamento: o dono, os params do job posts (untilId = o vencido não fixado mais velho; null = só fixados vencidos,
   * que ficam no topo: limit de uma página) e o cursor dele (aninhado).
   */
  reread: z
    .object({ owner: z.string().max(32), handle: z.string().max(30), untilId: z.string().max(64).nullable(), limit: count, cursor: z.unknown() })
    .nullable(),
  /** Nova tentativa dos vencidos de um dono depois da releitura. */
  retry: z.object({ ids: z.array(z.string().max(64)).max(DOWNLOAD_MAX_POSTS), i: count }).nullable(),
  rereadCreators: count,
  rereadPosts: count,
  /** Código do job (NOT_IN_DB: handle ou job sem posts no banco). */
  code: z.string().max(64).nullable(),
});
type Cursor = z.infer<typeof cursorSchema>;

const pkOf = (id: string): bigint => BigInt(id.split('_')[0]!);
/** Releitura só com fixados vencidos (ficam no topo): uma página da grade. */
const REREAD_PINNED_LIMIT = 12;
/** Params do job posts da releitura. */
const rereadParams = (handle: string, untilId: string | null, limit: number) => ({
  handle, kind: 'posts' as const, limit, ...(untilId !== null ? { untilId } : {}),
});
const DONE_STATUSES: readonly Entry['st'][] = ['downloaded', 'skipped', 'partial', 'failed'];

function entryOf(row: PostRow): Entry {
  return { id: row.id, sc: row.shortcode, owner: row.owner_id, st: 'pending', code: null, d: postFolder(row), f: [], nf: 0, ns: 0, by: 0, wa: 0 };
}
const missing = (id: string | null, sc: string | null): Entry => ({
  id, sc, owner: null, st: 'failed', code: 'NOT_IN_DB', d: null, f: [], nf: 0, ns: 0, by: 0, wa: 0,
});

/** Os alvos no banco, na ordem; repetidos saem uma vez. */
function resolveTargets(ctx: StepContext, p: DownloadParams): { posts: Entry[]; code: string | null } {
  const seen = new Set<string>();
  const posts: Entry[] = [];
  const add = (row: PostRow) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    posts.push(entryOf(row));
  };
  const limit = p.limit ?? DOWNLOAD_MAX_POSTS;
  if (p.posts) {
    for (const input of new Set(p.posts)) {
      // Id ('<pk>_<dono>'), pk sozinho (só dígitos: procurado como id, depois pelo pk) ou shortcode.
      const idLike = POST_ID_PATTERN.test(input);
      const row =
        (idLike ? ctx.read.getPost(input) ?? ctx.read.postByPk(input) : null) ??
        (SHORTCODE_PATTERN.test(input) ? ctx.read.postsByShortcodes([input])[0] ?? null : null);
      if (row) add(row);
      else posts.push(idLike ? missing(input, null) : missing(null, input));
    }
    return { posts, code: null };
  }
  let rows: PostRow[] = [];
  if (p.handle !== undefined) {
    const owner = ctx.read.usersByUsername(p.handle)[0];
    rows = owner ? ctx.read.postsOfOwner(owner.id, limit) : [];
  } else if (p.jobId !== undefined) {
    rows = ctx.read.jobPosts(p.jobId, { limit });
  }
  for (const r of rows.slice(0, limit)) add(r);
  return { posts, code: posts.length === 0 ? 'NOT_IN_DB' : null };
}

function progressOf(c: Cursor) {
  return { done: c.posts.filter((e) => DONE_STATUSES.includes(e.st)).length, total: c.posts.length, unit: 'posts' };
}

/** Resumo: só números e códigos. */
function summaryOf(c: Cursor): Record<string, unknown> {
  const by = (st: Entry['st']) => c.posts.filter((e) => e.st === st).length;
  const sum = (k: 'nf' | 'ns' | 'by' | 'wa' | 'sa') => c.posts.reduce((s, e) => s + (e[k] ?? 0), 0);
  const codes: Record<string, number> = {};
  for (const e of c.posts) if (e.code !== null && (e.st === 'failed' || e.st === 'partial')) codes[e.code] = (codes[e.code] ?? 0) + 1;
  return {
    posts: c.posts.length,
    downloaded: by('downloaded'),
    // Pulados = tudo já estava na pasta; os posts sem nada dos tipos pedidos contam à parte.
    skipped: c.posts.filter((e) => e.st === 'skipped' && e.code === null).length,
    nothingToDownload: c.posts.filter((e) => e.st === 'skipped' && e.code === 'NOTHING_TO_DOWNLOAD').length,
    partial: by('partial'),
    failed: by('failed'),
    files: sum('nf'),
    filesSkipped: sum('ns'),
    bytes: sum('by'),
    reread: { creators: c.rereadCreators, posts: c.rereadPosts },
    withoutAudio: sum('wa'),
    silentAudio: sum('sa'),
    ffmpeg: c.ffmpeg,
    types: c.types,
    codes,
    ...(c.code !== null ? { code: c.code } : {}),
  };
}

/** O resultado por post, para download_list (caminhos absolutos). null = cursor ausente ou fora do formato. */
export function downloadEntries(cursor: unknown): { library: string; ffmpeg: 'ok' | 'missing'; posts: DownloadPost[] } | null {
  const parsed = cursorSchema.safeParse(cursor);
  if (!parsed.success) return null;
  const c = parsed.data;
  const posts = c.posts.map((e): DownloadPost => {
    const status: DownloadPostStatus = e.st === 'expired' ? 'pending' : e.st;
    let dir: string | null = null;
    if (e.d !== null && e.id !== null) {
      try {
        dir = postDir(c.library, e.d);
      } catch {
        dir = null;
      }
    }
    return {
      postId: e.id, shortcode: e.sc, status, code: e.st === 'expired' ? 'EXPIRED' : e.code, dir,
      files: e.f.map((f) => ({ name: f.n, kind: f.k, bytes: f.b, audio: f.a })),
    };
  });
  return { library: c.library, ffmpeg: c.ffmpeg, posts };
}

/** Cria o tipo de job 'download' com a pasta da biblioteca e as ferramentas. */
export function createDownloadJob(opts: DownloadJobOptions): JobType<DownloadParams> {
  const tools = opts.tools ?? createMediaTools();
  const limiter = createLimiter(opts.concurrency);

  /** Baixa um post (passada ou nova tentativa). retry: vencido de novo é falha (EXPIRED), não volta à fila. */
  async function runPost(ctx: StepContext, c: Cursor, e: Entry, retry: boolean): Promise<void> {
    const row = e.id !== null ? ctx.read.getPost(e.id) : null;
    if (!row) {
      Object.assign(e, { st: 'failed', code: 'NOT_IN_DB' });
      return;
    }
    const status = await tools.check();
    c.ffmpeg = status.ffmpeg && status.ffprobe ? 'ok' : 'missing';
    const out = await downloadPost(row, ctx.read.getMedia(row.id), c.types, {
      library: c.library, tools, status, limiter, signal: ctx.signal, now: () => ctx.now(),
      allowUrl: opts.allowUrl, fetch: opts.fetch, timeoutMs: opts.fileTimeoutMs, ignoreExpiredDash: retry,
    });
    e.d = out.folder;
    e.f = out.files.map((f) => ({ n: f.name, k: f.kind, b: f.bytes, a: f.audio }));
    e.nf += out.downloaded;
    e.by += out.bytes;
    e.wa += out.withoutAudio;
    e.sa = (e.sa ?? 0) + out.silentAudio;
    // Na nova tentativa, o que a 1ª passada já contou como pulado não conta de novo.
    if (!retry) e.ns += out.skipped;
    if (out.expired && !retry) {
      Object.assign(e, { st: 'expired', code: 'EXPIRED' });
      return;
    }
    if (out.nothing) {
      Object.assign(e, { st: 'skipped', code: 'NOTHING_TO_DOWNLOAD' });
      return;
    }
    // Pedidos que estão na pasta agora (na nova tentativa, os da 1ª passada contam como pulados).
    const ok = out.downloaded + out.skipped;
    if (out.failures.length === 0) Object.assign(e, { st: e.nf > 0 ? 'downloaded' : 'skipped', code: null });
    else Object.assign(e, { st: ok > 0 ? 'partial' : 'failed', code: out.failures[0]! });
  }

  /** Próximo criador com vencidos: prepara a releitura (ou marca os dele como falhos sem handle). Nenhum = fim. */
  function nextCreator(ctx: StepContext, c: Cursor): void {
    c.reread = null;
    c.retry = null;
    while (c.creators.length > 0) {
      const owner = c.creators.shift()!;
      const expired = c.posts.filter((e) => e.st === 'expired' && e.owner === owner && e.id !== null);
      if (expired.length === 0) continue;
      // A parada é o vencido NÃO fixado mais velho: os fixados ficam no topo da grade fora da ordem (um fixado velho como parada
      // encerraria a releitura no topo). Só fixados vencidos: uma página basta.
      const unpinned = expired.filter((e) => ctx.read.getPost(e.id!)?.is_pinned !== 1);
      const oldest = unpinned.length > 0 ? unpinned.reduce((a, b) => (pkOf(b.id!) < pkOf(a.id!) ? b : a)).id! : null;
      const limit = oldest !== null ? POSTS_MAX_LIMIT : REREAD_PINNED_LIMIT;
      const handle = ctx.read.getUser(owner)?.username ?? null;
      const params = handle !== null ? postsParamsSchema.safeParse(rereadParams(handle, oldest, limit)) : null;
      if (!params?.success) {
        for (const e of expired) Object.assign(e, { st: e.nf + e.ns > 0 ? 'partial' : 'failed', code: 'EXPIRED_NO_HANDLE' });
        continue;
      }
      c.reread = { owner, handle: params.data.handle, untilId: oldest, limit, cursor: null };
      c.rereadCreators++;
      c.rereadPosts += expired.length;
      c.phase = 'reread';
      return;
    }
    c.phase = 'end';
  }

  /** Fim da 1ª passada: os vencidos sem dono não têm como ser relidos; os outros vão para a fila de releitura por criador. */
  function afterPass(ctx: StepContext, c: Cursor): void {
    const expired = c.posts.filter((e) => e.st === 'expired');
    for (const e of expired) {
      if (e.owner === null) Object.assign(e, { st: e.nf + e.ns > 0 ? 'partial' : 'failed', code: 'EXPIRED_NO_HANDLE' });
      else if (!c.creators.includes(e.owner)) c.creators.push(e.owner);
    }
    nextCreator(ctx, c);
  }

  return {
    type: DOWNLOAD,
    paramsSchema: downloadParamsSchema as unknown as z.ZodType<DownloadParams>,
    usesTab(cursor) {
      return (cursor as { phase?: unknown } | null)?.phase === 'reread';
    },
    async step(ctx, job): Promise<StepResult> {
      const p = job.params;
      if (job.cursor === null || job.cursor === undefined) {
        const t = resolveTargets(ctx, p);
        // Confere o ffmpeg de novo a cada job (instalado ou removido com o daemon no ar); os passos seguintes usam este resultado.
        const status = await tools.check(true);
        const c: Cursor = {
          phase: 'pass', library: opts.libraryDir, ffmpeg: status.ffmpeg && status.ffprobe ? 'ok' : 'missing',
          types: [...new Set<DownloadType>(p.types ?? DOWNLOAD_DEFAULT_TYPES)], posts: t.posts, next: 0, creators: [], reread: null, retry: null,
          rereadCreators: 0, rereadPosts: 0, code: t.code,
        };
        if (!c.posts.some((e) => e.st === 'pending')) c.phase = 'end';
        return finish(c);
      }
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      const c = structuredClone(parsed.data) as Cursor;
      let items: JobItem[] = [];
      let lookups: ProfileLookup[] = [];
      if (c.phase === 'pass') {
        while (c.next < c.posts.length && c.posts[c.next]!.st !== 'pending') c.next++;
        const e = c.posts[c.next];
        if (e) {
          await runPost(ctx, c, e, false);
          c.next++;
        }
        if (c.next >= c.posts.length) afterPass(ctx, c);
      } else if (c.phase === 'reread' && c.reread !== null) {
        const rr = c.reread;
        const params = postsParamsSchema.parse(rereadParams(rr.handle, rr.untilId, rr.limit));
        const r = await postsJob.step(ctx, { id: job.id, params, cursor: rr.cursor });
        rr.cursor = r.cursor ?? null;
        items = r.items ?? [];
        lookups = r.lookups ?? [];
        if (r.done) {
          // Os coletados na releitura (pelo pk): só estes têm URL nova para tentar de novo.
          const got = new Set(
            ((r.cursor as { posts?: { id?: unknown }[] } | null)?.posts ?? [])
              .map((x) => (typeof x?.id === 'string' && POST_ID_PATTERN.test(x.id) ? pkOf(x.id) : null))
              .filter((x): x is bigint => x !== null),
          );
          const ids: string[] = [];
          for (const e of c.posts) {
            if (e.st !== 'expired' || e.owner !== rr.owner || e.id === null) continue;
            if (got.has(pkOf(e.id))) ids.push(e.id);
            else Object.assign(e, { st: e.nf + e.ns > 0 ? 'partial' : 'failed', code: 'EXPIRED_NOT_SEEN' });
          }
          if (ids.length > 0) {
            c.reread = null;
            c.retry = { ids, i: 0 };
            c.phase = 'retry';
          } else nextCreator(ctx, c);
        }
      } else if (c.phase === 'retry' && c.retry !== null) {
        const id = c.retry.ids[c.retry.i];
        const e = c.posts.find((x) => x.id === id && x.st === 'expired');
        if (e) await runPost(ctx, c, e, true);
        c.retry.i++;
        if (c.retry.i >= c.retry.ids.length) nextCreator(ctx, c);
      } else c.phase = 'end';
      return finish(c, items, lookups);
    },
  };

  function finish(c: Cursor, items: JobItem[] = [], lookups: ProfileLookup[] = []): StepResult {
    return {
      cursor: c,
      progress: progressOf(c),
      ...(items.length > 0 ? { items } : {}),
      ...(lookups.length > 0 ? { lookups } : {}),
      ...(c.phase === 'end' ? { done: summaryOf(c) } : {}),
    };
  }
}

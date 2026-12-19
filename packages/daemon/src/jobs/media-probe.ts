// Job de diagnóstico 'media_probe' (só leitura, sessão 1.6): abre posts e reels pela URL, um por passo (navigate, que pede
// licença de page_view ao governador), e acha o post no buffer da captura da página: pela entrada 'embedded' (JSON
// embutido no HTML de uma carga do zero: mediaInfo em /p/<sc>/, clipsFeed em /reels/<sc>/) ou por uma resposta de rede
// (navegação pela SPA, por clique, ou a aba já no destino). Grava o post e o dono. Nenhum clique de ação, DM, seguir ou
// curtir. Sem tool MCP: começa pelo /rpc (job_start). O resumo só tem contagens; post não achado conta e o job segue.
import { ErrorCode, navigableUrl, navigateResultSchema, netResponsesResultSchema, netWaitResultSchema } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import { z } from 'zod';
import { SHORTCODE_PATTERN } from '../db/store';
import { JobInterrupt } from './types';
import type { JobItem, JobType, StepContext, StepResult } from './types';

export const MEDIA_PROBE = 'media_probe';
/** URLs por job. */
export const MEDIA_PROBE_MAX_URLS = 10;
/** Quanto esperar o post aparecer no buffer da página depois da navegação (soma das esperas sem resposta nova). */
export const MEDIA_WAIT_MS = 20_000;
/** Cada net_wait espera no máximo isto (a espera total é feita em fatias, relendo o buffer entre elas). */
const WAIT_SLICE_MS = 5_000;
/** Teto de net_wait sem resposta nova (TIMEOUT) por URL: MEDIA_WAIT_MS em fatias de WAIT_SLICE_MS. */
const MAX_WAIT_TIMEOUTS = Math.ceil(MEDIA_WAIT_MS / WAIT_SLICE_MS);
/** Teto de rodadas (ler o buffer e esperar) por URL, para uma página que não para de baixar outras coisas. */
const MAX_ROUNDS = 40;
/** Lotes de net_responses por leitura do buffer. */
const MAX_SCAN_BATCHES = 20;

const HANDLE = /^[A-Za-z0-9._]{1,30}$/;
const ORIGIN = 'https://www.instagram.com';

export interface MediaTarget {
  kind: 'post' | 'reel';
  shortcode: string;
  /**
   * URL para o navigate: post = https://www.instagram.com/p/<sc>/; reel = https://www.instagram.com/reels/<sc>/ (o
   * Instagram redireciona /reel/<sc>/ para /reels/<sc>/, e o navigate dá TIMEOUT no redirecionamento: registro da 1.3).
   */
  url: string;
}

/** Post ou reel de uma URL do Instagram (/p/<sc>/, /<handle>/p/<sc>/, /reel/<sc>/, /reels/<sc>/), ou null. */
export function mediaTarget(raw: string): MediaTarget | null {
  const nav = navigableUrl(raw);
  if (nav === null) return null;
  const segs = new URL(nav).pathname.split('/').filter((s) => s !== '');
  let kind: MediaTarget['kind'] | null = null;
  let shortcode: string | undefined;
  if (segs.length === 2 && segs[0] === 'p') [kind, shortcode] = ['post', segs[1]];
  else if (segs.length === 3 && HANDLE.test(segs[0]!) && segs[1] === 'p') [kind, shortcode] = ['post', segs[2]];
  else if (segs.length === 2 && (segs[0] === 'reel' || segs[0] === 'reels')) [kind, shortcode] = ['reel', segs[1]];
  if (kind === null || shortcode === undefined || !SHORTCODE_PATTERN.test(shortcode)) return null;
  return { kind, shortcode, url: ORIGIN + (kind === 'post' ? '/p/' : '/reels/') + shortcode + '/' };
}

export const mediaProbeParamsSchema = z
  .object({
    urls: z
      .array(z.string().max(2_048).refine((u) => mediaTarget(u) !== null, 'URL de post ou reel do instagram.com'))
      .min(1)
      .max(MEDIA_PROBE_MAX_URLS),
  })
  .strict();
export type MediaProbeParams = z.infer<typeof mediaProbeParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({ i: count, read: count, embedded: count, network: count, missing: count, warnings: count });
type Cursor = z.infer<typeof cursorSchema>;
const START: Cursor = { i: 0, read: 0, embedded: 0, network: 0, missing: 0, warnings: 0 };

interface Found {
  post: Post;
  source: 'embedded' | 'network';
  warnings: number;
}

/** O post com o shortcode numa entrada do buffer (embutida ou de rede), ou null. Só olha tipos que trazem posts. */
export function postInEntry(e: NetEntry, shortcode: string): Found | null {
  const p = parseNetEntry(e);
  if (!p) return null;
  let posts: Post[];
  if (p.kind === 'mediaInfo') posts = p.result.value ? [p.result.value] : [];
  else if (p.kind === 'clipsFeed' || p.kind === 'clips' || p.kind === 'timeline' || p.kind === 'keywordSearch') posts = p.result.value?.items ?? [];
  else return null;
  const post = posts.find((x) => x.shortcode === shortcode);
  if (!post) return null;
  return { post, source: e.kind === 'embedded' ? 'embedded' : 'network', warnings: p.result.warnings.length };
}

async function bufferEnd(ctx: StepContext): Promise<{ pageId: string; nextSeq: number }> {
  const r = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }));
  if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return { pageId: r.data.pageId, nextSeq: r.data.nextSeq };
}

/**
 * Navega e devolve a página e o cursor de onde procurar: carga nova (location) = desde o começo do buffer da página nova;
 * pela SPA (click) = só o que chegou depois da marca; 'already' = a página inteira (o post já foi baixado antes).
 * TIMEOUT do navigate (ex.: um redirecionamento que a extensão não reconhece como chegada) = procura na página atual.
 */
async function navigateTo(ctx: StepContext, url: string): Promise<{ pageId: string; afterSeq: number }> {
  const mark = await bufferEnd(ctx);
  try {
    const nav = navigateResultSchema.safeParse(await ctx.call('navigate', { url }));
    if (!nav.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (nav.data.method === 'already' || nav.data.pageId !== mark.pageId) return { pageId: nav.data.pageId, afterSeq: 0 };
    return { pageId: nav.data.pageId, afterSeq: mark.nextSeq };
  } catch (err) {
    if (!(err instanceof JobInterrupt && err.code === ErrorCode.TIMEOUT)) throw err;
    const now = await bufferEnd(ctx);
    return now.pageId === mark.pageId ? { pageId: now.pageId, afterSeq: mark.nextSeq } : { pageId: now.pageId, afterSeq: 0 };
  }
}

/** Procura o post no buffer da página (lê o que há, espera o próximo e lê de novo) até achar ou o prazo. */
async function findPost(ctx: StepContext, t: MediaTarget): Promise<Found | null> {
  const at = await navigateTo(ctx, t.url);
  let after = at.afterSeq;
  const deadline = ctx.now() + MEDIA_WAIT_MS;
  let timeouts = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    for (let b = 0; b < MAX_SCAN_BATCHES; b++) {
      const r = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: after, pageId: at.pageId, limit: 200 }));
      if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
      // A aba foi para outra página: o post desta não vai mais chegar.
      if (r.data.pageId !== at.pageId) return null;
      for (const e of r.data.entries) {
        const hit = postInEntry(e, t.shortcode);
        if (hit) return hit;
      }
      after = Math.max(after, r.data.nextSeq);
      if (!r.data.truncated) break;
    }
    const left = deadline - ctx.now();
    if (left <= 0 || timeouts >= MAX_WAIT_TIMEOUTS) return null;
    try {
      // Qualquer resposta nova: a próxima rodada a lê do buffer (junto com as que chegarem até lá).
      const w = netWaitResultSchema.safeParse(
        await ctx.call('net_wait', { filter: {}, afterSeq: after, pageId: at.pageId, timeoutMs: Math.max(1, Math.min(left, WAIT_SLICE_MS)) }),
      );
      if (!w.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    } catch (err) {
      if (!(err instanceof JobInterrupt && err.code === ErrorCode.TIMEOUT)) throw err;
      timeouts++;
    }
  }
  return null;
}

/** Só contagens: nada do conteúdo. Posts e usuários distintos o runner acrescenta do banco (summary.items e summary.media). */
function summaryOf(c: Cursor): Record<string, unknown> {
  return { urls: c.i, read: c.read, embedded: c.embedded, network: c.network, missing: c.missing, warnings: c.warnings };
}

export const mediaProbeJob: JobType<MediaProbeParams> = {
  type: MEDIA_PROBE,
  paramsSchema: mediaProbeParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const parsed = job.cursor === null || job.cursor === undefined ? { success: true as const, data: START } : cursorSchema.safeParse(job.cursor);
    if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
    const c = parsed.data;
    const urls = job.params.urls;
    const t = urls[c.i] !== undefined ? mediaTarget(urls[c.i]!) : null;
    if (t === null) throw new JobInterrupt(ErrorCode.BAD_REQUEST);
    const found = await findPost(ctx, t);
    const next: Cursor = {
      i: c.i + 1,
      read: c.read + (found ? 1 : 0),
      embedded: c.embedded + (found?.source === 'embedded' ? 1 : 0),
      network: c.network + (found?.source === 'network' ? 1 : 0),
      missing: c.missing + (found ? 0 : 1),
      warnings: c.warnings + (found?.warnings ?? 0),
    };
    const items: JobItem[] = [];
    if (found) {
      if (found.post.owner?.id) items.push({ kind: 'user', user: found.post.owner });
      items.push({ kind: 'post', post: found.post });
    }
    return {
      cursor: next,
      progress: { done: next.i, total: urls.length, unit: 'urls' },
      items,
      ...(next.i >= urls.length ? { done: summaryOf(next) } : {}),
    };
  },
};

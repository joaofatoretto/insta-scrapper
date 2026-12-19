// Job de diagnóstico 'media_probe' (só leitura, sessão 1.6): abre posts e reels pela URL, um por passo (navigate, que pede
// licença de page_view ao governador), e acha o post no buffer da captura da página: pela entrada 'embedded' (JSON
// embutido no HTML de uma carga do zero: mediaInfo em /p/<sc>/, clipsFeed em /reels/<sc>/) ou por uma resposta de rede
// (navegação pela SPA, por clique, ou a aba já no destino). Grava o post e o dono. Nenhum clique de ação, DM, seguir ou
// curtir. Sem tool MCP: começa pelo /rpc (job_start). O resumo só tem contagens; post não achado conta e o job segue.
import { ErrorCode, navigableUrl, postRefFromInput } from '@insta/shared';
import { z } from 'zod';
import { SHORTCODE_PATTERN } from '../db/store';
import { findPost, navigateTo } from './capture';
import { JobInterrupt } from './types';
import type { JobItem, JobType, StepContext, StepResult } from './types';

export const MEDIA_PROBE = 'media_probe';
/** URLs por job. */
export const MEDIA_PROBE_MAX_URLS = 10;
export { MEDIA_WAIT_MS, postInEntry } from './capture';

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

/**
 * Post ou reel de uma URL navegável do Instagram (/p/<sc>/, /<handle>/p/<sc>/, /reel/<sc>/, /reels/<sc>/ e, desde a 2.3,
 * /<handle>/reel/<sc>/), ou null. A leitura do caminho é a de get_post (postRefFromInput); aqui a URL inteira precisa ser
 * navegável (https://www.instagram.com/...): shortcode puro ou URL sem esquema não valem.
 */
export function mediaTarget(raw: string): MediaTarget | null {
  const nav = navigableUrl(raw);
  if (nav === null) return null;
  const ref = postRefFromInput(nav);
  if (ref === null || !SHORTCODE_PATTERN.test(ref.shortcode)) return null;
  return { kind: ref.kind, shortcode: ref.shortcode, url: ORIGIN + (ref.kind === 'post' ? '/p/' : '/reels/') + ref.shortcode + '/' };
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
    const found = await findPost(ctx, await navigateTo(ctx, t.url), t.shortcode);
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

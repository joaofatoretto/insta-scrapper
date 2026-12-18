// Job de diagnóstico 'profile_probe' (só leitura): abre um perfil pela aba (navigate, governado) e lê o que a página baixa
// (PolarisProfilePageContentQuery e PolarisProfilePostsQuery; com reelsTab, a aba Reels e PolarisProfileReelsTabContentQuery),
// normaliza com os parsers de packages/shared/src/ig e grava perfil e posts. Nenhum clique de ação, nenhuma DM, seguir ou
// curtir. Sem tool MCP: começa pelo /rpc (job_start). O resumo só tem contagens.
import {
  ErrorCode, navigableUrl, navigateResultSchema, netResponsesResultSchema, netWaitResultSchema, pageRouteOf,
} from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { Post, User } from '@insta/shared/ig';
import { z } from 'zod';
import { JobInterrupt } from './types';
import type { JobItem, JobType, StepContext, StepResult } from './types';

export const PROFILE_PROBE = 'profile_probe';

const HANDLE = /^[A-Za-z0-9._]{1,30}$/;
/** Espera pela consulta do perfil (a página nova costuma trazê-la em poucos segundos). */
const PROFILE_WAIT_MS = 20_000;
/** Espera pela grade, depois do perfil (vêm juntas). */
const POSTS_WAIT_MS = 10_000;
/** Lotes de net_responses ao procurar no buffer da página (consulta em cache do Relay não refaz o pedido). */
const MAX_SCAN_BATCHES = 20;

/** URL base do perfil (https://www.instagram.com/<handle>/), ou null se não for uma URL de perfil navegável. */
export function profileBaseUrl(raw: string): string | null {
  const nav = navigableUrl(raw);
  if (nav === null || pageRouteOf(nav) !== 'profile') return null;
  const handle = new URL(nav).pathname.split('/').filter((s) => s !== '')[0];
  if (handle === undefined || !HANDLE.test(handle)) return null;
  return 'https://www.instagram.com/' + handle + '/';
}

export const profileProbeParamsSchema = z
  .object({
    url: z.string().max(2_048).refine((u) => profileBaseUrl(u) !== null, 'URL de perfil do instagram.com'),
    reelsTab: z.boolean().optional(),
  })
  .strict();
export type ProfileProbeParams = z.infer<typeof profileProbeParamsSchema>;

const cursorSchema = z.object({
  stage: z.enum(['reels']),
  pages: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  profile: z.boolean(),
  timeline: z.boolean(),
  userId: z.string().nullable(),
});
type Cursor = z.infer<typeof cursorSchema>;

/** Marca o fim do buffer, navega e devolve o cursor da captura para ler só o que chegar depois. */
async function navigateFresh(ctx: StepContext, url: string): Promise<{ pageId: string; afterSeq: number }> {
  const mark = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }));
  if (!mark.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  const nav = navigateResultSchema.safeParse(await ctx.call('navigate', { url }));
  if (!nav.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return nav.data.pageId === mark.data.pageId ? { pageId: nav.data.pageId, afterSeq: mark.data.nextSeq } : { pageId: nav.data.pageId, afterSeq: 0 };
}

/** Primeira resposta com o friendly name depois do cursor; null no TIMEOUT (a página não pediu: cache). */
async function waitFor(ctx: StepContext, friendlyName: string, at: { pageId: string; afterSeq: number }, timeoutMs: number): Promise<NetEntry | null> {
  try {
    const r = netWaitResultSchema.safeParse(
      await ctx.call('net_wait', { filter: { friendlyName }, afterSeq: at.afterSeq, pageId: at.pageId, timeoutMs }),
    );
    if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    return r.data.entry;
  } catch (err) {
    if (err instanceof JobInterrupt && err.code === ErrorCode.TIMEOUT) return null;
    throw err;
  }
}

/** Última resposta com o friendly name no buffer da página que passa em accept (para quando a consulta veio do cache). */
async function latestInBuffer(ctx: StepContext, pageId: string, friendlyName: string, accept: (e: NetEntry) => boolean): Promise<NetEntry | null> {
  let afterSeq = 0;
  let found: NetEntry | null = null;
  for (let i = 0; i < MAX_SCAN_BATCHES; i++) {
    const r = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq, pageId, limit: 200 }));
    if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (r.data.pageId !== pageId) return null;
    for (const e of r.data.entries) if (e.friendlyName === friendlyName && accept(e)) found = e;
    afterSeq = r.data.nextSeq;
    if (!r.data.truncated) break;
  }
  return found;
}

function profileOf(e: NetEntry | null): { user: User | null; warnings: number } {
  const p = e ? parseNetEntry(e) : null;
  if (!p || p.kind !== 'profile') return { user: null, warnings: 0 };
  return { user: p.result.value, warnings: p.result.warnings.length };
}

function postsOf(e: NetEntry | null, kind: 'timeline' | 'clips'): { posts: Post[] | null; warnings: number } {
  const p = e ? parseNetEntry(e) : null;
  if (!p || p.kind !== kind) return { posts: null, warnings: 0 };
  return { posts: p.result.value?.items ?? null, warnings: p.result.warnings.length };
}

/**
 * A página (grade ou aba Reels) é deste perfil: vazia, ou com ao menos um post dele. Posts de colaboração/coautoria vêm
 * com outro dono e entram também (cada um gravado com o dono real). Nenhum post do perfil = resposta de outro perfil
 * (velha, no buffer), que fica de fora.
 */
export function pageOf(posts: Post[] | null, userId: string): boolean {
  return posts !== null && (posts.length === 0 || posts.some((p) => p.owner?.id === userId));
}

const sameHandle = (u: User | null, handle: string) => u !== null && u.username !== null && u.username.toLowerCase() === handle.toLowerCase();

async function profileStage(ctx: StepContext, base: string, reelsTab: boolean): Promise<StepResult> {
  const handle = new URL(base).pathname.split('/').filter((s) => s !== '')[0]!;
  const at = await navigateFresh(ctx, base);
  let prof = profileOf(await waitFor(ctx, 'PolarisProfilePageContentQuery', at, PROFILE_WAIT_MS));
  if (!sameHandle(prof.user, handle)) {
    // Cache do Relay (perfil já visto nesta página): procura no buffer a última resposta deste perfil.
    prof = profileOf(await latestInBuffer(ctx, at.pageId, 'PolarisProfilePageContentQuery', (e) => sameHandle(profileOf(e).user, handle)));
  }
  const user = sameHandle(prof.user, handle) ? prof.user : null;
  // Sem o perfil não há o que gravar: o job falha com TIMEOUT (a página não trouxe a consulta).
  if (user === null) throw new JobInterrupt(ErrorCode.TIMEOUT);
  let tl = postsOf(await waitFor(ctx, 'PolarisProfilePostsQuery', at, POSTS_WAIT_MS), 'timeline');
  const ownedBy = (posts: Post[] | null) => pageOf(posts, user.id ?? '');
  if (!ownedBy(tl.posts)) {
    tl = postsOf(await latestInBuffer(ctx, at.pageId, 'PolarisProfilePostsQuery', (e) => ownedBy(postsOf(e, 'timeline').posts)), 'timeline');
  }
  const posts = ownedBy(tl.posts) ? tl.posts! : [];
  const items: JobItem[] = [{ kind: 'user', user }, ...posts.map((post) => ({ kind: 'post' as const, post }))];
  const cursor: Cursor = {
    stage: 'reels',
    pages: 1,
    warnings: prof.warnings + (posts.length > 0 ? tl.warnings : 0),
    profile: true,
    timeline: posts.length > 0,
    userId: user.id,
  };
  const total = reelsTab ? 2 : 1;
  return {
    cursor,
    progress: { done: 1, total, unit: 'páginas' },
    items,
    ...(reelsTab ? {} : { done: summaryOf(cursor, null) }),
  };
}

async function reelsStage(ctx: StepContext, base: string, c: Cursor): Promise<StepResult> {
  const at = await navigateFresh(ctx, base + 'reels/');
  const ownedBy = (posts: Post[] | null) => c.userId === null ? posts !== null : pageOf(posts, c.userId);
  let clips = postsOf(await waitFor(ctx, 'PolarisProfileReelsTabContentQuery', at, PROFILE_WAIT_MS), 'clips');
  if (!ownedBy(clips.posts)) {
    clips = postsOf(await latestInBuffer(ctx, at.pageId, 'PolarisProfileReelsTabContentQuery', (e) => ownedBy(postsOf(e, 'clips').posts)), 'clips');
  }
  const posts = ownedBy(clips.posts) ? clips.posts! : [];
  const next: Cursor = {
    ...c,
    pages: c.pages + 1,
    warnings: c.warnings + (posts.length > 0 ? clips.warnings : 0),
  };
  return {
    cursor: next,
    progress: { done: 2, total: 2, unit: 'páginas' },
    items: posts.map((post) => ({ kind: 'post' as const, post })),
    done: summaryOf(next, posts.length > 0),
  };
}

/**
 * Só contagens e flags: nada do conteúdo. Usuários, posts (distintos: a aba Reels repete posts da grade) e mídias distintas
 * o runner acrescenta do banco (summary.items e summary.media).
 */
function summaryOf(c: Cursor, reels: boolean | null): Record<string, unknown> {
  return {
    pages: c.pages,
    warnings: c.warnings,
    profile: c.profile,
    timeline: c.timeline,
    ...(reels !== null ? { reels } : {}),
  };
}

export const profileProbeJob: JobType<ProfileProbeParams> = {
  type: PROFILE_PROBE,
  paramsSchema: profileProbeParamsSchema,
  async step(ctx, job) {
    const base = profileBaseUrl(job.params.url);
    if (base === null) throw new JobInterrupt(ErrorCode.BAD_REQUEST);
    if (job.cursor === null || job.cursor === undefined) return profileStage(ctx, base, job.params.reelsTab === true);
    const c = cursorSchema.safeParse(job.cursor);
    if (!c.success) throw new JobInterrupt(ErrorCode.INTERNAL);
    return reelsStage(ctx, base, c.data);
  },
};

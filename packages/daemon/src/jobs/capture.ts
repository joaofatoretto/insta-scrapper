// Ajudantes de captura dos jobs de leitura (profile_probe, profile e posts): navegar marcando o buffer da página, esperar
// uma consulta pelo friendly name, procurar no buffer (consulta em cache do Relay), normalizar perfil e posts com os parsers
// de packages/shared/src/ig e o que um perfil sem dados quer dizer. Nenhum clique de ação; o navigate passa pelo governador.
import { ErrorCode, igStatusResultSchema, navigateResultSchema, netResponsesResultSchema, netWaitResultSchema } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { Post, User } from '@insta/shared/ig';
import { JobInterrupt } from './types';
import type { StepContext } from './types';

/** Lotes de net_responses ao procurar no buffer da página (consulta em cache do Relay não refaz o pedido). */
const MAX_SCAN_BATCHES = 20;

/** Cursor da captura numa página: ler só o que chegar depois de afterSeq. */
export interface CaptureAt {
  pageId: string;
  afterSeq: number;
}

/** Marca o fim do buffer, navega e devolve o cursor da captura para ler só o que chegar depois. */
export async function navigateFresh(ctx: StepContext, url: string): Promise<CaptureAt> {
  const mark = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }));
  if (!mark.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  const nav = navigateResultSchema.safeParse(await ctx.call('navigate', { url }));
  if (!nav.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return nav.data.pageId === mark.data.pageId ? { pageId: nav.data.pageId, afterSeq: mark.data.nextSeq } : { pageId: nav.data.pageId, afterSeq: 0 };
}

/** Primeira resposta com o friendly name depois do cursor; null no TIMEOUT (a página não pediu: cache). */
export async function waitFor(ctx: StepContext, friendlyName: string, at: CaptureAt, timeoutMs: number): Promise<NetEntry | null> {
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
export async function latestInBuffer(ctx: StepContext, pageId: string, friendlyName: string, accept: (e: NetEntry) => boolean): Promise<NetEntry | null> {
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

export function profileOf(e: NetEntry | null): { user: User | null; warnings: number } {
  const p = e ? parseNetEntry(e) : null;
  if (!p || p.kind !== 'profile') return { user: null, warnings: 0 };
  return { user: p.result.value, warnings: p.result.warnings.length };
}

export function postsOf(e: NetEntry | null, kind: 'timeline' | 'clips'): { posts: Post[] | null; warnings: number; hasMore: boolean | null } {
  const p = e ? parseNetEntry(e) : null;
  if (!p || p.kind !== kind) return { posts: null, warnings: 0, hasMore: null };
  return { posts: p.result.value?.items ?? null, warnings: p.result.warnings.length, hasMore: p.result.value?.hasMore ?? null };
}

/**
 * A página (grade ou aba Reels) é deste perfil: vazia, ou com ao menos um post dele. Posts de colaboração/coautoria vêm
 * com outro dono e entram também (cada um gravado com o dono real). Nenhum post do perfil = resposta de outro perfil
 * (velha, no buffer), que fica de fora.
 */
export function pageOf(posts: Post[] | null, userId: string): boolean {
  return posts !== null && (posts.length === 0 || posts.some((p) => p.owner?.id === userId));
}

/** O perfil lido é o do handle (sem diferença de maiúsculas). */
export const sameHandle = (u: User | null, handle: string): boolean => u !== null && u.username !== null && u.username.toLowerCase() === handle.toLowerCase();

/** Privado e a conta ativa não segue: a grade não vem. */
export const closedTo = (u: User): boolean => u.isPrivate === true && u.friendship?.following !== true;

/** Sem a consulta do perfil: a aba diz se é a página de perfil inexistente. Sem aba, sem extensão ou deslogada = o código. */
export async function missingCode(ctx: StepContext): Promise<string> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  if (!st.data.extensionConnected) throw new JobInterrupt(ErrorCode.EXTENSION_NOT_CONNECTED);
  if (!st.data.tabOpen) throw new JobInterrupt(ErrorCode.NO_IG_TAB);
  // Deslogada, a página do perfil não traz a consulta: não é um perfil indisponível.
  if (!st.data.loggedIn) throw new JobInterrupt(ErrorCode.NOT_LOGGED_IN);
  return st.data.pageNotice === 'unavailable' ? ErrorCode.NOT_FOUND : ErrorCode.PROFILE_UNAVAILABLE;
}

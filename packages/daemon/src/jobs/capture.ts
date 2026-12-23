// Ajudantes de captura dos jobs de leitura (profile_probe, profile, posts, media_probe e post): navegar marcando o buffer da
// página, esperar uma consulta pelo friendly name, procurar no buffer (consulta em cache do Relay, JSON embutido da carga do
// zero), normalizar perfil e posts com os parsers de packages/shared/src/ig e o que uma página sem dados quer dizer. Nenhum
// clique de ação; o navigate passa pelo governador.
import { ErrorCode, igStatusResultSchema, navigateResultSchema, netResponsesResultSchema, netWaitResultSchema, sameDestination } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { Post, User } from '@insta/shared/ig';
import { POST_ID_PATTERN, USER_ID_PATTERN } from '../db/store';
import { JobInterrupt } from './types';
import type { JobItem, StepContext } from './types';

/** Lotes de net_responses ao procurar no buffer da página (consulta em cache do Relay não refaz o pedido). */
const MAX_SCAN_BATCHES = 20;

/** Cursor da captura numa página: ler só o que chegar depois de afterSeq. */
export interface CaptureAt {
  pageId: string;
  afterSeq: number;
  /** A aba já estava lá (navigateTo): nada novo vai chegar, só o que o buffer ainda guarda. */
  already?: true;
}

/** Marca o fim do buffer, navega e devolve o cursor da captura para ler só o que chegar depois. */
export async function navigateFresh(ctx: StepContext, url: string): Promise<CaptureAt> {
  const mark = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }));
  if (!mark.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  const nav = navigateResultSchema.safeParse(await ctx.call('navigate', { url }));
  if (!nav.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return nav.data.pageId === mark.data.pageId ? { pageId: nav.data.pageId, afterSeq: mark.data.nextSeq } : { pageId: nav.data.pageId, afterSeq: 0 };
}

/** Qual resposta: o friendly name de uma consulta GraphQL, ou o caminho inteiro de um pedido REST (seguidores e seguindo, sessão 4.3). */
export type NetMatch = string | { path: string };

export function matchesNet(e: NetEntry, m: NetMatch): boolean {
  return typeof m === 'string' ? e.friendlyName === m : e.friendlyName === undefined && new URL(e.url).pathname === m.path;
}

/** Primeira resposta de m depois do cursor; null no TIMEOUT (a página não pediu: cache). */
export async function waitFor(ctx: StepContext, m: NetMatch, at: CaptureAt, timeoutMs: number): Promise<NetEntry | null> {
  try {
    const r = netWaitResultSchema.safeParse(
      await ctx.call('net_wait', { filter: typeof m === 'string' ? { friendlyName: m } : { path: m.path }, afterSeq: at.afterSeq, pageId: at.pageId, timeoutMs }),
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

export function postsOf(e: NetEntry | null, kind: 'timeline' | 'clips' | 'tagged'): { posts: Post[] | null; warnings: number; hasMore: boolean | null } {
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

/**
 * Sem os dados da página (a consulta do perfil, a mídia do post): a aba diz se é a página indisponível ("Esta página não está
 * disponível" = NOT_FOUND); senão o código otherwise (padrão PROFILE_UNAVAILABLE). Sem aba, sem extensão ou deslogada = o
 * código (o job pausa).
 */
export async function missingCode(ctx: StepContext, otherwise: string = ErrorCode.PROFILE_UNAVAILABLE): Promise<string> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  if (!st.data.extensionConnected) throw new JobInterrupt(ErrorCode.EXTENSION_NOT_CONNECTED);
  if (!st.data.tabOpen) throw new JobInterrupt(ErrorCode.NO_IG_TAB);
  // Deslogada, a página do perfil não traz a consulta: não é um perfil indisponível.
  if (!st.data.loggedIn) throw new JobInterrupt(ErrorCode.NOT_LOGGED_IN);
  return st.data.pageNotice === 'unavailable' ? ErrorCode.NOT_FOUND : otherwise;
}

// Perfil e o que vem com ele (profile, similar e tagged, sessão 4.4) ------------------------------------------------------

const PROFILE_CONTENT_Q = 'PolarisProfilePageContentQuery';

/** Uma visita a uma página do perfil: onde a captura começou, a consulta do perfil e o usuário dela (null = não veio). */
export interface ProfileVisit {
  at: CaptureAt;
  entry: NetEntry | null;
  user: User | null;
  warnings: number;
}

/**
 * Abre https://www.instagram.com/<handle>/<tab> (navigate, um page_view) e acha a consulta do perfil: a que chegar, ou a última
 * deste perfil no buffer da página (cache do Relay: perfil já visto neste documento). Usuário de outro handle ou sem id = null.
 */
export async function visitProfile(ctx: StepContext, handle: string, waitMs: number, tab = ''): Promise<ProfileVisit> {
  const at = await navigateFresh(ctx, 'https://www.instagram.com/' + handle + '/' + tab);
  let entry = await waitFor(ctx, PROFILE_CONTENT_Q, at, waitMs);
  let prof = profileOf(entry);
  if (!sameHandle(prof.user, handle)) {
    entry = await latestInBuffer(ctx, at.pageId, PROFILE_CONTENT_Q, (e) => sameHandle(profileOf(e).user, handle));
    prof = profileOf(entry);
  }
  if (prof.user === null || prof.user.id === null || !USER_ID_PATTERN.test(prof.user.id)) return { at, entry: null, user: null, warnings: 0 };
  return { at, entry, user: prof.user, warnings: prof.warnings };
}

/**
 * A resposta de uma consulta de NET_TARGET_VARIABLES (contas sugeridas, posts marcados: o corpo não diz de qual conta é) desta conta,
 * pelo targetId que a extensão copia do pedido. A mais nova da visita vale; sem nenhuma, a última que esta página já baixou da conta
 * (cache do Relay não refaz o pedido). Resposta de outra conta, atrasada ou do buffer, nunca serve. read: o valor, ou null para
 * recusar. Extensão sem targetId (anterior à sessão 4.4) = null.
 */
export async function findOfVisit<T>(
  ctx: StepContext, v: ProfileVisit, friendlyName: string, read: (e: NetEntry) => T | null, waitMs: number,
): Promise<{ value: T; entry: NetEntry } | null> {
  const userId = v.user?.id ?? null;
  if (v.entry === null || userId === null) return null;
  const match = (e: NetEntry): { value: T; entry: NetEntry } | null => {
    if (e.friendlyName !== friendlyName || e.targetId !== userId) return null;
    const value = read(e);
    return value === null ? null : { value, entry: e };
  };
  // O perfil veio agora: a consulta vem junto. Do cache: talvez ela já esteja no buffer; só espera se não estiver.
  const fresh = v.entry.seq > v.at.afterSeq;
  const hit = await findInPage(ctx, v.at, match, fresh ? waitMs : 0);
  if (hit !== null) return hit;
  const old = await latestInBuffer(ctx, v.at.pageId, friendlyName, (e) => match(e) !== null);
  if (old !== null) return match(old);
  return fresh ? null : findInPage(ctx, v.at, match, waitMs);
}

// Post por URL (media_probe, sessão 1.6; post, sessão 2.3) ----------------------------------------------------------------

/** Quanto esperar o post aparecer no buffer da página depois da navegação (soma das esperas sem resposta nova). */
export const MEDIA_WAIT_MS = 20_000;
/** Cada net_wait espera no máximo isto (a espera total é feita em fatias, relendo o buffer entre elas). */
const WAIT_SLICE_MS = 5_000;
/** Teto de rodadas (ler o buffer e esperar) por procura, para uma página que não para de baixar outras coisas. */
const MAX_ROUNDS = 40;

/** Um post achado numa entrada do buffer. */
export interface FoundPost {
  post: Post;
  source: 'embedded' | 'network';
  warnings: number;
}

/** O post com o shortcode numa entrada do buffer (embutida ou de rede), ou null. Só olha tipos que trazem posts. */
export function postInEntry(e: NetEntry, shortcode: string): FoundPost | null {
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

/** A página da aba agora e o fim do buffer dela. */
export async function bufferEnd(ctx: StepContext): Promise<{ pageId: string; nextSeq: number }> {
  const r = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }));
  if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return { pageId: r.data.pageId, nextSeq: r.data.nextSeq };
}

/**
 * Navega e devolve a página e o cursor de onde procurar: carga nova (location) = desde o começo do buffer da página nova;
 * pela SPA (click) = só o que chegou depois da marca; 'already' = a página inteira (o post já foi baixado antes).
 * opts.load: sempre uma carga nova (sessão 4.1). TIMEOUT do navigate (ex.: um redirecionamento que a extensão não reconhece como chegada) = procura na página atual.
 */
export async function navigateTo(ctx: StepContext, url: string, opts: { load?: true } = {}): Promise<CaptureAt> {
  const mark = await bufferEnd(ctx);
  try {
    const nav = navigateResultSchema.safeParse(await ctx.call('navigate', { url, ...opts }));
    if (!nav.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (nav.data.method === 'already') return { pageId: nav.data.pageId, afterSeq: 0, already: true };
    if (nav.data.pageId !== mark.pageId) return { pageId: nav.data.pageId, afterSeq: 0 };
    return { pageId: nav.data.pageId, afterSeq: mark.nextSeq };
  } catch (err) {
    if (!(err instanceof JobInterrupt && err.code === ErrorCode.TIMEOUT)) throw err;
    const now = await bufferEnd(ctx);
    return now.pageId === mark.pageId ? { pageId: now.pageId, afterSeq: mark.nextSeq } : { pageId: now.pageId, afterSeq: 0 };
  }
}

/**
 * Procura no buffer da página, a partir do cursor, a primeira entrada que match aceita: lê o que há, espera a próxima
 * resposta (qualquer uma) e lê de novo, até achar ou waitMs sem achar (waitMs 0 = só lê o que já está lá). A aba foi para
 * outra página = null (o que se procura não vai mais chegar).
 */
export async function findInPage<T>(ctx: StepContext, at: CaptureAt, match: (e: NetEntry) => T | null, waitMs: number): Promise<T | null> {
  let after = at.afterSeq;
  const deadline = ctx.now() + waitMs;
  const maxTimeouts = Math.ceil(waitMs / WAIT_SLICE_MS);
  let timeouts = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    for (let b = 0; b < MAX_SCAN_BATCHES; b++) {
      const r = netResponsesResultSchema.safeParse(await ctx.call('net_responses', { afterSeq: after, pageId: at.pageId, limit: 200 }));
      if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
      if (r.data.pageId !== at.pageId) return null;
      for (const e of r.data.entries) {
        const hit = match(e);
        if (hit !== null) return hit;
      }
      after = Math.max(after, r.data.nextSeq);
      if (!r.data.truncated) break;
    }
    const left = deadline - ctx.now();
    if (left <= 0 || timeouts >= maxTimeouts) return null;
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

/** O post do shortcode no buffer da página (embutido ou pela rede), esperando até MEDIA_WAIT_MS. */
export function findPost(ctx: StepContext, at: CaptureAt, shortcode: string): Promise<FoundPost | null> {
  return findInPage(ctx, at, (e) => postInEntry(e, shortcode), MEDIA_WAIT_MS);
}

/** A página de um post, carregada do zero: a mídia, quem publicou e os itens a gravar (o dono, os coautores e o post, nessa ordem). */
export interface OpenedPost {
  post: Post;
  id: string;
  /** Dono e coautores: não são público do post. */
  creators: string[];
  items: JobItem[];
  warnings: number;
}

export const postUrl = (shortcode: string): string => 'https://www.instagram.com/p/' + shortcode + '/';

/**
 * Carrega https://www.instagram.com/p/<shortcode>/ do zero (um page_view) e acha a mídia embutida. code = por que não abriu (NOT_FOUND ou
 * POST_UNAVAILABLE). knownId: o post que este job já abriu; outro no lugar dele = não abriu.
 */
export async function loadPost(ctx: StepContext, shortcode: string, knownId: string | null): Promise<{ at: CaptureAt; opened: OpenedPost } | { at: CaptureAt; code: string }> {
  const at = await navigateTo(ctx, postUrl(shortcode), { load: true });
  const found = await findPost(ctx, at, shortcode);
  const post = found?.post ?? null;
  if (found === null || post === null || post.id === null || !POST_ID_PATTERN.test(post.id) || (knownId !== null && knownId !== post.id)) {
    return { at, code: await missingCode(ctx, ErrorCode.POST_UNAVAILABLE) };
  }
  const people = [post.owner, ...post.coauthors].filter((u): u is User => u !== null && Boolean(u.id));
  return {
    at,
    opened: {
      post, id: post.id, creators: people.map((u) => u.id!).filter((id) => USER_ID_PATTERN.test(id)), warnings: found.warnings,
      items: [...people.map((user): JobItem => ({ kind: 'user', user })), { kind: 'post', post }],
    },
  };
}

/** A aba está no post? Sem a URL (a extensão não a informou), supõe que sim: o gesto confere na página. */
export async function onPost(ctx: StepContext, shortcode: string): Promise<boolean> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return st.data.url === null || sameDestination(st.data.url, postUrl(shortcode));
}

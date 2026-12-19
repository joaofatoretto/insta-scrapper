// Job 'profile' (sessão 2.1, só leitura): lê perfis pela aba, um handle por passo. Abre https://www.instagram.com/<handle>/
// (navigate, um page_view licenciado pelo governador), espera a consulta do perfil (PolarisProfilePageContentQuery) e a
// primeira página da grade (PolarisProfilePostsQuery), normaliza com os parsers de packages/shared/src/ig e grava perfil,
// posts e o resultado da consulta (profile_lookups, users.profile_read_at) na transação do passo. Sem chamada direta: o que
// foi lido há pouco vem do banco (profile_get), quem decide é a tool get_profile. Nenhum clique de ação.
//
// Por handle: perfil achado = lido (code null); privado que a conta não segue = PRIVATE (sem esperar a grade); sem a consulta
// do perfil, o job pergunta à aba (ig_status): aviso "Esta página não está disponível" = NOT_FOUND; senão
// PROFILE_UNAVAILABLE (idade, bloqueio do dono: não observados). Um código por handle não é falha do job: ele segue.
// Resumo só com contagens e códigos (nenhum handle).
import { ErrorCode, PROFILE_MAX_HANDLES, igStatusResultSchema, profileHandlesSchema } from '@insta/shared';
import type { Post, User } from '@insta/shared/ig';
import { z } from 'zod';
import { USER_ID_PATTERN } from '../db/store';
import { latestInBuffer, navigateFresh, pageOf, postsOf, profileOf, sameHandle, waitFor } from './capture';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

export const PROFILE = 'profile';

/** Espera pela consulta do perfil (a página nova costuma trazê-la em poucos segundos). */
export const PROFILE_QUERY_WAIT_MS = 20_000;
/** Espera pela grade, depois do perfil (vêm juntas). */
export const PROFILE_POSTS_WAIT_MS = 10_000;

export const profileParamsSchema = z.object({ handles: profileHandlesSchema }).strict();
export type ProfileParams = z.infer<typeof profileParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  /** Próximo handle (índice em params.handles). */
  i: count,
  read: count,
  private: count,
  notFound: count,
  unavailable: count,
  posts: count,
  warnings: count,
});
type Cursor = z.infer<typeof cursorSchema>;

const START: Cursor = { i: 0, read: 0, private: 0, notFound: 0, unavailable: 0, posts: 0, warnings: 0 };

/** Privado e a conta ativa não segue: a grade não vem. */
const closedTo = (u: User) => u.isPrivate === true && u.friendship?.following !== true;

/** Sem a consulta do perfil: a aba diz se é a página de perfil inexistente. Sem aba, sem extensão ou deslogada = o código. */
async function missingCode(ctx: StepContext): Promise<string> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  if (!st.data.extensionConnected) throw new JobInterrupt(ErrorCode.EXTENSION_NOT_CONNECTED);
  if (!st.data.tabOpen) throw new JobInterrupt(ErrorCode.NO_IG_TAB);
  // Deslogada, a página do perfil não traz a consulta: não é um perfil indisponível.
  if (!st.data.loggedIn) throw new JobInterrupt(ErrorCode.NOT_LOGGED_IN);
  return st.data.pageNotice === 'unavailable' ? ErrorCode.NOT_FOUND : ErrorCode.PROFILE_UNAVAILABLE;
}

async function readOne(ctx: StepContext, handle: string): Promise<{ items: JobItem[]; lookup: ProfileLookup; posts: number; warnings: number }> {
  const at = await navigateFresh(ctx, 'https://www.instagram.com/' + handle + '/');
  let prof = profileOf(await waitFor(ctx, 'PolarisProfilePageContentQuery', at, PROFILE_QUERY_WAIT_MS));
  if (!sameHandle(prof.user, handle)) {
    // Cache do Relay (perfil já visto nesta página): procura no buffer a última resposta deste perfil.
    prof = profileOf(await latestInBuffer(ctx, at.pageId, 'PolarisProfilePageContentQuery', (e) => sameHandle(profileOf(e).user, handle)));
  }
  const user = sameHandle(prof.user, handle) && prof.user!.id !== null && USER_ID_PATTERN.test(prof.user!.id) ? prof.user! : null;
  if (user === null) return { items: [], lookup: { handle, userId: null, code: await missingCode(ctx) }, posts: 0, warnings: 0 };
  const userId = user.id!;
  if (closedTo(user)) {
    return { items: [{ kind: 'user', user }], lookup: { handle, userId, code: ErrorCode.PRIVATE }, posts: 0, warnings: prof.warnings };
  }
  const ownedBy = (posts: Post[] | null) => pageOf(posts, userId);
  let tl = postsOf(await waitFor(ctx, 'PolarisProfilePostsQuery', at, PROFILE_POSTS_WAIT_MS), 'timeline');
  if (!ownedBy(tl.posts)) {
    tl = postsOf(await latestInBuffer(ctx, at.pageId, 'PolarisProfilePostsQuery', (e) => ownedBy(postsOf(e, 'timeline').posts)), 'timeline');
  }
  const posts = ownedBy(tl.posts) ? tl.posts! : [];
  return {
    items: [{ kind: 'user', user }, ...posts.map((post) => ({ kind: 'post' as const, post }))],
    lookup: { handle, userId, code: null },
    posts: posts.length,
    warnings: prof.warnings + (posts.length > 0 ? tl.warnings : 0),
  };
}

/** Só contagens: nada de handle nem de conteúdo. Usuários e posts distintos o runner acrescenta do banco (items, media). */
function summaryOf(c: Cursor, handles: number): Record<string, unknown> {
  return {
    handles, read: c.read, private: c.private, notFound: c.notFound, unavailable: c.unavailable, posts: c.posts, warnings: c.warnings,
  };
}

export const profileJob: JobType<ProfileParams> = {
  type: PROFILE,
  paramsSchema: profileParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const handles = job.params.handles;
    if (handles.length === 0 || handles.length > PROFILE_MAX_HANDLES) throw new JobInterrupt(ErrorCode.BAD_REQUEST);
    let c = START;
    if (job.cursor !== null && job.cursor !== undefined) {
      const parsed = cursorSchema.safeParse(job.cursor);
      if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
      c = parsed.data;
    }
    const handle = handles[c.i];
    if (handle === undefined) throw new JobInterrupt(ErrorCode.INTERNAL);
    const r = await readOne(ctx, handle);
    const code = r.lookup.code;
    const next: Cursor = {
      i: c.i + 1,
      read: c.read + (r.lookup.userId !== null ? 1 : 0),
      private: c.private + (code === ErrorCode.PRIVATE ? 1 : 0),
      notFound: c.notFound + (code === ErrorCode.NOT_FOUND ? 1 : 0),
      unavailable: c.unavailable + (code === ErrorCode.PROFILE_UNAVAILABLE ? 1 : 0),
      posts: c.posts + r.posts,
      warnings: c.warnings + r.warnings,
    };
    const last = next.i >= handles.length;
    return {
      cursor: next,
      progress: { done: next.i, total: handles.length, unit: 'perfis' },
      items: r.items,
      lookups: [r.lookup],
      ...(last ? { done: summaryOf(next, handles.length) } : {}),
    };
  },
};

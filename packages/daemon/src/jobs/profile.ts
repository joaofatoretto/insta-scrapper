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
import { ENRICH_MAX_AGE_MS, ErrorCode, PROFILE_MAX_HANDLES, profileHandlesSchema } from '@insta/shared';
import type { Post } from '@insta/shared/ig';
import { z } from 'zod';
import { closedTo, latestInBuffer, missingCode, pageOf, postsOf, visitProfile, waitFor } from './capture';
import type { ProfileVisit } from './capture';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

export const PROFILE = 'profile';

/** Espera pela consulta do perfil (a página nova costuma trazê-la em poucos segundos). */
export const PROFILE_QUERY_WAIT_MS = 20_000;
/** Espera pela grade, depois do perfil (vêm juntas). */
export const PROFILE_POSTS_WAIT_MS = 10_000;

export const profileParamsSchema = z
  .object({
    handles: profileHandlesSchema,
    /** Começado por people_enrich (enrich_users, sessão 4.5): as páginas dele contam também no teto próprio do enriquecimento. */
    enrich: z.literal(true).optional(),
  })
  .strict();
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
  /** Só enrich: já lidos por outro pedido enquanto o job esperava (nenhuma visita). */
  skipped: count.optional(),
  /** Só enrich: a última visita deu TIMEOUT. */
  timedOut: z.boolean().optional(),
});
type Cursor = z.infer<typeof cursorSchema>;

const START: Cursor = { i: 0, read: 0, private: 0, notFound: 0, unavailable: 0, posts: 0, warnings: 0 };

export interface ProfileRead {
  items: JobItem[];
  lookup: ProfileLookup;
  posts: number;
  warnings: number;
  /** Há mais páginas da grade depois da lida; null = nenhuma página, ou ela não diz. */
  hasMore: boolean | null;
  /** A visita (para ler o que mais veio com ela: as contas sugeridas do job 'similar', sessão 4.4). */
  visit: ProfileVisit;
}

/** Lê um perfil pela aba (um page_view): o usuário, a 1ª página da grade e o resultado da consulta. */
export async function readProfile(ctx: StepContext, handle: string): Promise<ProfileRead> {
  const visit = await visitProfile(ctx, handle, PROFILE_QUERY_WAIT_MS);
  const { at, user } = visit;
  if (user === null) return { items: [], lookup: { handle, userId: null, code: await missingCode(ctx) }, posts: 0, warnings: 0, hasMore: null, visit };
  const userId = user.id!;
  if (closedTo(user)) {
    return { items: [{ kind: 'user', user }], lookup: { handle, userId, code: ErrorCode.PRIVATE }, posts: 0, warnings: visit.warnings, hasMore: null, visit };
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
    warnings: visit.warnings + (posts.length > 0 ? tl.warnings : 0),
    hasMore: ownedBy(tl.posts) ? tl.hasMore : null,
    visit,
  };
}

/**
 * O enriquecimento lê gente de uma lista: uma página que não responde (TIMEOUT) não pode parar as outras nem ser a primeira de novo no
 * próximo lote. A pessoa fica como PROFILE_UNAVAILABLE (um dia sem nova tentativa) e o job segue; duas seguidas = o problema é a aba, e o
 * job falha com o código.
 */
async function readForEnrich(ctx: StepContext, handle: string, again: boolean): Promise<ProfileRead | null> {
  try {
    return await readProfile(ctx, handle);
  } catch (err) {
    if (again || !(err instanceof JobInterrupt) || err.code !== ErrorCode.TIMEOUT) throw err;
    return null;
  }
}

/** Já lido há menos de 7 dias (por get_profile, enquanto este job esperava ou estava pausado)? */
function alreadyRead(ctx: StepContext, handle: string): boolean {
  const l = ctx.read.profileLookups([handle])[0];
  return l !== undefined && l.user_id !== null && ctx.now() - l.read_at <= ENRICH_MAX_AGE_MS;
}

/** Só contagens: nada de handle nem de conteúdo. Usuários e posts distintos o runner acrescenta do banco (items, media). */
function summaryOf(c: Cursor, handles: number): Record<string, unknown> {
  return {
    handles, read: c.read, private: c.private, notFound: c.notFound, unavailable: c.unavailable, posts: c.posts, warnings: c.warnings,
    ...(c.skipped ? { skipped: c.skipped } : {}),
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
    const last = c.i + 1 >= handles.length;
    const progress = { done: c.i + 1, total: handles.length, unit: 'perfis' };
    if (job.params.enrich === true && alreadyRead(ctx, handle)) {
      const next: Cursor = { ...c, i: c.i + 1, skipped: (c.skipped ?? 0) + 1 };
      return { cursor: next, progress, ...(last ? { done: summaryOf(next, handles.length) } : {}) };
    }
    const got = job.params.enrich === true ? await readForEnrich(ctx, handle, c.timedOut === true) : await readProfile(ctx, handle);
    const r = got ?? { items: [], lookup: { handle, userId: null, code: ErrorCode.PROFILE_UNAVAILABLE }, posts: 0, warnings: 0 };
    const code = r.lookup.code;
    const next: Cursor = {
      i: c.i + 1,
      read: c.read + (r.lookup.userId !== null ? 1 : 0),
      private: c.private + (code === ErrorCode.PRIVATE ? 1 : 0),
      notFound: c.notFound + (code === ErrorCode.NOT_FOUND ? 1 : 0),
      unavailable: c.unavailable + (code === ErrorCode.PROFILE_UNAVAILABLE ? 1 : 0),
      posts: c.posts + r.posts,
      warnings: c.warnings + r.warnings,
      ...(c.skipped !== undefined ? { skipped: c.skipped } : {}),
      ...(got === null ? { timedOut: true } : {}),
    };
    return {
      cursor: next,
      progress,
      items: r.items,
      lookups: [r.lookup],
      ...(last ? { done: summaryOf(next, handles.length) } : {}),
    };
  },
};

// Job 'similar' (sessão 4.4, só leitura): as contas que o Instagram sugere a partir de um perfil. A página do perfil baixa a
// lista sozinha (PolarisProfileSuggestedUsersWithPreloadableQuery, até ~80 contas numa resposta só), sem rolar nem clicar: um
// perfil = um page_view, um passo.
//
// - depth 1: as sugeridas do perfil pedido.
// - depth 2: também as sugeridas das primeiras sugeridas (públicas, na ordem do Instagram), até maxProfiles perfis abertos e
//   sempre com o teto total limit (que já conta as do 1º nível).
//
// Cada visita também lê o perfil como o job 'profile' (usuário, grade, consulta: get_profile fica fresco). Itens: os usuários e
// uma aresta 'suggested' por sugestão (perfil → conta, com a posição), a origem de cada uma; uma conta já coletada e sugerida de
// novo por outro perfil ganha só a aresta. Resumo só com números e códigos: nenhum handle nem id.
import { ErrorCode, SIMILAR_DEFAULT_PROFILES, SIMILAR_DEPTHS, SIMILAR_MAX_ACCOUNTS, SIMILAR_MAX_PROFILES, profileHandle } from '@insta/shared';
import type { NetEntry, SimilarStop } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { User } from '@insta/shared/ig';
import { z } from 'zod';
import { USER_ID_PATTERN } from '../db/store';
import { findOfVisit } from './capture';
import { budgetEnd } from './posts';
import { readProfile } from './profile';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

export const SIMILAR = 'similar';
export const SUGGESTED_Q = 'PolarisProfileSuggestedUsersWithPreloadableQuery';
/** Espera pelas sugeridas depois do perfil (vêm juntas; a resposta delas é a mais lenta, ~1,5 s, visto ao vivo em 2026-12-22). */
export const SUGGESTED_WAIT_MS = 10_000;

export const similarParamsSchema = z
  .object({
    /** Handle válido (como no job profile), gravado em minúsculas. */
    handle: z.string().max(30).refine((h) => profileHandle(h) !== null, 'handle inválido').transform((h) => profileHandle(h)!),
    depth: z.union([z.literal(SIMILAR_DEPTHS[0]), z.literal(SIMILAR_DEPTHS[1])]),
    /** Teto total de contas do resultado. */
    limit: z.number().int().min(1).max(SIMILAR_MAX_ACCOUNTS),
    /** Só na profundidade 2: sugeridas a abrir (padrão SIMILAR_DEFAULT_PROFILES). */
    maxProfiles: z.number().int().min(1).max(SIMILAR_MAX_PROFILES).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.depth === 1 && p.maxProfiles !== undefined) ctx.addIssue({ code: 'custom', path: ['maxProfiles'], message: 'maxProfiles só vale com depth 2' });
  });
export type SimilarParams = z.infer<typeof similarParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  rootId: z.string(),
  /** Coletadas (ids), na ordem. */
  ids: z.array(z.string().max(32)).max(SIMILAR_MAX_ACCOUNTS),
  /** Profundidade 2: os perfis a abrir (handles das sugeridas públicas) e o próximo. */
  queue: z.array(z.string().max(30)).max(SIMILAR_MAX_PROFILES),
  i: count,
  /** Havia mais sugeridas públicas do que maxProfiles deixa abrir. */
  moreProfiles: z.boolean(),
  /** Perfis visitados (com o pedido), os que não abriram (missing) e os que vieram sem sugeridas (without). */
  opened: count,
  missing: count,
  without: count,
  /** Contas vistas nas listas, com as repetidas. */
  seen: count,
  posts: count,
  warnings: count,
});
type Cursor = z.infer<typeof cursorSchema>;

/** As sugeridas de uma resposta: null = não é a lista (ou veio ilegível). */
function suggestedOf(e: NetEntry): { users: User[]; warnings: number } | null {
  const p = parseNetEntry(e);
  if (p === null || p.kind !== 'suggested' || p.result.value === null) return null;
  return { users: p.result.value.items, warnings: p.result.warnings.length };
}

interface Visit {
  /** null = o perfil não abriu (code) ou a lista não chegou. */
  users: User[] | null;
  userId: string | null;
  code: string | null;
  items: JobItem[];
  lookup: ProfileLookup;
  posts: number;
  warnings: number;
}

async function visit(ctx: StepContext, handle: string): Promise<Visit> {
  const r = await readProfile(ctx, handle);
  const base = { userId: r.lookup.userId, items: r.items, lookup: r.lookup, posts: r.posts };
  if (r.lookup.userId === null) return { ...base, users: null, code: r.lookup.code, warnings: r.warnings };
  // Perfil privado também: as sugeridas não dependem de ver os posts.
  const got = await findOfVisit(ctx, r.visit, SUGGESTED_Q, suggestedOf, SUGGESTED_WAIT_MS);
  if (got === null) return { ...base, users: null, code: ErrorCode.SUGGESTIONS_UNAVAILABLE, warnings: r.warnings };
  return { ...base, users: got.value.users, code: null, warnings: r.warnings + got.value.warnings };
}

/** Junta as sugeridas de um perfil: contas novas até limit, e a aresta de toda conta do resultado. true = o teto cortou contas. */
function collect(c: Cursor, items: JobItem[], srcId: string, users: readonly User[], limit: number): { added: User[]; cut: boolean } {
  const known = new Set(c.ids);
  const added: User[] = [];
  let cut = false;
  users.forEach((user, i) => {
    const id = user.id;
    if (id === null || !USER_ID_PATTERN.test(id) || id === c.rootId) return;
    c.seen++;
    if (!known.has(id)) {
      if (c.ids.length >= limit) {
        cut = true;
        return;
      }
      known.add(id);
      c.ids.push(id);
      added.push(user);
      items.push({ kind: 'user', user });
    }
    items.push({ kind: 'edge', edge: { kind: 'suggested', srcId, dstId: id, position: i + 1 } });
  });
  return { added, cut };
}

/** Só números e códigos. */
function summaryOf(p: SimilarParams, c: Cursor | null, stop: SimilarStop, code: string | null, retryAt: number | null): Record<string, unknown> {
  return {
    depth: p.depth, limit: p.limit, ...(p.depth === 2 ? { maxProfiles: p.maxProfiles ?? SIMILAR_DEFAULT_PROFILES } : {}),
    collected: c?.ids.length ?? 0, seen: c?.seen ?? 0, profiles: c?.opened ?? 0, missing: c?.missing ?? 0, withoutSuggestions: c?.without ?? 0,
    posts: c?.posts ?? 0, warnings: c?.warnings ?? 0, stop, ...(code !== null ? { code } : {}), ...(retryAt !== null ? { retryAt } : {}),
  };
}

/** 1º passo: o perfil pedido. */
async function root(ctx: StepContext, p: SimilarParams): Promise<StepResult> {
  const v = await visit(ctx, p.handle);
  const end = (c: Cursor | null, stop: SimilarStop, code: string | null = null): StepResult => ({
    cursor: c, progress: { done: c?.ids.length ?? 0, total: p.limit, unit: 'contas' }, items: v.items, lookups: [v.lookup], done: summaryOf(p, c, stop, code, null),
  });
  if (v.userId === null) return end(null, v.code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable', v.code);
  const c: Cursor = {
    rootId: v.userId, ids: [], queue: [], i: 0, moreProfiles: false, opened: 1, missing: 0, without: 0, seen: 0, posts: v.posts, warnings: v.warnings,
  };
  if (v.users === null) return end(c, 'stalled', v.code);
  if (v.users.length === 0) return end({ ...c, without: 1 }, 'end', ErrorCode.NO_SUGGESTIONS);
  const { added, cut } = collect(c, v.items, v.userId, v.users, p.limit);
  if (cut) return end(c, 'limit');
  if (p.depth === 1) return end(c, 'end');
  const open = added.flatMap((u) => (u.isPrivate === true || u.username === null ? [] : [profileHandle(u.username)])).filter((h): h is string => h !== null);
  const max = p.maxProfiles ?? SIMILAR_DEFAULT_PROFILES;
  c.queue = open.slice(0, max);
  c.moreProfiles = open.length > max;
  if (c.queue.length === 0) return end(c, 'end');
  if (c.ids.length >= p.limit) return end(c, 'limit');
  return { cursor: c, progress: { done: c.ids.length, total: p.limit, unit: 'contas' }, items: v.items, lookups: [v.lookup] };
}

/** Os passos seguintes (profundidade 2): uma sugerida por passo. */
async function expand(ctx: StepContext, p: SimilarParams, c: Cursor): Promise<StepResult> {
  const handle = c.queue[c.i];
  if (handle === undefined) throw new JobInterrupt(ErrorCode.INTERNAL);
  let v: Visit;
  try {
    v = await visit(ctx, handle);
  } catch (err) {
    // Orçamento do dia (ou a guarda local): termina com o que já foi coletado. O teto por hora sobe: o runner espera e volta.
    if (!budgetEnd(err, ctx.now())) throw err;
    return { cursor: c, progress: { done: c.ids.length, total: p.limit, unit: 'contas' }, done: summaryOf(p, c, 'budget', err.code, err.retryAt) };
  }
  c.i++;
  c.opened++;
  c.posts += v.posts;
  c.warnings += v.warnings;
  let cut = false;
  if (v.userId === null) c.missing++;
  else if (v.users === null || v.users.length === 0) c.without++;
  else cut = collect(c, v.items, v.userId, v.users, p.limit).cut;
  const more = c.i < c.queue.length || c.moreProfiles;
  const stop: SimilarStop | null = cut || (more && c.ids.length >= p.limit) ? 'limit' : c.i < c.queue.length ? null : c.moreProfiles ? 'profiles' : 'end';
  return {
    cursor: c, progress: { done: c.ids.length, total: p.limit, unit: 'contas' }, items: v.items, lookups: [v.lookup],
    ...(stop !== null ? { done: summaryOf(p, c, stop, null, null) } : {}),
  };
}

export const similarJob: JobType<SimilarParams> = {
  type: SIMILAR,
  paramsSchema: similarParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    if (job.cursor === null || job.cursor === undefined) return root(ctx, job.params);
    const parsed = cursorSchema.safeParse(job.cursor);
    if (!parsed.success) throw new JobInterrupt(ErrorCode.INTERNAL);
    return expand(ctx, job.params, parsed.data);
  },
};

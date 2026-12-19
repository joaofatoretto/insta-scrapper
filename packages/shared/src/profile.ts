// Perfil de uma conta (sessão 2.1): o método profile_get do /rpc (resolvido pelo daemon, só o banco) e a entrada da tool
// get_profile. Os textos do perfil (nome, bio) são dado não confiável: o MCP corta e avisa.
import { z } from 'zod';
import { profileHandle } from './navigation';

/** Handles por pedido (tool, job e profile_get). */
export const PROFILE_MAX_HANDLES = 50;
/** Perfil lido há menos que isto vem do banco (a não ser com refresh). */
export const PROFILE_MAX_AGE_MS = 24 * 3_600_000;
/** "Últimos posts" de um perfil: shortcodes dos mais recentes no banco. */
export const PROFILE_LATEST_POSTS = 12;
/** get_profile: quanto a tool espera pelo job de leitura antes de devolver o id dele (s). */
export const PROFILE_WAIT_DEFAULT_S = 50;
export const PROFILE_WAIT_MAX_S = 120;
/** Resultado de uma consulta de perfil que não é "lido": PRIVATE (lido, sem posts), NOT_FOUND e PROFILE_UNAVAILABLE. */
export const PROFILE_LOOKUP_CODES = ['PRIVATE', 'NOT_FOUND', 'PROFILE_UNAVAILABLE'] as const;
export type ProfileLookupCode = (typeof PROFILE_LOOKUP_CODES)[number];

/** Lista de handles: 1 a PROFILE_MAX_HANDLES, cada um válido (profileHandle); sai em minúsculas, sem repetição, na ordem. */
export const profileHandlesSchema = z
  .array(z.string().max(30))
  .min(1)
  .max(PROFILE_MAX_HANDLES)
  .refine((hs) => hs.every((h) => profileHandle(h) !== null), 'handle inválido')
  .transform((hs) => [...new Set(hs.map((h) => profileHandle(h)!))]);

const count = z.number().int().nonnegative();
const time = z.number().int().nonnegative();

// profile_get -------------------------------------------------------------------------------------------------------
export const profileGetParamsSchema = z
  .object({
    handles: profileHandlesSchema,
    /** Idade máxima de uma leitura para contar como fresca (padrão PROFILE_MAX_AGE_MS). */
    maxAgeMs: z.number().int().min(0).max(365 * 86_400_000).optional(),
  })
  .strict();
export type ProfileGetParams = z.infer<typeof profileGetParamsSchema>;

/** O usuário do banco (textos inteiros: quem corta é o MCP). */
export const profileUserSchema = z.object({
  id: z.string(),
  username: z.string().nullable(),
  fullName: z.string().nullable(),
  biography: z.string().nullable(),
  followerCount: count.nullable(),
  followingCount: count.nullable(),
  mediaCount: count.nullable(),
  category: z.string().nullable(),
  externalUrl: z.string().nullable(),
  isBusiness: z.boolean().nullable(),
  isVerified: z.boolean().nullable(),
  isPrivate: z.boolean().nullable(),
  /** Última leitura completa do perfil (epoch ms): a data da coleta. */
  profileReadAt: time.nullable(),
  /** Shortcodes dos posts mais recentes do perfil no banco (por taken_at), até PROFILE_LATEST_POSTS. */
  latestPosts: z.array(z.string()).max(PROFILE_LATEST_POSTS),
});
export type ProfileUser = z.infer<typeof profileUserSchema>;

/** Um handle pedido: a última consulta dele e o usuário, quando ela achou um. */
export const profileEntrySchema = z.object({
  handle: z.string(),
  /** fresh = consulta dentro de maxAgeMs; stale = mais velha; missing = nunca consultado. */
  state: z.enum(['fresh', 'stale', 'missing']),
  /** null = perfil lido; PRIVATE (lido, sem posts), NOT_FOUND ou PROFILE_UNAVAILABLE. */
  code: z.string().nullable(),
  /** Quando a consulta foi feita (epoch ms); null = missing. */
  readAt: time.nullable(),
  user: profileUserSchema.nullable(),
});
export type ProfileEntry = z.infer<typeof profileEntrySchema>;

export const profileGetResultSchema = z.object({ profiles: z.array(profileEntrySchema) });
export type ProfileGetResult = z.infer<typeof profileGetResultSchema>;

// Tool get_profile ----------------------------------------------------------------------------------------------------
/** fields de get_profile (handle e id sempre vêm). Padrão: todos. */
export const PROFILE_FIELDS = [
  'fullName', 'biography', 'followers', 'following', 'posts', 'category', 'externalUrl', 'isBusiness', 'isVerified', 'isPrivate',
  'latestPosts', 'readAt', 'source',
] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

// Tipos largos de propósito (como MCP_JOB_TOOL_INPUTS): o MCP valida handles, fields e wait_s e responde BAD_REQUEST com o
// que vale (a mensagem genérica do SDK não diz).
export const MCP_PROFILE_TOOL_INPUT = {
  handles: z
    .union([z.string().max(2_048), z.array(z.string().max(2_048)).max(200)])
    .describe('Um ou uma lista (até ' + PROFILE_MAX_HANDLES + ') de "@handle", "handle" ou URL do perfil (https://www.instagram.com/<handle>/).'),
  refresh: z.boolean().optional().describe('Lê de novo no Instagram mesmo o que foi lido há menos de 24 h.'),
  fields: z.array(z.string().max(32)).max(20).optional().describe('Campos de cada perfil (handle e id sempre vêm): ' + PROFILE_FIELDS.join(', ') + '.'),
  wait_s: z
    .number()
    .optional()
    .describe('Quanto esperar pela leitura antes de devolver o id do job, em segundos (0 a ' + PROFILE_WAIT_MAX_S + ', padrão ' + PROFILE_WAIT_DEFAULT_S + ').'),
};

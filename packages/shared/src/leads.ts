// Leads e CRM local (sessão 5.1): o funil, de onde veio um lead, os motivos de supressão e o método leads_retention do /rpc. As tools são
// da sessão 5.2. Um lead é uma pessoa do Instagram (users.id), com várias origens. Nenhum atributo sensível é inferido ou guardado.
import { z } from 'zod';

/** O funil, na ordem. descartado é a saída, de qualquer ponto. */
export const LEAD_STATUSES = ['novo', 'qualificado', 'aprovado', 'contatado', 'respondeu', 'convertido', 'descartado'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** Os status que registram um contato que aconteceu, na ordem: o lead não volta para antes do mais avançado que já teve. */
export const LEAD_CONTACT_STATUSES = ['contatado', 'respondeu', 'convertido'] as const satisfies readonly LeadStatus[];
export type LeadContactStatus = (typeof LEAD_CONTACT_STATUSES)[number];

/** Os status que a retenção pode apagar: conta o de agora, então quem respondeu e depois foi descartado também esfria; respondeu e convertido nunca. */
export const LEAD_COLD_STATUSES = ['novo', 'qualificado', 'aprovado', 'contatado', 'descartado'] as const satisfies readonly LeadStatus[];

/**
 * O que ligou a pessoa ao post (commented, liked) ou ao criador (follower: segue o criador; following: o criador a segue; suggested:
 * sugerida no perfil dele). manual = handle dado pelo usuário, sem post nem criador.
 */
export const LEAD_INTERACTIONS = ['commented', 'liked', 'follower', 'following', 'suggested', 'manual'] as const;
export type LeadInteraction = (typeof LEAD_INTERACTIONS)[number];

/** Por que alguém nunca recebe DM: pediu para parar, respondeu não, bloqueou a conta ou já é cliente. */
export const SUPPRESSION_REASONS = ['opt_out', 'declined', 'blocked', 'customer'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const LEAD_REASON_MAX_CHARS = 500;
export const LEAD_NOTE_MAX_CHARS = 2_000;
export const LEAD_NAME_MAX_CHARS = 60;

/** Dias sem atividade até um lead ser frio, sem leads.retentionDays no config.json. */
export const LEAD_RETENTION_DEFAULT_DAYS = 90;
export const LEAD_RETENTION_MIN_DAYS = 7;
export const LEAD_RETENTION_MAX_DAYS = 3_650;

/** config.json, chave leads. */
export const leadsConfigSchema = z
  .object({ retentionDays: z.number().int().min(LEAD_RETENTION_MIN_DAYS).max(LEAD_RETENTION_MAX_DAYS).optional() })
  .strict();

// leads_retention -----------------------------------------------------------------------------------------------------------

/** Sem apply é uma prévia: as mesmas contagens, nada apagado. */
export const leadsRetentionParamsSchema = z.object({ apply: z.boolean().optional() }).strict();

const count = z.number().int().nonnegative();
/** Só contagens: nenhum id nem handle. */
export const leadsRetentionResultSchema = z.object({
  /** false = prévia. */
  applied: z.boolean(),
  days: count,
  /** Frio = sem atividade desde antes disto (epoch ms). */
  cutoff: z.number().int(),
  /** Leads apagados. */
  leads: count,
  byStatus: z.partialRecord(z.enum(LEAD_STATUSES), count),
  /** Dos leads apagados: perfis apagados, e perfis que ficam porque são de criadores que outras leituras usam. */
  profiles: z.object({ deleted: count, kept: count }),
  /** Dos perfis apagados: posts deles, comentários, relações (curtiu, comentou, segue, sugerida). */
  posts: count,
  comments: count,
  relations: count,
  /** Listas salvas por filter_users, mais velhas que o prazo. */
  peopleLists: count,
  /** Leads que ficam. */
  remaining: count,
});
export type LeadsRetentionResult = z.infer<typeof leadsRetentionResultSchema>;

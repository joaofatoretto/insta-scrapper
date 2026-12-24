// Campanhas de DM (sessão 6.2): uma lista de leads, um texto-base e uma primeira mensagem escrita para cada um. As regras do texto, os métodos do /rpc e as
// entradas das tools. Uma campanha não aprova nem envia nada por conta própria: a mensagem é a de outbound.ts, com a mesma aprovação e o mesmo envio.
import { z } from 'zod';
import { IG_HANDLE_PATTERN } from './constants';
import { JOB_ID_PATTERN } from './jobs';
import { LEAD_NAME_MAX_CHARS, LEADS_MAX_IDS, leadFilterSchema, leadName, leadTargetSchema, leadViewSchema } from './leads';
import { MESSAGE_MAX_CHARS } from './text';
import { messageTextSchema } from './outbound';

/** active: envia o que estiver aprovado; paused: nada sai até resume; done: acabou (tudo resolvido, prazo vencido ou encerrada). */
export const CAMPAIGN_STATUSES = ['active', 'paused', 'done'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** Cada lead da campanha: sem texto ainda (to_write), a situação da mensagem dele, ou skipped (pulado, com o motivo em code). */
export const CAMPAIGN_ENTRY_STATUSES = ['to_write', 'draft', 'approved', 'sending', 'sent', 'uncertain', 'failed', 'skipped'] as const;
export type CampaignEntryStatus = (typeof CAMPAIGN_ENTRY_STATUSES)[number];

/** Toque opcional antes da DM: curtir o post mais novo que o banco tem da pessoa, ou seguir. */
export const CAMPAIGN_WARMUPS = ['none', 'like', 'follow'] as const;
export type CampaignWarmup = (typeof CAMPAIGN_WARMUPS)[number];

/** Por onde o usuário aprovou. */
export const APPROVAL_VIAS = ['chat', 'terminal', 'page'] as const;
export type ApprovalVia = (typeof APPROVAL_VIAS)[number];

export const CAMPAIGN_MAX_LEADS = 200;
/** Mensagens por chamada de campaign_write. */
export const CAMPAIGN_MAX_WRITES = 50;
/** Prazo: depois dele, o que não saiu é pulado. */
export const CAMPAIGN_DEFAULT_DAYS = 14;
export const CAMPAIGN_MAX_DAYS = 90;
/** Follow-up (sessão 6.5): dias entre a primeira mensagem de cada pessoa e o follow-up dela. */
export const FOLLOW_UP_DEFAULT_DAYS = 5;
export const FOLLOW_UP_MIN_DAYS = 2;
export const FOLLOW_UP_MAX_DAYS = 30;
/** Teto da primeira mensagem, bem abaixo do da DM: a de alguém que ainda não conhece quem escreve é curta. */
export const COLD_MESSAGE_MAX_CHARS = 500;
/** Página de campaign_get: leads, e caracteres de texto (sempre ao menos um). O que é mostrado para aprovar nunca é cortado. */
export const CAMPAIGN_PAGE_DEFAULT = 10;
export const CAMPAIGN_PAGE_MAX = 30;
export const CAMPAIGN_PAGE_CHARS = 5_000;
/** Falhas e leads que ficaram de fora mostrados numa resposta; as contagens valem para todos. */
export const CAMPAIGN_MAX_SHOWN = 20;

/** Terminações que sempre dizem que é um endereço, e outras que também são o começo de uma frase colada na anterior ("Adorei.Me conta"). */
const TLD = 'com|net|org|br|gov|edu';
const TLD_SHORT = 'pt|io|me|app|dev|co|ly|ee|gle|link|bio|site|online|shop|store|info|ai|gg|tv|page|club|digital|agency|tech|xyz|be|to|cc|gl|gd|art|vip|blog|studio|design|live|social|world|zone|work|team|pro|one|fun|top|uk|us|es|fr';
const SCHEME = /[a-z][a-z0-9+.-]*:\/\/\S|\bwww\.\S/i;
/** palavra.palavra..., com o que vem logo antes e, se houver, um caminho. */
const DOMAIN = /(\S?)(@?)(?<![\p{L}\p{N}.-])([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)(\/\S)?/gu;
const ALWAYS = new RegExp('^(?:' + TLD + ')$', 'i');
const SHORT = new RegExp('^(?:' + TLD_SHORT + ')$', 'i');

/** O texto leva um link ou o endereço de um site (ou um e-mail)? Uma menção ("@loja.br") não conta. */
export function hasLink(raw: string): boolean {
  const text = raw.normalize('NFKC');
  if (SCHEME.test(text)) return true;
  for (const m of text.matchAll(DOMAIN)) {
    const [, before = '', at = '', name = '', path] = m;
    const labels = name.split('.').slice(1);
    if (path !== undefined && /^\p{L}{2,}$/u.test(labels.at(-1)!)) return true;
    if (at === '@' ? !/[\p{L}\p{N}]/u.test(before) : before === '@') continue;
    // Qualquer pedaço depois do primeiro: o endereço pode estar colado na palavra seguinte. Maiúscula depois do ponto é começo de frase, sem o espaço.
    if (labels.some((l) => ALWAYS.test(l) || (SHORT.test(l) && !/^\p{Lu}\p{Ll}/u.test(l)))) return true;
  }
  return false;
}

/** O que impede este texto de ser uma primeira mensagem; null = nada. */
export function coldMessageProblem(text: string): string | null {
  if (text.length > COLD_MESSAGE_MAX_CHARS) return 'A primeira mensagem tem até ' + COLD_MESSAGE_MAX_CHARS + ' caracteres (esta tem ' + text.length + ').';
  if (hasLink(text)) return 'A primeira mensagem não leva link nem endereço de site.';
  if (/[{}]|\[[^\]]*\]/.test(text)) return 'O texto ainda tem um campo por preencher ({...} ou [...]).';
  return null;
}

const words = (s: string): string[] => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export interface MessagePerson {
  handle: string | null;
  fullName: string | null;
}

/**
 * O que sobra do texto para dizer se duas pessoas receberiam a mesma mensagem: sem os nomes e os handles destas pessoas (as duas que se comparam), nem
 * caixa, acentos, pontuação e emojis. Trocar só o nome não é personalizar. '' = não sobra palavra nenhuma.
 */
export function messageKey(text: string, ...people: MessagePerson[]): string {
  const names = new Set(people.flatMap((p) => words((p.fullName ?? '') + ' ' + (p.handle ?? ''))).filter((w) => w.length > 1));
  return words(text).filter((w) => !names.has(w)).join(' ');
}

const count = z.number().int().nonnegative();
const id = z.string().regex(JOB_ID_PATTERN);
const leadId = z.string().regex(/^[0-9]{1,32}$/);
const name = z.string().max(1_000).refine((s) => leadName(s) !== null, 'nome vazio ou longo demais').transform((s) => leadName(s)!);
/** O id ou o nome da campanha. */
const ref = z.string().min(1).max(1_000);

// Métodos do daemon -------------------------------------------------------------------------------------------------------------

export const campaignCreateParamsSchema = z
  .object({
    name,
    baseText: messageTextSchema,
    target: leadTargetSchema,
    warmup: z.enum(CAMPAIGN_WARMUPS).optional(),
    days: z.number().int().min(1).max(CAMPAIGN_MAX_DAYS).optional(),
    /** De que conta sai, por handle (uma que já rodou um job); ausente = a ativa na aba. */
    account: z.string().regex(IG_HANDLE_PATTERN).transform((h) => h.toLowerCase()).optional(),
  })
  .strict();

/** Quem recebeu a primeira mensagem de campaign e não respondeu. O prazo (days) é o desta campanha nova; o da primeira não conta mais. */
export const campaignFollowUpParamsSchema = z
  .object({
    campaign: ref,
    baseText: messageTextSchema,
    /** Ausente = o nome da primeira, com "(follow-up)". */
    name: name.optional(),
    afterDays: z.number().int().min(FOLLOW_UP_MIN_DAYS).max(FOLLOW_UP_MAX_DAYS).optional(),
    days: z.number().int().min(1).max(CAMPAIGN_MAX_DAYS).optional(),
    /** O usuário deixa abrir a conversa de quem não está na primeira página do inbox: se houver ali uma resposta não lida, ela fica lida. */
    openUnlisted: z.boolean().optional(),
  })
  .strict();

export const campaignWriteParamsSchema = z
  .object({ campaign: ref, messages: z.array(z.object({ lead: leadId, text: z.string().max(MESSAGE_MAX_CHARS * 4) }).strict()).min(1).max(CAMPAIGN_MAX_WRITES) })
  .strict();

/** O que aprovar: estas mensagens, todos os rascunhos da campanha, ou os dos leads deste filtro. */
export const campaignSelectSchema = z.union([
  z.object({ ids: z.array(id).min(1).max(CAMPAIGN_MAX_LEADS).transform((x) => [...new Set(x)]) }).strict(),
  z.object({ all: z.literal(true) }).strict(),
  z.object({ filter: leadFilterSchema.refine((f) => Object.values(f).some((v) => v !== undefined), 'filtro vazio') }).strict(),
]);
export type CampaignSelect = z.infer<typeof campaignSelectSchema>;

const review = z.string().regex(/^[0-9a-f]{16}$/);
export const campaignApproveParamsSchema = z
  .object({
    campaign: ref,
    /** O review de cada página de campaign_get que o usuário viu: só o texto mostrado nelas pode ser aprovado. */
    reviews: z.array(review).min(1).max(CAMPAIGN_MAX_LEADS),
    select: campaignSelectSchema,
    by: z.string().trim().min(1).max(60),
    via: z.enum(APPROVAL_VIAS),
  })
  .strict();

export const campaignGetParamsSchema = z
  .object({
    campaign: ref,
    /** Mostra os leads nesta situação; ausente = só o resumo. */
    show: z.enum(CAMPAIGN_ENTRY_STATUSES).optional(),
    offset: z.number().int().min(0).max(CAMPAIGN_MAX_LEADS).optional(),
    limit: z.number().int().min(1).max(CAMPAIGN_PAGE_MAX).optional(),
  })
  .strict();
export const campaignPauseParamsSchema = z.object({ campaign: ref, end: z.boolean().optional() }).strict();
export const campaignResumeParamsSchema = z.object({ campaign: ref }).strict();

export const campaignViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(CAMPAIGN_STATUSES),
  /** Por que está pausada ou acabou: USER, REOPENED (tinha acabado, e o usuário desfez uma rejeição), DEADLINE, ENDED, COMPLETED ou o código do que a parou. */
  code: z.string().nullable(),
  baseText: z.string(),
  warmup: z.enum(CAMPAIGN_WARMUPS),
  /** Uma campanha de follow-ups: de qual, e quantos dias depois da primeira mensagem de cada um; null = de primeiras mensagens. */
  followUp: z.object({ of: z.object({ id: z.string(), name: z.string() }), afterDays: count, openUnlisted: z.boolean() }).nullable(),
  account: z.object({ id: z.string(), handle: z.string().nullable() }),
  createdAt: count,
  deadline: count,
  counts: z.record(z.enum(CAMPAIGN_ENTRY_STATUSES), count),
  /** Motivos dos pulados e dos que falharam, com quantos de cada. */
  codes: z.record(z.string(), count),
  lastSentAt: count.nullable(),
  /** O que o próximo envio espera: o código e, quando se sabe, até quando (GAP = o intervalo entre envios). null = nada, ou não está ativa. */
  waiting: z.object({ code: z.string(), until: count.nullable() }).nullable(),
});
export type CampaignView = z.infer<typeof campaignViewSchema>;

export const campaignEntrySchema = z.object({
  leadId: z.string(),
  /** A ficha; null depois que a retenção a apagou. */
  lead: leadViewSchema.nullable(),
  messageId: z.string().nullable(),
  status: z.enum(CAMPAIGN_ENTRY_STATUSES),
  code: z.string().nullable(),
  text: z.string().nullable(),
  approval: z.object({ by: z.string(), at: count, via: z.enum(APPROVAL_VIAS).nullable() }).nullable(),
  sentAt: count.nullable(),
  /** O toque de aquecimento: done, ou por que não houve; null = ainda não, ou a campanha não tem. */
  warmup: z.string().nullable(),
  /** Já recebeu uma DM antes de o histórico do lead ser corrigido: quando. */
  lastDmAt: count.nullable(),
  /** Num follow-up: a primeira mensagem (text null = a retenção apagou), quando ela foi, e antes de quando este não sai. */
  first: z.object({ text: z.string().nullable(), sentAt: count, dueAt: count }).nullable(),
});
export type CampaignEntry = z.infer<typeof campaignEntrySchema>;

const failure = z.object({ leadId: z.string().nullable(), handle: z.string().nullable(), code: z.string(), message: z.string() });
export type CampaignFailure = z.infer<typeof failure>;

export const campaignCreateResultSchema = z.object({
  campaign: campaignViewSchema,
  /** Quem ficou de fora, por motivo, e os primeiros. */
  leftOut: z.record(z.string(), count),
  failures: z.array(failure),
});
export type CampaignCreateResult = z.infer<typeof campaignCreateResultSchema>;
export const campaignWriteResultSchema = z.object({ campaign: campaignViewSchema, saved: count, failed: count, failures: z.array(failure) });
export type CampaignWriteResult = z.infer<typeof campaignWriteResultSchema>;
export const campaignApproveResultSchema = z.object({ campaign: campaignViewSchema, approved: count, already: count, failed: count, failures: z.array(failure) });
export type CampaignApproveResult = z.infer<typeof campaignApproveResultSchema>;
export const campaignGetResultSchema = z.object({
  campaign: campaignViewSchema,
  entries: z.array(campaignEntrySchema),
  /** Quantos há nesta situação. */
  total: count,
  /** Com show draft: o que identifica exatamente estes textos para estas pessoas, para campaign_approve. */
  review: review.nullable(),
});
export type CampaignGetResult = z.infer<typeof campaignGetResultSchema>;
export const campaignListResultSchema = z.object({ campaigns: z.array(campaignViewSchema) });
export const campaignResultSchema = z.object({ campaign: campaignViewSchema });

// Job browse -------------------------------------------------------------------------------------------------------------------

/** Navegação normal entre envios: a página inicial e, às vezes, o perfil de um criador. Só ids nos params; nada é guardado. */
export const BROWSE_JOB = 'browse';
export const browseJobParamsSchema = z.object({ profiles: z.array(leadId).max(3) }).strict();
export type BrowseJobParams = z.infer<typeof browseJobParamsSchema>;

// Tools ------------------------------------------------------------------------------------------------------------------------

const oneOrMany = z.union([z.string().max(1_000), z.array(z.string().max(1_000)).max(CAMPAIGN_MAX_LEADS)]).optional();
const campaign = z.string().max(1_000).describe('O nome ou o id da campanha.');
const leadFilter = z
  .object({ status: oneOrMany.describe('Status do lead.'), tag: oneOrMany.describe('Etiquetas (todas).'), list: z.string().max(1_000).optional().describe('Lista de leads.') })
  .strict();

// Tipos largos de propósito, com nomes fechados (como MCP_SAVE_LEADS_TOOL_INPUT).
export const MCP_CREATE_CAMPAIGN_TOOL_INPUT = z.object({
  name: z.string().max(1_000).describe('Nome da campanha (até ' + LEAD_NAME_MAX_CHARS + ' caracteres), único.'),
  base_text: z.string().max(MESSAGE_MAX_CHARS * 4).describe('O texto-base: a ideia e o tom, de onde sai a mensagem de cada lead. Nunca é enviado como está.'),
  list: z.string().max(1_000).optional().describe('Os leads são os desta lista.'),
  ids: z.union([z.string().max(64), z.array(z.string().max(64)).max(500)]).optional().describe('Ou estes ids de list_leads, até ' + LEADS_MAX_IDS + '.'),
  filter: leadFilter.optional().describe('Ou os que list_leads mostra com estes filtros.'),
  warmup: z.string().max(16).optional().describe('Toque antes da DM: none (padrão), like (curtir o post mais novo) ou follow. É público: só se o usuário pedir.'),
  days: z.number().optional().describe('Prazo em dias (1 a ' + CAMPAIGN_MAX_DAYS + ', padrão ' + CAMPAIGN_DEFAULT_DAYS + '): depois dele, o que não saiu é pulado.'),
  account: z.string().max(64).optional().describe('De qual conta do usuário sai (handle); padrão: a ativa na aba. Fica fixa.'),
}).strict();
export const MCP_CREATE_FOLLOW_UP_TOOL_INPUT = z.object({
  campaign: campaign.describe('A campanha das primeiras mensagens (nome ou id); pode já ter acabado.'),
  base_text: z.string().max(MESSAGE_MAX_CHARS * 4).describe('O texto-base do follow-up: a ideia e o tom, diferente da primeira mensagem. Nunca é enviado como está.'),
  after_days: z.number().optional().describe('Dias entre a primeira mensagem de cada pessoa e o follow-up dela (' + FOLLOW_UP_MIN_DAYS + ' a ' + FOLLOW_UP_MAX_DAYS + ', padrão ' + FOLLOW_UP_DEFAULT_DAYS + ').'),
  days: z.number().optional().describe('Prazo desta campanha em dias, a partir de agora (1 a ' + CAMPAIGN_MAX_DAYS + ', padrão ' + CAMPAIGN_DEFAULT_DAYS + ').'),
  name: z.string().max(1_000).optional().describe('Nome (até ' + LEAD_NAME_MAX_CHARS + ' caracteres); padrão: o da campanha, com "(follow-up)".'),
  open_unlisted: z.boolean().optional().describe('true só se o USUÁRIO disser que pode: abre também a conversa de quem não está na primeira página do inbox (sem isso, essas pessoas são puladas). Se houver ali uma resposta não lida, ela fica lida, e o follow-up não sai.'),
}).strict();
export const MCP_WRITE_MESSAGES_TOOL_INPUT = z.object({
  campaign,
  messages: z.array(z.object({ lead: z.string().max(64).describe('O id do lead.'), text: z.string().max(MESSAGE_MAX_CHARS * 4).describe('A mensagem dele, até ' + COLD_MESSAGE_MAX_CHARS + ' caracteres, sem link.') }).strict())
    .max(500).describe('Até ' + CAMPAIGN_MAX_WRITES + ' por vez.'),
}).strict();
export const MCP_APPROVE_MESSAGES_TOOL_INPUT = z.object({
  campaign,
  reviews: z.union([z.string().max(64), z.array(z.string().max(64)).max(CAMPAIGN_MAX_LEADS)]).describe('O review de cada página de campaign_status (show: "draft") que o usuário viu.'),
  ids: oneOrMany.describe('Só estas mensagens (id da mensagem).'),
  all_pending: z.boolean().optional().describe('true: todos os rascunhos da campanha; cada um precisa estar numa das páginas vistas.'),
  filter: leadFilter.optional().describe('Só as dos leads que list_leads mostra com estes filtros.'),
}).strict();
export const MCP_CAMPAIGN_STATUS_TOOL_INPUT = z.object({
  campaign: campaign.optional().describe('O nome ou o id; sem ele, todas as campanhas.'),
  show: z.string().max(16).optional().describe('Mostra também os leads nesta situação: ' + CAMPAIGN_ENTRY_STATUSES.join(', ') + '.'),
  offset: z.number().optional().describe('Pula os primeiros (padrão 0).'),
  limit: z.number().optional().describe('Leads por resposta (1 a ' + CAMPAIGN_PAGE_MAX + ', padrão ' + CAMPAIGN_PAGE_DEFAULT + ').'),
}).strict();
export const MCP_PAUSE_CAMPAIGN_TOOL_INPUT = z.object({ campaign, end: z.boolean().optional().describe('true encerra de vez: o que não saiu é pulado, e os leads ficam livres para outra campanha.') }).strict();
export const MCP_RESUME_CAMPAIGN_TOOL_INPUT = z.object({ campaign }).strict();


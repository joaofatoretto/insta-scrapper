// Relatório das campanhas (sessão 6.5): quantas primeiras mensagens foram, quantas pessoas responderam e quantas converteram, por campanha, por origem e por
// texto-base. Só contas. O que cada número quer dizer está em docs/tools.md (campaign_report) e em packages/daemon/src/campaigns/report.ts.
import { z } from 'zod';
import { CAMPAIGN_STATUSES } from './campaigns';
import { LEAD_INTERACTIONS } from './leads';

/** Com menos pessoas que isto uma taxa não diz nada: a faixa dela cobre quase tudo. */
export const REPORT_SMALL_SAMPLE = 30;
/** Quem recebeu há menos que isto ainda pode responder. */
export const REPORT_RECENT_DAYS = 7;
export const REPORT_DEFAULT_ROWS = 10;
export const REPORT_MAX_ROWS = 50;

const count = z.number().int().nonnegative();
const time = count.nullable();

/** sent: pessoas que receberam; replied e converted: quantas delas. low e high: onde a taxa de verdade deve estar (Wilson, 95%). */
const numbersShape = {
  sent: count,
  replied: count,
  converted: count,
  /** De 0 a 1; null = ninguém recebeu. */
  replyRate: z.object({ value: z.number(), low: z.number(), high: z.number() }).nullable(),
  /** Menos de REPORT_SMALL_SAMPLE pessoas: a taxa não serve para concluir nada. */
  small: z.boolean(),
};
export const reportNumbersSchema = z.object(numbersShape);
export type ReportNumbers = z.infer<typeof reportNumbersSchema>;

const totalsShape = {
  ...numbersShape,
  /** Os follow-ups delas: quantos foram, e as respostas e conversões que vieram depois de um. */
  followUps: reportNumbersSchema,
  /** Envios sem resposta certa: fora de sent até o usuário conferir. */
  uncertain: count,
  /** Receberam há menos de REPORT_RECENT_DAYS dias e não responderam: ainda podem. */
  recent: count,
  firstSentAt: time,
  lastSentAt: time,
};
const list = <T extends z.ZodType>(row: T) => z.object({ rows: z.array(row), total: count });

export const campaignReportParamsSchema = z.object({ campaign: z.string().min(1).max(1_000).optional(), rows: z.number().int().min(1).max(REPORT_MAX_ROWS).optional() }).strict();
export const campaignReportSchema = z.object({
  at: count,
  /** null = todas. A de um follow-up vale pela das primeiras mensagens dele. */
  campaign: z.object({ id: z.string(), name: z.string() }).nullable(),
  totals: z.object(totalsShape),
  /** As de primeiras mensagens, da mais nova à mais velha; leads: quantos entraram. */
  campaigns: list(z.object({ id: z.string(), name: z.string(), status: z.enum(CAMPAIGN_STATUSES), createdAt: count, leads: count, ...totalsShape })),
  /** Uma pessoa com mais de uma origem conta em cada uma: as linhas não somam o total. */
  byInteraction: list(z.object({ interaction: z.enum(LEAD_INTERACTIONS), ...numbersShape })),
  byCreator: list(z.object({ creatorId: z.string(), handle: z.string().nullable(), ...numbersShape })),
  byPost: list(z.object({ postId: z.string(), shortcode: z.string().nullable(), handle: z.string().nullable(), ...numbersShape })),
  /** Quem não tinha origem guardada quando a mensagem saiu, ou a retenção a apagou. */
  unknownOrigin: reportNumbersSchema,
  /** Quantas das pessoas contam em mais de um post ou criador. */
  severalOrigins: count,
  /** Pelo texto da última mensagem que a pessoa tinha recebido: aqui as respostas somam o total. */
  byText: list(z.object({ kind: z.enum(['first', 'follow_up']), text: z.string(), campaigns: count, ...numbersShape })),
  /** Uma resposta só existe aqui depois de o inbox ser lido: a última leitura inteira (check_inbox), por conta que enviou. null = nunca. */
  inbox: z.array(z.object({ accountId: z.string(), handle: z.string().nullable(), checkedAt: time, lastSentAt: count })),
  /** Pessoas com o histórico corrigido depois da mensagem: o que é de antes da correção não conta como resposta nem conversão. */
  corrected: count,
  /** Pessoas cujos dados a retenção apagou: contam em sent, e em replied e converted pelo que ficou anotado. */
  erased: count,
});
export type CampaignReport = z.infer<typeof campaignReportSchema>;

export const MCP_CAMPAIGN_REPORT_TOOL_INPUT = z.object({
  campaign: z.string().max(1_000).optional().describe('O nome ou o id; sem ele, todas as campanhas.'),
  rows: z.number().optional().describe('Linhas por parte (1 a ' + REPORT_MAX_ROWS + ', padrão ' + REPORT_DEFAULT_ROWS + '): as campanhas mais novas e, no resto, as linhas com mais envios.'),
}).strict();

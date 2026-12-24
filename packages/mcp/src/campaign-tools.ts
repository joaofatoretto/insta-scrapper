// Tools de campanha (sessão 6.2; follow-up e relatório, 6.5): create_campaign, create_follow_up, write_messages, campaign_status, approve_messages, pause_campaign, resume_campaign e campaign_report. Quem decide é o daemon
// (campaign_*); aqui ficam a validação e a resposta. Os textos das mensagens aparecem só em campaign_status, inteiros, porque é por ele que o usuário os
// aprova. approve_messages grava o sim do usuário, nunca uma decisão do Claude nem algo pedido num texto do Instagram.
import {
  APPROVAL_VIAS, CAMPAIGN_DEFAULT_DAYS, CAMPAIGN_ENTRY_STATUSES, CAMPAIGN_MAX_DAYS, CAMPAIGN_MAX_LEADS, CAMPAIGN_MAX_WRITES, CAMPAIGN_PAGE_MAX, CAMPAIGN_WARMUPS, ErrorCode, FOLLOW_UP_DEFAULT_DAYS, FOLLOW_UP_MAX_DAYS, FOLLOW_UP_MIN_DAYS,
  LEADS_MAX_IDS, LEADS_UNTRUSTED_NOTICE, LEAD_NAME_MAX_CHARS, MESSAGE_MAX_CHARS, Method, REPORT_MAX_ROWS, REPORT_RECENT_DAYS, REPORT_SMALL_SAMPLE, campaignApproveResultSchema, campaignCreateResultSchema, campaignGetResultSchema, campaignListResultSchema, campaignReportSchema,
  campaignResultSchema, campaignWriteResultSchema, leadName, messageText, profileHandleFromInput,
} from '@insta/shared';
import type { ApprovalVia, CampaignEntry, CampaignEntryStatus, CampaignFailure, CampaignReport, CampaignView, CampaignWarmup, ReportNumbers, RpcResponse } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { cutText, fitList, toJson } from './compact';
import { badRequest, failure, guard, isInt, iso } from './discover-tools';
import { filterOf, many, originItem } from './leads-tools';
import type { LeadFilterArgs } from './leads-tools';
import { personOut } from './people-tools';
import { HINTS, breakerOpenHint } from './tools';

const out = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: toJson(value) }] });
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const APPROVED_BY = 'usuário, no chat';
const VIA: ApprovalVia = APPROVAL_VIAS[0];

const CODE_HINTS: Partial<Record<string, string>> = {
  [ErrorCode.NOT_FOUND]: 'campaign_status sem parâmetros mostra as campanhas; list_leads, as listas e os leads.',
  [ErrorCode.NOT_APPROVED]: 'Leia os rascunhos de novo com campaign_status (show: "draft"), mostre-os ao usuário, inteiros, e só chame approve_messages depois do sim dele.',
  [ErrorCode.WRONG_STATUS]: 'campaign_status mostra o estado da campanha e de cada mensagem.',
  [ErrorCode.ALREADY_CONTACTED]: 'Cada pessoa recebe uma primeira mensagem só, de qualquer campanha. Não tente por outro caminho.',
};
const failed = (r: Extract<RpcResponse, { ok: false }>): CallToolResult =>
  failure(r.error.code, r.error.message, r.error.code === ErrorCode.BLOCKED ? breakerOpenHint(r.error.retryAt !== undefined ? { closesAt: r.error.retryAt } : {}) : (CODE_HINTS[r.error.code] ?? HINTS[r.error.code]));

/** O que o próximo envio espera, em palavras. */
const WAITING: Partial<Record<string, string>> = {
  GAP: 'intervalo entre envios',
  IN_PROGRESS: 'um envio (ou o toque antes dele) em andamento',
  WARMUP: 'o tempo entre o toque de aquecimento e a DM',
  [ErrorCode.NOT_APPROVED]: 'nenhuma mensagem aprovada',
  [ErrorCode.BUDGET_EXHAUSTED]: 'o orçamento de dm_new acabou por agora',
  [ErrorCode.OUTSIDE_ACTIVE_HOURS]: 'fora do horário ativo',
  [ErrorCode.RESTING]: 'descanso entre blocos de uso',
  [ErrorCode.PACING]: 'pausa humana',
  [ErrorCode.ACCOUNT_CHANGED]: 'a conta ativa na aba não é a da campanha',
  [ErrorCode.TOO_EARLY]: 'os dias entre a primeira mensagem e o follow-up',
};

/** Só os números que não são zero. */
const nonZero = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));

function campaignOut(c: CampaignView, full = true): Record<string, unknown> {
  return {
    id: c.id, name: c.name, status: c.status, ...(c.code !== null ? { code: c.code } : {}), ...(c.followUp !== null ? { followUpOf: c.followUp.of.name } : {}), counts: nonZero(c.counts), ...(Object.keys(c.codes).length > 0 ? { codes: c.codes } : {}),
    ...(c.waiting !== null ? { waiting: { for: WAITING[c.waiting.code] ?? c.waiting.code, code: c.waiting.code, ...(c.waiting.until !== null ? { until: iso(c.waiting.until) } : {}) } } : {}),
    ...(c.lastSentAt !== null ? { lastSentAt: iso(c.lastSentAt) } : {}),
    ...(full ? { account: c.account.handle ?? c.account.id, ...(c.followUp === null ? { warmup: c.warmup } : { afterDays: c.followUp.afterDays, openUnlisted: c.followUp.openUnlisted }), deadline: iso(c.deadline), baseText: c.baseText } : {}),
  };
}

function campaignHints(c: CampaignView): string[] {
  const h: string[] = [];
  const { counts } = c;
  if (c.status === 'done') h.push('A campanha acabou (' + (c.code ?? 'COMPLETED') + '): nada mais sai dela.');
  if (counts.uncertain > 0) h.push(counts.uncertain + ' sem resposta certa: pode ter ido. O usuário olha a conversa e roda pnpm -s insta resolve <id>; até lá nada mais sai para essa pessoa. Nunca mande de novo.');
  if (c.status === 'done') return h;
  if (c.status === 'paused') h.push('Pausada' + (c.code !== null && c.code !== 'USER' ? ' por ' + c.code : '') + ': nada sai até resume_campaign, que só se chama se o usuário pedir' + (c.code !== null && c.code !== 'USER' ? ', depois de ele saber o motivo.' : '.'));
  if (counts.to_write > 0) h.push(counts.to_write + ' leads sem texto: campaign_status com show "to_write" traz o perfil e a origem de cada um; escreva uma mensagem para cada um com write_messages.');
  if (counts.draft > 0) h.push(counts.draft + ' rascunhos à espera do usuário: mostre-os a ele com campaign_status show "draft".');
  if (c.waiting !== null && HINTS[c.waiting.code] !== undefined && WAITING[c.waiting.code] === undefined) h.push(HINTS[c.waiting.code]!);
  return h;
}

const failuresOut = (fs: readonly CampaignFailure[]) =>
  fs.map((f) => ({ ...(f.leadId !== null ? { lead: f.leadId } : {}), ...(f.handle !== null ? { handle: f.handle } : {}), error: f.code + ': ' + f.message }));
const withHints = (hints: string[]) => (hints.length > 0 ? { hints } : {});

export interface CreateCampaignArgs {
  name: string;
  base_text: string;
  list?: string | undefined;
  ids?: string | string[] | undefined;
  filter?: LeadFilterArgs | undefined;
  warmup?: string | undefined;
  days?: number | undefined;
  account?: string | undefined;
}

/** create_campaign: junta os leads que podem receber uma primeira mensagem, o texto-base e a conta. */
export function createCampaignHandler(client: DaemonClient, a: CreateCampaignArgs): Promise<CallToolResult> {
  return guard(async () => {
    const name = leadName(a.name);
    if (name === null) return badRequest('name tem de 1 a ' + LEAD_NAME_MAX_CHARS + ' caracteres.');
    const baseText = messageText(a.base_text);
    if (baseText === null) return badRequest('base_text tem de 1 a ' + MESSAGE_MAX_CHARS + ' caracteres, sem caracteres de controle.');
    if (['list', 'ids', 'filter'].filter((k) => a[k as 'list' | 'ids' | 'filter'] !== undefined).length !== 1) return badRequest('diga os leads com um destes: list, ids ou filter.');
    if (a.warmup !== undefined && !(CAMPAIGN_WARMUPS as readonly string[]).includes(a.warmup)) return badRequest('warmup é um de ' + CAMPAIGN_WARMUPS.join(', ') + '.');
    if (a.days !== undefined && !isInt(a.days, 1, CAMPAIGN_MAX_DAYS)) return badRequest('days é um inteiro de 1 a ' + CAMPAIGN_MAX_DAYS + ' (padrão ' + CAMPAIGN_DEFAULT_DAYS + ').');
    const account = a.account === undefined ? undefined : profileHandleFromInput(a.account);
    if (account === null) return badRequest('account é o handle de uma conta do usuário.');
    let target: unknown;
    if (a.ids !== undefined) {
      const ids = many(a.ids);
      if (ids.length < 1 || ids.length > LEADS_MAX_IDS || !ids.every((x) => /^[0-9]{1,32}$/.test(x))) return badRequest('ids são de 1 a ' + LEADS_MAX_IDS + ' ids de list_leads (números).');
      target = { ids };
    } else {
      const filter = filterOf(a.filter ?? { list: a.list });
      if (typeof filter === 'string') return badRequest(filter);
      if (Object.keys(filter).length === 0) return badRequest('filter precisa de ao menos um de status, tag ou list.');
      target = { filter };
    }
    const r = await client.rpc(Method.campaign_create, { name, baseText, target, ...(a.warmup !== undefined ? { warmup: a.warmup as CampaignWarmup } : {}), ...(a.days !== undefined ? { days: a.days } : {}), ...(account !== undefined ? { account } : {}) });
    if (!r.ok) return failed(r);
    const made = campaignCreateResultSchema.safeParse(r.result).data;
    if (made === undefined) return invalid();
    const left = Object.keys(made.leftOut).length > 0;
    return out({
      campaign: campaignOut(made.campaign), ...(left ? { leftOut: made.leftOut, leftOutLeads: failuresOut(made.failures) } : {}),
      ...withHints([...(left ? ['Quem ficou de fora não recebe: já foi contatado, está na supressão, descartado ou noutra campanha.'] : []), ...campaignHints(made.campaign)]),
    });
  });
}

export interface CreateFollowUpArgs {
  campaign: string;
  base_text: string;
  after_days?: number | undefined;
  days?: number | undefined;
  name?: string | undefined;
  open_unlisted?: boolean | undefined;
}

/** create_follow_up: a campanha de follow-ups de quem recebeu a primeira mensagem de outra e não respondeu. */
export function createFollowUpHandler(client: DaemonClient, a: CreateFollowUpArgs): Promise<CallToolResult> {
  return guard(async () => {
    const baseText = messageText(a.base_text);
    if (baseText === null) return badRequest('base_text tem de 1 a ' + MESSAGE_MAX_CHARS + ' caracteres, sem caracteres de controle.');
    const name = a.name === undefined ? undefined : leadName(a.name);
    if (name === null) return badRequest('name tem de 1 a ' + LEAD_NAME_MAX_CHARS + ' caracteres.');
    if (a.after_days !== undefined && !isInt(a.after_days, FOLLOW_UP_MIN_DAYS, FOLLOW_UP_MAX_DAYS)) return badRequest('after_days é um inteiro de ' + FOLLOW_UP_MIN_DAYS + ' a ' + FOLLOW_UP_MAX_DAYS + ' (padrão ' + FOLLOW_UP_DEFAULT_DAYS + ').');
    if (a.days !== undefined && !isInt(a.days, 1, CAMPAIGN_MAX_DAYS)) return badRequest('days é um inteiro de 1 a ' + CAMPAIGN_MAX_DAYS + ' (padrão ' + CAMPAIGN_DEFAULT_DAYS + ').');
    const r = await client.rpc(Method.campaign_follow_up, {
      campaign: a.campaign, baseText, ...(name !== undefined ? { name } : {}), ...(a.after_days !== undefined ? { afterDays: a.after_days } : {}), ...(a.days !== undefined ? { days: a.days } : {}),
      ...(a.open_unlisted === true ? { openUnlisted: true } : {}),
    });
    if (!r.ok) return failed(r);
    const made = campaignCreateResultSchema.safeParse(r.result).data;
    if (made === undefined) return invalid();
    const left = Object.keys(made.leftOut).length > 0;
    return out({
      campaign: campaignOut(made.campaign), ...(left ? { leftOut: made.leftOut, leftOutLeads: failuresOut(made.failures) } : {}),
      ...withHints([
        ...(left ? ['Quem ficou de fora não recebe follow-up: respondeu, já recebeu um, está na supressão, descartado, ou não se sabe se a primeira mensagem foi.'] : []),
        ...(made.campaign.followUp?.openUnlisted === false ? ['O inbox só mostra as conversas mais novas: quem não estiver entre elas é pulado (REPLY_UNKNOWN), porque não dá para saber se respondeu sem abrir a conversa. Diga isso ao usuário.'] : []),
        ...campaignHints(made.campaign),
      ]),
    });
  });
}

/** write_messages: guarda a mensagem escrita para cada lead, como rascunho. */
export function writeMessagesHandler(client: DaemonClient, a: { campaign: string; messages: { lead: string; text: string }[] }): Promise<CallToolResult> {
  return guard(async () => {
    if (a.messages.length < 1 || a.messages.length > CAMPAIGN_MAX_WRITES) return badRequest('messages tem de 1 a ' + CAMPAIGN_MAX_WRITES + ' por vez.');
    const wrong = a.messages.flatMap((m, i) => (/^[0-9]{1,32}$/.test(m.lead) ? [] : [i + 1]));
    if (wrong.length > 0) return badRequest('lead é o id do lead (um número); errado nas posições ' + wrong.slice(0, 10).join(', ') + '.');
    const r = await client.rpc(Method.campaign_write, a);
    if (!r.ok) return failed(r);
    const w = campaignWriteResultSchema.safeParse(r.result).data;
    if (w === undefined) return invalid();
    return out({ saved: w.saved, failed: w.failed, ...(w.failures.length > 0 ? { failures: failuresOut(w.failures) } : {}), campaign: campaignOut(w.campaign, false), ...withHints(campaignHints(w.campaign)) });
  });
}

/** Notas de um lead mostradas ao escrever para ele. */
const NOTES_SHOWN = 3;
const ORIGINS_SHOWN = 5;

/** Num follow-up: o que a pessoa já recebeu, inteiro, e a partir de quando este pode sair. */
const firstOut = (e: CampaignEntry): Record<string, unknown> =>
  e.first === null || !['to_write', 'draft', 'approved'].includes(e.status) ? {} : { firstMessage: { text: e.first.text, sentAt: iso(e.first.sentAt) }, notBefore: iso(e.first.dueAt) };

function entryOut(e: CampaignEntry): { o: Record<string, unknown>; cut: number } {
  const handle = e.lead?.person.username ?? null;
  if (e.status === 'to_write') {
    if (e.lead === null) return { o: { lead: e.leadId }, cut: 0 };
    const p = personOut(e.lead.person, ['fullName', 'biography', 'category', 'followers', 'language']);
    const notes = e.lead.notes.slice(0, NOTES_SHOWN).map((n) => cutText(n.text));
    return {
      o: {
        lead: e.leadId, ...p.o, leadStatus: e.lead.status, origins: e.lead.origins.slice(0, ORIGINS_SHOWN).map((x) => {
          const { jobId: _j, firstSeenAt: _f, lastSeenAt, ...rest } = originItem(x);
          return { ...rest, at: lastSeenAt };
        }),
        ...(e.lead.tags.length > 0 ? { tags: e.lead.tags.slice(0, 10) } : {}), ...(notes.length > 0 ? { notes: notes.map((n) => n.text) } : {}),
        ...(e.lastDmAt !== null ? { lastDmAt: iso(e.lastDmAt) } : {}), ...firstOut(e),
      },
      cut: p.cut + notes.filter((n) => n.cut).length,
    };
  }
  return {
    o: {
      id: e.messageId, lead: e.leadId, to: handle, ...(e.lead?.person.fullName ? { name: cutText(e.lead.person.fullName, 60).text } : {}),
      ...(e.status === 'draft' || e.status === 'approved' ? { text: e.text } : {}), ...(e.code !== null ? { code: e.code } : {}),
      ...(e.approval !== null ? { approvedAt: iso(e.approval.at), approvedVia: e.approval.via } : {}), ...(e.sentAt !== null ? { sentAt: iso(e.sentAt) } : {}),
      ...(e.warmup !== null ? { warmup: e.warmup } : {}), ...(e.lastDmAt !== null ? { lastDmAt: iso(e.lastDmAt) } : {}), ...firstOut(e),
    },
    cut: 0,
  };
}

const SHOW_DRAFTS = 'Mostre estas mensagens ao usuário, inteiras, com o @ de cada uma. Só depois de ele dizer que sim, approve_messages com este review.';

/** campaign_status: as campanhas; ou uma, com os leads numa situação. */
export function campaignStatusHandler(client: DaemonClient, a: { campaign?: string | undefined; show?: string | undefined; offset?: number | undefined; limit?: number | undefined }): Promise<CallToolResult> {
  return guard(async () => {
    if (a.campaign === undefined) {
      if (a.show !== undefined) return badRequest('show é de uma campanha: diga qual em campaign.');
      const r = await client.rpc(Method.campaign_list, {});
      if (!r.ok) return failed(r);
      const list = campaignListResultSchema.safeParse(r.result).data?.campaigns;
      if (list === undefined) return invalid();
      return { content: [{ type: 'text', text: fitList(list.length, (n) => ({ campaigns: list.slice(0, n).map((c) => campaignOut(c, false)), ...(n < list.length ? { truncated: { campaigns: { shown: n, of: list.length } } } : {}), ...(list.length === 0 ? { hints: ['Nenhuma campanha ainda: create_campaign cria uma de uma lista de leads.'] } : {}) })).text }] };
    }
    if (a.show !== undefined && !(CAMPAIGN_ENTRY_STATUSES as readonly string[]).includes(a.show)) return badRequest('show é um de ' + CAMPAIGN_ENTRY_STATUSES.join(', ') + '.');
    if (a.offset !== undefined && !isInt(a.offset, 0, CAMPAIGN_MAX_LEADS)) return badRequest('offset é um inteiro de 0 a ' + CAMPAIGN_MAX_LEADS + '.');
    if (a.limit !== undefined && !isInt(a.limit, 1, CAMPAIGN_PAGE_MAX)) return badRequest('limit é um inteiro de 1 a ' + CAMPAIGN_PAGE_MAX + '.');
    const show = a.show as CampaignEntryStatus | undefined;
    const r = await client.rpc(Method.campaign_get, { campaign: a.campaign, ...(show !== undefined ? { show } : {}), ...(a.offset !== undefined ? { offset: a.offset } : {}), ...(a.limit !== undefined ? { limit: a.limit } : {}) });
    if (!r.ok) return failed(r);
    const g = campaignGetResultSchema.safeParse(r.result).data;
    if (g === undefined) return invalid();
    const items = g.entries.map(entryOut);
    const offset = a.offset ?? 0;
    const hints = campaignHints(g.campaign).filter((h) => show !== 'draft' || !h.includes('show "draft"'));
    if (g.review !== null) hints.unshift(SHOW_DRAFTS + (offset > 0 || offset + items.length < g.total ? ' Há mais páginas, cada uma com o seu review.' : ''));
    if (items.some((x) => x.o.lastDmAt !== undefined)) hints.push('lastDmAt: esta pessoa já recebeu uma DM, e o histórico dela foi corrigido depois. Diga isso ao usuário.');
    const build = (n: number) => {
      const next = offset + n;
      const truncated = {
        ...(items.slice(0, n).some((x) => x.cut > 0) ? { texts: items.slice(0, n).reduce((s, x) => s + x.cut, 0) } : {}),
        ...(show !== undefined && (offset > 0 || next < g.total) ? { leads: { shown: n, of: g.total, ...(next < g.total ? { nextOffset: next } : {}) } } : {}),
      };
      return {
        campaign: campaignOut(g.campaign, show === undefined || show === 'to_write'), ...(show !== undefined ? { [show]: items.slice(0, n).map((x) => x.o) } : {}), ...(g.review !== null ? { review: g.review } : {}),
        ...(Object.keys(truncated).length > 0 ? { truncated } : {}), ...(n > 0 ? { untrusted: LEADS_UNTRUSTED_NOTICE } : {}), ...withHints(hints),
      };
    };
    // Os rascunhos nunca são cortados: o review diz que todos os desta página foram mostrados.
    return g.review !== null ? out(build(items.length)) : { content: [{ type: 'text', text: fitList(items.length, build).text }] };
  });
}

export interface ApproveMessagesArgs {
  campaign: string;
  reviews: string | string[];
  ids?: string | string[] | undefined;
  all_pending?: boolean | undefined;
  filter?: LeadFilterArgs | undefined;
}

/** approve_messages: grava o sim que o usuário deu às mensagens que viu. */
export function approveMessagesHandler(client: DaemonClient, a: ApproveMessagesArgs): Promise<CallToolResult> {
  return guard(async () => {
    const reviews = many(a.reviews);
    if (reviews.length === 0 || !reviews.every((x) => /^[0-9a-f]{16}$/.test(x))) return badRequest('reviews são os campos review de campaign_status com show "draft", das páginas que o usuário viu.');
    if ([a.ids !== undefined, a.all_pending === true, a.filter !== undefined].filter(Boolean).length !== 1) return badRequest('diga o que o usuário aprovou com um destes: ids, all_pending: true ou filter.');
    let select: unknown = { all: true };
    if (a.ids !== undefined) select = { ids: many(a.ids) };
    else if (a.filter !== undefined) {
      const filter = filterOf(a.filter);
      if (typeof filter === 'string') return badRequest('filter: ' + filter);
      if (Object.keys(filter).length === 0) return badRequest('filter precisa de ao menos um de status, tag ou list.');
      select = { filter };
    }
    const r = await client.rpc(Method.campaign_approve, { campaign: a.campaign, reviews, select, by: APPROVED_BY, via: VIA });
    if (!r.ok) return failed(r);
    const done = campaignApproveResultSchema.safeParse(r.result).data;
    if (done === undefined) return invalid();
    const hints = campaignHints(done.campaign);
    if (done.approved > 0 && done.campaign.status === 'active') hints.unshift('O daemon envia uma por vez, espalhadas pelo dia, dentro dos limites: acompanhe com campaign_status.');
    return out({ approved: done.approved, ...(done.already > 0 ? { already: done.already } : {}), failed: done.failed, ...(done.failures.length > 0 ? { failures: failuresOut(done.failures) } : {}), campaign: campaignOut(done.campaign, false), ...withHints(hints) });
  });
}

async function change(client: DaemonClient, method: string, params: Record<string, unknown>): Promise<CallToolResult> {
  const r = await client.rpc(method, params);
  if (!r.ok) return failed(r);
  const c = campaignResultSchema.safeParse(r.result).data?.campaign;
  return c === undefined ? invalid() : out({ campaign: campaignOut(c, false), ...withHints(campaignHints(c)) });
}

export const pauseCampaignHandler = (client: DaemonClient, a: { campaign: string; end?: boolean | undefined }): Promise<CallToolResult> => guard(() => change(client, Method.campaign_pause, { campaign: a.campaign, ...(a.end === true ? { end: true } : {}) }));
export const resumeCampaignHandler = (client: DaemonClient, a: { campaign: string }): Promise<CallToolResult> => guard(() => change(client, Method.campaign_resume, a));

/** 0,075 → "7,5%". */
const percent = (x: number): string => (Math.round(x * 1000) / 10).toString().replace('.', ',') + '%';

/** Uma linha do relatório. A taxa só aparece com gente bastante: de 1 em 2, "50%" pareceria uma descoberta. */
function numbersOut(n: ReportNumbers): Record<string, unknown> {
  return {
    sent: n.sent, replied: n.replied, ...(n.small || n.replyRate === null ? { small: true } : { replyRate: percent(n.replyRate.value), range: percent(n.replyRate.low) + ' a ' + percent(n.replyRate.high) }), converted: n.converted,
  };
}
type Totals = CampaignReport['totals'];
const totalsOut = (t: Totals): Record<string, unknown> => ({
  ...numbersOut(t), ...(t.followUps.sent > 0 ? { followUps: numbersOut(t.followUps) } : {}), ...(t.uncertain > 0 ? { uncertain: t.uncertain } : {}), ...(t.recent > 0 ? { recent: t.recent } : {}),
  ...(t.firstSentAt !== null ? { firstSentAt: iso(t.firstSentAt) } : {}), ...(t.lastSentAt !== null ? { lastSentAt: iso(t.lastSentAt) } : {}),
});

/** campaign_report: enviados, respostas e conversões, com o tamanho de cada amostra. */
export function campaignReportHandler(client: DaemonClient, a: { campaign?: string | undefined; rows?: number | undefined }): Promise<CallToolResult> {
  return guard(async () => {
    if (a.rows !== undefined && !isInt(a.rows, 1, REPORT_MAX_ROWS)) return badRequest('rows é um inteiro de 1 a ' + REPORT_MAX_ROWS + '.');
    const r = await client.rpc(Method.campaign_report, { ...(a.campaign !== undefined ? { campaign: a.campaign } : {}), ...(a.rows !== undefined ? { rows: a.rows } : {}) });
    if (!r.ok) return failed(r);
    const x = campaignReportSchema.safeParse(r.result).data;
    if (x === undefined) return invalid();
    const parts = {
      campaigns: x.campaigns.rows.map(({ id, name, status, createdAt, leads, ...t }) => ({ id, name, status, createdAt: iso(createdAt), leads, ...totalsOut(t) })),
      byInteraction: x.byInteraction.rows.map(({ interaction, ...n }) => ({ interaction, ...numbersOut(n) })),
      byCreator: x.byCreator.rows.map(({ creatorId, handle, ...n }) => ({ creator: handle ?? creatorId, ...numbersOut(n) })),
      byPost: x.byPost.rows.map(({ postId, shortcode, handle, ...n }) => ({ post: shortcode ?? postId, ...(handle !== null ? { of: handle } : {}), ...numbersOut(n) })),
      byText: x.byText.rows.map(({ kind, text, campaigns, ...n }) => ({ kind, text: cutText(text).text, ...(campaigns > 1 ? { campaigns } : {}), ...numbersOut(n) })),
    };
    const total = { campaigns: x.campaigns.total, byInteraction: x.byInteraction.total, byCreator: x.byCreator.total, byPost: x.byPost.total, byText: x.byText.total };
    const names = Object.keys(parts) as (keyof typeof parts)[];
    const stale = x.inbox.filter((i) => i.checkedAt === null || i.checkedAt < i.lastSentAt);
    const hints = [
      ...(x.totals.sent === 0 ? ['Nenhuma mensagem de campanha foi enviada ainda: não há o que comparar.'] : []),
      ...(x.totals.sent > 0 ? ['small: menos de ' + REPORT_SMALL_SAMPLE + ' pessoas. Diga os números ("1 de 2"), nunca como taxa nem como conclusão. range: onde a taxa deve estar (95%); duas linhas só diferem de verdade se as faixas não se cruzam.'] : []),
      ...(stale.length > 0 ? ['O inbox não foi lido desde o último envio de ' + stale.map((i) => i.handle ?? i.accountId).join(', ') + ': pode haver respostas que ainda não contam. check_inbox as lê.'] : []),
      ...(x.totals.recent > 0 ? ['recent: quem recebeu há menos de ' + REPORT_RECENT_DAYS + ' dias e não respondeu ainda pode responder.'] : []),
      ...(x.totals.uncertain > 0 ? ['uncertain: envios sem resposta certa, fora de sent até o usuário conferir a conversa (pnpm -s insta resolve).'] : []),
      ...(x.severalOrigins > 0 ? ['Quem veio de mais de um post ou criador (' + x.severalOrigins + ') conta em cada um: as linhas não somam o total.'] : []),
    ];
    const longest = Math.max(...names.map((k) => parts[k].length));
    const fit = fitList(longest, (n) => {
      const cut = Object.fromEntries(names.filter((k) => Math.min(n, parts[k].length) < total[k]).map((k) => [k, { shown: Math.min(n, parts[k].length), of: total[k] }]));
      return {
        ...(x.campaign !== null ? { campaign: x.campaign.name } : {}), totals: totalsOut(x.totals), ...Object.fromEntries(names.filter((k) => parts[k].length > 0).map((k) => [k, parts[k].slice(0, n)])),
        ...(x.unknownOrigin.sent > 0 ? { unknownOrigin: numbersOut(x.unknownOrigin) } : {}), ...(x.corrected > 0 ? { corrected: x.corrected } : {}), ...(x.erased > 0 ? { erased: x.erased } : {}),
        ...(x.inbox.length > 0 ? { inboxReadAt: Object.fromEntries(x.inbox.map((i) => [i.handle ?? i.accountId, i.checkedAt === null ? null : iso(i.checkedAt)])) } : {}),
        ...(Object.keys(cut).length > 0 ? { truncated: cut } : {}), ...withHints(hints),
      };
    });
    return { content: [{ type: 'text', text: fit.text }] };
  });
}

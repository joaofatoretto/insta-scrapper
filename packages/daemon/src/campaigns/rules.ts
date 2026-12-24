// O que vale para a mensagem de uma campanha (sessão 6.2; o follow-up, 6.5), conferido por Outbox.refusal antes de digitar e de novo, na mesma transação, logo antes do
// clique. Ninguém recebe duas primeiras mensagens, seja de que campanha for: conta o status do lead, o que a retenção deixou anotado e toda DM que saiu ou
// pode ter saído, de qualquer conta. Só uma correção no histórico do lead (Leads.setStatus com correction) faz o que é de antes dela deixar de contar.
import { ErrorCode } from '@insta/shared';
import type { CampaignStatus, CampaignWarmup, ErrorCodeValue } from '@insta/shared';
import type { Store } from '../db/store';
import { DAY_MS } from '../governor/governor';
import { Leads } from '../leads/leads';

export interface CampaignRow {
  id: string;
  key: string;
  name: string;
  base_text: string;
  account_id: string;
  warmup: CampaignWarmup;
  status: CampaignStatus;
  code: string | null;
  deadline: number;
  next_at: number | null;
  fails: number;
  created_at: number;
  updated_at: number;
  /** Uma campanha de follow-ups: a das primeiras mensagens; null = esta é de primeiras mensagens. */
  follow_up_of: string | null;
  follow_up_days: number | null;
  follow_up_open: number;
}

export interface EntryRow {
  id: number;
  campaign_id: string;
  user_id: string;
  kind: 'first' | 'follow_up';
  message_id: string | null;
  text_key: string | null;
  code: string | null;
  job_id: string | null;
  attempts: number;
  warmup: string | null;
  warm_job_id: string | null;
  warmed_at: number | null;
  created_at: number;
}

const one = <T>(store: Store, sql: string, ...params: (string | number | null)[]): T | null => (store.db.sql.prepare(sql).get(...params) as T | undefined) ?? null;

/** A campanha e o lead desta mensagem; null = não é de campanha. */
export function campaignOf(store: Store, messageId: string): { campaign: CampaignRow; entry: EntryRow } | null {
  const entry = one<EntryRow>(store, 'SELECT * FROM campaign_entries WHERE message_id = ?', messageId);
  return entry === null ? null : { entry, campaign: one<CampaignRow>(store, 'SELECT * FROM campaigns WHERE id = ?', entry.campaign_id)! };
}

/** Quando saiu a última DM para a pessoa, conte ela ou não; null = nenhuma. */
export function lastDmAt(store: Store, userId: string): number | null {
  return one<{ at: number | null }>(store, "SELECT MAX(sent_at) AS at FROM messages WHERE kind = 'dm' AND user_id = ? AND status = 'sent'", userId)?.at ?? null;
}

/**
 * Desde quando um contato conta (epoch ms); 0 = desde sempre. Só uma correção feita depois da última DM que saiu daqui, e que por isso valeu para um lead por
 * vez (leads/methods.ts), perdoa o que é de antes dela. Sem DM nossa no banco, uma conversa que já existe na tela sempre conta.
 */
export function contactSince(store: Store, userId: string): number {
  const fixed = correctedAt(store, userId);
  const last = lastDmAt(store, userId);
  return last !== null && fixed > last ? fixed : 0;
}

/** Quando o histórico do lead foi corrigido pela última vez (epoch ms); 0 = nunca. */
export const correctedAt = (store: Store, userId: string): number =>
  one<{ at: number }>(store, 'SELECT at FROM lead_status_history WHERE lead_id = ? AND correction = 1 ORDER BY id DESC LIMIT 1', userId)?.at ?? 0;

/** Quando a pessoa respondeu a uma DM pela última vez (sessão 6.3), sem contar o que é de antes de uma correção no histórico dela; null = não respondeu. */
export function repliedAt(store: Store, userId: string): number | null {
  const at = one<{ at: number | null }>(store, 'SELECT MAX(last_at) AS at FROM dm_replies WHERE user_id = ?', userId)?.at ?? null;
  return at !== null && at > correctedAt(store, userId) ? at : null;
}

/** A pessoa já respondeu, pelo que se viu no inbox ou pelo que o histórico do lead diz (também o que o usuário anotou)? */
export function hasReplied(store: Store, userId: string): boolean {
  const reached = new Leads(store).contactReached(userId);
  return reached === 'respondeu' || reached === 'convertido' || repliedAt(store, userId) !== null;
}

/** Já houve contato com esta pessoa? except: a mensagem que pergunta. */
export function alreadyContacted(store: Store, userId: string, except: string | null = null): boolean {
  if (new Leads(store).contactReached(userId) !== null) return true;
  if (one(store, 'SELECT 1 FROM lead_past_contacts WHERE user_id = ?', userId) !== null) return true;
  return one(
    store,
    "SELECT 1 FROM messages WHERE kind = 'dm' AND user_id = ? AND id IS NOT ? AND (status IN ('sending', 'uncertain') OR (status = 'sent' AND COALESCE(sent_at, updated_at) >= ?))",
    userId, except, contactSince(store, userId),
  ) !== null;
}

// Follow-up (sessão 6.5) ---------------------------------------------------------------------------------------------------------

type Refusal = { code: ErrorCodeValue; message: string };
const NOT_A_LEAD: Refusal = { code: ErrorCode.WRONG_STATUS, message: 'Não é mais um lead: nenhuma mensagem de campanha sai para esta pessoa.' };
/** Quanto o relógio daqui pode estar adiantado em relação ao do Instagram, que dá a hora das respostas. */
export const CLOCK_SKEW_MS = 5 * 60_000;

export interface FirstMessage {
  id: string;
  account_id: string | null;
  status: string;
  sent_at: number | null;
  remote_id: string | null;
  /** null = apagado pela retenção. */
  text: string | null;
  text_hash: string;
}

/** A primeira mensagem que esta pessoa recebeu da campanha de que c é o follow-up; null = nenhuma. */
export const firstOf = (store: Store, c: Pick<CampaignRow, 'follow_up_of'>, userId: string): FirstMessage | null =>
  one<FirstMessage>(
    store,
    `SELECT m.id, m.account_id, m.status, m.sent_at, m.remote_id, m.text, m.text_hash FROM campaign_entries e JOIN messages m ON m.id = e.message_id
     WHERE e.campaign_id = ? AND e.user_id = ? AND e.kind = 'first'`,
    c.follow_up_of, userId,
  );

/** Antes de quando o follow-up desta pessoa não sai; null = a primeira mensagem não foi enviada. */
export function followUpDueAt(store: Store, c: Pick<CampaignRow, 'follow_up_of' | 'follow_up_days'>, userId: string): number | null {
  const at = firstOf(store, c, userId)?.sent_at ?? null;
  return at === null ? null : at + c.follow_up_days! * DAY_MS;
}

/**
 * Por que esta pessoa não pode receber um follow-up da campanha c; null = pode (falta só o dia dele, followUpDueAt). except: a mensagem que pergunta.
 *
 * Um por pessoa, para sempre: nem uma correção no histórico, nem a retenção, nem outra campanha dão direito a outro. Só depois de uma primeira mensagem que com
 * certeza foi, da mesma conta, e se nada mais saiu daqui depois dela. A correção também não apaga uma resposta que se viu: na dúvida, não sai.
 */
export function followUpRefusal(store: Store, c: Pick<CampaignRow, 'follow_up_of' | 'account_id'>, userId: string, except: string | null = null): Refusal | null {
  const first = firstOf(store, c, userId);
  if (first === null || first.status !== 'sent' || first.sent_at === null) {
    return first?.status === 'uncertain' || first?.status === 'sending'
      ? { code: ErrorCode.SEND_UNCERTAIN, message: 'Não se sabe se a primeira mensagem foi: o usuário confere a conversa antes (pnpm -s insta resolve).' }
      : { code: ErrorCode.NOT_FOUND, message: 'Esta pessoa não recebeu a primeira mensagem desta campanha.' };
  }
  if (first.account_id !== c.account_id) return { code: ErrorCode.ACCOUNT_CHANGED, message: 'A primeira mensagem saiu de outra conta.' };
  if (hasReplied(store, userId) || one(store, 'SELECT 1 FROM dm_replies WHERE user_id = ? AND last_at >= ?', userId, first.sent_at - CLOCK_SKEW_MS) !== null) {
    return { code: ErrorCode.REPLIED, message: 'Esta pessoa já respondeu: não recebe follow-up.' };
  }
  const followed = one(
    store,
    "SELECT 1 FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE e.user_id = ? AND e.kind = 'follow_up' AND m.id IS NOT ? AND m.status IN ('sending', 'sent', 'uncertain')",
    userId, except,
  );
  if (followed !== null) return { code: ErrorCode.ALREADY_CONTACTED, message: 'Esta pessoa já recebeu um follow-up, ou pode ter recebido: é um só, para sempre.' };
  const later = one(
    store,
    "SELECT 1 FROM messages WHERE kind = 'dm' AND user_id = ? AND id <> ? AND id IS NOT ? AND (status IN ('sending', 'uncertain') OR (status = 'sent' AND COALESCE(sent_at, updated_at) >= ?))",
    userId, first.id, except, first.sent_at,
  );
  if (later !== null) return { code: ErrorCode.ALREADY_CONTACTED, message: 'Outra mensagem já saiu para esta pessoa depois da primeira: não recebe follow-up.' };
  const status = new Leads(store).status(userId);
  if (status === null) return NOT_A_LEAD;
  if (status !== 'contatado') return { code: ErrorCode.WRONG_STATUS, message: 'O lead está em ' + status + ' no funil: o follow-up é só para quem está em contatado.' };
  return null;
}

/** Por que a pessoa não pode receber a mensagem desta campanha, seja a primeira ou o follow-up; null = pode. except: a mensagem que pergunta. */
export function contactRefusal(store: Store, c: Pick<CampaignRow, 'follow_up_of' | 'account_id'>, userId: string, except: string | null = null): Refusal | null {
  if (c.follow_up_of !== null) return followUpRefusal(store, c, userId, except);
  if (alreadyContacted(store, userId, except)) return { code: ErrorCode.ALREADY_CONTACTED, message: 'Esta pessoa já foi contatada: não recebe outra primeira mensagem.' };
  // O descarte vale também depois da aprovação: é a decisão mais nova do usuário. Desfeito antes da vez dela, a aprovação continua valendo.
  const status = new Leads(store).status(userId);
  if (status === null) return NOT_A_LEAD;
  return status === 'descartado' ? { code: ErrorCode.WRONG_STATUS, message: 'O lead está descartado no funil: nenhuma mensagem de campanha sai para ele.' } : null;
}

/**
 * Uma DM avulsa aprovada em approvedAt não sai mais porque o lead foi descartado depois? Vale a decisão mais nova: o descarte de depois derruba a aprovação; aprovar
 * depois do descarte, num terminal que avisa dele, é o usuário escolhendo escrever a esta pessoa (responder a alguém que não virou cliente, por exemplo). Na mesma
 * hora, ou se o descarte foi anotado de novo depois (a pessoa respondeu), não sai.
 */
export function discardedSince(store: Store, userId: string, approvedAt: number): boolean {
  if (new Leads(store).status(userId) !== 'descartado') return false;
  const at = one<{ at: number | null }>(store, "SELECT MAX(at) AS at FROM lead_status_history WHERE lead_id = ? AND to_status = 'descartado'", userId)?.at ?? null;
  return at === null || at >= approvedAt;
}

/** Quem está enviando: o job e a conta ativa nele. */
export interface Sender {
  jobId?: string | undefined;
  accountId?: string | null | undefined;
}

/** Por que a mensagem de uma campanha não pode sair agora; null = pode, ou não é de campanha. */
export function campaignRefusal(store: Store, messageId: string, personId: string, by: Sender): { code: ErrorCodeValue; message: string } | null {
  const found = campaignOf(store, messageId);
  if (found === null) return null;
  const { campaign, entry } = found;
  if (campaign.status !== 'active') return { code: ErrorCode.CAMPAIGN_STOPPED, message: 'A campanha desta mensagem não está enviando (' + campaign.status + ').' };
  if (store.now() >= campaign.deadline) return { code: ErrorCode.CAMPAIGN_STOPPED, message: 'O prazo da campanha desta mensagem acabou.' };
  // Antes das regras da primeira mensagem: vale para qualquer mensagem de campanha, também o follow-up.
  if (hasReplied(store, personId)) return { code: ErrorCode.REPLIED, message: 'Esta pessoa já respondeu: nenhuma mensagem de campanha sai para ela.' };
  const contact = contactRefusal(store, campaign, personId, messageId);
  if (contact !== null) return contact;
  if (campaign.follow_up_of !== null && store.now() < followUpDueAt(store, campaign, personId)!) return { code: ErrorCode.TOO_EARLY, message: 'Ainda não passaram os dias pedidos desde a primeira mensagem.' };
  if (entry.job_id === null || entry.job_id !== by.jobId) return { code: ErrorCode.CAMPAIGN_STOPPED, message: 'Quem envia a mensagem de uma campanha é o agendador dela, na hora certa.' };
  if (by.accountId !== campaign.account_id) return { code: ErrorCode.ACCOUNT_CHANGED, message: 'A conta ativa não é a da campanha.' };
  return null;
}

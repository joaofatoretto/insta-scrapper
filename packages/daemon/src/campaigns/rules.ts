// O que vale para a mensagem de uma campanha (sessão 6.2), conferido por Outbox.refusal antes de digitar e de novo, na mesma transação, logo antes do
// clique. Ninguém recebe duas primeiras mensagens, seja de que campanha for: conta o status do lead, o que a retenção deixou anotado e toda DM que saiu ou
// pode ter saído, de qualquer conta. Só uma correção no histórico do lead (Leads.setStatus com correction) faz o que é de antes dela deixar de contar.
import { ErrorCode } from '@insta/shared';
import type { CampaignStatus, CampaignWarmup, ErrorCodeValue } from '@insta/shared';
import type { Store } from '../db/store';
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
  if (alreadyContacted(store, personId, messageId)) return { code: ErrorCode.ALREADY_CONTACTED, message: 'Esta pessoa já foi contatada: não recebe outra primeira mensagem.' };
  if (entry.job_id === null || entry.job_id !== by.jobId) return { code: ErrorCode.CAMPAIGN_STOPPED, message: 'Quem envia a mensagem de uma campanha é o agendador dela, na hora certa.' };
  if (by.accountId !== campaign.account_id) return { code: ErrorCode.ACCOUNT_CHANGED, message: 'A conta ativa não é a da campanha.' };
  return null;
}

// Respostas (sessão 6.3): o que uma conversa diz de um lead. Só olha quem é lead ou já recebeu uma mensagem daqui; de mais ninguém nada é gravado. No banco
// entram o id da pessoa, a conta, a conversa e as horas (dm_replies), nunca o texto. Uma resposta é uma mensagem da pessoa depois da DM que saiu
// daqui; sem nenhuma, depois da primeira mensagem da conta na conversa (o usuário escreveu à mão). Quem escreveu primeiro não "respondeu".
import { ErrorCode } from '@insta/shared';
import type { ErrorCodeValue } from '@insta/shared';
import type { DirectMessage } from '@insta/shared/ig';
import type { Store } from '../db/store';
import { correctedAt } from '../campaigns/rules';
import { Leads } from '../leads/leads';
import { Outbox } from '../outbound/outbox';
import type { SeenReply } from './memory';

/** Quanto o relógio daqui pode estar adiantado em relação ao do Instagram. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** Já saiu daqui, ou pode ter saído, uma DM para esta pessoa? */
export const messagedFromHere = (store: Store, userId: string): boolean =>
  store.db.sql.prepare("SELECT 1 FROM messages WHERE kind = 'dm' AND user_id = ? AND status IN ('sending', 'sent', 'uncertain') LIMIT 1").get(userId) !== undefined;

/** A pessoa interessa ao funil: é lead, ou recebeu uma DM daqui. */
export const isTracked = (store: Store, userId: string): boolean => new Leads(store).status(userId) !== null || messagedFromHere(store, userId);

/** A última mensagem da pessoa que conta como resposta à conta accountId; null = nenhuma. */
export function replyIn(store: Store, userId: string, accountId: string, messages: readonly DirectMessage[]): { first: number; last: number } | null {
  const real = messages.filter((m) => m.kind !== 'notice' && m.at !== null);
  const sent = (store.db.sql.prepare("SELECT MIN(sent_at) AS at FROM messages WHERE kind = 'dm' AND user_id = ? AND status = 'sent' AND account_id = ?").get(userId, accountId) as { at: number | null }).at;
  const byHand = real.filter((m) => m.senderId === accountId).map((m) => m.at!);
  // sent_at é do relógio daqui, e o resto, do Instagram: se a própria DM aparece na conversa um pouco antes, vale a hora dela.
  const start = sent === null ? (byHand.length === 0 ? null : Math.min(...byHand)) : Math.min(sent, ...byHand.filter((at) => at < sent && sent - at < CLOCK_SKEW_MS));
  if (start === null) return null;
  // O que é de antes de uma correção no histórico do lead já foi considerado pelo usuário.
  const since = Math.max(start, correctedAt(store, userId));
  const theirs = real.filter((m) => m.senderId === userId && m.at! > since).map((m) => m.at!);
  return theirs.length === 0 ? null : { first: Math.min(...theirs), last: Math.max(...theirs) };
}

/**
 * Tira da fila o que espera por esta pessoa em qualquer campanha: rascunhos, aprovadas e quem ainda não tem texto, da primeira mensagem ou do follow-up. Com
 * loose, também as mensagens avulsas e os comentários. O que já está saindo termina sozinho. Devolve quantas pararam.
 */
export function stopWaiting(store: Store, userId: string, code: ErrorCodeValue, loose = false): number {
  const box = new Outbox(store);
  const { sql } = store.db;
  return store.transaction(() => {
    const ids = (sql.prepare(
      `SELECT m.id AS id FROM messages m LEFT JOIN campaign_entries e ON e.message_id = m.id WHERE m.user_id = ? AND m.status IN ('draft', 'approved')${loose ? '' : ' AND e.id IS NOT NULL'}`,
    ).all(userId) as { id: string }[]).map((r) => r.id);
    for (const id of ids) box.cancel(id, code);
    const unwritten = sql.prepare("UPDATE campaign_entries SET code = ? WHERE user_id = ? AND message_id IS NULL AND code IS NULL AND campaign_id IN (SELECT id FROM campaigns WHERE status <> 'done')").run(code, userId);
    return ids.length + Number(unwritten.changes);
  });
}

/**
 * Grava a resposta desta pessoa, se há uma: a hora em dm_replies, o lead em respondeu (um descartado continua descartado, com a resposta no histórico), e o
 * que esperava por ela nas campanhas não sai mais. Ver a mesma resposta de novo não muda nada, e ela é nova (isNew) até
 * markShown dizer que o usuário a viu. null = ninguém que interesse, ou sem resposta.
 */
export function recordReply(store: Store, t: { userId: string; accountId: string; threadId: string; messages: readonly DirectMessage[] }): SeenReply | null {
  if (!isTracked(store, t.userId)) return null;
  const { sql } = store.db;
  return store.transaction(() => {
    const reply = replyIn(store, t.userId, t.accountId, t.messages);
    if (reply === null) return null;
    const known = sql.prepare('SELECT last_at, shown_at FROM dm_replies WHERE user_id = ? AND account_id = ?').get(t.userId, t.accountId) as { last_at: number; shown_at: number | null } | undefined;
    const isNew = reply.last > (known?.shown_at ?? -1);
    if (known === undefined || reply.last > known.last_at) {
      sql.prepare(
        `INSERT INTO dm_replies (user_id, account_id, thread_id, first_at, last_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, account_id) DO UPDATE SET thread_id = excluded.thread_id, last_at = excluded.last_at, seen_at = excluded.seen_at`,
      ).run(t.userId, t.accountId, t.threadId, reply.first, reply.last, store.now());
    }
    new Leads(store).markReplied(t.userId, 'respondeu à DM (visto no inbox)');
    return { at: reply.last, isNew, cancelled: stopWaiting(store, t.userId, ErrorCode.REPLIED) };
  });
}

/** As respostas a esta conta que nenhuma tool mostrou ainda. */
export const unshownReplies = (store: Store, accountId: string): { userId: string; threadId: string; at: number }[] =>
  store.db.sql.prepare('SELECT user_id AS userId, thread_id AS threadId, last_at AS at FROM dm_replies WHERE account_id = ? AND last_at > COALESCE(shown_at, 0) ORDER BY last_at DESC').all(accountId) as { userId: string; threadId: string; at: number }[];

/** Uma tool mostrou ao usuário a resposta desta pessoa: até at, ela não é mais nova. */
export function markShown(store: Store, userId: string, accountId: string, at: number): void {
  store.db.sql.prepare('UPDATE dm_replies SET shown_at = MAX(COALESCE(shown_at, 0), ?) WHERE user_id = ? AND account_id = ?').run(at, userId, accountId);
}

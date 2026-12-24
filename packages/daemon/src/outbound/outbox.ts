// Mensagens a enviar (sessão 6.1): a DM ou o comentário, a aprovação e o que aconteceu com ela. Só o banco.
//
// O que esta classe garante, para toda mensagem e qualquer chamador:
//   - só envia o que tem uma aprovação gravada com exatamente este texto para esta pessoa; editar o texto a derruba;
//   - no máximo uma vez: claim passa de approved a sending numa instrução só, e nada volta de sending para approved, a não ser release, quando é
//     certo que nada foi clicado. Quem o daemon encontra em sending ao subir vira uncertain, e uncertain só sai dali pelo usuário;
//   - ninguém recebe a mesma mensagem duas vezes: outra com o mesmo texto que já foi para a mesma pessoa (DM ou comentário, em qualquer post dela),
//     ou uma qualquer para ela ainda sem resposta certa, impede esta;
//   - a mensagem de uma campanha (sessão 6.2) só sai pelo job do agendador, da conta da campanha, e para quem nunca foi contatado; o follow-up
//     (sessão 6.5), uma vez só, para quem recebeu a primeira e não respondeu (campaigns/rules.ts);
//   - um lead descartado não recebe mensagem de campanha, nem uma DM avulsa que foi aprovada antes do descarte.
// O texto é do usuário: nunca vai para log.
import { createHash, randomUUID } from 'node:crypto';
import { ErrorCode } from '@insta/shared';
import type { ApprovalVia, Confirmation, ErrorCodeValue, MessageKind, MessageStatus, MessageView } from '@insta/shared';
import { campaignOf, campaignRefusal, contactRefusal, contactSince, discardedSince, firstOf } from '../campaigns/rules';
import type { Sender } from '../campaigns/rules';
import type { Store } from '../db/store';
import { Leads } from '../leads/leads';

export interface MessageRow {
  id: string;
  kind: MessageKind;
  user_id: string | null;
  handle: string | null;
  shortcode: string | null;
  /** null = apagado pela retenção. */
  text: string | null;
  text_hash: string;
  status: MessageStatus;
  code: string | null;
  confirmed_by: Confirmation | null;
  class: string | null;
  account_id: string | null;
  thread_id: string | null;
  remote_id: string | null;
  created_at: number;
  updated_at: number;
  sending_at: number | null;
  sent_at: number | null;
}

export type OutboxResult = { ok: true; message: MessageRow } | { ok: false; code: ErrorCodeValue; message: string };

const no = (code: ErrorCodeValue, message: string): Extract<OutboxResult, { ok: false }> => ({ ok: false, code, message });
const NOT_FOUND = no(ErrorCode.NOT_FOUND, 'Mensagem não encontrada.');

/** O mesmo texto com outra caixa, outros espaços ou caracteres invisíveis é o mesmo texto. */
export const textHash = (text: string): string =>
  createHash('sha256').update(text.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim()).digest('hex');

/** SQL: a aprovação a vale para a mensagem m. */
const VALID = 'a.message_id = m.id AND a.revoked_at IS NULL AND a.text = m.text AND a.user_id IS m.user_id';
/** O que quem vai enviar tem em mãos: o texto que está na caixa e de quem é a página aberta; jobId e accountId, numa mensagem de campanha. */
export interface Sending extends Sender {
  text: string;
  personId: string;
}

export class Outbox {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  #run(sql: string, ...params: (string | number | null)[]): number {
    return Number(this.#store.db.sql.prepare(sql).run(...params).changes);
  }

  #all<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.#store.db.sql.prepare(sql).all(...params) as T[];
  }

  get(id: string): MessageRow | null {
    return this.#all<MessageRow>('SELECT * FROM messages WHERE id = ?', id)[0] ?? null;
  }

  view(m: MessageRow): MessageView {
    const a = this.#all<{ by: string; at: number; via: ApprovalVia | null }>(`SELECT a.approved_by AS by, a.approved_at AS at, a.via AS via FROM message_approvals a JOIN messages m ON ${VALID} WHERE m.id = ? ORDER BY a.id DESC LIMIT 1`, m.id)[0];
    const c = campaignOf(this.#store, m.id);
    const first = c === null ? null : firstOf(this.#store, c.campaign, c.entry.user_id);
    return {
      id: m.id, kind: m.kind, userId: m.user_id, handle: m.handle, shortcode: m.shortcode, text: m.text, status: m.status, code: m.code, confirmedBy: m.confirmed_by,
      approval: a ?? null, discarded: m.user_id !== null && new Leads(this.#store).status(m.user_id) === 'descartado', campaign: c === null ? null : {
        id: c.campaign.id, contactSince: contactSince(this.#store, c.entry.user_id),
        first: first?.sent_at == null ? null : { at: first.sent_at, remoteId: first.remote_id, textHash: first.text_hash },
      }, createdAt: m.created_at, updatedAt: m.updated_at, sentAt: m.sent_at,
    };
  }

  /** Um rascunho. text já normalizado (messageText). */
  create(m: { kind: 'dm'; userId: string; handle: string; text: string; fresh?: boolean } | { kind: 'comment'; shortcode: string; userId: string | null; text: string }): MessageRow {
    // Pedir de novo o mesmo rascunho é o mesmo rascunho, menos numa campanha (fresh), que tem a sua mensagem, nunca uma avulsa.
    const target = m.kind === 'dm' ? m.userId : m.shortcode;
    const same = m.kind === 'dm' && m.fresh === true ? undefined : this.#all<MessageRow>(
      "SELECT * FROM messages WHERE kind = ? AND text = ? AND (CASE kind WHEN 'dm' THEN user_id ELSE shortcode END) = ? AND status IN ('draft', 'approved') AND id NOT IN (SELECT message_id FROM campaign_entries WHERE message_id IS NOT NULL) ORDER BY created_at LIMIT 1", m.kind, m.text, target,
    )[0];
    if (same !== undefined) return same;
    const now = this.#store.now();
    const id = randomUUID();
    this.#run(
      "INSERT INTO messages (id, kind, user_id, handle, shortcode, text, text_hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)",
      id, m.kind, m.userId, m.kind === 'dm' ? m.handle : null, m.kind === 'comment' ? m.shortcode : null, m.text, textHash(m.text), now, now,
    );
    return this.get(id)!;
  }

  /** Muda uma mensagem que está num destes estados; em outro, WRONG_STATUS. */
  #change(id: string, from: readonly MessageStatus[], fn: (m: MessageRow, now: number) => OutboxResult | void): OutboxResult {
    return this.#store.transaction(() => {
      const m = this.get(id);
      if (m === null) return NOT_FOUND;
      if (!from.includes(m.status)) return no(ErrorCode.WRONG_STATUS, 'A mensagem está em ' + m.status + ': só vale em ' + from.join(' ou ') + '.');
      const r = fn(m, this.#store.now());
      return r ?? { ok: true, message: this.get(id)! };
    });
  }

  #revoke(id: string, now: number): void {
    this.#run('UPDATE message_approvals SET revoked_at = ? WHERE message_id = ? AND revoked_at IS NULL', now, id);
  }

  /** Troca o texto: volta a rascunho, e a aprovação que havia não vale mais. */
  edit(id: string, text: string): OutboxResult {
    return this.#change(id, ['draft', 'approved'], (_m, now) => {
      this.#revoke(id, now);
      this.#run("UPDATE messages SET text = ?, text_hash = ?, status = 'draft', updated_at = ? WHERE id = ?", text, textHash(text), now, id);
    });
  }

  /** Aprova este texto para esta pessoa. seen: o texto como quem aprova o viu; via: por onde. */
  approve(id: string, seen: string, by: string, via: ApprovalVia): OutboxResult {
    return this.#change(id, ['draft'], (m, now) => {
      if (m.text === null || m.text !== seen) return no(ErrorCode.NOT_APPROVED, 'O texto mudou desde que foi mostrado: nada foi aprovado. Leia de novo.');
      const other = this.conflict({ id, personId: m.user_id, shortcode: m.shortcode, text: m.text });
      if (other !== null) return other;
      const c = campaignOf(this.#store, id);
      if (c === null && m.kind === 'dm' && this.#all("SELECT 1 FROM campaign_entries e JOIN messages x ON x.id = e.message_id WHERE e.user_id = ? AND x.status IN ('approved', 'sending')", m.user_id).length > 0) {
        return no(ErrorCode.IN_CAMPAIGN, 'Esta pessoa já tem uma mensagem aprovada numa campanha: receberia as duas.');
      }
      if (c !== null && this.#all("SELECT 1 FROM messages WHERE kind = 'dm' AND user_id = ? AND status = 'approved' AND id NOT IN (SELECT message_id FROM campaign_entries WHERE message_id IS NOT NULL)", m.user_id).length > 0) {
        return no(ErrorCode.WRONG_STATUS, 'Esta pessoa já tem uma DM avulsa aprovada, à espera de sair: receberia as duas.');
      }
      if (c !== null && c.campaign.status === 'done') return no(ErrorCode.CAMPAIGN_STOPPED, 'A campanha desta mensagem já acabou.');
      const contact = c === null ? null : contactRefusal(this.#store, c.campaign, c.entry.user_id, id);
      if (contact !== null) return no(contact.code, contact.message);
      this.#run('INSERT INTO message_approvals (message_id, user_id, text, approved_by, approved_at, via) VALUES (?, ?, ?, ?, ?, ?)', id, m.user_id, m.text, by, now, via);
      this.#run("UPDATE messages SET status = 'approved', updated_at = ? WHERE id = ?", now, id);
    });
  }

  /** code: por que, quando não foi o usuário quem desistiu desta. */
  cancel(id: string, code: string | null = null): OutboxResult {
    return this.#change(id, ['draft', 'approved'], (_m, now) => {
      this.#revoke(id, now);
      this.#run("UPDATE messages SET status = 'cancelled', code = ?, updated_at = ? WHERE id = ?", code, now, id);
    });
  }

  /**
   * Desfaz a aprovação, ou a desistência do próprio usuário (sem código), enquanto nada saiu: volta a rascunho, e só uma nova aprovação a envia. Quem está em
   * sending, ou já passou por ali, nunca volta.
   */
  reopen(id: string): OutboxResult {
    return this.#change(id, ['approved', 'cancelled'], (m, now) => {
      if (m.status === 'cancelled' && (m.code !== null || m.text === null)) return no(ErrorCode.WRONG_STATUS, 'Esta mensagem não foi rejeitada por você, ou o texto dela já foi apagado: não volta.');
      this.#revoke(id, now);
      this.#run("UPDATE messages SET status = 'draft', code = NULL, updated_at = ? WHERE id = ?", now, id);
    });
  }

  /** Há aprovação que vale agora? */
  approved(id: string): boolean {
    return this.#all(`SELECT 1 FROM messages m JOIN message_approvals a ON ${VALID} WHERE m.id = ? AND m.status = 'approved'`, id).length > 0;
  }

  /**
   * Outra mensagem (que não id) impede este texto para esta pessoa ou neste post: uma sem resposta certa, ou o mesmo texto que já foi. null = nenhuma.
   * Vale também para um rascunho: o texto na caixa está a um clique do usuário.
   */
  conflict(to: { id: string | null; personId: string | null; shortcode: string | null; text: string }): Extract<OutboxResult, { ok: false }> | null {
    const o = this.#all<{ status: MessageStatus }>(
      `SELECT status FROM messages WHERE id IS NOT ? AND (user_id = ? OR shortcode = ?) AND (status IN ('sending', 'uncertain') OR (status = 'sent' AND text_hash = ?))
       ORDER BY status = 'sent' LIMIT 1`,
      to.id, to.personId, to.shortcode, textHash(to.text),
    )[0];
    if (o === undefined) return null;
    return o.status === 'sent'
      ? no(ErrorCode.DUPLICATE_MESSAGE, 'Este mesmo texto já foi enviado para cá: ninguém recebe a mesma mensagem duas vezes.')
      : no(ErrorCode.SEND_UNCERTAIN, 'Há outra mensagem para cá sem resposta certa: o usuário confere a conversa e diz se ela foi (pnpm -s insta resolve) antes de qualquer outra.');
  }

  /** Por que esta mensagem não pode ser enviada agora, com este texto e a esta pessoa; null = pode. */
  refusal(id: string, sending: Sending): { code: ErrorCodeValue; message: string } | null {
    const m = this.get(id);
    const r = m === null ? NOT_FOUND
      : m.status === 'uncertain' || m.status === 'sending' ? no(ErrorCode.SEND_UNCERTAIN, 'Um envio desta mensagem não teve resposta certa: ela não é enviada de novo até o usuário conferir a conversa (pnpm -s insta resolve).')
      : m.status === 'draft' ? no(ErrorCode.NOT_APPROVED, 'A mensagem ainda não foi aprovada pelo usuário.')
      : m.status !== 'approved' ? no(ErrorCode.WRONG_STATUS, 'A mensagem está em ' + m.status + ': não é enviada de novo.')
      : m.text !== sending.text ? no(ErrorCode.NOT_APPROVED, 'O texto da mensagem mudou depois que ela começou a ser digitada: o que está na caixa não é o aprovado.')
      : m.user_id !== null && m.user_id !== sending.personId ? no(ErrorCode.WRONG_PERSON, 'A página aberta não é a da pessoa desta mensagem.')
      : !this.approved(id) ? no(ErrorCode.NOT_APPROVED, 'A aprovação não vale para este texto e esta pessoa.')
      : m.kind === 'dm' && campaignOf(this.#store, id) === null && discardedSince(this.#store, sending.personId, this.view(m).approval!.at)
        ? no(ErrorCode.WRONG_STATUS, 'O lead foi descartado no funil depois de esta mensagem ser aprovada: ela não sai. Se for mesmo o caso, escreva e aprove outra.')
      : campaignRefusal(this.#store, id, sending.personId, sending) ?? this.conflict({ id, personId: sending.personId, shortcode: m.shortcode, text: sending.text });
    return r;
  }

  /**
   * O clique vai sair: de approved para sending, uma vez, só com tudo o que refusal confere valendo neste instante. Depois disto a mensagem nunca é
   * enviada de novo sozinha.
   */
  claim(id: string, sending: Sending, cls: string, accountId: string): OutboxResult {
    return this.#store.transaction(() => {
      const why = this.refusal(id, sending);
      if (why !== null) return { ok: false, ...why };
      const now = this.#store.now();
      const n = this.#run("UPDATE messages SET status = 'sending', class = ?, account_id = ?, sending_at = ?, updated_at = ? WHERE id = ? AND status = 'approved'", cls, accountId, now, now, id);
      // De um comentário, só agora se sabe com certeza quem o recebe.
      this.#run('UPDATE message_approvals SET user_id = ? WHERE message_id = ? AND user_id IS NULL', sending.personId, id);
      this.#run('UPDATE messages SET user_id = ? WHERE id = ? AND user_id IS NULL', sending.personId, id);
      return n === 1 ? { ok: true, message: this.get(id)! } : no(ErrorCode.WRONG_STATUS, 'A mensagem mudou de estado.');
    });
  }

  /** É certo que nada foi clicado: a aprovação continua valendo, e o envio pode ser pedido de novo. */
  release(id: string): OutboxResult {
    return this.#change(id, ['sending'], (_m, now) => void this.#run("UPDATE messages SET status = 'approved', class = NULL, sending_at = NULL, updated_at = ? WHERE id = ?", now, id));
  }

  /** Foi. Quem é lead e ainda não tinha sido contatado por DM passa a contatado; um descartado continua descartado, com o contato no histórico. */
  sent(id: string, how: Confirmation, ids: { threadId?: string | null; remoteId?: string | null } = {}): OutboxResult {
    return this.#change(id, how === 'user' ? ['uncertain'] : ['sending'], (m, now) => {
      this.#run(
        "UPDATE messages SET status = 'sent', code = NULL, confirmed_by = ?, thread_id = ?, remote_id = ?, sent_at = ?, updated_at = ? WHERE id = ?",
        how, ids.threadId ?? null, ids.remoteId ?? null, m.sending_at ?? now, now, id,
      );
      if (m.kind !== 'dm' || m.user_id === null) return;
      new Leads(this.#store).markContacted(m.user_id, 'DM enviada (mensagem ' + id + ')');
    });
  }

  /** Certeza de que não foi (approved: nem chegou a clicar; sending: o Instagram recusou; uncertain: o usuário conferiu). */
  failed(id: string, code: string): OutboxResult {
    return this.#change(id, ['approved', 'sending', 'uncertain'], (_m, now) => {
      this.#revoke(id, now);
      this.#run("UPDATE messages SET status = 'failed', code = ?, updated_at = ? WHERE id = ?", code, now, id);
    });
  }

  uncertain(id: string, code: string): OutboxResult {
    return this.#change(id, ['sending'], (_m, now) => void this.#run("UPDATE messages SET status = 'uncertain', code = ?, updated_at = ? WHERE id = ?", code, now, id));
  }

  /** Ao subir: um envio que o daemon não viu terminar pode ter ido. Devolve quantos. */
  recover(): number {
    return this.#run("UPDATE messages SET status = 'uncertain', code = ?, updated_at = ? WHERE status = 'sending'", ErrorCode.SEND_UNCERTAIN, this.#store.now());
  }
}

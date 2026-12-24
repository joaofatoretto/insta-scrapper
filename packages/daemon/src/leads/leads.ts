// Leads (sessão 5.1): uma pessoa do Instagram por lead, com origens, listas, etiquetas, notas e o funil com histórico. Só o banco. Cada
// mudança conta como atividade (leads.updated_at), de onde a retenção (retention.ts) decide quem é frio. Notas e motivos são textos do
// usuário e nunca vão para log.
import { ErrorCode, LEAD_CONTACT_STATUSES, LEAD_NAME_MAX_CHARS, LEAD_NOTE_MAX_CHARS, LEAD_REASON_MAX_CHARS, leadName } from '@insta/shared';
import type { LeadContactStatus, LeadInteraction, LeadStatus, SuppressionReason } from '@insta/shared';
import { POST_ID_PATTERN, USER_ID_PATTERN } from '../db/store';
import type { Store } from '../db/store';
import { suppressionOf } from './suppression';

export interface LeadRow {
  user_id: string;
  status: LeadStatus;
  created_at: number;
  updated_at: number;
}

/** De onde o lead veio: um post (commented, liked), um criador (follower, following, suggested) ou nenhum (manual). */
export type LeadSource = { jobId?: string | null } & (
  | { interaction: 'commented' | 'liked'; postId: string }
  | { interaction: 'follower' | 'following' | 'suggested'; creatorId: string }
  | { interaction: 'manual' }
);

export interface LeadSourceRow {
  interaction: LeadInteraction;
  /** O post ou o criador, pela interação; '' em manual. */
  target_id: string;
  job_id: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

export interface LeadStatusChange {
  /** null = a entrada no funil. */
  from_status: LeadStatus | null;
  to_status: LeadStatus;
  reason: string;
  correction: number;
  at: number;
}

export interface Lead extends LeadRow {
  sources: LeadSourceRow[];
  lists: { id: number; name: string }[];
  tags: string[];
  notes: { id: number; text: string; created_at: number }[];
  /** Da mais antiga à mais nova. */
  history: LeadStatusChange[];
  /** Motivos de supressão agora; vazio = pode receber DM. */
  suppressed: SuppressionReason[];
}

export type LeadResult = { ok: true; changed: boolean } | { ok: false; code: typeof ErrorCode.NOT_FOUND | typeof ErrorCode.BAD_REQUEST; message: string };

const bad = (message: string): LeadResult => ({ ok: false, code: ErrorCode.BAD_REQUEST, message });
const NOT_A_LEAD: LeadResult = { ok: false, code: ErrorCode.NOT_FOUND, message: 'Lead não encontrado.' };

function targetOf(s: LeadSource): string | null {
  if (s.interaction === 'manual') return '';
  if ('postId' in s) return POST_ID_PATTERN.test(s.postId) ? s.postId : null;
  return USER_ID_PATTERN.test(s.creatorId) ? s.creatorId : null;
}

export class Leads {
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

  #row(userId: string): LeadRow | null {
    return this.#all<LeadRow>('SELECT * FROM leads WHERE user_id = ?', userId)[0] ?? null;
  }

  /** Roda a mudança num lead que existe e marca a atividade. */
  #change(userId: string, fn: (lead: LeadRow) => LeadResult): LeadResult {
    return this.#store.transaction(() => {
      const lead = this.#row(userId);
      if (lead === null) return NOT_A_LEAD;
      const r = fn(lead);
      if (r.ok) this.#run('UPDATE leads SET updated_at = ? WHERE user_id = ?', this.#store.now(), userId);
      return r;
    });
  }

  #record(userId: string, from: LeadStatus | null, to: LeadStatus, reason: string, correction = false): void {
    this.#run(
      'INSERT INTO lead_status_history (lead_id, from_status, to_status, reason, correction, at) VALUES (?, ?, ?, ?, ?, ?)',
      userId, from, to, reason, correction ? 1 : 0, this.#store.now(),
    );
  }

  /**
   * Salva a pessoa (já gravada em users) como lead, com a origem; quem já é lead só ganha a origem. changed = lead novo. Quem já tinha sido
   * contatado antes de a retenção apagar volta no ponto em que o contato parou (e descartado, se estava), nunca como novo.
   */
  save(userId: string, source: LeadSource): LeadResult {
    const target = targetOf(source);
    if (target === null) return bad('Origem fora do formato.');
    return this.#store.transaction((): LeadResult => {
      if (this.#store.getUser(userId) === null) return { ok: false, code: ErrorCode.NOT_FOUND, message: 'Pessoa fora do banco.' };
      const now = this.#store.now();
      const created = this.#row(userId) === null;
      if (created) {
        const past = this.#all<{ status: LeadContactStatus; discarded: number }>('SELECT status, discarded FROM lead_past_contacts WHERE user_id = ?', userId)[0];
        const entry: LeadStatus = past?.status ?? 'novo';
        const discarded = past !== undefined && past.discarded !== 0;
        this.#run('INSERT INTO leads (user_id, status, created_at, updated_at) VALUES (?, ?, ?, ?)', userId, discarded ? 'descartado' : entry, now, now);
        this.#record(userId, null, entry, past ? 'já contatado antes; os dados tinham sido apagados pela retenção' : 'lead salvo');
        if (discarded) this.#record(userId, entry, 'descartado', 'já estava descartado quando a retenção apagou os dados');
        this.#run('DELETE FROM lead_past_contacts WHERE user_id = ?', userId);
      } else {
        this.#run('UPDATE leads SET updated_at = ? WHERE user_id = ?', now, userId);
      }
      this.#run(
        `INSERT INTO lead_sources (lead_id, interaction, target_id, job_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (lead_id, interaction, target_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, job_id = COALESCE(excluded.job_id, lead_sources.job_id)`,
        userId, source.interaction, target, source.jobId ?? null, now, now,
      );
      return { ok: true, changed: created };
    });
  }

  /** O status de agora; null = não é lead. */
  status(userId: string): LeadStatus | null {
    return this.#row(userId)?.status ?? null;
  }

  /** A ficha inteira. */
  get(userId: string): Lead | null {
    const row = this.#row(userId);
    if (row === null) return null;
    return {
      ...row,
      sources: this.#all('SELECT interaction, target_id, job_id, first_seen_at, last_seen_at FROM lead_sources WHERE lead_id = ? ORDER BY first_seen_at, rowid', userId),
      lists: this.#all('SELECT l.id, l.name FROM lead_lists x JOIN lists l ON l.id = x.list_id WHERE x.lead_id = ? ORDER BY l.key', userId),
      tags: this.#all<{ tag: string }>('SELECT tag FROM lead_tags WHERE lead_id = ? ORDER BY tag', userId).map((t) => t.tag),
      notes: this.#all('SELECT id, text, created_at FROM lead_notes WHERE lead_id = ? ORDER BY id', userId),
      history: this.#all('SELECT from_status, to_status, reason, correction, at FROM lead_status_history WHERE lead_id = ? ORDER BY id', userId),
      suppressed: suppressionOf(this.#store, { userId }),
    };
  }

  /** Até onde o contato com este lead foi (desde a última correção); null = nunca contatado. */
  contactReached(userId: string): LeadContactStatus | null {
    const seen = new Set(
      this.#all<{ to_status: LeadStatus }>(
        `SELECT DISTINCT to_status FROM lead_status_history WHERE lead_id = ?1
         AND id >= COALESCE((SELECT MAX(id) FROM lead_status_history WHERE lead_id = ?1 AND correction = 1), 0)`,
        userId,
      ).map((r) => r.to_status),
    );
    return [...LEAD_CONTACT_STATUSES].reverse().find((s) => seen.has(s)) ?? null;
  }

  /**
   * Muda o status, com o motivo no histórico. Vale pular etapas, voltar uma avaliação (qualificado → novo), descartar de qualquer ponto e
   * reabrir um descartado. Não vale voltar para antes de um contato que aconteceu: quem recebeu DM passaria por alguém nunca contatado.
   * correction desfaz um engano (a regra passa a contar daqui) e fica marcada no histórico. O mesmo status = nada muda.
   */
  setStatus(userId: string, to: LeadStatus, reason: string, opts: { correction?: boolean } = {}): LeadResult {
    const why = reason.trim();
    if (why === '' || why.length > LEAD_REASON_MAX_CHARS) return bad('O motivo tem de 1 a ' + LEAD_REASON_MAX_CHARS + ' caracteres.');
    // Descartar vale de qualquer ponto, sem correção: nunca apaga o contato que houve.
    const correction = opts.correction === true && to !== 'descartado';
    return this.#store.transaction(() => {
      const current = this.#row(userId);
      if (current !== null && current.status === to) return { ok: true, changed: false };
      return this.#change(userId, (lead) => {
        const reached = this.contactReached(userId);
        const order = LEAD_CONTACT_STATUSES as readonly LeadStatus[];
        if (!correction && to !== 'descartado' && reached !== null && order.indexOf(to) < order.indexOf(reached)) {
          return bad('O lead já chegou a ' + reached + ': não volta para ' + to + ' (se foi engano, como correção).');
        }
        this.#run('UPDATE leads SET status = ? WHERE user_id = ?', to, userId);
        this.#record(userId, lead.status, to, why, correction);
        return { ok: true, changed: true };
      });
    });
  }

  /** Houve um contato por DM: quem ainda não tinha sido contatado passa a contatado; um descartado continua descartado, com o contato no histórico. */
  markContacted(userId: string, reason: string): void {
    const status = this.status(userId);
    if (status === null || this.contactReached(userId) !== null) return;
    this.setStatus(userId, 'contatado', reason);
    if (status === 'descartado') this.setStatus(userId, 'descartado', 'já estava descartado quando houve o contato');
  }

  /**
   * A pessoa respondeu a uma DM: passa a respondeu, também sem contatado antes (a conta pode ter escrito por fora daqui); um descartado continua descartado, com
   * a resposta no histórico. Quem já respondeu ou converteu não muda. true = mudou.
   */
  markReplied(userId: string, reason: string): boolean {
    const status = this.status(userId);
    const reached = this.contactReached(userId);
    if (status === null || reached === 'respondeu' || reached === 'convertido') return false;
    this.setStatus(userId, 'respondeu', reason);
    if (status === 'descartado') this.setStatus(userId, 'descartado', 'já estava descartado quando respondeu');
    return true;
  }

  /** O id da lista com este nome (sem diferença de maiúscula), criada se não existe; null = nome inválido. */
  list(name: string): number | null {
    const clean = leadName(name);
    if (clean === null) return null;
    const key = clean.toLowerCase();
    this.#run('INSERT INTO lists (key, name, created_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING', key, clean, this.#store.now());
    return this.#all<{ id: number }>('SELECT id FROM lists WHERE key = ?', key)[0]!.id;
  }

  /** A lista com este nome, com o nome como foi criada; null = não existe. */
  findList(name: string): { id: number; name: string } | null {
    return this.#all<{ id: number; name: string }>('SELECT id, name FROM lists WHERE key = ?', (leadName(name) ?? '').toLowerCase())[0] ?? null;
  }

  addToList(userId: string, listId: number): LeadResult {
    return this.#change(userId, () => {
      if (this.#all('SELECT 1 FROM lists WHERE id = ?', listId).length === 0) return { ok: false, code: ErrorCode.NOT_FOUND, message: 'Lista não encontrada.' };
      return { ok: true, changed: this.#run('INSERT OR IGNORE INTO lead_lists (list_id, lead_id, added_at) VALUES (?, ?, ?)', listId, userId, this.#store.now()) > 0 };
    });
  }

  removeFromList(userId: string, listId: number): LeadResult {
    return this.#change(userId, () => ({ ok: true, changed: this.#run('DELETE FROM lead_lists WHERE list_id = ? AND lead_id = ?', listId, userId) > 0 }));
  }

  /** Etiqueta em minúsculas, sem repetir. */
  addTag(userId: string, tag: string): LeadResult {
    const clean = leadName(tag);
    if (clean === null) return bad('A etiqueta tem de 1 a ' + LEAD_NAME_MAX_CHARS + ' caracteres.');
    return this.#change(userId, () => ({
      ok: true, changed: this.#run('INSERT OR IGNORE INTO lead_tags (lead_id, tag, added_at) VALUES (?, ?, ?)', userId, clean.toLowerCase(), this.#store.now()) > 0,
    }));
  }

  removeTag(userId: string, tag: string): LeadResult {
    return this.#change(userId, () => ({ ok: true, changed: this.#run('DELETE FROM lead_tags WHERE lead_id = ? AND tag = ?', userId, (leadName(tag) ?? '').toLowerCase()) > 0 }));
  }

  addNote(userId: string, text: string): LeadResult {
    const clean = text.trim();
    if (clean === '' || clean.length > LEAD_NOTE_MAX_CHARS) return bad('A nota tem de 1 a ' + LEAD_NOTE_MAX_CHARS + ' caracteres.');
    return this.#change(userId, () => ({ ok: true, changed: this.#run('INSERT INTO lead_notes (lead_id, text, created_at) VALUES (?, ?, ?)', userId, clean, this.#store.now()) > 0 }));
  }
}

// Campanhas (sessão 6.2; as de follow-up, 6.5): os leads, o texto de cada um, a aprovação em lote e o estado. Só o banco; quem escolhe a hora é scheduler.ts, e quem aprova e
// envia é o Outbox. Textos e handles nunca vão para log.
import { createHash, randomUUID } from 'node:crypto';
import {
  CAMPAIGN_DEFAULT_DAYS, CAMPAIGN_ENTRY_STATUSES, CAMPAIGN_MAX_LEADS, CAMPAIGN_MAX_SHOWN, CAMPAIGN_PAGE_CHARS, CAMPAIGN_PAGE_DEFAULT, ErrorCode, FOLLOW_UP_DEFAULT_DAYS, LEAD_NAME_MAX_CHARS, coldMessageProblem,
  leadName, messageKey, messageText,
} from '@insta/shared';
import type {
  ApprovalVia, CampaignEntry, CampaignEntryStatus, CampaignFailure, CampaignSelect, CampaignView, CampaignWarmup, ErrorCodeValue, MessageStatus,
} from '@insta/shared';
import type { Store } from '../db/store';
import { DAY_MS } from '../governor/governor';
import { Leads } from '../leads/leads';
import { leadView, searchLeads } from '../leads/search';
import { suppressionOf } from '../leads/suppression';
import { Outbox, textHash } from '../outbound/outbox';
import type { OutboxResult } from '../outbound/outbox';
import { campaignOf, contactRefusal, firstOf, followUpDueAt, lastDmAt } from './rules';
import type { CampaignRow, EntryRow } from './rules';

export type CampaignError = { ok: false; code: ErrorCodeValue; message: string };
type Result<T> = ({ ok: true } & T) | CampaignError;
const no = (code: ErrorCodeValue, message: string): CampaignError => ({ ok: false, code, message });

/** Pulados, não falhos: a pessoa não devia receber, e nada foi tentado de verdade. */
const SKIP_CODES: readonly string[] = [ErrorCode.SUPPRESSED, ErrorCode.ALREADY_CONTACTED, ErrorCode.REPLIED, ErrorCode.DUPLICATE_MESSAGE, ErrorCode.REPLY_UNKNOWN, ErrorCode.WRONG_STATUS];
/** Por que uma campanha terminou sozinha, sem ninguém por resolver; e por que voltou (reopen). */
const COMPLETED = 'COMPLETED';
const REOPENED = 'REOPENED';
/** Um lead ainda por resolver, com a mensagem m dele. */
const OPEN = "(e.code IS NULL AND (e.message_id IS NULL OR m.status IN ('draft', 'approved', 'sending')))";

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

interface Joined extends EntryRow {
  text: string | null;
  m_status: MessageStatus | null;
  m_code: string | null;
  sent_at: number | null;
}

/** A situação do lead na campanha, pela mensagem dele. */
export function entryStatus(e: Pick<Joined, 'code' | 'm_status' | 'm_code'>): CampaignEntryStatus {
  if (e.code !== null) return 'skipped';
  if (e.m_status === null) return 'to_write';
  if (e.m_status === 'cancelled' || (e.m_status === 'failed' && SKIP_CODES.includes(e.m_code ?? ''))) return 'skipped';
  return e.m_status;
}
const entryCode = (e: Joined): string | null => e.code ?? e.m_code ?? (e.m_status === 'cancelled' ? 'CANCELLED' : null);

export class Campaigns {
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

  /** Pelo id ou pelo nome, sem diferença de maiúscula. */
  find(ref: string): CampaignRow | null {
    return this.#all<CampaignRow>('SELECT * FROM campaigns WHERE id = ? OR key = ?', ref, (leadName(ref) ?? '').toLowerCase())[0] ?? null;
  }

  list(): CampaignRow[] {
    return this.#all<CampaignRow>("SELECT * FROM campaigns ORDER BY status = 'done', created_at DESC, rowid DESC");
  }

  #entries(campaignId: string): Joined[] {
    return this.#all<Joined>(
      'SELECT e.*, m.text AS text, m.status AS m_status, m.code AS m_code, m.sent_at AS sent_at FROM campaign_entries e LEFT JOIN messages m ON m.id = e.message_id WHERE e.campaign_id = ? ORDER BY e.id', campaignId,
    );
  }

  /** Por que esta pessoa não pode entrar na campanha c (ou, já dentro dela, continuar); null = pode. id null = c ainda não existe. */
  #unfit(userId: string, c: Pick<CampaignRow, 'follow_up_of' | 'account_id'> & { id: string | null }): { code: ErrorCodeValue; message: string } | null {
    const status = new Leads(this.#store).status(userId);
    const handle = this.#store.getUser(userId)?.username ?? null;
    if (status === null || handle === null) return no(ErrorCode.NOT_FOUND, 'Não é um lead com o perfil no banco.');
    if (suppressionOf(this.#store, { userId, handle }).length > 0) return no(ErrorCode.SUPPRESSED, 'Está na lista de supressão: nunca recebe DM.');
    const contact = contactRefusal(this.#store, c, userId);
    if (contact !== null) return no(contact.code, contact.message);
    const loose = this.#all<{ id: string }>("SELECT id FROM messages WHERE kind = 'dm' AND user_id = ? AND status = 'approved' AND id NOT IN (SELECT message_id FROM campaign_entries WHERE message_id IS NOT NULL)", userId);
    if (loose.length > 0) return no(ErrorCode.WRONG_STATUS, 'Já tem uma DM avulsa aprovada, à espera de sair (o usuário desiste dela com pnpm -s insta cancel ' + loose[0]!.id + ').');
    const other = this.#all(
      `SELECT 1 FROM campaign_entries e JOIN campaigns c ON c.id = e.campaign_id LEFT JOIN messages m ON m.id = e.message_id
       WHERE e.user_id = ? AND e.campaign_id IS NOT ? AND c.status <> 'done' AND ${OPEN} LIMIT 1`, userId, c.id,
    );
    return other.length > 0 ? no(ErrorCode.IN_CAMPAIGN, 'Já está à espera noutra campanha.') : null;
  }

  #failure(userId: string, r: { code: string; message: string }): CampaignFailure {
    return { leadId: userId, handle: this.#store.getUser(userId)?.username ?? null, code: r.code, message: r.message };
  }

  /** Uma campanha com quem pode receber; quem não pode fica de fora, com o motivo. */
  create(p: { name: string; baseText: string; leads: readonly string[]; warmup?: CampaignWarmup | undefined; days?: number | undefined; accountId: string }): Result<{ campaign: CampaignRow; leftOut: Record<string, number>; failures: CampaignFailure[] }> {
    const problem = this.#baseProblem(p.baseText);
    if (problem !== null) return problem;
    if (p.leads.length > CAMPAIGN_MAX_LEADS) return no(ErrorCode.BAD_REQUEST, 'Uma campanha tem até ' + CAMPAIGN_MAX_LEADS + ' leads; estes são ' + p.leads.length + '.');
    if (this.#all('SELECT 1 FROM campaigns WHERE key = ?', p.name.toLowerCase()).length > 0) return no(ErrorCode.BAD_REQUEST, 'Já existe uma campanha com este nome.');
    return this.#start({ ...p, warmup: p.warmup ?? 'none', followUp: null });
  }

  #baseProblem(baseText: string): CampaignError | null {
    const problem = coldMessageProblem(baseText.replace(/[{}[\]]/g, ''));
    return problem === null ? null : no(ErrorCode.TEXT_REJECTED, 'O texto-base: ' + problem);
  }

  #start(p: {
    name: string; baseText: string; leads: readonly string[]; warmup: CampaignWarmup; days?: number | undefined; accountId: string; followUp: { of: string; afterDays: number; openUnlisted: boolean } | null;
  }): Result<{ campaign: CampaignRow; leftOut: Record<string, number>; failures: CampaignFailure[] }> {
    return this.#store.transaction(() => {
      const now = this.#store.now();
      const deadline = now + (p.days ?? CAMPAIGN_DEFAULT_DAYS) * DAY_MS;
      const c = { id: null, follow_up_of: p.followUp?.of ?? null, follow_up_days: p.followUp?.afterDays ?? null, account_id: p.accountId };
      const leftOut: Record<string, number> = {};
      const failures: CampaignFailure[] = [];
      const fit = p.leads.filter((userId) => {
        const why = this.#unfit(userId, c)
          ?? (p.followUp !== null && followUpDueAt(this.#store, c, userId)! >= deadline ? no(ErrorCode.TOO_EARLY, 'Os dias desde a primeira mensagem só passam depois do prazo desta campanha.') : null);
        if (why === null) return true;
        leftOut[why.code] = (leftOut[why.code] ?? 0) + 1;
        if (failures.length < CAMPAIGN_MAX_SHOWN) failures.push(this.#failure(userId, why));
        return false;
      });
      if (fit.length === 0) {
        const why = Object.entries(leftOut).map(([code, n]) => code + ': ' + n).join(', ');
        return no(ErrorCode.NOT_FOUND, 'Nenhum destes leads pode receber ' + (p.followUp === null ? 'uma primeira mensagem' : 'um follow-up') + (why === '' ? '' : ' (' + why + ')') + ': nenhuma campanha foi criada.');
      }
      const id = randomUUID();
      this.#run(
        `INSERT INTO campaigns (id, key, name, base_text, account_id, warmup, status, deadline, created_at, updated_at, follow_up_of, follow_up_days, follow_up_open)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        id, p.name.toLowerCase(), p.name, p.baseText, p.accountId, p.warmup, deadline, now, now, c.follow_up_of, c.follow_up_days, p.followUp?.openUnlisted === true ? 1 : 0,
      );
      for (const userId of fit) this.#run('INSERT INTO campaign_entries (campaign_id, user_id, kind, created_at) VALUES (?, ?, ?, ?)', id, userId, p.followUp === null ? 'first' : 'follow_up', now);
      return { ok: true, campaign: this.find(id)!, leftOut, failures };
    });
  }

  /**
   * Uma campanha de follow-ups para quem recebeu a primeira mensagem de parent e não respondeu, da mesma conta. Tem o seu prazo e a sua aprovação; a primeira pode já
   * ter acabado, e o prazo dela não conta mais. Quem ainda não completou os dias entra e espera, se eles cabem no prazo.
   */
  followUp(parent: CampaignRow, p: { baseText: string; name?: string | undefined; afterDays?: number | undefined; days?: number | undefined; openUnlisted?: boolean | undefined }): Result<{ campaign: CampaignRow; leftOut: Record<string, number>; failures: CampaignFailure[] }> {
    if (parent.follow_up_of !== null) return no(ErrorCode.WRONG_STATUS, 'Esta campanha já é de follow-ups: cada pessoa recebe no máximo um.');
    const problem = this.#baseProblem(p.baseText);
    if (problem !== null) return problem;
    if (messageKey(p.baseText) === messageKey(parent.base_text)) return no(ErrorCode.TEXT_REJECTED, 'É o texto-base da primeira mensagem: o follow-up diz outra coisa.');
    const taken = (name: string) => this.#all('SELECT 1 FROM campaigns WHERE key = ?', name.toLowerCase()).length > 0;
    if (p.name !== undefined && taken(p.name)) return no(ErrorCode.BAD_REQUEST, 'Já existe uma campanha com este nome.');
    let name = p.name;
    for (let n = 1; name === undefined; n++) {
      const end = n === 1 ? ' (follow-up)' : ' (follow-up ' + n + ')';
      const free = [...parent.name].slice(0, LEAD_NAME_MAX_CHARS - end.length).join('').trimEnd() + end;
      if (!taken(free)) name = free;
    }
    const leads = this.#all<{ id: string }>(
      "SELECT e.user_id AS id FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE e.campaign_id = ? AND e.kind = 'first' AND m.status IN ('sent', 'sending', 'uncertain') ORDER BY e.id", parent.id,
    ).map((r) => r.id);
    if (leads.length === 0) return no(ErrorCode.NOT_FOUND, 'Ninguém recebeu a primeira mensagem desta campanha ainda.');
    return this.#start({
      name, baseText: p.baseText, leads, warmup: 'none', days: p.days, accountId: parent.account_id,
      followUp: { of: parent.id, afterDays: p.afterDays ?? FOLLOW_UP_DEFAULT_DAYS, openUnlisted: p.openUnlisted === true },
    });
  }

  /** O texto serve para este lead? Devolve o que o identifica entre os dos outros. */
  #textKey(c: CampaignRow, e: EntryRow, text: string): Result<{ key: string }> {
    const problem = coldMessageProblem(text);
    if (problem !== null) return no(ErrorCode.TEXT_REJECTED, problem);
    const user = this.#store.getUser(e.user_id);
    const person = { handle: user?.username ?? null, fullName: user?.full_name ?? null };
    const bare = messageKey(text, person);
    if (bare === '') return no(ErrorCode.TEXT_REJECTED, 'O texto só tem o nome da pessoa, ou nenhuma palavra.');
    // No texto-base, o que está entre chaves ou colchetes é um campo a preencher.
    if (bare === messageKey(c.base_text.replace(/\{[^}]*\}|\[[^\]]*\]/g, ' '), person)) return no(ErrorCode.TEXT_REJECTED, 'É o texto-base sem nada desta pessoa: personalize.');
    // A chave guardada alcança também os textos que a retenção já apagou; com os que ainda existem, saem os nomes das duas pessoas dos dois lados.
    const key = sha(bare);
    if (c.follow_up_of !== null && this.#toldBefore(e, bare, person)) return no(ErrorCode.DUPLICATE_MESSAGE, 'É o que esta pessoa já recebeu: o follow-up diz outra coisa.');
    const same: unknown[] = this.#all(
      "SELECT 1 FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE e.text_key = ?1 AND e.user_id <> ?2 AND m.status NOT IN ('failed', 'cancelled') " +
      "UNION ALL SELECT 1 FROM messages WHERE kind = 'dm' AND user_id <> ?2 AND text_hash = ?3 AND status NOT IN ('failed', 'cancelled') LIMIT 1", key, e.user_id, textHash(text),
    );
    const others = same.length > 0 ? [] : this.#all<{ text: string; handle: string | null; fullName: string | null }>(
      "SELECT m.text AS text, u.username AS handle, u.full_name AS fullName FROM campaign_entries e JOIN messages m ON m.id = e.message_id LEFT JOIN users u ON u.id = e.user_id WHERE e.user_id <> ? AND m.text IS NOT NULL AND m.status NOT IN ('failed', 'cancelled')", e.user_id,
    );
    same.push(...others.filter((o) => messageKey(o.text, person, o) === messageKey(text, person, o)));
    return same.length > 0 ? no(ErrorCode.TEXT_REJECTED, 'Outra pessoa já tem este mesmo texto (o nome não conta): cada mensagem é escrita para uma pessoa.') : { ok: true, key };
  }

  /** Esta pessoa já recebeu, ou pode ter recebido, estas mesmas palavras? O hash exato fica com o Outbox; aqui, sem o nome, a caixa e a pontuação. */
  #toldBefore(e: EntryRow, bare: string, person: { handle: string | null; fullName: string | null }): boolean {
    return this.#all<{ text: string | null; key: string | null }>(
      "SELECT m.text AS text, e.text_key AS key FROM messages m LEFT JOIN campaign_entries e ON e.message_id = m.id WHERE m.kind = 'dm' AND m.user_id = ? AND m.id IS NOT ? AND m.status IN ('sending', 'sent', 'uncertain')",
      e.user_id, e.message_id,
    ).some((m) => m.key === sha(bare) || (m.text !== null && messageKey(m.text, person) === bare));
  }

  /** Guarda o texto de um lead como rascunho. Trocar um texto aprovado o faz voltar a rascunho. */
  write(c: CampaignRow, userId: string, raw: string): OutboxResult {
    const text = messageText(raw);
    if (text === null) return no(ErrorCode.TEXT_REJECTED, 'Texto vazio, longo demais ou com caractere de controle.');
    return this.#store.transaction((): OutboxResult => {
      const e = this.#entries(c.id).find((x) => x.user_id === userId);
      if (e === undefined) return no(ErrorCode.NOT_FOUND, 'Este lead não está na campanha.');
      const status = entryStatus(e);
      if (c.status === 'done' || !['to_write', 'draft', 'approved'].includes(status)) return no(ErrorCode.WRONG_STATUS, 'A mensagem deste lead já está resolvida (' + (c.status === 'done' ? 'a campanha acabou' : status) + ').');
      const why = this.#unfit(userId, c);
      if (why !== null) return no(why.code, why.message);
      const k = this.#textKey(c, e, text);
      if (!k.ok) return k;
      const box = new Outbox(this.#store);
      const conflict = box.conflict({ id: e.message_id, personId: userId, shortcode: null, text });
      if (conflict !== null) return conflict;
      // Igual ao que já está: uma aprovação que havia continua valendo.
      if (e.message_id !== null && e.text === text) return { ok: true, message: box.get(e.message_id)! };
      const r: OutboxResult = e.message_id !== null ? box.edit(e.message_id, text)
        : { ok: true, message: box.create({ kind: 'dm', userId, handle: this.#store.getUser(userId)!.username!.toLowerCase(), text, fresh: true }) };
      if (r.ok) this.#run('UPDATE campaign_entries SET message_id = ?, text_key = ? WHERE id = ?', r.message.id, k.key, e.id);
      return r;
    });
  }

  /** O texto de uma mensagem de campanha, pelo id dela (outbound_edit). */
  rewrite(messageId: string, text: string): OutboxResult {
    const found = campaignOf(this.#store, messageId);
    return found === null ? no(ErrorCode.NOT_FOUND, 'Mensagem não encontrada.') : this.write(found.campaign, found.entry.user_id, text);
  }

  /**
   * Desfaz a aprovação ou a rejeição de uma mensagem de campanha. Uma rejeitada volta com as checagens de um texto novo, porque nesse meio tempo a pessoa pode
   * ter sido contatada e outra pode ter ficado com o mesmo texto. Se era a última, a campanha tinha terminado: volta pausada, e só o usuário a retoma.
   */
  reopen(messageId: string): OutboxResult {
    return this.#store.transaction((): OutboxResult => {
      const found = campaignOf(this.#store, messageId);
      const box = new Outbox(this.#store);
      const m = box.get(messageId);
      if (found === null || m === null) return no(ErrorCode.NOT_FOUND, 'Mensagem não encontrada.');
      const { campaign: c, entry: e } = found;
      if (m.status === 'cancelled' && m.text !== null) {
        if ((c.status === 'done' && c.code !== COMPLETED) || this.#store.now() >= c.deadline) return no(ErrorCode.WRONG_STATUS, 'A campanha já acabou: a mensagem não volta.');
        const why = this.#unfit(e.user_id, c);
        if (why !== null) return no(why.code, why.message);
        const k = this.#textKey(c, e, m.text);
        if (!k.ok) return k;
        const conflict = box.conflict({ id: m.id, personId: e.user_id, shortcode: null, text: m.text });
        if (conflict !== null) return conflict;
      }
      const r = box.reopen(messageId);
      if (r.ok) this.#run("UPDATE campaigns SET status = 'paused', code = ?, updated_at = ? WHERE id = ? AND status = 'done' AND code = ?", REOPENED, this.#store.now(), c.id, COMPLETED);
      return r;
    });
  }

  writeAll(c: CampaignRow, messages: readonly { lead: string; text: string }[]): { saved: number; failed: number; failures: CampaignFailure[] } {
    const failures: CampaignFailure[] = [];
    for (const m of messages) {
      const r = this.write(c, m.lead, m.text);
      if (!r.ok) failures.push(this.#failure(m.lead, r));
    }
    return { saved: messages.length - failures.length, failed: failures.length, failures };
  }

  /**
   * Grava a aprovação que o usuário deu. Tudo o que select pega precisa ter sido mostrado, com este texto, numa das páginas de reviews: uma mensagem
   * escrita ou mudada depois impede o lote inteiro, e nada é aprovado.
   */
  approve(c: CampaignRow, p: { reviews: readonly string[]; select: CampaignSelect; by: string; via: ApprovalVia }): Result<{ approved: number; already: number; failed: number; failures: CampaignFailure[] }> {
    return this.#store.transaction(() => {
      if (c.status === 'done') return no(ErrorCode.WRONG_STATUS, 'A campanha já acabou.');
      const seen = new Set(
        this.#all<{ id: string; seen: string }>('SELECT message_id AS id, seen FROM campaign_reviews WHERE campaign_id = ? AND review IN (SELECT value FROM json_each(?))', c.id, JSON.stringify(p.reviews)).map((r) => r.id + ' ' + r.seen),
      );
      const mine = this.#entries(c.id).filter((e) => e.message_id !== null);
      const { select } = p;
      let chosen: Joined[];
      if ('ids' in select) {
        chosen = mine.filter((e) => select.ids.includes(e.message_id!));
        if (chosen.length < select.ids.length) return no(ErrorCode.NOT_FOUND, 'Algum destes ids não é de uma mensagem desta campanha: nada foi aprovado.');
      } else if ('filter' in select) {
        const ids = searchLeads(this.#store, select.filter);
        if (ids === null) return no(ErrorCode.NOT_FOUND, 'Lista de leads não encontrada.');
        const those = new Set(ids);
        chosen = mine.filter((e) => those.has(e.user_id) && (e.m_status === 'draft' || e.m_status === 'approved'));
      } else chosen = mine.filter((e) => e.m_status === 'draft');
      const drafts = chosen.filter((e) => e.m_status === 'draft');
      const unseen = drafts.filter((e) => e.text === null || !seen.has(e.message_id + ' ' + sha(e.text))).length;
      if (unseen > 0) {
        return no(ErrorCode.NOT_APPROVED, unseen + ' de ' + drafts.length + ' mensagens não estavam nas páginas vistas, ou mudaram depois: nada foi aprovado. Mostre as mensagens ao usuário de novo.');
      }
      const box = new Outbox(this.#store);
      const failures: CampaignFailure[] = [];
      let approved = 0;
      let already = 0;
      for (const e of chosen) {
        if (e.m_status === 'approved') {
          already++;
          continue;
        }
        const why = e.m_status === 'draft' ? this.#unfit(e.user_id, c) : no(ErrorCode.WRONG_STATUS, 'A mensagem está em ' + e.m_status + '.');
        const r = why === null ? box.approve(e.message_id!, e.text!, p.by, p.via) : no(why.code, why.message);
        if (r.ok) approved++;
        else failures.push(this.#failure(e.user_id, r));
        if (r.ok) this.#run('DELETE FROM campaign_reviews WHERE message_id = ?', e.message_id);
      }
      return { ok: true, approved, already, failed: failures.length, failures: failures.slice(0, CAMPAIGN_MAX_SHOWN) };
    });
  }

  /** Uma página dos leads numa situação. Com draft, a página ganha um review: o que ela mostrou, para approve conferir. */
  page(c: CampaignRow, show: CampaignEntryStatus, offset = 0, limit = CAMPAIGN_PAGE_DEFAULT): { entries: CampaignEntry[]; total: number; review: string | null } {
    const all = this.#entries(c.id).filter((e) => entryStatus(e) === show);
    const rows: Joined[] = [];
    let chars = 0;
    for (const e of all.slice(offset, offset + limit)) {
      chars += (e.text?.length ?? 0) + 200;
      if (rows.length > 0 && chars > CAMPAIGN_PAGE_CHARS) break;
      rows.push(e);
    }
    const box = new Outbox(this.#store);
    const entries = rows.map((e): CampaignEntry => {
      const m = e.message_id === null ? null : box.get(e.message_id);
      const first = firstOf(this.#store, c, e.user_id);
      return {
        leadId: e.user_id, lead: leadView(this.#store, e.user_id), messageId: e.message_id, status: show, code: entryCode(e), text: e.text,
        approval: m === null ? null : box.view(m).approval, sentAt: e.sent_at, warmup: e.warmup, lastDmAt: show === 'sent' || c.follow_up_of !== null ? null : lastDmAt(this.#store, e.user_id),
        first: first?.sent_at == null ? null : { text: first.text, sentAt: first.sent_at, dueAt: followUpDueAt(this.#store, c, e.user_id)! },
      };
    });
    let review: string | null = null;
    if (show === 'draft' && rows.length > 0) {
      const shown = rows.map((e) => ({ id: e.message_id!, user: e.user_id, seen: sha(e.text!) }));
      review = sha(JSON.stringify([c.id, shown])).slice(0, 16);
      for (const s of shown) this.#run('INSERT OR REPLACE INTO campaign_reviews (review, message_id, campaign_id, seen) VALUES (?, ?, ?, ?)', review, s.id, c.id, s.seen);
    }
    return { entries, total: all.length, review };
  }

  view(c: CampaignRow, waiting: CampaignView['waiting'] = null): CampaignView {
    const entries = this.#entries(c.id);
    const counts = Object.fromEntries(CAMPAIGN_ENTRY_STATUSES.map((s) => [s, 0])) as CampaignView['counts'];
    const codes: Record<string, number> = {};
    let lastSentAt: number | null = null;
    for (const e of entries) {
      const s = entryStatus(e);
      counts[s]++;
      const code = entryCode(e);
      if ((s === 'skipped' || s === 'failed') && code !== null) codes[code] = (codes[code] ?? 0) + 1;
      if (e.sent_at !== null && (lastSentAt === null || e.sent_at > lastSentAt)) lastSentAt = e.sent_at;
    }
    return {
      id: c.id, name: c.name, status: c.status, code: c.code, baseText: c.base_text, warmup: c.warmup,
      followUp: c.follow_up_of === null ? null : { of: { id: c.follow_up_of, name: this.find(c.follow_up_of)?.name ?? '' }, afterDays: c.follow_up_days!, openUnlisted: c.follow_up_open === 1 },
      account: { id: c.account_id, handle: this.#store.getAccount(c.account_id)?.username ?? null },
      createdAt: c.created_at, deadline: c.deadline, counts, codes, lastSentAt, waiting: c.status === 'active' ? waiting : null,
    };
  }

  /** Só uma campanha active pausa. */
  pause(id: string, code: string): boolean {
    return this.#run("UPDATE campaigns SET status = 'paused', code = ?, updated_at = ? WHERE id = ? AND status = 'active'", code, this.#store.now(), id) > 0;
  }

  resume(id: string): boolean {
    return this.#run("UPDATE campaigns SET status = 'active', code = NULL, fails = 0, updated_at = ? WHERE id = ? AND status = 'paused'", this.#store.now(), id) > 0;
  }

  /** Acaba: o que não saiu é pulado com este motivo, e as aprovações caem. O que já está saindo termina sozinho. */
  end(id: string, code: string): void {
    this.#store.transaction(() => {
      const box = new Outbox(this.#store);
      for (const e of this.#entries(id)) {
        if (e.m_status === 'draft' || e.m_status === 'approved') box.cancel(e.message_id!, code);
        else if (e.code === null && e.message_id === null) this.#run('UPDATE campaign_entries SET code = ? WHERE id = ?', code, e.id);
      }
      this.#run("UPDATE campaigns SET status = 'done', code = ?, updated_at = ? WHERE id = ? AND status <> 'done'", code, this.#store.now(), id);
    });
  }
}

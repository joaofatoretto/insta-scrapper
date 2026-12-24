// Relatório das campanhas (sessão 6.5): só lê o banco. O que conta, e como:
//
// - A unidade é um contato: uma pessoa que recebeu a primeira mensagem de uma campanha. sent = as confirmadas (messages.status sent: pelo Instagram, ou pelo usuário que
//   conferiu a conversa). Uma sem resposta certa fica em uncertain. O follow-up não soma em sent: é da mesma pessoa. DMs avulsas não são de campanha, e não entram.
// - Uma resposta é da última mensagem que saiu daqui para a pessoa, pela mesma conta, antes dela; não tem prazo. Vale o que o inbox mostrou (dm_replies) ou, sem isso, o que
//   foi anotado no funil (respondeu). Se a última era uma DM avulsa ou de outra campanha, a resposta não é desta. Cada pessoa conta uma vez.
// - converted: o lead passou a convertido depois da mensagem e antes da primeira mensagem de outra campanha: uma DM avulsa no meio é a conversa que levou a isso. Só o
//   usuário diz que converteu, e não precisa haver resposta anotada.
// - Uma correção no histórico do lead desfaz um engano: o que é de antes dela não conta. O envio, sim: ele aconteceu.
// - A retenção tira o texto, as origens e a hora da resposta; ficam o envio e até onde o contato foi. Sem a hora, a resposta é da última mensagem que saiu;
//   e de quem converteu não se sabe mais se tinha respondido.
// - Origens: as que o lead já tinha quando a primeira mensagem saiu. Quem tem várias conta em cada uma.
import { INBOX_JOB, REPORT_DEFAULT_ROWS, REPORT_RECENT_DAYS, REPORT_SMALL_SAMPLE } from '@insta/shared';
import type { CampaignReport, LeadInteraction, ReportNumbers } from '@insta/shared';
import type { Store } from '../db/store';
import { DAY_MS } from '../governor/governor';
import { textHash } from '../outbound/outbox';
import { CLOCK_SKEW_MS } from './rules';
import type { CampaignRow } from './rules';

interface Contact {
  user: string;
  campaign: CampaignRow;
  account: string | null;
  sentAt: number;
  followUp: { campaign: CampaignRow; at: number } | null;
  /** A última mensagem antes da resposta, e antes da conversão; null = não houve. */
  replied: 'first' | 'follow_up' | null;
  converted: 'first' | 'follow_up' | null;
  corrected: boolean;
  erased: boolean;
  origins: { interaction: LeadInteraction; target: string }[];
}

/** Onde a taxa de verdade deve estar, com 95% de confiança (Wilson). */
export function wilson(hits: number, n: number): { value: number; low: number; high: number } | null {
  if (n === 0) return null;
  const z2 = 1.96 ** 2;
  const p = hits / n;
  const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (1.96 / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { value: p, low: Math.max(0, mid - half), high: Math.min(1, mid + half) };
}

const numbers = (sent: number, replied: number, converted: number): ReportNumbers => ({ sent, replied, converted, replyRate: wilson(replied, sent), small: sent < REPORT_SMALL_SAMPLE });
const tally = (list: readonly Contact[]): ReportNumbers => numbers(list.length, list.filter((c) => c.replied !== null).length, list.filter((c) => c.converted !== null).length);
/** Só os follow-ups, e o que veio depois de cada um. */
function followed(list: readonly Contact[]): ReportNumbers {
  const mine = list.filter((c) => c.followUp !== null);
  return numbers(mine.length, mine.filter((c) => c.replied === 'follow_up').length, mine.filter((c) => c.converted === 'follow_up').length);
}

export function campaignReport(store: Store, only: CampaignRow | null, rows = REPORT_DEFAULT_ROWS): CampaignReport {
  const all = <T>(sql: string, ...params: (string | number)[]): T[] => store.db.sql.prepare(sql).all(...params) as T[];
  const now = store.now();
  const campaigns = all<CampaignRow>('SELECT * FROM campaigns ORDER BY created_at DESC, rowid DESC');
  const byId = new Map(campaigns.map((c) => [c.id, c]));
  const root = only === null ? null : (byId.get(only.follow_up_of ?? only.id) ?? only);
  const firsts = campaigns.filter((c) => c.follow_up_of === null && (root === null || c.id === root.id));
  const { contacts, uncertain } = contactsOf(all, byId, root);

  const of = (c: CampaignRow) => contacts.filter((x) => x.campaign.id === c.id);
  const doubts = (id: string | null) => uncertain.filter((u) => id === null || u === id).length;
  const since = now - REPORT_RECENT_DAYS * DAY_MS;
  const totals = (list: readonly Contact[], doubt: number) => {
    const at = list.flatMap((c) => [c.sentAt, ...(c.followUp !== null ? [c.followUp.at] : [])]);
    return {
      ...tally(list), followUps: followed(list), uncertain: doubt, recent: list.filter((c) => c.replied === null && (c.followUp?.at ?? c.sentAt) > since).length,
      firstSentAt: at.length === 0 ? null : at.reduce((a, b) => Math.min(a, b)), lastSentAt: at.length === 0 ? null : at.reduce((a, b) => Math.max(a, b)),
    };
  };
  const entered = new Map(all<{ id: string; n: number }>("SELECT campaign_id AS id, COUNT(*) AS n FROM campaign_entries WHERE kind = 'first' GROUP BY campaign_id").map((r) => [r.id, r.n]));

  /** Uma linha por chave; um contato entra uma vez em cada chave que tem. */
  const group = <R>(keys: (c: Contact) => readonly string[], row: (key: string, n: ReportNumbers) => R): { rows: R[]; total: number } => {
    const groups = new Map<string, Contact[]>();
    for (const c of contacts) {
      for (const k of new Set(keys(c))) {
        const g = groups.get(k);
        if (g === undefined) groups.set(k, [c]);
        else g.push(c);
      }
    }
    const list = [...groups].map(([key, g]) => ({ key, n: tally(g) })).sort((a, b) => b.n.sent - a.n.sent || (a.key < b.key ? -1 : 1));
    return { rows: list.slice(0, rows).map((x) => row(x.key, x.n)), total: list.length };
  };
  const onPost = (o: Contact['origins'][number]) => o.interaction === 'commented' || o.interaction === 'liked';
  const postsOf = (c: Contact) => c.origins.filter(onPost).map((o) => o.target);
  const ownerOf = new Map<string, string | null>();
  const owner = (post: string): string | null => {
    if (!ownerOf.has(post)) ownerOf.set(post, store.getPost(post)?.owner_id ?? null);
    return ownerOf.get(post)!;
  };
  const creatorsOf = (c: Contact) => c.origins.flatMap((o) => (o.interaction === 'manual' ? [] : onPost(o) ? (owner(o.target) ?? []) : [o.target]));
  const handleOf = (id: string | null) => (id === null ? null : (store.getUser(id)?.username ?? null));

  const accounts = new Map<string, number>();
  for (const c of contacts) if (c.account !== null) accounts.set(c.account, Math.max(accounts.get(c.account) ?? 0, c.sentAt, c.followUp?.at ?? 0));
  const checked = new Map(all<{ id: string; at: number }>("SELECT account_id AS id, MAX(finished_at) AS at FROM jobs WHERE type = ? AND status = 'done' AND account_id IS NOT NULL GROUP BY account_id", INBOX_JOB).map((r) => [r.id, r.at]));

  return {
    at: now,
    campaign: root === null ? null : { id: root.id, name: root.name },
    totals: totals(contacts, doubts(null)),
    campaigns: {
      total: firsts.length,
      rows: firsts.slice(0, rows).map((c) => ({ id: c.id, name: c.name, status: c.status, createdAt: c.created_at, leads: entered.get(c.id) ?? 0, ...totals(of(c), doubts(c.id)) })),
    },
    byInteraction: group((c) => c.origins.map((o) => o.interaction), (k, n) => ({ interaction: k as LeadInteraction, ...n })),
    byCreator: group(creatorsOf, (k, n) => ({ creatorId: k, handle: handleOf(k), ...n })),
    byPost: group(postsOf, (k, n) => ({ postId: k, shortcode: store.getPost(k)?.shortcode ?? null, handle: handleOf(owner(k)), ...n })),
    unknownOrigin: tally(contacts.filter((c) => c.origins.length === 0)),
    severalOrigins: contacts.filter((c) => new Set(postsOf(c)).size > 1 || new Set(creatorsOf(c)).size > 1).length,
    byText: textRows(contacts, rows),
    inbox: [...accounts].map(([accountId, lastSentAt]) => ({ accountId, handle: store.getAccount(accountId)?.username ?? null, checkedAt: checked.get(accountId) ?? null, lastSentAt })),
    corrected: contacts.filter((c) => c.corrected).length,
    erased: contacts.filter((c) => c.erased).length,
  };
}

function textRows(contacts: readonly Contact[], rows: number): CampaignReport['byText'] {
  const groups = new Map<string, { kind: 'first' | 'follow_up'; text: string; campaigns: Set<string>; sent: number; replied: number; converted: number }>();
  const add = (kind: 'first' | 'follow_up', c: Contact, from: CampaignRow) => {
    const key = kind + ' ' + textHash(from.base_text);
    const g = groups.get(key) ?? { kind, text: from.base_text, campaigns: new Set<string>(), sent: 0, replied: 0, converted: 0 };
    groups.set(key, g);
    g.campaigns.add(from.id);
    g.sent++;
    if (c.replied === kind) g.replied++;
    if (c.converted === kind) g.converted++;
  };
  for (const c of contacts) {
    add('first', c, c.campaign);
    if (c.followUp !== null) add('follow_up', c, c.followUp.campaign);
  }
  const list = [...groups.values()].sort((a, b) => b.sent - a.sent || (a.kind === b.kind ? 0 : a.kind === 'first' ? -1 : 1));
  return { rows: list.slice(0, rows).map((g) => ({ kind: g.kind, text: g.text, campaigns: g.campaigns.size, ...numbers(g.sent, g.replied, g.converted) })), total: list.length };
}

function byUser<T extends { user: string }>(list: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of list) {
    const mine = out.get(x.user);
    if (mine === undefined) out.set(x.user, [x]);
    else mine.push(x);
  }
  return out;
}

/** Os contatos destas campanhas, com o que houve depois de cada um; e as campanhas dos envios sem resposta certa, um por envio. */
function contactsOf(all: <T>(sql: string, ...params: (string | number)[]) => T[], byId: ReadonlyMap<string, CampaignRow>, root: CampaignRow | null): { contacts: Contact[]; uncertain: string[] } {
  type Sent = { id: string; user: string; account: string | null; at: number; campaign: string | null; kind: 'first' | 'follow_up' | null };
  const mine = (id: string) => root === null || id === root.id;
  // Toda DM que saiu daqui, também as avulsas: é a próxima que diz até quando uma resposta é desta.
  const messages = byUser(
    all<Sent>(
      `SELECT m.id AS id, m.user_id AS user, m.account_id AS account, COALESCE(m.sent_at, m.updated_at) AS at, e.campaign_id AS campaign, e.kind AS kind
       FROM messages m LEFT JOIN campaign_entries e ON e.message_id = m.id WHERE m.kind = 'dm' AND m.status = 'sent' ORDER BY at, m.rowid`,
    ),
  );
  const replies = byUser(all<{ user: string; account: string; first: number; last: number }>('SELECT user_id AS user, account_id AS account, first_at AS first, last_at AS last FROM dm_replies'));
  const history = byUser(
    all<{ user: string; status: string; correction: number; at: number }>("SELECT lead_id AS user, to_status AS status, correction, at FROM lead_status_history ORDER BY id"),
  );
  const leads = new Set(all<{ user: string }>('SELECT user_id AS user FROM leads').map((r) => r.user));
  const past = new Map(all<{ user: string; status: string }>('SELECT user_id AS user, status FROM lead_past_contacts').map((r) => [r.user, r.status]));
  const sources = byUser(
    all<{ user: string; interaction: LeadInteraction; target: string; at: number }>('SELECT lead_id AS user, interaction, target_id AS target, first_seen_at AS at FROM lead_sources ORDER BY rowid'),
  );

  const contacts: Contact[] = [];
  for (const [user, list] of messages) {
    for (const [i, m] of list.entries()) {
      if (m.kind !== 'first' || !mine(m.campaign!)) continue;
      const later = list.slice(i + 1);
      const after = later.filter((x) => x.account === m.account);
      // O follow-up é da campanha que aponta para esta; qualquer outra mensagem encerra o contato.
      const f = after[0]?.kind === 'follow_up' && byId.get(after[0].campaign!)?.follow_up_of === m.campaign ? after[0] : null;
      const end = after[f === null ? 0 : 1]?.at ?? Infinity;
      // O funil é da pessoa, não de uma conta: uma mensagem de outra conta também encerra o que ele diz deste contato.
      const endAny = later.find((x) => x !== f)?.at ?? Infinity;
      const endSale = later.find((x) => x.kind === 'first')?.at ?? Infinity;
      const events = history.get(user) ?? [];
      const fixed = events.findLastIndex((h) => h.correction === 1);
      const fixedAt = fixed < 0 ? 0 : events[fixed]!.at;
      /** De qual das duas mensagens é o que aconteceu nesta hora; null = de nenhuma. slack: folga só no começo, para o relógio daqui adiantado. */
      const whose = (at: number | undefined, until: number, slack = 0): 'first' | 'follow_up' | null =>
        at === undefined || at < m.at - slack || at >= until ? null : f !== null && at >= f.at ? 'follow_up' : 'first';
      const inFunnel = (status: string, until: number) => whose(events.slice(Math.max(0, fixed)).find((h) => h.status === status && whose(h.at, until) !== null)?.at, until);
      // Com uma resposta vista no inbox, valem as horas dela: o funil só diz quando e a quem quando foi anotado à mão, ou depois da retenção.
      const known = (replies.get(user) ?? []).filter((r) => r.last > fixedAt);
      const r = known.find((x) => x.account === m.account);
      const seen = r === undefined ? undefined : [r.first, r.last].find((at) => at > fixedAt && whose(at, end, CLOCK_SKEW_MS) !== null);
      // Sem o lead, a retenção só deixou até onde o contato foi: vale para a última mensagem.
      const erased = !leads.has(user);
      const left = erased ? past.get(user) : undefined;
      const last = f === null ? 'first' : 'follow_up';
      contacts.push({
        user, campaign: byId.get(m.campaign!)!, account: m.account, sentAt: m.at, followUp: f === null ? null : { campaign: byId.get(f.campaign!)!, at: f.at },
        replied: whose(seen, end, CLOCK_SKEW_MS) ?? (known.length > 0 ? null : inFunnel('respondeu', endAny)) ?? (left === 'respondeu' && endAny === Infinity ? last : null),
        converted: inFunnel('convertido', endSale) ?? (left === 'convertido' && endSale === Infinity ? last : null),
        corrected: fixedAt >= m.at, erased,
        origins: (sources.get(user) ?? []).filter((s) => s.at <= m.at).map(({ interaction, target }) => ({ interaction, target })),
      });
    }
  }
  const uncertain = all<{ id: string }>("SELECT e.campaign_id AS id FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE m.status = 'uncertain'")
    .map((u) => byId.get(u.id)!.follow_up_of ?? u.id).filter(mine);
  return { contacts, uncertain };
}

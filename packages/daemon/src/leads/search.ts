// Busca de leads por status, etiqueta e lista, e a ficha como as tools a mostram (sessão 5.2). Só o banco.
import { LEADS_MAX_GROUPS } from '@insta/shared';
import type { LeadFilter, LeadOrigin, LeadStatus, LeadView } from '@insta/shared';
import type { Store } from '../db/store';
import { personOf } from '../people/methods';
import { Leads } from './leads';
import type { LeadSourceRow } from './leads';
import { suppressionOf } from './suppression';

/**
 * Os ids de quem atende ao filtro (um dos status, todas as etiquetas e a lista; vazio = todos). Numa lista, na ordem em que entraram; senão,
 * dos salvos por último aos primeiros. null = a lista não existe. A ordem é a do rowid, não a da hora: um lote
 * leva vários ms, e o relógio pode voltar.
 */
export function searchLeads(store: Store, filter: LeadFilter): string[] | null {
  const list = filter.list === undefined ? undefined : new Leads(store).findList(filter.list);
  if (list === null) return null;
  const tags = [...new Set(filter.tags ?? [])];
  const params: (string | number)[] = [];
  let sql = 'SELECT l.user_id AS id FROM leads l';
  if (list) {
    sql += ' JOIN lead_lists x ON x.lead_id = l.user_id AND x.list_id = ?';
    params.push(list.id);
  }
  sql += ' WHERE 1';
  if (filter.statuses) {
    sql += ' AND l.status IN (SELECT value FROM json_each(?))';
    params.push(JSON.stringify(filter.statuses));
  }
  if (tags.length > 0) {
    sql += ' AND (SELECT COUNT(*) FROM lead_tags t WHERE t.lead_id = l.user_id AND t.tag IN (SELECT value FROM json_each(?))) = ?';
    params.push(JSON.stringify(tags), tags.length);
  }
  sql += list ? ' ORDER BY x.rowid' : ' ORDER BY l.rowid DESC';
  return (store.db.sql.prepare(sql).all(...params) as { id: string }[]).map((r) => r.id);
}

export interface LeadTotals {
  byStatus: Partial<Record<LeadStatus, number>>;
  suppressed: number;
  listCount: number;
  tagCount: number;
  lists: { name: string; leads: number }[];
  tags: { name: string; leads: number }[];
}

/** As contagens destes leads: por status, na supressão, e as listas e etiquetas mais usadas. */
export function totalsOf(store: Store, ids: readonly string[]): LeadTotals {
  const all = <T>(sql: string) => store.db.sql.prepare(sql).all(JSON.stringify(ids)) as T[];
  const mine = 'IN (SELECT value FROM json_each(?))';
  const top = ' ORDER BY leads DESC, name LIMIT ' + LEADS_MAX_GROUPS;
  return {
    byStatus: Object.fromEntries(all<{ status: LeadStatus; n: number }>('SELECT status, COUNT(*) AS n FROM leads WHERE user_id ' + mine + ' GROUP BY status').map((r) => [r.status, r.n])),
    suppressed: ids.filter((userId) => suppressionOf(store, { userId }).length > 0).length,
    listCount: all<{ n: number }>('SELECT COUNT(DISTINCT list_id) AS n FROM lead_lists WHERE lead_id ' + mine)[0]!.n,
    tagCount: all<{ n: number }>('SELECT COUNT(DISTINCT tag) AS n FROM lead_tags WHERE lead_id ' + mine)[0]!.n,
    lists: all('SELECT l.name AS name, COUNT(*) AS leads FROM lead_lists x JOIN lists l ON l.id = x.list_id WHERE x.lead_id ' + mine + ' GROUP BY l.id' + top),
    tags: all('SELECT tag AS name, COUNT(*) AS leads FROM lead_tags WHERE lead_id ' + mine + ' GROUP BY tag' + top),
  };
}

function originOf(store: Store, s: LeadSourceRow): LeadOrigin {
  const base = { interaction: s.interaction, jobId: s.job_id, firstSeenAt: s.first_seen_at, lastSeenAt: s.last_seen_at };
  if (s.interaction === 'manual') return { ...base, targetId: null, shortcode: null, handle: null };
  const onPost = s.interaction === 'commented' || s.interaction === 'liked';
  const post = onPost ? store.getPost(s.target_id) : null;
  const creator = onPost ? (post?.owner_id ?? null) : s.target_id;
  return { ...base, targetId: s.target_id, shortcode: post?.shortcode ?? null, handle: creator === null ? null : (store.getUser(creator)?.username ?? null) };
}

/** A ficha inteira de um lead; null = não é lead. */
export function leadView(store: Store, userId: string): LeadView | null {
  const lead = new Leads(store).get(userId);
  const user = store.getUser(userId);
  if (lead === null || user === null) return null;
  return {
    id: userId, person: personOf(user, null), status: lead.status, suppressed: lead.suppressed, lists: lead.lists.map((l) => l.name), tags: lead.tags,
    origins: lead.sources.map((s) => originOf(store, s)).sort((a, b) => b.lastSeenAt - a.lastSeenAt),
    notes: lead.notes.map((n) => ({ text: n.text, at: n.created_at })).reverse(),
    history: lead.history.map((h) => ({ from: h.from_status, to: h.to_status, reason: h.reason, correction: h.correction !== 0, at: h.at })).reverse(),
    createdAt: lead.created_at, updatedAt: lead.updated_at,
  };
}

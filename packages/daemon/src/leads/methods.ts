// Métodos dos leads no /rpc. leads_retention (sessão 5.1): a retenção dos leads frios, ou a prévia dela; só contagens na resposta. leads_save,
// leads_list, leads_get, leads_update e leads_export (sessão 5.2): as tools de leads. Nenhum toca no Instagram. Handles, nomes, bios, notas e
// caminhos só na resposta, nunca em log.
import {
  COMPACT, ErrorCode, LEADS_MAX_FAILURES, LEAD_CONTACT_STATUSES, LEAD_RETENTION_DEFAULT_DAYS, Method, leadsExportParamsSchema, leadsGetParamsSchema, leadsListParamsSchema, leadsRetentionParamsSchema,
  leadsSaveParamsSchema, leadsUpdateParamsSchema, profileHandle, rpcErr, rpcOk,
} from '@insta/shared';
import type { LeadChange, LeadTarget, LeadsExportResult, LeadsListResult, LeadsSaveResult, LeadsUpdateResult } from '@insta/shared';
import { lastDmAt } from '../campaigns/rules';
import type { Store } from '../db/store';
import { parseParams } from '../methods';
import type { MethodHandler, MethodRegistry } from '../methods';
import { resolvePeople } from '../people/sources';
import type { PersonRef } from '../people/sources';
import { LeadsConfigError } from './config';
import { ExportPathError, exportTarget, leadsCsv, writeExport } from './export';
import { Leads } from './leads';
import type { LeadResult, LeadSource } from './leads';
import { originsOf } from './origins';
import { runRetention } from './retention';
import { leadView, searchLeads, totalsOf } from './search';
import { suppressionOf } from './suppression';

const leadsRetention: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsRetentionParamsSchema, params);
  if (!p.ok) return p.error;
  let days: number;
  try {
    days = ctx.leadRetentionDays?.() ?? LEAD_RETENTION_DEFAULT_DAYS;
  } catch (err) {
    if (err instanceof LeadsConfigError) return rpcErr(ErrorCode.BAD_REQUEST, err.message);
    throw err;
  }
  return rpcOk(runRetention(ctx.store, days, p.data.apply === true));
};

const NO_LIST = 'Lista de leads não encontrada.';
const NO_LEAD = 'Lead não encontrado.';
const NO_LEAD_BY_HANDLE = 'Nenhum lead com este handle, ou mais de uma pessoa do banco o tem: use o id.';
/** Handles desconhecidos mostrados na resposta de leads_save. */
const UNKNOWN_SHOWN = 20;

/** O que não pode falhar aqui (a pessoa está no banco, a origem veio dele): falhou = desfaz tudo. */
function must(r: LeadResult): boolean {
  if (!r.ok) throw new Error('leads: ' + r.code);
  return r.changed;
}

/**
 * leads_save: as pessoas da origem viram leads na lista, cada uma com o que a ligou ao post ou ao criador. Quem já é lead ganha só a origem e a
 * lista. Quem está na supressão entra do mesmo jeito, e a resposta conta. Tudo ou nada.
 */
const leadsSave: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsSaveParamsSchema, params);
  if (!p.ok) return p.error;
  const { store } = ctx;
  const src = resolvePeople(store, p.data.source, ctx.audienceWeights);
  if ('error' in src) return src.error;
  const people = src.people.slice(0, p.data.limit);
  const known: string[] = [];
  const unknown: PersonRef[] = [];
  for (const x of people) {
    if (x.id !== null && store.getUser(x.id) !== null) known.push(x.id);
    else unknown.push(x);
  }
  const counts: LeadsSaveResult['counts'] = {
    total: src.people.length, considered: people.length, created: 0, existing: 0, unknown: unknown.length, added: 0, suppressed: 0, returned: 0, originLost: 0,
  };
  const answer = (list: string | null): LeadsSaveResult => ({ list, origin: src.origin, counts, unknown: unknown.slice(0, UNKNOWN_SHOWN).flatMap((x) => (x.handle === null ? [] : [x.handle])) });
  if (known.length === 0) return rpcOk(answer(null));

  const origins = originsOf(store, p.data.source);
  const leads = new Leads(store);
  return store.transaction(() => {
    const listId = leads.list(p.data.list)!;
    for (const id of known) {
      const found = origins.kind === 'job' ? origins.of.get(id) : undefined;
      if (found === undefined && origins.kind !== 'manual') counts.originLost++;
      const sources: readonly LeadSource[] = found ?? [{ interaction: 'manual' }];
      const created = leads.status(id) === null;
      for (const s of sources) must(leads.save(id, s));
      counts[created ? 'created' : 'existing']++;
      if (created && leads.status(id) !== 'novo') counts.returned++;
      if (must(leads.addToList(id, listId))) counts.added++;
      if (suppressionOf(store, { userId: id }).length > 0) counts.suppressed++;
    }
    return rpcOk(answer(leads.findList(p.data.list)!.name));
  });
};

const leadsList: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsListParamsSchema, params);
  if (!p.ok) return p.error;
  const { offset = 0, limit = COMPACT.defaultLimit, ...filter } = p.data;
  const ids = searchLeads(ctx.store, filter);
  if (ids === null) return rpcErr(ErrorCode.NOT_FOUND, NO_LIST);
  const result: LeadsListResult = { total: ids.length, ...totalsOf(ctx.store, ids), leads: ids.slice(offset, offset + limit).map((id) => leadView(ctx.store, id)!) };
  return rpcOk(result);
};

/** As pessoas destes handles, como em enrich_users. */
function peopleOf(store: Store, handles: string[]): PersonRef[] {
  const r = resolvePeople(store, { handles });
  return 'error' in r ? [] : r.people;
}

const leadsGet: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsGetParamsSchema, params);
  if (!p.ok) return p.error;
  let id: string | null;
  if ('id' in p.data) id = p.data.id;
  else {
    const handle = profileHandle(p.data.handle);
    if (handle === null) return rpcErr(ErrorCode.BAD_REQUEST, 'handle inválido.');
    id = peopleOf(ctx.store, [handle])[0]?.id ?? null;
  }
  const lead = id === null ? null : leadView(ctx.store, id);
  return lead === null ? rpcErr(ErrorCode.NOT_FOUND, 'id' in p.data ? NO_LEAD : NO_LEAD_BY_HANDLE) : rpcOk({ lead });
};

/** Os leads do lote: id null = um handle que o banco não conhece, ou que mais de uma pessoa tem. null = a lista do filtro não existe. */
function targetsOf(store: Store, target: LeadTarget): PersonRef[] | null {
  if ('handles' in target) return peopleOf(store, target.handles);
  const ids = 'ids' in target ? target.ids : searchLeads(store, target.filter);
  return ids?.map((id) => ({ id, handle: null })) ?? null;
}

/** Uma correção que faria um contato de verdade deixar de contar, liberando outra primeira DM (sessão 6.2). */
const erasesDm = (store: Store, id: string, change: LeadChange): boolean =>
  'status' in change && change.correction === true && !(LEAD_CONTACT_STATUSES as readonly string[]).includes(change.status) && lastDmAt(store, id) !== null;
const ONE_BY_ONE = 'Este lead já recebeu uma DM, e esta correção o liberaria para outra primeira mensagem: só vale para um lead por vez, se o usuário pedir.';

function applyChange(leads: Leads, id: string, change: LeadChange): LeadResult {
  if ('note' in change) return leads.addNote(id, change.note);
  if ('status' in change) return leads.setStatus(id, change.status, change.reason, { correction: change.correction === true });
  let changed = false;
  for (const r of [...(change.addTags ?? []).map((t) => leads.addTag(id, t)), ...(change.removeTags ?? []).map((t) => leads.removeTag(id, t))]) {
    if (!r.ok) return r;
    changed ||= r.changed;
  }
  return { ok: true, changed };
}

/** leads_update: a mesma mudança em cada lead do lote. Quem não é lead, ou não pode ir para o status, conta em failed, e os outros mudam. */
const leadsUpdate: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsUpdateParamsSchema, params);
  if (!p.ok) return p.error;
  const { store } = ctx;
  const { target, change } = p.data;
  const leads = new Leads(store);
  return store.transaction(() => {
    const targets = targetsOf(store, target);
    if (targets === null) return rpcErr(ErrorCode.NOT_FOUND, NO_LIST);
    const result: LeadsUpdateResult = { matched: targets.length, changed: 0, unchanged: 0, failed: 0, failures: [] };
    for (const t of targets) {
      const r: LeadResult = t.id === null ? { ok: false, code: ErrorCode.NOT_FOUND, message: NO_LEAD_BY_HANDLE }
        : ('filter' in target || targets.length > 1) && erasesDm(store, t.id, change) ? { ok: false, code: ErrorCode.BAD_REQUEST, message: ONE_BY_ONE }
        : applyChange(leads, t.id, change);
      if (r.ok) {
        result[r.changed ? 'changed' : 'unchanged']++;
        continue;
      }
      result.failed++;
      if (result.failures.length < LEADS_MAX_FAILURES) {
        result.failures.push({ id: t.id, handle: t.handle ?? (t.id === null ? null : (store.getUser(t.id)?.username ?? null)), code: r.code, message: r.message });
      }
    }
    return rpcOk(result);
  });
};

const leadsExport: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsExportParamsSchema, params);
  if (!p.ok) return p.error;
  const { path, overwrite = false, ...filter } = p.data;
  try {
    const target = exportTarget(path, overwrite);
    const ids = searchLeads(ctx.store, filter);
    if (ids === null) return rpcErr(ErrorCode.NOT_FOUND, NO_LIST);
    const leads = ids.map((id) => leadView(ctx.store, id)!);
    if (leads.length > 0) writeExport(target, leadsCsv(leads), overwrite);
    const result: LeadsExportResult = { path: leads.length > 0 ? target : null, leads: leads.length, suppressed: leads.filter((l) => l.suppressed.length > 0).length };
    return rpcOk(result);
  } catch (err) {
    if (err instanceof ExportPathError) return rpcErr(ErrorCode.BAD_REQUEST, err.message);
    throw err;
  }
};

export function registerLeadMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.leads_retention, leadsRetention)
    .register(Method.leads_save, leadsSave)
    .register(Method.leads_list, leadsList)
    .register(Method.leads_get, leadsGet)
    .register(Method.leads_update, leadsUpdate)
    .register(Method.leads_export, leadsExport);
}

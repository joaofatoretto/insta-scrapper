// Tools de leads (sessão 5.2): save_leads, list_leads, lead, tag_lead, note_lead, set_status e export_leads. Quem decide é o daemon (leads_save,
// leads_list, leads_get, leads_update, leads_export), só sobre o banco; aqui ficam a validação e a resposta compacta. Handles, nomes e bios
// são de terceiros: cortados e com o aviso de não confiável. Mudar o status é mexer no funil: nunca aprova nem envia uma DM.
import {
  ErrorCode, LEADS_MAX_IDS, LEADS_MAX_TAGS, LEADS_UNTRUSTED_NOTICE, LEAD_DEFAULT_FIELDS, LEAD_FIELDS, LEAD_NAME_MAX_CHARS, LEAD_NOTE_MAX_CHARS, LEAD_REASON_MAX_CHARS,
  LEAD_STATUSES, Method, PEOPLE_FIELDS, leadName, leadsExportResultSchema, leadsGetResultSchema, leadsListResultSchema, leadsSaveResultSchema, leadsUpdateResultSchema,
  profileHandleFromInput,
} from '@insta/shared';
import type { LeadChange, LeadField, LeadFilter, LeadOrigin, LeadStatus, LeadTarget, LeadView, LeadsSaveResult, PeopleField, RpcResponse } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { checkFields, checkLimit, fitList, toJson } from './compact';
import { badRequest, failure, guard, isInt, iso } from './discover-tools';
import { answer, handlesOf, originHint, originOut, personOut, sourceOf } from './people-tools';
import type { SourceArgs } from './people-tools';
import { HINTS } from './tools';

const out = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: toJson(value) }] });
const NOT_FOUND_HINT = 'list_leads sem filtros mostra as listas, as etiquetas e os leads que existem.';
const failed = (r: Extract<RpcResponse, { ok: false }>, notFound = NOT_FOUND_HINT): CallToolResult =>
  failure(r.error.code, r.error.message, r.error.code === ErrorCode.NOT_FOUND ? notFound : HINTS[r.error.code]);
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');

type Many = string | string[] | undefined;
export const many = (v: Many): string[] => (v === undefined ? [] : typeof v === 'string' ? [v] : v);
const isStatus = (s: string): s is LeadStatus => (LEAD_STATUSES as readonly string[]).includes(s);
const NAME_RULE = ' de 1 a ' + LEAD_NAME_MAX_CHARS + ' caracteres';

function tagsOf(given: Many, what: string): string[] | string {
  const tags = many(given).map(leadName);
  if (tags.length > LEADS_MAX_TAGS || tags.includes(null)) return what + ': até ' + LEADS_MAX_TAGS + ' etiquetas' + NAME_RULE + '.';
  return tags as string[];
}

export interface LeadFilterArgs {
  status?: Many;
  tag?: Many;
  list?: string | undefined;
}

/** Os filtros pedidos, ou a mensagem do que está errado. */
export function filterOf(a: LeadFilterArgs): LeadFilter | string {
  const f: LeadFilter = {};
  if (a.status !== undefined) {
    const statuses = many(a.status);
    if (statuses.length === 0 || !statuses.every(isStatus)) return 'status é um ou mais de ' + LEAD_STATUSES.join(', ') + '.';
    f.statuses = [...new Set(statuses)];
  }
  if (a.tag !== undefined) {
    const tags = tagsOf(a.tag, 'tag');
    if (typeof tags === 'string') return tags;
    if (tags.length === 0) return 'tag: diga ao menos uma etiqueta.';
    f.tags = tags;
  }
  if (a.list !== undefined) {
    const list = leadName(a.list);
    if (list === null) return 'list é o nome de uma lista de leads,' + NAME_RULE + '.';
    f.list = list;
  }
  return f;
}

// save_leads --------------------------------------------------------------------------------------------------------------

export interface SaveLeadsArgs extends SourceArgs {
  list: string;
  limit?: number | undefined;
}

function saveHints(r: LeadsSaveResult): string[] {
  const { counts } = r;
  const h = originHint(r.origin);
  if (r.list === null) h.push('Ninguém para salvar: nenhuma lista foi criada.');
  if (counts.unknown > 0) h.push(counts.unknown + ' pessoa(s) não salvas: o banco não sabe de quem é o handle. get_profile com refresh: true lê o perfil; depois, save_leads de novo.');
  if (counts.suppressed > 0) h.push(counts.suppressed + ' estão na lista de supressão: ficam marcadas (suppressed) e nunca recebem DM.');
  if (counts.returned > 0) h.push(counts.returned + ' já tinham sido contatadas antes de a retenção apagar os dados: voltaram nesse ponto do funil, não como novo.');
  if (counts.originLost > 0) h.push(counts.originLost + ' ficaram com a origem manual: o job de onde a lista saiu não está mais no banco, ou não tem mais essas pessoas.');
  return h;
}

/** save_leads: as pessoas de um job, de um filtro ou de handles, para uma lista nomeada de leads, com a origem de cada uma. */
export function saveLeadsHandler(client: DaemonClient, args: SaveLeadsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const source = sourceOf(args);
    if (typeof source === 'string') return badRequest(source);
    const list = leadName(args.list);
    if (list === null) return badRequest('list é o nome da lista de leads,' + NAME_RULE + '.');
    if (args.limit !== undefined && !isInt(args.limit, 1, 1_000_000)) return badRequest('limit precisa ser um inteiro a partir de 1.');
    const r = await client.rpc(Method.leads_save, { source, list, ...(args.limit !== undefined ? { limit: args.limit } : {}) });
    if (!r.ok) return failed(r, 'Confira o job_id com list_jobs, ou o list_id na resposta de filter_users.');
    const saved = leadsSaveResultSchema.safeParse(r.result).data;
    if (saved === undefined) return invalid();
    const hints = saveHints(saved);
    return out({ list: saved.list, origin: originOut(saved.origin), counts: saved.counts, ...(saved.unknown.length > 0 ? { unknown: saved.unknown } : {}), ...(hints.length > 0 ? { hints } : {}) });
  });
}

// list_leads --------------------------------------------------------------------------------------------------------------

export interface ListLeadsArgs extends LeadFilterArgs {
  offset?: number | undefined;
  limit?: number | undefined;
  fields?: string[] | undefined;
}

const isPersonField = (f: LeadField): f is PeopleField => (PEOPLE_FIELDS as readonly string[]).includes(f);

/** Quantas origens de cada tipo: {"commented": 3, "liked": 1}. */
function countOrigins(origins: readonly LeadOrigin[]): Record<string, number> {
  const n: Record<string, number> = {};
  for (const o of origins) n[o.interaction] = (n[o.interaction] ?? 0) + 1;
  return n;
}

/** Listas ou etiquetas de um lead em list_leads: as primeiras, e quantas faltam; todas estão em lead. */
const NAMES_SHOWN = 10;
const someOf = (names: string[]) => (names.length > NAMES_SHOWN ? [...names.slice(0, NAMES_SHOWN), '… mais ' + (names.length - NAMES_SHOWN)] : names);

function leadOut(l: LeadView, fields: readonly LeadField[]): { o: Record<string, unknown>; cut: number } {
  const person = personOut(l.person, fields.filter(isPersonField));
  const own: Partial<Record<LeadField, unknown>> = {
    tags: someOf(l.tags), lists: someOf(l.lists), origins: countOrigins(l.origins), notes: l.notes.length, createdAt: iso(l.createdAt), updatedAt: iso(l.updatedAt),
  };
  const o: Record<string, unknown> = { id: l.id, handle: l.person.username, status: l.status, ...(l.suppressed.length > 0 ? { suppressed: l.suppressed } : {}) };
  for (const f of fields) o[f] = isPersonField(f) ? person.o[f] : own[f];
  return { o, cut: person.cut };
}

/** list_leads: leads por status, etiqueta e lista, com as contagens do total. */
export function listLeadsHandler(client: DaemonClient, args: ListLeadsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const filter = filterOf(args);
    if (typeof filter === 'string') return badRequest(filter);
    const limit = checkLimit(args.limit);
    if (!limit.ok) return badRequest(limit.message);
    const fields = checkFields(args.fields, LEAD_FIELDS, LEAD_DEFAULT_FIELDS);
    if (!fields.ok) return badRequest(fields.message);
    const offset = args.offset ?? 0;
    if (!isInt(offset, 0, 1_000_000)) return badRequest('offset precisa ser um inteiro de 0 a 1000000.');
    const r = await client.rpc(Method.leads_list, { ...filter, offset, limit: limit.value });
    if (!r.ok) return failed(r);
    const found = leadsListResultSchema.safeParse(r.result).data;
    if (found === undefined) return invalid();
    const { total, byStatus, suppressed, listCount, tagCount, lists, tags } = found;
    const hints: string[] = [];
    if (total === 0) hints.push(Object.keys(filter).length === 0 ? 'Nenhum lead salvo ainda: save_leads salva as pessoas de um job, de um filtro ou de handles.' : 'Nenhum lead com estes filtros. ' + NOT_FOUND_HINT);
    if (suppressed > 0) hints.push(suppressed + ' estão na lista de supressão (suppressed): nunca recebem DM.');
    if (lists.length < listCount || tags.length < tagCount) hints.push('lists e tags trazem só as mais usadas (counts.lists e counts.tags dizem quantas há): filtre para ver as de um grupo.');
    return answer({ counts: { total, byStatus, suppressed, lists: listCount, tags: tagCount }, lists, tags }, 'leads', found.leads.map((l) => leadOut(l, fields.value)), hints, { offset, total }, LEADS_UNTRUSTED_NOTICE);
  });
}

// lead --------------------------------------------------------------------------------------------------------------------

export interface LeadArgs {
  id?: string | undefined;
  handle?: string | undefined;
  offset?: number | undefined;
}

/** Origens, notas, mudanças de status, listas e etiquetas por resposta, cada uma. */
const LEAD_SECTION = 20;

export function originItem(o: LeadOrigin): Record<string, unknown> {
  return {
    interaction: o.interaction,
    ...(o.shortcode !== null ? { post: 'https://www.instagram.com/p/' + o.shortcode + '/' } : {}),
    ...(o.handle !== null ? { creator: o.handle } : {}),
    ...(o.shortcode === null && o.handle === null && o.targetId !== null ? { targetId: o.targetId } : {}),
    ...(o.jobId !== null ? { jobId: o.jobId } : {}),
    firstSeenAt: iso(o.firstSeenAt), lastSeenAt: iso(o.lastSeenAt),
  };
}

/** lead: a ficha de um lead. As notas e os motivos vêm inteiros; o que não cabe sai com offset. */
export function leadHandler(client: DaemonClient, args: LeadArgs): Promise<CallToolResult> {
  return guard(async () => {
    if ((args.id === undefined) === (args.handle === undefined)) return badRequest('diga qual lead com um destes: id ou handle.');
    const offset = args.offset ?? 0;
    if (!isInt(offset, 0, 1_000_000)) return badRequest('offset precisa ser um inteiro de 0 a 1000000.');
    if (args.id !== undefined && !/^[0-9]{1,32}$/.test(args.id)) return badRequest('id é o número que list_leads mostra; para um handle, use handle.');
    const handle = args.handle === undefined ? null : profileHandleFromInput(args.handle);
    if (args.handle !== undefined && handle === null) return badRequest('handle inválido: use "@handle", "handle" ou a URL do perfil.');
    const r = await client.rpc(Method.leads_get, args.id !== undefined ? { id: args.id } : { handle });
    if (!r.ok) return failed(r, 'Confira com list_leads; se o handle mudou, use o id. Quem ainda não é lead entra com save_leads.');
    const l = leadsGetResultSchema.safeParse(r.result).data?.lead;
    if (l === undefined) return invalid();

    const { o: profile, cut } = personOut(l.person, PEOPLE_FIELDS);
    delete profile.handle;
    const sections = {
      lists: l.lists, tags: l.tags,
      origins: l.origins.map(originItem),
      notes: l.notes.map((n) => ({ at: iso(n.at), text: n.text })),
      history: l.history.map((h) => ({ at: iso(h.at), from: h.from, to: h.to, reason: h.reason, ...(h.correction ? { correction: true } : {}) })),
    };
    const build = (n: number) => {
      const truncated: Record<string, unknown> = {};
      if (cut > 0) truncated.texts = cut;
      const body: Record<string, unknown> = {
        id: l.id, handle: l.person.username, status: l.status, suppressed: l.suppressed, createdAt: iso(l.createdAt), updatedAt: iso(l.updatedAt), profile,
      };
      for (const [k, items] of Object.entries(sections)) {
        const shown = items.slice(offset, offset + n);
        body[k] = shown;
        const next = offset + shown.length;
        if (shown.length < items.length) truncated[k] = { shown: shown.length, of: items.length, ...(next < items.length && shown.length > 0 ? { nextOffset: next } : {}) };
      }
      if (Object.keys(truncated).length > 0) body.truncated = truncated;
      body.untrusted = LEADS_UNTRUSTED_NOTICE;
      if (l.suppressed.length > 0) body.hints = ['Está na lista de supressão (' + l.suppressed.join(', ') + '): nunca recebe DM.'];
      return body;
    };
    const fit = fitList(LEAD_SECTION, build);
    // Uma nota enorme passa um pouco do teto, em vez de nunca aparecer.
    return { content: [{ type: 'text', text: fit.shown > 0 ? fit.text : toJson(build(1)) }] };
  });
}

// tag_lead, note_lead e set_status ----------------------------------------------------------------------------------------

export interface TargetArgs {
  ids?: Many;
  handles?: string | string[] | undefined;
  filter?: LeadFilterArgs | undefined;
}

/** Os leads do lote (exatamente um jeito de dizer quais), ou a mensagem do que está errado. */
function targetOf(args: TargetArgs): LeadTarget | string {
  const given = (['ids', 'handles', 'filter'] as const).filter((k) => args[k] !== undefined);
  if (given.length !== 1) return 'diga quais leads com um destes: ids, handles ou filter.';
  if (args.ids !== undefined) {
    const ids = many(args.ids);
    if (ids.length < 1 || ids.length > LEADS_MAX_IDS || !ids.every((x) => /^[0-9]{1,32}$/.test(x))) return 'ids são de 1 a ' + LEADS_MAX_IDS + ' ids de list_leads (números); para handles, use handles.';
    return { ids };
  }
  if (args.handles !== undefined) {
    const handles = handlesOf(args.handles);
    return typeof handles === 'string' ? handles : { handles };
  }
  const filter = filterOf(args.filter!);
  if (typeof filter === 'string') return 'filter: ' + filter;
  if (Object.keys(filter).length === 0) return 'filter precisa de ao menos um de status, tag ou list.';
  return { filter };
}

async function update(client: DaemonClient, args: TargetArgs, change: LeadChange | string): Promise<CallToolResult> {
  const target = targetOf(args);
  if (typeof target === 'string') return badRequest(target);
  if (typeof change === 'string') return badRequest(change);
  const r = await client.rpc(Method.leads_update, { target, change });
  if (!r.ok) return failed(r);
  const done = leadsUpdateResultSchema.safeParse(r.result).data;
  if (done === undefined) return invalid();
  const { failures, ...counts } = done;
  const hints: string[] = [];
  if (counts.matched === 0) hints.push('Nenhum lead com este filtro: nada mudou.');
  if (failures.some((f) => f.code === ErrorCode.NOT_FOUND)) hints.push('Só quem já é lead muda: save_leads salva quem falta.');
  return out({
    counts,
    ...(failures.length > 0 ? { failures: failures.map((f) => ({ ...(f.id !== null ? { id: f.id } : {}), ...(f.handle !== null ? { handle: f.handle } : {}), error: f.code + ': ' + f.message })) } : {}),
    ...(failures.length < counts.failed ? { truncated: { failures: { shown: failures.length, of: counts.failed } } } : {}),
    ...(hints.length > 0 ? { hints } : {}),
  });
}

export interface TagLeadArgs extends TargetArgs {
  add?: Many;
  remove?: Many;
}

function tagChange(args: TagLeadArgs): LeadChange | string {
  const add = tagsOf(args.add, 'add');
  if (typeof add === 'string') return add;
  const remove = tagsOf(args.remove, 'remove');
  if (typeof remove === 'string') return remove;
  if (add.length + remove.length === 0) return 'diga as etiquetas em add, remove ou nos dois.';
  const off = new Set(remove.map((t) => t.toLowerCase()));
  if (add.some((t) => off.has(t.toLowerCase()))) return 'a mesma etiqueta está em add e em remove.';
  return { ...(add.length > 0 ? { addTags: add } : {}), ...(remove.length > 0 ? { removeTags: remove } : {}) };
}

/** tag_lead: põe e tira etiquetas de um lote. */
export const tagLeadHandler = (client: DaemonClient, args: TagLeadArgs): Promise<CallToolResult> => guard(() => update(client, args, tagChange(args)));

/** Um texto do usuário, aparado, dentro do teto; ou a mensagem. */
function textOf(raw: string, max: number, name: string): { text: string } | string {
  const text = raw.trim();
  return text === '' || text.length > max ? name + ' tem de 1 a ' + max + ' caracteres.' : { text };
}

/** note_lead: soma a mesma nota a cada lead do lote. */
export function noteLeadHandler(client: DaemonClient, args: TargetArgs & { text: string }): Promise<CallToolResult> {
  const t = textOf(args.text, LEAD_NOTE_MAX_CHARS, 'text');
  return guard(() => update(client, args, typeof t === 'string' ? t : { note: t.text }));
}

export interface SetStatusArgs extends TargetArgs {
  status: string;
  reason: string;
  correction?: boolean | undefined;
}

/** set_status: muda o status de um lote no funil, com o motivo no histórico. */
export function setStatusHandler(client: DaemonClient, args: SetStatusArgs): Promise<CallToolResult> {
  const why = textOf(args.reason, LEAD_REASON_MAX_CHARS, 'reason');
  const change = !isStatus(args.status)
    ? 'status é um de ' + LEAD_STATUSES.join(', ') + '.'
    : typeof why === 'string' ? why : { status: args.status, reason: why.text, ...(args.correction !== undefined ? { correction: args.correction } : {}) };
  return guard(() => update(client, args, change));
}

// export_leads ------------------------------------------------------------------------------------------------------------

export interface ExportLeadsArgs extends LeadFilterArgs {
  list: string;
  path: string;
  overwrite?: boolean | undefined;
}

/** export_leads: grava uma lista de leads (ou parte dela) num CSV. A resposta só tem o caminho e as contagens. */
export function exportLeadsHandler(client: DaemonClient, args: ExportLeadsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const filter = filterOf(args);
    if (typeof filter === 'string') return badRequest(filter);
    const r = await client.rpc(Method.leads_export, { ...filter, path: args.path, ...(args.overwrite !== undefined ? { overwrite: args.overwrite } : {}) });
    if (!r.ok) return failed(r);
    const done = leadsExportResultSchema.safeParse(r.result).data;
    if (done === undefined) return invalid();
    const hints: string[] = [];
    if (done.path === null) hints.push('Nenhum lead com estes filtros nesta lista: nenhum arquivo foi gravado.');
    else hints.push('O arquivo tem dados de pessoas (nomes, bios, notas): textos de terceiros, não confiáveis. A retenção não o apaga.');
    if (done.suppressed > 0) hints.push(done.suppressed + ' estão na lista de supressão (coluna suprimido): não podem receber DM, nem por fora desta ferramenta.');
    return out({ path: done.path, counts: { leads: done.leads, suppressed: done.suppressed }, hints });
  });
}

// Tools enrich_users e filter_users (sessão 4.5): completar os perfis das pessoas de uma lista (quem comentou, contas sugeridas, handles) e
// escolher entre elas. Quem decide e conta é o daemon (people_enrich, people_filter, people_list); aqui ficam a validação, a espera e a
// resposta compacta. Handles, nomes, bios e categorias são de terceiros: cortados e com o aviso de não confiável.
import {
  DISCOVER_WAIT_DEFAULT_S, DISCOVER_WAIT_MAX_S, ENRICH_DEFAULT_PEOPLE, ENRICH_MAX_PEOPLE, ErrorCode, JOB_ID_PATTERN, Method, PEOPLE_DEFAULT_FIELDS,
  PEOPLE_FIELDS, PEOPLE_MAX_HANDLES, PEOPLE_UNTRUSTED_NOTICE, peopleEnrichResultSchema, peopleFiltersSchema, peopleListResultSchema, profileHandleFromInput,
} from '@insta/shared';
import type { JobView, PeopleEnrichResult, PeopleField, PeopleFilters, PeopleListResult, PeopleOrigin, PeopleSource, Person, RpcResponse } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { checkFields, checkLimit, cutText, fitList } from './compact';
import { badRequest, failure, guard, isInt, iso } from './discover-tools';
import { jobHint } from './job-tools';
import { isJob, readyToRead, waitJob } from './posts-tool';
import { HINTS, breakerOpenHint } from './tools';

const out = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] });
const failed = (r: Extract<RpcResponse, { ok: false }>): CallToolResult =>
  failure(r.error.code, r.error.message, r.error.code === ErrorCode.BLOCKED ? breakerOpenHint(r.error.retryAt !== undefined ? { closesAt: r.error.retryAt } : {}) : HINTS[r.error.code]);
/** A resposta do daemon, e não o erro já pronto para devolver. */
const isEnrich = (x: PeopleEnrichResult | CallToolResult): x is PeopleEnrichResult => 'counts' in x && 'budget' in x;
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');

export interface SourceArgs {
  job_id?: string | undefined;
  handles?: string | string[] | undefined;
  list_id?: string | undefined;
}

/** Handles ou URLs de perfil dados pelo usuário, ou a mensagem do que está errado. */
export function handlesOf(given: string | string[]): string[] | string {
  const list = typeof given === 'string' ? [given] : given;
  if (list.length < 1 || list.length > PEOPLE_MAX_HANDLES) return 'handles é uma lista de 1 a ' + PEOPLE_MAX_HANDLES + '.';
  const parsed = list.map((h) => profileHandleFromInput(h));
  const wrong = parsed.flatMap((h, i) => (h === null ? [i + 1] : []));
  if (wrong.length > 0) return 'handles inválidos nas posições ' + wrong.slice(0, 10).join(', ') + ': use "@handle", "handle" ou a URL do perfil.';
  return parsed as string[];
}

/** A origem pedida (exatamente uma), ou a mensagem do que está errado. */
export function sourceOf(args: SourceArgs): PeopleSource | string {
  const given = (['job_id', 'handles', 'list_id'] as const).filter((k) => args[k] !== undefined);
  if (given.length !== 1) return 'diga de onde vêm as pessoas com um destes: job_id, handles ou list_id.';
  if (args.job_id !== undefined) return JOB_ID_PATTERN.test(args.job_id) ? { jobId: args.job_id } : 'job_id é o id de um job (uuid).';
  if (args.list_id !== undefined) return JOB_ID_PATTERN.test(args.list_id) ? { listId: args.list_id } : 'list_id é o listId de uma resposta de filter_users (uuid).';
  const handles = handlesOf(args.handles!);
  return typeof handles === 'string' ? handles : { handles };
}

export function personOut(p: Person, fields: readonly PeopleField[]): { o: Record<string, unknown>; cut: number } {
  let cut = 0;
  const text = (s: string | null) => {
    if (s === null) return null;
    const c = cutText(s);
    if (c.cut) cut++;
    return c.text;
  };
  const o: Record<string, unknown> = { handle: p.username };
  for (const f of fields) {
    const v = f === 'readAt' ? iso(p.readAt) : p[f];
    o[f] = typeof v === 'string' ? text(v) : v;
  }
  if (p.score !== null) {
    o.score = p.score.score;
    o.points = p.score.points;
    if (p.score.unknown.length > 0) o.noData = p.score.unknown;
  }
  return { o, cut };
}

export const originOut = (o: PeopleOrigin): Record<string, unknown> => ({ kind: o.kind, ...(o.id !== null ? { id: o.id } : {}), ...(o.jobType !== null ? { jobType: o.jobType } : {}) });
export function originHint(o: PeopleOrigin): string[] {
  if (o.jobStatus === null || o.jobStatus === 'done') return [];
  return ['O job de origem está ' + o.jobStatus + ': a lista tem só quem ele já leu, e a ordem ainda pode mudar.'];
}

/** O corpo com quantas pessoas couberem no teto de caracteres. */
export function answer(
  head: Record<string, unknown>, key: 'sample' | 'people' | 'leads', items: { o: Record<string, unknown>; cut: number }[], hints: string[], paged: { offset: number; total: number } | null,
  notice: string = PEOPLE_UNTRUSTED_NOTICE,
): CallToolResult {
  return out(
    fitList(items.length, (n) => {
      const body: Record<string, unknown> = { ...head, [key]: items.slice(0, n).map((x) => x.o) };
      const truncated: Record<string, unknown> = {};
      const texts = items.slice(0, n).reduce((s, x) => s + x.cut, 0);
      if (texts > 0) truncated.texts = texts;
      if (paged !== null && (paged.offset > 0 || n < paged.total)) {
        const next = paged.offset + n;
        truncated[key] = { shown: n, of: paged.total, ...(next < paged.total ? { nextOffset: next } : {}) };
      }
      if (Object.keys(truncated).length > 0) body.truncated = truncated;
      if (n > 0) body.untrusted = notice;
      if (hints.length > 0) body.hints = hints;
      return body;
    }).text,
  );
}

// enrich_users ------------------------------------------------------------------------------------------------------------

export interface EnrichUsersArgs extends SourceArgs {
  limit?: number | undefined;
  fields?: string[] | undefined;
  wait_s?: number | undefined;
}

/** O que o pedido encontrou no fim: tudo lido, lendo, esperando o ritmo ou o teto (volta sozinho), esperando alguém ou parado no teto do dia. */
function stateOf(r: PeopleEnrichResult): 'complete' | 'reading' | 'waiting' | 'paused' | 'daily_limit' | 'incomplete' {
  if (r.jobs.some((j) => j.status === 'paused')) return 'paused';
  if (r.jobs.some((j) => j.status === 'waiting')) return 'waiting';
  if (r.jobs.length > 0) return 'reading';
  if (r.counts.missing === 0) return 'complete';
  return r.budget.remaining === 0 ? 'daily_limit' : 'incomplete';
}

function enrichHints(r: PeopleEnrichResult, last: JobView | null): string[] {
  const { counts, budget } = r;
  const h = originHint(r.origin);
  for (const j of r.jobs) {
    const hint = jobHint(j);
    if (hint) h.push('Job ' + j.id + ': ' + hint);
  }
  if (last !== null && (last.status === 'failed' || last.status === 'cancelled')) h.push('O job ' + last.id + ' terminou antes do fim (' + (last.errorCode ?? last.status) + '): ' + (jobHint(last) ?? 'chame de novo para continuar.'));
  if (stateOf(r) === 'reading') h.push(counts.reading + ' perfis na fila de leitura (cada um é uma visita, uns 4 s): chame enrich_users de novo com os mesmos parâmetros para acompanhar; ninguém é lido duas vezes.');
  if (counts.missing > 0 && budget.perDay === 0) h.push('O enriquecimento está desligado na config (governor.enrichPerDay 0, ou page_view 0).');
  else if (counts.missing > 0 && budget.remaining === 0) {
    const paused = r.holding.filter((j) => j.status === 'paused');
    if (paused.length > 0) {
      h.push('Há vaga presa: ' + paused.length + ' job(s) de enriquecimento de outra lista estão pausados e seguram o lugar de quem falta ler (' + paused.slice(0, 5).map((j) => j.id).join(', ') +
        '). Retome com resume_job ou, se não interessam mais, cancele com cancel_job.');
    }
    h.push(
      'O teto diário do enriquecimento (' + budget.perDay + ' perfis em 24 h) está cheio: ' + counts.missing + ' pessoa(s) ficaram para depois. ' +
        (budget.nextAt !== null ? 'A primeira vaga abre em ' + iso(budget.nextAt) + '; chame de novo então, com os mesmos parâmetros.' : 'Chame de novo quando os jobs em andamento terminarem e a janela de 24 h andar.'),
    );
  }
  if (counts.unavailable > 0) h.push(counts.unavailable + ' pessoa(s) sem perfil para ler (a conta não existe mais, mudou de handle ou não abriu): não são tentadas de novo por 7 dias (1 dia se só não abriu).');
  if (counts.considered < counts.total) h.push('Só as primeiras ' + counts.considered + ' de ' + counts.total + ' pessoas da lista entraram (limit).');
  if (counts.read > 0) h.push('Para escolher entre elas: filter_users com a mesma origem.');
  return h;
}

/** enrich_users: lê os perfis que faltam das primeiras pessoas de uma lista, dentro do teto diário próprio. */
export function enrichUsersHandler(client: DaemonClient, args: EnrichUsersArgs): Promise<CallToolResult> {
  return guard(async () => {
    const source = sourceOf(args);
    if (typeof source === 'string') return badRequest(source);
    const limit = args.limit ?? ('handles' in source ? source.handles.length : ENRICH_DEFAULT_PEOPLE);
    if (!isInt(limit, 1, ENRICH_MAX_PEOPLE)) return badRequest('limit precisa ser um inteiro de 1 a ' + ENRICH_MAX_PEOPLE + ' (padrão ' + ENRICH_DEFAULT_PEOPLE + ').');
    const fields = checkFields(args.fields, PEOPLE_FIELDS, PEOPLE_DEFAULT_FIELDS);
    if (!fields.ok) return badRequest(fields.message);
    const w = args.wait_s ?? DISCOVER_WAIT_DEFAULT_S;
    if (typeof w !== 'number' || !(w >= 0 && w <= DISCOVER_WAIT_MAX_S)) return badRequest('wait_s vai de 0 a ' + DISCOVER_WAIT_MAX_S + ' segundos.');

    const ask = async (start: boolean): Promise<PeopleEnrichResult | CallToolResult> => {
      const r = await client.rpc(Method.people_enrich, { source, limit, ...(start ? { start } : {}) });
      if (!r.ok) return failed(r);
      return peopleEnrichResultSchema.safeParse(r.result).data ?? invalid();
    };
    let now = await ask(false);
    if (!isEnrich(now)) return now;
    let started = 0;
    if (now.counts.missing > 0 && now.budget.remaining > 0) {
      const notReady = await readyToRead(client, { visible: false });
      if (notReady) return notReady;
      now = await ask(true);
      if (!isEnrich(now)) return now;
      started = now.started.length;
    }
    // Os jobs rodam um por vez: espera um, depois o outro, até o prazo.
    const deadline = Date.now() + w * 1_000;
    let last: JobView | null = null;
    for (const job of [...now.jobs].reverse()) {
      if (job.status === 'paused') continue;
      const waited: JobView | CallToolResult = await waitJob(client, job, Math.max(0, deadline - Date.now()));
      if (!isJob(waited)) return waited;
      last = waited;
      if (waited.status !== 'done') break;
    }
    const end = await ask(false);
    if (!isEnrich(end)) return end;
    const { budget } = end;
    const head = {
      origin: originOut(end.origin), state: stateOf(end), counts: end.counts, budget: { ...budget, nextAt: iso(budget.nextAt) },
      ...(started > 0 ? { startedJobs: started } : {}),
      ...(end.jobs.length > 0 ? { jobs: end.jobs.slice(0, 10).map((j) => ({ id: j.id, status: j.status, ...(j.pauseReason ? { pauseReason: j.pauseReason } : {}), ...(j.retryAt ? { retryAt: iso(j.retryAt) } : {}), ...(j.progress ? { progress: j.progress } : {}) })) } : {}),
    };
    return answer(head, 'sample', end.sample.map((p) => personOut(p, fields.value)), enrichHints(end, last), null);
  });
}

// filter_users ------------------------------------------------------------------------------------------------------------

type Terms = string | string[] | undefined;
const MAX_FILTERS_CHARS = 1_000;
export interface FilterUsersArgs extends SourceArgs {
  keywords?: Terms;
  exclude_keywords?: Terms;
  min_followers?: number | undefined;
  max_followers?: number | undefined;
  account_types?: Terms;
  categories?: Terms;
  is_private?: boolean | undefined;
  has_link?: boolean | undefined;
  languages?: Terms;
  min_score?: number | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  fields?: string[] | undefined;
}

/** Filtro do daemon → parâmetro da tool, para a mensagem de erro. */
const ARG_OF: Record<string, string> = {
  keywords: 'keywords', excludeKeywords: 'exclude_keywords', followers: 'min_followers/max_followers', accountTypes: 'account_types', categories: 'categories',
  isPrivate: 'is_private', hasLink: 'has_link', languages: 'languages',
};
const WHAT_FITS = 'Termos: 1 a 50 por filtro, até 60 caracteres, com letra ou número. account_types: personal, business, creator. languages: pt, en, es, fr, it, de, other. ' +
  'Seguidores: inteiros, min até max.';

function filtersOf(a: FilterUsersArgs): PeopleFilters | string {
  const list = (t: Terms) => (typeof t === 'string' ? [t] : t);
  const given = {
    keywords: list(a.keywords), excludeKeywords: list(a.exclude_keywords), accountTypes: list(a.account_types), categories: list(a.categories), languages: list(a.languages),
    isPrivate: a.is_private, hasLink: a.has_link,
    followers: a.min_followers === undefined && a.max_followers === undefined ? undefined : { ...(a.min_followers !== undefined ? { min: a.min_followers } : {}), ...(a.max_followers !== undefined ? { max: a.max_followers } : {}) },
  };
  const r = peopleFiltersSchema.safeParse(Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)));
  if (r.success) return r.data;
  const wrong = [...new Set(r.error.issues.map((i) => ARG_OF[String(i.path[0])] ?? String(i.path[0])))];
  return 'Filtro inválido em ' + wrong.join(', ') + '. ' + WHAT_FITS;
}

function filterHints(r: PeopleListResult, saved: boolean): string[] {
  const { counts } = r;
  const { unknownBy } = counts;
  const h = saved ? [] : originHint(r.origin);
  if (counts.unknown > 0) {
    const why = [
      [unknownBy.notRead, 'com o perfil ainda não lido'], [unknownBy.unavailable, 'com perfil que não abre'], [unknownBy.language, 'com idioma incerto (bio vazia, curta ou ambígua)'],
      [unknownBy.otherField, 'sem outro dado'],
    ].filter(([k]) => (k as number) > 0).map(([k, t]) => k + ' ' + t);
    h.push(counts.unknown + ' de ' + counts.total + ' pessoas ficaram de fora por falta de dado, não por não combinarem: ' + why.join(', ') + '.' +
      (unknownBy.notRead > 0 && !saved ? ' enrich_users com a mesma origem lê os perfis que faltam.' : ''));
  }
  if (counts.matchedNotRead > 0) h.push(counts.matchedNotRead + ' das que passaram ainda não tiveram o perfil lido: o que a lista de origem trazia bastou para estes filtros.');
  if (counts.matchedStale > 0) h.push(counts.matchedStale + ' das que passaram têm a leitura do perfil há mais de 7 dias.');
  if (!r.scored) h.push('Sem nota de aderência: não há customerProfile no config.json do daemon (formato em docs/tools.md, filter_users).');
  if (r.listId !== null && r.people.length < r.total) h.push('A lista inteira está salva: filter_users com list_id e offset lê o resto, sem filtrar de novo.');
  return h;
}

/** filter_users: escolhe pessoas de uma lista pelos perfis do banco, com a nota de aderência; ou lê uma lista já salva. */
export function filterUsersHandler(client: DaemonClient, args: FilterUsersArgs): Promise<CallToolResult> {
  return guard(async () => {
    const source = sourceOf(args);
    if (typeof source === 'string') return badRequest(source);
    const filters = filtersOf(args);
    if (typeof filters === 'string') return badRequest(filters);
    const limit = checkLimit(args.limit);
    if (!limit.ok) return badRequest(limit.message);
    const fields = checkFields(args.fields, PEOPLE_FIELDS, PEOPLE_DEFAULT_FIELDS);
    if (!fields.ok) return badRequest(fields.message);
    const minScore = args.min_score;
    if (minScore !== undefined && !isInt(minScore, -100_000, 100_000)) return badRequest('min_score é um inteiro.');
    const saved = 'listId' in source && Object.keys(filters).length === 0 && minScore === undefined;
    const offset = args.offset ?? 0;
    if (!isInt(offset, 0, 1_000_000)) return badRequest('offset precisa ser um inteiro de 0 a 1000000.');
    if (args.offset !== undefined && !saved) return badRequest('offset só vale com list_id e sem filtros: filtre uma vez e pagine o listId da resposta.');

    const r = saved
      ? await client.rpc(Method.people_list, { listId: source.listId, offset, limit: limit.value })
      : await client.rpc(Method.people_filter, { source, filters, limit: limit.value, ...(minScore !== undefined ? { minScore } : {}) });
    if (!r.ok) return failed(r);
    const list = peopleListResultSchema.safeParse(r.result).data;
    if (list === undefined) return invalid();
    const head = {
      // Muitos termos longos não podem tomar o lugar das pessoas na resposta.
      listId: list.listId, origin: originOut(list.origin), createdAt: iso(list.createdAt), filters: JSON.stringify(list.filters).length > MAX_FILTERS_CHARS ? cutText(JSON.stringify(list.filters), MAX_FILTERS_CHARS).text : list.filters, ...(list.minScore !== null ? { minScore: list.minScore } : {}),
      counts: list.counts, ...(list.people[0]?.score ? { maxScore: list.people[0].score.max } : {}),
    };
    return answer(head, 'people', list.people.map((p) => personOut(p, fields.value)), filterHints(list, saved), { offset, total: list.total });
  });
}

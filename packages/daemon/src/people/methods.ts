// Métodos people_enrich, people_filter e people_list do /rpc (sessão 4.5). Nenhum toca no Instagram: people_enrich com start só põe jobs
// 'profile' na fila (o mesmo job de get_profile, em lotes de até 50), que passam pelo governador e pelo teto próprio (budget.ts). Filtrar e
// pontuar é conta sobre o banco. Handles, nomes e bios só na resposta, nunca em log.
import { randomUUID } from 'node:crypto';
import {
  COMPACT, ENRICH_MAX_AGE_MS, ENRICH_SAMPLE, ErrorCode, Method, PROFILE_MAX_AGE_MS, PROFILE_MAX_HANDLES, accountTypeOf, applyFilters, combine, detectLanguage,
  peopleEnrichParamsSchema, peopleFilterParamsSchema, peopleListParamsSchema, reaches, rpcErr, rpcOk, scorePerson, scoreSchema,
} from '@insta/shared';
import type {
  EnrichBudget, FilterCounts, PeopleEnrichResult, PeopleFilters, PeopleListResult, PeopleOrigin, Person, PersonFacts, RpcResponse, Score, Verdict,
} from '@insta/shared';
import type { Store, UserRow } from '../db/store';
import { DAY_MS } from '../governor/governor';
import { jobView } from '../jobs/methods';
import { PROFILE } from '../jobs/profile';
import type { JobRecord } from '../jobs/types';
import { parseParams } from '../methods';
import type { MethodContext, MethodHandler, MethodRegistry } from '../methods';
import { enrichCap, nextSlotAt } from './budget';
import { CustomerProfileError } from './customer-profile';
import { resolvePeople } from './sources';
import type { PersonRef } from './sources';

const b = (v: number | null): boolean | null => (v === null ? null : v !== 0);
const n = (v: number | null): number | null => (v === null || v < 0 ? null : v);

// O estado da leitura de uma pessoa ---------------------------------------------------------------------------------------

/** read: lido há menos de 7 dias; missing: falta ler (nunca, ou há mais de 7 dias); unavailable: não dá para ler agora. */
type ReadState = 'read' | 'missing' | 'unavailable';

function stateOf(store: Store, p: PersonRef, now: number): ReadState {
  const readAt = p.id !== null ? (store.getUser(p.id)?.profile_read_at ?? null) : null;
  if (readAt !== null && now - readAt <= ENRICH_MAX_AGE_MS) return 'read';
  if (p.handle === null) return 'unavailable';
  const l = store.profileLookups([p.handle])[0];
  // PROFILE_UNAVAILABLE pode ser passageiro: vale um dia, como em get_profile. O resto (não existe, ou o handle agora é de outra conta), 7.
  const fresh = l !== undefined && now - l.read_at <= (l.code === ErrorCode.PROFILE_UNAVAILABLE ? PROFILE_MAX_AGE_MS : ENRICH_MAX_AGE_MS);
  return fresh ? 'unavailable' : 'missing';
}

function factsOf(u: UserRow | null): PersonFacts {
  return {
    read: u !== null && u.profile_read_at !== null,
    fullName: u?.full_name ?? null, biography: u?.biography ?? null, followers: n(u?.follower_count ?? null), accountType: u?.account_type ?? null,
    isBusiness: b(u?.is_business ?? null), category: u?.category ?? null, externalUrl: u?.external_url ?? null, isPrivate: b(u?.is_private ?? null),
  };
}

/** Uma pessoa como as tools a mostram, com os dados de agora. */
export function personOf(u: UserRow, score: Score | null): Person {
  const f = factsOf(u);
  return {
    username: u.username, fullName: f.fullName, biography: f.biography, followers: f.followers, following: n(u.following_count), posts: n(u.media_count),
    accountType: accountTypeOf(f), category: f.category, externalUrl: f.externalUrl, isPrivate: f.isPrivate, isVerified: b(u.is_verified),
    language: f.read ? detectLanguage(f.biography) : null, readAt: u.profile_read_at, score,
  };
}

// people_enrich ----------------------------------------------------------------------------------------------------------

const ACTIVE = ['running', 'queued', 'waiting', 'paused'] as const;

/** Os handles que um job 'profile' ainda não leu. */
function remainingOf(job: JobRecord): string[] {
  const handles = (job.params as { handles?: string[] } | null)?.handles ?? [];
  const i = (job.cursor as { i?: unknown } | null)?.i;
  return handles.slice(typeof i === 'number' ? i : 0);
}

function budgetOf(ctx: MethodContext, active: readonly JobRecord[], now: number): EnrichBudget {
  const perDay = enrichCap(ctx.governor.config);
  const views = ctx.store.enrichViewsSince(now - DAY_MS);
  const reserved = active.filter((j) => (j.params as { enrich?: unknown }).enrich === true).reduce((s, j) => s + remainingOf(j).length, 0);
  const taken = views.length + reserved;
  return { perDay, used: views.length, reserved, remaining: Math.max(0, perDay - taken), nextAt: nextSlotAt(views, taken, perDay) };
}

/**
 * people_enrich: das primeiras limit pessoas da lista, quem já foi lido há menos de 7 dias, quem está num job em andamento (de
 * enriquecimento ou de get_profile) e quem falta. Com start, os que faltam vão para jobs 'profile' de até 50 handles, só até o teto do dia:
 * o resto fica em missing, e budget.nextAt diz quando continuar. Nada é guardado além dos jobs: repetir o pedido continua de onde está.
 */
const peopleEnrich: MethodHandler = (params, ctx) => {
  const p = parseParams(peopleEnrichParamsSchema, params);
  if (!p.ok) return p.error;
  const { store } = ctx;
  const src = resolvePeople(store, p.data.source, ctx.audienceWeights);
  if ('error' in src) return src.error;
  const now = store.now();
  const people = src.people.slice(0, p.data.limit);
  const states = people.map((x) => stateOf(store, x, now));
  const toRead = [...new Set(people.flatMap((x, i) => (states[i] === 'missing' ? [x.handle!] : [])))];

  const look = () => {
    const active = store.listJobs({ status: ACTIVE, limit: 1_000 }).filter((j) => j.type === PROFILE);
    const inJob = new Set(active.flatMap(remainingOf));
    const jobs = active.filter((j) => remainingOf(j).some((h) => toRead.includes(h)));
    return { active, jobs, missing: toRead.filter((h) => !inJob.has(h)) };
  };
  let seen = look();
  const started: string[] = [];
  if (p.data.start === true) {
    const batch = seen.missing.slice(0, budgetOf(ctx, seen.active, now).remaining);
    for (let i = 0; i < batch.length; i += PROFILE_MAX_HANDLES) {
      const r = ctx.jobs.start(PROFILE, { handles: batch.slice(i, i + PROFILE_MAX_HANDLES), enrich: true });
      if (!r.ok) return rpcErr(r.code, r.message, r.retryAt !== undefined ? { retryAt: r.retryAt } : {});
      started.push(r.job.id);
    }
    seen = look();
  }
  const read = people.filter((_, i) => states[i] === 'read');
  const unavailable = states.filter((s) => s === 'unavailable').length;
  const waiting = new Set(seen.missing);
  // Pessoas, não handles: duas linhas do banco podem ter o mesmo handle (reaproveitado).
  const missing = people.filter((x, i) => states[i] === 'missing' && waiting.has(x.handle!)).length;
  const budget = budgetOf(ctx, seen.active, now);
  const inList = new Set(seen.jobs.map((j) => j.id));
  const holding = budget.remaining > 0 ? [] : seen.active.filter((j) => (j.params as { enrich?: unknown }).enrich === true && !inList.has(j.id));
  const view = (j: JobRecord) => jobView(j, ['status', 'progress'], store);
  const result: PeopleEnrichResult = {
    origin: src.origin,
    counts: { total: src.people.length, considered: people.length, read: read.length, reading: people.length - read.length - unavailable - missing, missing, unavailable },
    budget,
    started,
    jobs: seen.jobs.map(view),
    holding: holding.map(view),
    sample: read.slice(0, ENRICH_SAMPLE).map((x) => personOf(store.getUser(x.id!)!, null)),
  };
  return rpcOk(result);
};

// people_filter e people_list ---------------------------------------------------------------------------------------------

interface SavedCriteria {
  filters: PeopleFilters;
  minScore: number | null;
  scored: boolean;
}

/** Por que faltou dado, um motivo por pessoa: o perfil não foi lido (ou não abre), senão o idioma, senão outro campo. */
function whyUnknown(read: boolean, state: ReadState, languageOnly: boolean): keyof FilterCounts['unknownBy'] {
  if (!read) return state === 'unavailable' ? 'unavailable' : 'notRead';
  return languageOnly ? 'language' : 'otherField';
}

function listPage(store: Store, listId: string, opts: { offset?: number | undefined; limit?: number | undefined }): RpcResponse {
  const row = store.getPeopleList(listId);
  if (!row) return rpcErr(ErrorCode.NOT_FOUND, 'Lista não encontrada.');
  const criteria = JSON.parse(row.criteria) as SavedCriteria;
  const counts = JSON.parse(row.counts) as FilterCounts;
  const result: PeopleListResult = {
    listId, createdAt: row.created_at, origin: JSON.parse(row.origin) as PeopleOrigin, ...criteria, counts, total: counts.matched,
    people: store.peopleListItems(listId, { offset: opts.offset ?? 0, limit: opts.limit ?? COMPACT.defaultLimit }).flatMap((x) => {
      const u = store.getUser(x.user_id);
      return u === null ? [] : [personOf(u, x.score === null ? null : (scoreSchema.safeParse(JSON.parse(x.score)).data ?? null))];
    }),
  };
  return rpcOk(result);
}

/**
 * people_filter: cada pessoa da lista passa (todos os filtros dizem sim), é recusada (algum diz não) ou fica de fora por falta de dado
 * (nenhum não, algum desconhecido), e as três contagens somam a lista. As que passaram são salvas (people_lists), da maior nota para a
 * menor; ninguém passou = nada salvo. A nota só existe com customerProfile no config.json, lido agora.
 */
const peopleFilter: MethodHandler = (params, ctx) => {
  const p = parseParams(peopleFilterParamsSchema, params);
  if (!p.ok) return p.error;
  const { store } = ctx;
  const { filters, minScore } = p.data;
  const src = resolvePeople(store, p.data.source, ctx.audienceWeights);
  if ('error' in src) return src.error;
  let profile;
  try {
    profile = ctx.customerProfile?.() ?? null;
  } catch (err) {
    if (err instanceof CustomerProfileError) return rpcErr(ErrorCode.CUSTOMER_PROFILE_INVALID, err.message);
    throw err;
  }
  if (minScore !== undefined && profile === null) return rpcErr(ErrorCode.BAD_REQUEST, 'minScore pede um perfil de cliente: customerProfile no config.json do daemon.');

  const now = store.now();
  const counts: FilterCounts = {
    total: src.people.length, matched: 0, rejected: 0, unknown: 0, unknownBy: { notRead: 0, unavailable: 0, language: 0, otherField: 0 }, rejectedBy: {}, matchedStale: 0, matchedNotRead: 0,
  };
  const matched: { userId: string; score: Score | null }[] = [];
  for (const ref of src.people) {
    const u = ref.id !== null ? store.getUser(ref.id) : null;
    const facts = factsOf(u);
    const language = detectLanguage(facts.biography);
    const score = profile !== null ? scorePerson(facts, language, profile) : null;
    const checks: { filter: keyof FilterCounts['rejectedBy']; verdict: Verdict }[] = applyFilters(facts, language, filters);
    if (score !== null && minScore !== undefined) checks.push({ filter: 'minScore', verdict: reaches(score, minScore) });
    const verdict = combine(checks.map((c) => c.verdict));
    if (verdict === 'no') {
      counts.rejected++;
      for (const c of checks) if (c.verdict === 'no') counts.rejectedBy[c.filter] = (counts.rejectedBy[c.filter] ?? 0) + 1;
    } else if (verdict === 'unknown' || u === null) {
      counts.unknown++;
      const missing = checks.filter((c) => c.verdict === 'unknown');
      const languageOnly = missing.every((c) => c.filter === 'languages' || (c.filter === 'minScore' && score!.unknown.every((x) => x.rule === 'languages')));
      counts.unknownBy[whyUnknown(facts.read, stateOf(store, ref, now), languageOnly)]++;
    } else {
      counts.matched++;
      if (u.profile_read_at === null) counts.matchedNotRead++;
      else if (now - u.profile_read_at > ENRICH_MAX_AGE_MS) counts.matchedStale++;
      matched.push({ userId: u.id, score });
    }
  }
  const criteria: SavedCriteria = { filters, minScore: minScore ?? null, scored: profile !== null };
  if (matched.length === 0) {
    const none: PeopleListResult = { listId: null, createdAt: now, origin: src.origin, ...criteria, counts, total: 0, people: [] };
    return rpcOk(none);
  }
  // sort é estável: empate fica na ordem da origem.
  matched.sort((x, y) => (y.score?.score ?? 0) - (x.score?.score ?? 0));
  const id = randomUUID();
  store.savePeopleList({ id, created_at: now, origin: JSON.stringify(src.origin), criteria: JSON.stringify(criteria), counts: JSON.stringify(counts) }, matched);
  return listPage(store, id, { limit: p.data.limit });
};

/** people_list: uma página de uma lista salva, com os dados das pessoas de agora e a nota de quando ela foi salva. */
const peopleList: MethodHandler = (params, ctx) => {
  const p = parseParams(peopleListParamsSchema, params);
  return p.ok ? listPage(ctx.store, p.data.listId, p.data) : p.error;
};

export function registerPeopleMethods(registry: MethodRegistry): MethodRegistry {
  return registry.register(Method.people_enrich, peopleEnrich).register(Method.people_filter, peopleFilter).register(Method.people_list, peopleList);
}

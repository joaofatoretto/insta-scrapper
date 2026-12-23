// De onde vêm as pessoas a enriquecer ou filtrar (sessão 4.5): um job, uma lista salva ou handles. Só o banco. Uma origem nova é uma linha em JOB_SOURCES: o tipo do job e como ler as pessoas dele, na ordem que interessa.
import { AUDIENCE_WEIGHTS, ErrorCode, profileHandle, rpcErr } from '@insta/shared';
import type { AudienceWeights, PeopleOrigin, PeopleSource, RpcResponse } from '@insta/shared';
import type { Store } from '../db/store';
import { AUDIENCE, audienceReadOf, audienceWithLikes } from '../jobs/audience';
import { COMMENTS } from '../jobs/comments';
import { LIKERS } from '../jobs/likers';
import { SIMILAR } from '../jobs/similar';
import type { JobRecord } from '../jobs/types';

/** Uma pessoa da lista: o id, o handle como está no banco, ou os dois (de um handle dado, o id só se o banco sabe de quem ele é). */
export interface PersonRef {
  id: string | null;
  handle: string | null;
}

const PAGE = 1_000;

/** Os ids de uma lista paginada, inteira. */
function all(page: (offset: number) => { id: string }[]): string[] {
  const ids: string[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const rows = page(offset);
    ids.push(...rows.map((r) => r.id));
    if (rows.length < PAGE) return ids;
  }
}

/** Quem comentou (e, com weights, quem curtiu), da pessoa mais engajada para a menos (a ordem de comments_list). */
const commenters = (store: Store, jobId: string, exclude: string | null, weights: AudienceWeights | null): string[] =>
  all((offset) => store.jobCommenters(jobId, { offset, limit: PAGE, exclude, weights }));

/** Tipo de job → os ids das pessoas do resultado dele (users.id), sem repetição. */
export const JOB_SOURCES: Readonly<Record<string, (store: Store, job: JobRecord, weights: AudienceWeights) => string[]>> = {
  [COMMENTS]: (store, job) => commenters(store, job.id, null, null),
  [AUDIENCE]: (store, job, weights) => commenters(store, job.id, audienceReadOf(job.cursor)?.userId ?? null, audienceWithLikes(job.params) ? weights : null),
  [LIKERS]: (store, job) => all((offset) => store.jobLikers(job.id, { offset, limit: PAGE })),
  followers: (store, job) => all((offset) => store.jobConnections(job.id, 'followers', { offset, limit: PAGE })),
  following: (store, job) => all((offset) => store.jobConnections(job.id, 'following', { offset, limit: PAGE })),
  [SIMILAR]: (store, job) => [...new Set(store.jobSuggestions(job.id).map((s) => s.dstId))],
};

const byId = (store: Store) => (id: string): PersonRef => {
  const username = store.getUser(id)?.username ?? null;
  return { id, handle: username === null ? null : profileHandle(username) };
};

/** Uma pessoa uma vez só: o handle antigo e o novo da mesma conta são ela. */
function distinct(people: readonly PersonRef[]): PersonRef[] {
  const seen = new Set<string>();
  return people.filter((p) => p.id === null || (!seen.has(p.id) && seen.add(p.id)));
}

/**
 * De quem é este handle, pelo que o banco sabe: de quem o tem agora; sem ninguém, de quem a última consulta dele achou (a pessoa trocou de
 * handle depois). Mais de uma pessoa com ele (um deles é velho): a da consulta, se ela é a notícia mais nova; senão null, nunca um palpite.
 */
function idOfHandle(store: Store, handle: string): string | null {
  const lookup = store.profileLookups([handle])[0];
  const holders = store.usersByUsername(handle);
  if (holders.length === 0) return lookup?.user_id ?? null;
  if (holders.length === 1) {
    // Uma consulta mais nova achou outra pessoa: a linha de quem o tem no banco é velha.
    const moved = lookup !== undefined && lookup.user_id !== null && lookup.user_id !== holders[0]!.id && lookup.read_at > holders[0]!.updated_at;
    return moved ? null : holders[0]!.id;
  }
  const read = lookup === undefined ? undefined : holders.find((u) => u.id === lookup.user_id);
  return read !== undefined && holders.every((u) => u === read || u.updated_at < lookup!.read_at) ? read.id : null;
}

export function resolvePeople(store: Store, source: PeopleSource, weights: AudienceWeights = AUDIENCE_WEIGHTS): { origin: PeopleOrigin; people: PersonRef[] } | { error: RpcResponse } {
  if ('jobId' in source) {
    const job = store.getJob(source.jobId);
    if (!job) return { error: rpcErr(ErrorCode.NOT_FOUND, 'Job não encontrado.') };
    if (!Object.hasOwn(JOB_SOURCES, job.type)) {
      return { error: rpcErr(ErrorCode.BAD_REQUEST, 'O job é do tipo ' + job.type + ', que não é uma lista de pessoas. Valem: ' + Object.keys(JOB_SOURCES).join(', ') + '.') };
    }
    return { origin: { kind: 'job', id: job.id, jobType: job.type, jobStatus: job.status }, people: JOB_SOURCES[job.type]!(store, job, weights).map(byId(store)) };
  }
  if ('listId' in source) {
    if (!store.getPeopleList(source.listId)) return { error: rpcErr(ErrorCode.NOT_FOUND, 'Lista não encontrada.') };
    return { origin: { kind: 'list', id: source.listId, jobType: null, jobStatus: null }, people: store.peopleListItems(source.listId).map((x) => byId(store)(x.user_id)) };
  }
  return {
    origin: { kind: 'handles', id: null, jobType: null, jobStatus: null },
    people: distinct(source.handles.map((handle) => ({ id: idOfHandle(store, handle), handle }))),
  };
}

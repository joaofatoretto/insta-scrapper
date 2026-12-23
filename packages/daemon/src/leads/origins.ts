// De onde veio cada pessoa de uma lista (sessão 5.2): a interação e o post ou o criador, tirados das arestas do resultado do job. Uma lista
// salva por filter_users só guarda de onde saiu: aqui ela é seguida até o job (um filtro pode ser de outro filtro).
import type { PeopleOrigin, PeopleSource } from '@insta/shared';
import type { Store } from '../db/store';
import type { JobRecord } from '../jobs/types';
import type { LeadSource } from './leads';

/** manual: handles dados pelo usuário. lost: o job de origem não está mais no banco. */
export type Origins = { kind: 'manual' } | { kind: 'lost' } | { kind: 'job'; of: ReadonlyMap<string, readonly LeadSource[]> };

/** De quem é a aresta 'tipo:src:dst' de um job, e o que ela diz; null = não liga uma pessoa a nada (post marcado). */
function sourceOfEdge(ref: string, job: JobRecord): { person: string; source: LeadSource } | null {
  const [kind, src, dst] = ref.split(':');
  if (!src || !dst) return null;
  const jobId = job.id;
  switch (kind) {
    case 'commented':
    case 'liked':
      return { person: src, source: { interaction: kind, postId: dst, jobId } };
    case 'follows':
      // Quem segue → quem é seguido: a pessoa é a ponta que não é o criador.
      return job.type === 'following' ? { person: dst, source: { interaction: 'following', creatorId: src, jobId } } : { person: src, source: { interaction: 'follower', creatorId: dst, jobId } };
    case 'suggested':
      return { person: dst, source: { interaction: 'suggested', creatorId: src, jobId } };
    default:
      return null;
  }
}

function jobOrigins(store: Store, job: JobRecord): Map<string, LeadSource[]> {
  const rows = store.db.sql.prepare("SELECT ref_id FROM job_items WHERE job_id = ? AND kind = 'edge' GROUP BY ref_id ORDER BY MIN(seq)").all(job.id) as { ref_id: string }[];
  const of = new Map<string, LeadSource[]>();
  for (const r of rows) {
    const e = sourceOfEdge(r.ref_id, job);
    if (e === null) continue;
    const list = of.get(e.person);
    if (list) list.push(e.source);
    else of.set(e.person, [e.source]);
  }
  return of;
}

export function originsOf(store: Store, source: PeopleSource): Origins {
  if ('handles' in source) return { kind: 'manual' };
  let at: { kind: PeopleOrigin['kind']; id: string | null } = 'jobId' in source ? { kind: 'job', id: source.jobId } : { kind: 'list', id: source.listId };
  while (at.kind === 'list') {
    const row = at.id === null ? null : store.getPeopleList(at.id);
    if (row === null) return { kind: 'lost' };
    at = JSON.parse(row.origin) as PeopleOrigin;
  }
  if (at.kind === 'handles') return { kind: 'manual' };
  const job = at.id === null ? null : store.getJob(at.id);
  return job === null ? { kind: 'lost' } : { kind: 'job', of: jobOrigins(store, job) };
}

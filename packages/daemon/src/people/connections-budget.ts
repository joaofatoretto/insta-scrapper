// O teto próprio das listas de seguidores e seguindo (sessão 4.3): pessoas que o Instagram entregou nas últimas 24 h, as duas listas
// juntas, repetidas também. É um limite A MAIS, dentro do governador: cada gesto ainda pede a licença connections_scroll. A conta é feita
// em toda resposta que passa pelo daemon (net_responses e net_wait), quem quer que a tenha pedido, e sai da auditoria no banco: um
// reinício do daemon não a zera.
import { CONNECTIONS_FIRST_PAGE, CONNECTIONS_PAGE, CONNECTION_TARGETS, ErrorCode, rpcErr } from '@insta/shared';
import type { ConnectionsBudget, NetEntry, RpcResponse } from '@insta/shared';
import { igKindOf, parseNetEntry } from '@insta/shared/ig';
import type { AuditInput } from '../audit';
import type { Store } from '../db/store';
import type { GovernorConfig } from '../governor/config';
import { DAY_MS } from '../governor/governor';

/** O espaço que abrir uma lista pede: a de um perfil limitado vem inteira numa resposta. Num teto configurado menor que isso, basta ele estar inteiro. */
const openingNeed = (config: GovernorConfig): number => Math.max(CONNECTIONS_PAGE, Math.min(CONNECTIONS_FIRST_PAGE, config.connectionsPerDay));

/** need: quantas pessoas o próximo gesto pode trazer (padrão: abrir uma lista); nextAt diz quando elas cabem. */
export function connectionsBudget(store: Store, config: GovernorConfig, need: number = openingNeed(config)): ConnectionsBudget {
  const perDay = config.connectionsPerDay;
  const reads = store.connectionReadsSince(store.now() - DAY_MS);
  let used = reads.reduce((s, r) => s + r.people, 0);
  const out = { perDay, used, remaining: Math.max(0, perDay - used), nextAt: null };
  if (out.remaining >= need || perDay < need) return out;
  for (const r of reads) {
    used -= r.people;
    if (perDay - used >= need) return { ...out, nextAt: r.at + DAY_MS };
  }
  return out;
}

/** Recusa um gesto (ou a página de um job destas listas) quando o que ele pode trazer não cabe no teto; null = cabe. opening: abrir a lista. */
export function connectionsDenial(store: Store, config: GovernorConfig, opening: boolean): RpcResponse | null {
  const need = opening ? openingNeed(config) : CONNECTIONS_PAGE;
  const b = connectionsBudget(store, config, need);
  if (b.remaining >= need) return null;
  return rpcErr(
    ErrorCode.CONNECTIONS_DAY_LIMIT,
    'Teto diário das listas de seguidores e seguindo (' + b.used + '/' + b.perDay + ' pessoas em 24 h)' + (b.nextAt !== null ? ': continue a partir de ' + new Date(b.nextAt).toISOString() : '') + '.',
    b.nextAt !== null ? { retryAt: b.nextAt } : {},
  );
}

/**
 * A linha da auditoria de uma resposta dessas listas, ou null se ela é outra coisa (ou não traz ninguém). Só a contagem, nunca de quem é. Uma
 * resposta 200 que o parser não entende conta como uma página: o formato pode ter mudado, e o teto não pode sumir com ele.
 */
export function peopleRead(e: NetEntry, jobId: string | undefined): AuditInput | null {
  const kind = igKindOf(e);
  if (kind !== 'followers' && kind !== 'following') return null;
  const p = parseNetEntry(e);
  const page = p !== null && (p.kind === 'followers' || p.kind === 'following') ? p.result.value : null;
  const people = page !== null ? page.items.length : e.status === 200 ? CONNECTIONS_PAGE : 0;
  return people === 0 ? null : { event: 'people_read', class: 'connections_scroll', target: CONNECTION_TARGETS[kind], people, ...(jobId !== undefined ? { job: jobId } : {}) };
}

// Tools get_followers e get_following (sessão 4.3): quem segue uma conta e quem ela segue, até onde o Instagram mostra. O fluxo do job é o de
// get_likers (discover-tools.ts). O teto de pessoas do dia pausa o job: a resposta diz quando continuar, e resume_job segue dali.
// Usernames e nomes são de terceiros: cortados e com o aviso de não confiável.
import {
  COMPACT, CONNECTIONS_CACHE_MAX_AGE_MS, CONNECTIONS_DEFAULT_LIMIT, CONNECTIONS_MAX_LIMIT, CONNECTIONS_UNTRUSTED_NOTICE, ErrorCode, Method, connectionsListResultSchema,
} from '@insta/shared';
import type { ConnectionKind, ConnectionsListResult } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { answer, badRequest, checkCommon, commonHints, guard, isInt, iso, personOut, run } from './discover-tools';
import type { CommonArgs } from './discover-tools';
import { HINTS } from './tools';

const MAX_OFFSET = 1_000_000;
const TOOL = { followers: 'get_followers', following: 'get_following' } as const;

export interface GetConnectionsArgs extends CommonArgs {
  limit?: number | undefined;
}

function listHints({ read, list }: ConnectionsListResult, limit: number): string[] {
  if (read === null) return [];
  const h: string[] = [];
  const what = list === 'followers' ? 'seguidores' : 'contas seguidas';
  const of = read.collected + ' de ' + read.shown + ' ' + what;
  if (read.stop === 'limit') h.push('Lista parcial: o teto (limit ' + limit + ', até ' + CONNECTIONS_MAX_LIMIT + ') parou a coleta em ' + of + '.');
  if (read.stop === 'limited') h.push('Lista parcial: o Instagram limita esta lista para a conta ativa (acontece em contas que ela não segue) e entregou ' + of + '. Ler de novo não traz o resto.');
  if (read.stop === 'cut') h.push('Lista parcial: o Instagram encerrou a lista em ' + of + ', sem dizer por quê (contas desativadas ou escondidas contam no total).');
  if (read.stop === 'no_total') h.push('O total do perfil não veio na resposta: não dá para saber se a lista está inteira.');
  if (read.stop === 'private') h.push('PRIVATE: perfil privado que a conta ativa não segue; a lista não aparece e nada foi aberto.');
  if (read.stop === 'no_list') h.push('NO_LIST: ' + HINTS[ErrorCode.NO_LIST]);
  if (read.stop === 'stalled') h.push('A lista parou de carregar: vem o que já foi lido (' + of + '). Confira a aba do Instagram e chame de novo com refresh: true.');
  if (read.stop === 'end' && read.shown === 0) h.push('O perfil mostra 0 ' + what + '.');
  return h;
}

/** get_followers e get_following: as pessoas da lista, o que o perfil mostra e por que a leitura parou. */
export function getConnectionsHandler(client: DaemonClient, list: ConnectionKind, args: GetConnectionsArgs): Promise<CallToolResult> {
  return guard(async () => {
    const c = checkCommon(args, MAX_OFFSET);
    if (typeof c === 'string') return badRequest(c);
    const limit = args.limit ?? CONNECTIONS_DEFAULT_LIMIT;
    if (!isInt(limit, 1, CONNECTIONS_MAX_LIMIT)) return badRequest('limit precisa ser um inteiro de 1 a ' + CONNECTIONS_MAX_LIMIT + ' (padrão ' + CONNECTIONS_DEFAULT_LIMIT + ').');
    const r = await run<ConnectionsListResult>(client, {
      type: list, params: { handle: c.handle, limit }, refresh: c.refresh, offset: c.offset, jobId: c.jobId, waitMs: c.waitMs, cacheMs: CONNECTIONS_CACHE_MAX_AGE_MS, visible: true,
      list: (jobId) => client.rpc(Method.connections_list, { jobId, offset: c.offset, limit: COMPACT.maxLimit }),
      parse: (x) => connectionsListResultSchema.safeParse(x).data ?? null,
    });
    if ('error' in r) return r.error;
    const { read, budget } = r.list;
    const head = {
      handle: c.handle,
      // shown = o total que o perfil mostra; collected = as pessoas lidas; truncated = há mais do que as lidas (null = não dá para saber).
      counts: { shown: read?.shown ?? null, collected: read?.collected ?? 0, truncated: read?.truncated ?? null },
      limitedByInstagram: read?.limited ?? null,
      dailyLimit: { perDay: budget.perDay, used: budget.used, remaining: budget.remaining, ...(budget.nextAt !== null ? { nextAt: iso(budget.nextAt) } : {}) },
    };
    return answer(r, head, 'people', r.list.people.map(personOut), c.offset, CONNECTIONS_UNTRUSTED_NOTICE, [...commonHints(r, TOOL[list]), ...listHints(r.list, limit)]);
  });
}

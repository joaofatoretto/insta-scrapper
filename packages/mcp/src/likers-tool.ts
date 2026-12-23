// Tool get_likers (sessão 4.2): quem curtiu um post, até onde o Instagram mostra. O fluxo do job é o de get_comments (discover-tools.ts):
// um pedido igual em andamento é acompanhado, um terminado há pouco responde do banco, e o resto começa um job e espera até wait_s.
// Usernames e nomes são de terceiros: cortados e com o aviso de não confiável.
import {
  COMPACT, ErrorCode, LIKERS_CACHE_MAX_AGE_MS, LIKERS_DEFAULT_LIMIT, LIKERS_MAX_LIMIT, LIKERS_UNTRUSTED_NOTICE, Method, likersListResultSchema, postShortcodeFromInput,
} from '@insta/shared';
import type { Liker, LikersListResult, PostLikes } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DaemonClient } from './client';
import { cutText } from './compact';
import { answer, badRequest, checkPaging, commonHints, guard, isInt, run } from './discover-tools';
import type { CommonArgs } from './discover-tools';
import { HINTS } from './tools';

const MAX_OFFSET = 1_000_000;

export interface GetLikersArgs extends Omit<CommonArgs, 'handle'> {
  url: string;
  limit?: number | undefined;
}

function likerOut(p: Liker): { o: Record<string, unknown>; cut: number } {
  let cut = 0;
  const text = (s: string | null) => {
    if (s === null) return null;
    const c = cutText(s);
    if (c.cut) cut++;
    return c.text;
  };
  const o: Record<string, unknown> = { username: text(p.username), fullName: text(p.fullName) };
  if (p.isVerified === true) o.isVerified = true;
  if (p.isPrivate !== null) o.isPrivate = p.isPrivate;
  if (p.followers !== null) o.followers = p.followers;
  return { o, cut };
}

function likersHints(l: PostLikes | null, limit: number): string[] {
  if (l === null) return [];
  const h: string[] = [];
  if (l.stop === 'limit') h.push('O teto (limit ' + limit + ') parou a coleta: a lista tinha mais pessoas (até ' + LIKERS_MAX_LIMIT + ').');
  if (l.stop === 'cut') h.push('O post mostra ' + l.shown + ' curtidas e o Instagram entregou ' + l.collected + ' pessoas: ele corta a lista em ~100 e às vezes deixa contas de fora, sem dizer por quê. Ler de novo não traz as outras.');
  if (l.hidden) {
    h.push('O criador esconde a contagem de curtidas: não há total (shown null), e não dá para saber se a lista veio inteira' + (l.collected > 0 ? '.' : '; nenhuma lista foi lida.'));
  }
  if (l.stop === 'no_total') h.push('A contagem de curtidas do post não veio na resposta: não dá para saber se a lista está inteira.');
  if (l.code === ErrorCode.NO_LIKES) h.push('NO_LIKES: ' + HINTS[ErrorCode.NO_LIKES]);
  if (l.stop === 'stalled') h.push('A lista de curtidas não chegou: confira a aba do Instagram (se a extensão acabou de ser atualizada, recarregue a aba com F5) e chame de novo com refresh: true.');
  if (l.stop === 'end' && l.shown === 0) h.push('O post mostra 0 curtidas.');
  return h;
}

/** get_likers: as pessoas que curtiram um post, o que ele mostra e por que a leitura parou. */
export function getLikersHandler(client: DaemonClient, args: GetLikersArgs): Promise<CallToolResult> {
  return guard(async () => {
    const shortcode = typeof args.url === 'string' ? postShortcodeFromInput(args.url) : null;
    if (shortcode === null) return badRequest('url inválida: use a URL do post ou reel (https://www.instagram.com/p/<shortcode>/) ou o shortcode.');
    const c = checkPaging(args, MAX_OFFSET);
    if (typeof c === 'string') return badRequest(c);
    const limit = args.limit ?? LIKERS_DEFAULT_LIMIT;
    if (!isInt(limit, 1, LIKERS_MAX_LIMIT)) return badRequest('limit precisa ser um inteiro de 1 a ' + LIKERS_MAX_LIMIT + ' (padrão ' + LIKERS_DEFAULT_LIMIT + ').');
    const r = await run<LikersListResult>(client, {
      type: 'likers', params: { shortcode, limit }, refresh: c.refresh, offset: c.offset, jobId: c.jobId, waitMs: c.waitMs, cacheMs: LIKERS_CACHE_MAX_AGE_MS, visible: true,
      list: (jobId) => client.rpc(Method.likers_list, { jobId, offset: c.offset, limit: COMPACT.maxLimit }),
      parse: (x) => likersListResultSchema.safeParse(x).data ?? null,
    });
    if ('error' in r) return r.error;
    const l = r.list.likes;
    const head = {
      shortcode,
      // shown = a contagem que o post mostra; collected = as pessoas lidas, com quem publicou (byCreator), que não entra em likers.
      // truncated = há mais curtidas do que as lidas (null = não dá para saber).
      counts: { shown: l?.shown ?? null, collected: l?.collected ?? 0, truncated: l?.truncated ?? null, byCreator: l?.byCreator ?? 0 },
      hiddenByCreator: l?.hidden ?? null,
    };
    return answer(r, head, 'likers', r.list.likers.map(likerOut), c.offset, LIKERS_UNTRUSTED_NOTICE, [...commonHints(r, 'get_likers', 'post'), ...likersHints(l, limit)]);
  });
}

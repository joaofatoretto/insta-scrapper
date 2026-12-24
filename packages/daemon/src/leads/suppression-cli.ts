// pnpm -s insta suppress e unsuppress (sessão 6.3): a lista de supressão pela mão do usuário. Pôr alguém é o lado seguro, e basta o comando; tirar deixa a pessoa
// receber de novo, então só num terminal interativo, com a palavra digitada, como approve.
import { Method, SUPPRESSION_REASONS, profileHandleFromInput, suppressionResultSchema } from '@insta/shared';
import type { ConversationTarget, RpcResponse, SuppressionResult } from '@insta/shared';
import type { MessageCliIo } from '../outbound/cli';
import type { Rpc } from '../rpc-client';

export const RELEASE_WORD = 'LIBERAR';

export const SUPPRESSION_USAGE = [
  'Uso: pnpm -s insta suppress <handle ou id> <motivo>',
  '',
  'Põe a pessoa na supressão: ela nunca mais recebe nada, e o que esperava por ela é cancelado. Motivos: ' + SUPPRESSION_REASONS.join(', ') + '.',
  '',
  'Uso: pnpm -s insta unsuppress <handle ou id> [motivo]',
  '',
  'Tira um motivo, ou todos, se você digitar ' + RELEASE_WORD + '. Sem nenhum motivo, a pessoa volta a poder receber mensagens aprovadas.',
];

const resultOf = (r: RpcResponse): SuppressionResult => {
  if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);
  const v = suppressionResultSchema.safeParse(r.result);
  if (!v.success) throw new Error('o daemon respondeu fora do formato (versões diferentes? rode pnpm build e reinicie o daemon).');
  return v.data;
};
/** Um número é um id; para um handle só de números, com @. */
function targetOf(raw: string): ConversationTarget | null {
  if (/^[0-9]{1,32}$/.test(raw)) return { userId: raw };
  const handle = profileHandleFromInput(raw);
  return handle === null ? null : { handle };
}

export async function runSuppressionCli(cmd: 'suppress' | 'unsuppress', args: readonly string[], io: MessageCliIo, rpc: () => Rpc): Promise<number> {
  const target = args[0] === undefined ? null : targetOf(args[0]);
  const reason = args[1];
  if (target === null || args.length > 2 || (cmd === 'suppress' && reason === undefined) || (reason !== undefined && !(SUPPRESSION_REASONS as readonly string[]).includes(reason))) {
    for (const l of SUPPRESSION_USAGE) io.err(l);
    return 2;
  }
  if (cmd === 'unsuppress' && !io.tty) {
    io.err('insta: unsuppress só roda num terminal interativo, com a resposta digitada por você.');
    return 1;
  }
  const who = (s: SuppressionResult) => (s.handle !== null ? '@' + s.handle : '') + (s.userId !== null ? (s.handle !== null ? ' ' : '') + '(id ' + s.userId + ')' : '') + (s.lead !== null ? ', lead em ' + s.lead : '');
  try {
    const call = rpc();
    if (cmd === 'suppress') {
      const s = resultOf(await call(Method.suppression_add, { target, reason }));
      io.out(who(s) + ': na supressão (' + s.reasons.join(', ') + '); ' + s.cancelled + ' mensagem(ns) cancelada(s).');
      return 0;
    }
    const now = resultOf(await call(Method.suppression_get, { target }));
    if (now.reasons.length === 0) {
      io.out(who(now) + ': não está na supressão.');
      return 0;
    }
    io.out(who(now) + ': na supressão (' + now.reasons.join(', ') + ').');
    if ((await io.ask('Digite ' + RELEASE_WORD + ' para tirar ' + (reason ?? 'todos os motivos') + ': ')).trim() !== RELEASE_WORD) {
      io.err('insta: não confirmado; nada mudou.');
      return 1;
    }
    const s = resultOf(await call(Method.suppression_remove, { target, ...(reason !== undefined ? { reason } : {}) }));
    io.out(s.reasons.length === 0 ? 'fora da supressão: volta a poder receber.' : 'continua na supressão (' + s.reasons.join(', ') + ').');
    return 0;
  } catch (err) {
    io.err('insta: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  }
}

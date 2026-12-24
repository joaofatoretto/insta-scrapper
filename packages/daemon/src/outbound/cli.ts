// pnpm -s insta approve <id>, resolve <id> (sessão 6.1) e cancel <id> (sessão 6.2): o que só o usuário decide sobre uma mensagem. Como o reset do disjuntor, só rodam num
// terminal interativo, com a resposta digitada. approve mostra para quem e o texto exato, e aprova só o que mostrou.
import { Method, outboundResultSchema } from '@insta/shared';
import type { MessageView, RpcResponse } from '@insta/shared';
import type { Rpc } from '../rpc-client';

export const APPROVE_WORD = 'APROVAR';
/** Quem fica gravado como aprovador. */
const APPROVED_BY = 'usuário, no terminal';

export interface MessageCliIo {
  out(line: string): void;
  err(line: string): void;
  /** stdin e stdout são um terminal. */
  tty: boolean;
  ask(question: string): Promise<string>;
}

export const MESSAGE_USAGE = [
  'Uso: pnpm -s insta approve <id>',
  '',
  'Mostra uma mensagem (draft_dm, ou um comentário de engage), para quem é e o texto exato, e a aprova se você digitar ' + APPROVE_WORD + '. Só depois disso',
  'send_approved a envia, uma vez. Editar o texto derruba a aprovação.',
  '',
  'Uso: pnpm -s insta resolve <id>',
  '',
  'Uma mensagem que ficou sem resposta certa (uncertain) não é enviada de novo, nem outra para a mesma pessoa, até você olhar a conversa e dizer',
  'se ela foi.',
  '',
  'Uso: pnpm -s insta cancel <id>',
  '',
  'Desiste de uma mensagem que ainda não saiu (rascunho ou aprovada).',
];

const messageOf = (r: RpcResponse): MessageView => {
  if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);
  const v = outboundResultSchema.safeParse(r.result);
  if (!v.success) throw new Error('o daemon respondeu fora do formato (versões diferentes? rode pnpm build e reinicie o daemon).');
  return v.data.message;
};

function show(m: MessageView, io: MessageCliIo): void {
  io.out(m.kind === 'dm' ? 'DM para @' + m.handle + ' (https://www.instagram.com/' + m.handle + '/)' : 'Comentário no post https://www.instagram.com/p/' + m.shortcode + '/');
  io.out('estado: ' + m.status + (m.code !== null ? ' (' + m.code + ')' : ''));
  io.out('');
  for (const line of (m.text ?? '(texto apagado pela retenção)').split('\n')) io.out('  | ' + line);
  io.out('');
}

export async function runMessageCli(cmd: 'approve' | 'resolve' | 'cancel', args: readonly string[], io: MessageCliIo, rpc: () => Rpc): Promise<number> {
  const [id] = args;
  if (id === undefined || args.length !== 1 || id.startsWith('-')) {
    for (const l of MESSAGE_USAGE) io.err(l);
    return 2;
  }
  if (!io.tty) {
    io.err('insta: ' + cmd + ' só roda num terminal interativo, com a resposta digitada por você.');
    return 1;
  }
  try {
    const call = rpc();
    const m = messageOf(await call(Method.outbound_get, { id }));
    show(m, io);
    if (cmd === 'approve') {
      if (m.status !== 'draft') throw new Error('só um rascunho se aprova.');
      if (m.discarded) io.out(m.kind === 'dm' && m.campaign === null ? 'Atenção: este lead está descartado no funil. Se você aprovar, a mensagem sai mesmo assim.' : 'Atenção: este lead está descartado no funil.');
      if ((await io.ask('Digite ' + APPROVE_WORD + ' para aprovar exatamente este texto: ')).trim() !== APPROVE_WORD) {
        io.err('insta: não confirmado; nada mudou.');
        return 1;
      }
      messageOf(await call(Method.outbound_approve, { id, text: m.text, by: APPROVED_BY, via: 'terminal' }));
      io.out(m.campaign !== null ? 'aprovada; a campanha dela a envia uma vez, na hora do agendador.' : 'aprovada; send_approved a envia uma vez.');
      return 0;
    }
    if (cmd === 'cancel') {
      if (m.status !== 'draft' && m.status !== 'approved') throw new Error('só se desiste do que ainda não saiu.');
      if ((await io.ask('Desistir desta mensagem? (sim ou não): ')).trim().toLowerCase() !== 'sim') {
        io.err('insta: não confirmado; nada mudou.');
        return 1;
      }
      messageOf(await call(Method.outbound_cancel, { id }));
      io.out('cancelada; ela não sai mais.');
      return 0;
    }
    if (m.status !== 'uncertain') throw new Error('só uma mensagem uncertain se confere.');
    const answer = (await io.ask('Olhe a conversa. A mensagem está lá? (sim ou não): ')).trim().toLowerCase();
    const sent = answer === 'sim' ? true : answer === 'não' || answer === 'nao' ? false : null;
    if (sent === null) {
      io.err('insta: responda sim ou não; nada mudou.');
      return 1;
    }
    messageOf(await call(Method.outbound_resolve, { id, sent }));
    io.out(sent ? 'anotado: foi enviada.' : 'anotado: não foi. Para tentar de novo, crie e aprove outra mensagem.');
    return 0;
  } catch (err) {
    io.err('insta: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  }
}

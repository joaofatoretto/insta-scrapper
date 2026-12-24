// pnpm -s insta suppress e unsuppress (sessão 6.3): pôr alguém é direto; tirar só num terminal, com a palavra digitada. Dados inventados.
import { afterEach, describe, expect, it } from 'vitest';
import { Method } from '@insta/shared';
import { runInstaCli } from '../src/insta-cli';
import { suppressionOf } from '../src/index';
import { rpcCall, startTestDaemon } from '../src/testing';
import { user } from './ig-builders';

const PERSON = { id: '2000000001', username: 'pessoa_exemplo' };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function setup() {
  const td = await startTestDaemon();
  closers.push(() => td.close());
  td.daemon.store.upsertUser(user(PERSON.id, PERSON.username));
  const calls: string[] = [];
  const run = async (argv: string[], answer?: string) => {
    const out: string[] = [];
    const asked: string[] = [];
    const io = { out: (l: string) => void out.push(l), err: (l: string) => void out.push(l), ...(answer === undefined ? {} : { tty: true, ask: async (q: string) => (asked.push(q), answer) }) };
    const code = await runInstaCli(argv, io, {
      rpc: async (method, params) => {
        calls.push(method);
        return (await rpcCall(td.port, td.token, method, params)).json;
      },
    });
    return { code, text: out.join('\n'), asked };
  };
  return { run, calls, reasons: () => suppressionOf(td.daemon.store, { userId: PERSON.id }) };
}

describe('suppress e unsuppress', () => {
  it('põe pelo handle ou pelo id, sem terminal; tira um motivo ou todos, só com a palavra', async () => {
    const { run, reasons } = await setup();
    expect(await run(['suppress', '@' + PERSON.username, 'opt_out'])).toMatchObject({ code: 0, text: expect.stringContaining('na supressão (opt_out)') });
    await run(['suppress', PERSON.id, 'customer']);
    expect(reasons()).toEqual(['customer', 'opt_out']);
    expect(await run(['unsuppress', PERSON.id, 'customer'], 'sim')).toMatchObject({ code: 1, text: expect.stringContaining('nada mudou') });
    expect(reasons()).toHaveLength(2);
    expect(await run(['unsuppress', PERSON.id, 'customer'], 'LIBERAR')).toMatchObject({ code: 0, text: expect.stringContaining('continua na supressão (opt_out)') });
    expect(await run(['unsuppress', PERSON.username], 'LIBERAR')).toMatchObject({ code: 0, text: expect.stringContaining('volta a poder receber') });
    expect(reasons()).toEqual([]);
    expect(await run(['unsuppress', PERSON.username], 'LIBERAR')).toMatchObject({ code: 0, asked: [] });
  });

  it('sem terminal, unsuppress nem pergunta ao daemon; argumentos errados mostram o uso', async () => {
    const { run, calls } = await setup();
    expect((await run(['unsuppress', PERSON.id])).code).toBe(1);
    for (const argv of [['suppress'], ['suppress', PERSON.id], ['suppress', PERSON.id, 'chato'], ['suppress', 'https://exemplo.invalid/x', 'opt_out'], ['unsuppress', PERSON.id, 'opt_out', 'x']]) {
      expect(await run(argv, 'LIBERAR'), argv.join(' ')).toMatchObject({ code: 2, text: expect.stringContaining('Uso:') });
    }
    expect(calls).toEqual([]);
    expect(Object.values(Method)).toContain('suppression_remove');
  });
});

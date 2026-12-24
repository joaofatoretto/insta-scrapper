// pnpm -s insta approve e resolve (sessão 6.1): só num terminal, só com a palavra digitada, e aprova exatamente o que mostrou. Dados inventados.
import { describe, expect, it } from 'vitest';
import { Method, rpcErr, rpcOk } from '@insta/shared';
import type { MessageView, RpcResponse } from '@insta/shared';
import { runInstaCli } from '../src/insta-cli';

const ID = '00000000-0000-4000-8000-000000000001';
const M: MessageView = {
  id: ID, kind: 'dm', userId: '2000000001', handle: 'pessoa_exemplo', shortcode: null, text: 'Oi!\nTudo bem?', status: 'draft', code: null, confirmedBy: null, approval: null, discarded: false, campaign: null, createdAt: 1, updatedAt: 1, sentAt: null,
};

function rig(m: Partial<MessageView> = {}, answer = 'APROVAR', tty = true, fail?: RpcResponse) {
  const calls: [string, unknown][] = [];
  const lines: string[] = [];
  const errs: string[] = [];
  const io = { out: (l: string) => void lines.push(l), err: (l: string) => void errs.push(l), tty, ask: async () => answer };
  const rpc = async (method: string, params?: unknown): Promise<RpcResponse> => {
    calls.push([method, params]);
    return method === Method.outbound_get || fail === undefined ? rpcOk({ message: { ...M, ...m } }) : fail;
  };
  return { calls, lines, errs, run: (...argv: string[]) => runInstaCli(argv, io, { rpc }) };
}

describe('approve', () => {
  it('mostra para quem e o texto, e aprova o texto que mostrou', async () => {
    const r = rig();
    expect(await r.run('approve', ID)).toBe(0);
    expect(r.lines.join('\n')).toContain('DM para @pessoa_exemplo');
    expect(r.lines).toContain('  | Oi!');
    expect(r.lines).toContain('  | Tudo bem?');
    expect(r.calls).toEqual([[Method.outbound_get, { id: ID }], [Method.outbound_approve, { id: ID, text: M.text, by: 'usuário, no terminal', via: 'terminal' }]]);
  });

  it('de um lead descartado, avisa antes de pedir a palavra', async () => {
    const r = rig({ discarded: true });
    expect(await r.run('approve', ID)).toBe(0);
    expect(r.lines.join('\n')).toContain('descartado no funil. Se você aprovar, a mensagem sai mesmo assim');
    expect(rig().lines.join()).not.toContain('descartado');
  });

  it('nada é aprovado sem terminal, sem a palavra exata ou fora de rascunho', async () => {
    const noTty = rig({}, 'APROVAR', false);
    expect(await noTty.run('approve', ID)).toBe(1);
    expect(noTty.calls).toEqual([]);
    for (const [m, answer] of [[{}, 'sim'], [{}, 'aprovar'], [{ status: 'sent' }, 'APROVAR'], [{ status: 'approved' }, 'APROVAR']] as const) {
      const r = rig(m, answer);
      expect(await r.run('approve', ID)).toBe(1);
      expect(r.calls.map((c) => c[0])).toEqual([Method.outbound_get]);
    }
    const no = rig({}, 'APROVAR', true, rpcErr('DUPLICATE_MESSAGE', 'já foi'));
    expect(await no.run('approve', ID)).toBe(1);
    expect(no.errs.join()).toContain('DUPLICATE_MESSAGE');
    expect(await rig().run('approve')).toBe(2);
    expect(await rig().run('approve', ID, 'outro')).toBe(2);
  });
});

describe('resolve', () => {
  it('sim ou não, digitado; outra resposta não muda nada', async () => {
    for (const [answer, sent] of [['sim', true], ['Não', false], ['nao', false]] as const) {
      const r = rig({ status: 'uncertain' }, answer);
      expect(await r.run('resolve', ID)).toBe(0);
      expect(r.calls.at(-1)).toEqual([Method.outbound_resolve, { id: ID, sent }]);
    }
    const unsure = rig({ status: 'uncertain' }, 'acho que sim');
    expect(await unsure.run('resolve', ID)).toBe(1);
    expect(unsure.calls).toHaveLength(1);
    expect(await rig({ status: 'sent' }, 'sim').run('resolve', ID)).toBe(1);
  });
});

describe('cancel', () => {
  it('só com sim, e só o que ainda não saiu', async () => {
    const r = rig({ status: 'approved' }, 'sim');
    expect(await r.run('cancel', ID)).toBe(0);
    expect(r.calls.at(-1)).toEqual([Method.outbound_cancel, { id: ID }]);
    for (const no of [rig({ status: 'approved' }, 'talvez'), rig({ status: 'sent' }, 'sim'), rig({}, 'sim', false)]) {
      expect(await no.run('cancel', ID)).toBe(1);
      expect(no.calls.some(([m]) => m === Method.outbound_cancel)).toBe(false);
    }
  });
});

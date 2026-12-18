// CLI do disjuntor: a decisão de TTY e a confirmação (sem terminal de verdade; rpc simulado).
import { describe, expect, it } from 'vitest';
import { BREAKER_RESET_CONFIRM, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { CONFIRM_WORD, USAGE, confirmed, resetAllowed, runBreakerCli } from '../src/breaker-cli';

const OPEN = { open: true, code: 'FEEDBACK_REQUIRED', source: 'network', openedAt: 1_000, closesAt: 86_401_000 };

function rig(tty: { stdinIsTTY: boolean; stdoutIsTTY: boolean }, answer = CONFIRM_WORD) {
  const calls: [string, unknown][] = [];
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const rpc = async (method: string, params?: unknown): Promise<RpcResponse> => {
    calls.push([method, params]);
    if (method === 'breaker_status') return rpcOk({ breaker: OPEN, recentOpens: 1 });
    if (method === 'breaker_reset') return rpcOk({ wasOpen: true, localGuardCleared: true });
    throw new Error('método inesperado');
  };
  const io = {
    ...tty,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    ask: async (q: string) => {
      asked.push(q);
      return answer;
    },
  };
  return { io, rpc, calls, out, err, asked };
}

const TTY = { stdinIsTTY: true, stdoutIsTTY: true };

describe('pnpm breaker', () => {
  it('resetAllowed: reset recusado sem TTY em stdin ou stdout', () => {
    expect(resetAllowed(TTY)).toEqual({ ok: true });
    expect(resetAllowed({ stdinIsTTY: false, stdoutIsTTY: true }).ok).toBe(false);
    expect(resetAllowed({ stdinIsTTY: true, stdoutIsTTY: false }).ok).toBe(false);
    expect(resetAllowed({ stdinIsTTY: false, stdoutIsTTY: false }).ok).toBe(false);
  });

  it('reset sem TTY: sai com erro sem falar com o daemon', async () => {
    const r = rig({ stdinIsTTY: false, stdoutIsTTY: true });
    expect(await runBreakerCli(['reset'], r.io, { rpc: r.rpc })).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.err.join('\n')).toContain('terminal interativo');
  });

  it('reset com TTY mas sem digitar a palavra: nada muda', async () => {
    const r = rig(TTY, 'sim');
    expect(await runBreakerCli(['reset'], r.io, { rpc: r.rpc })).toBe(1);
    expect(r.calls.map((c) => c[0])).toEqual(['breaker_status']);
    expect(r.asked).toEqual(['Digite ' + CONFIRM_WORD + ' para confirmar: ']);
  });

  it('reset com TTY e a palavra: chama breaker_reset com a confirmação', async () => {
    const r = rig(TTY, '  ' + CONFIRM_WORD + '\n');
    expect(await runBreakerCli(['reset'], r.io, { rpc: r.rpc })).toBe(0);
    expect(r.calls).toEqual([['breaker_status', undefined], ['breaker_reset', { confirm: BREAKER_RESET_CONFIRM }]]);
    expect(r.out.join('\n')).toContain('disjuntor ABERTO: FEEDBACK_REQUIRED (network)');
    expect(r.out.at(-1)).toBe('disjuntor fechado; bloqueio local da extensão: limpo.');
  });

  it('status funciona sem TTY e não reseta; uso errado mostra a ajuda', async () => {
    const r = rig({ stdinIsTTY: false, stdoutIsTTY: false });
    expect(await runBreakerCli(['status'], r.io, { rpc: r.rpc })).toBe(0);
    expect(r.calls.map((c) => c[0])).toEqual(['breaker_status']);
    expect(await runBreakerCli([], r.io, { rpc: r.rpc })).toBe(2);
    expect(await runBreakerCli(['abrir'], r.io, { rpc: r.rpc })).toBe(2);
    expect(await runBreakerCli(['--help'], r.io, { rpc: r.rpc })).toBe(0);
    expect(USAGE).toContain('único cliente do método breaker_reset');
    expect(confirmed('resetar')).toBe(false);
  });
});

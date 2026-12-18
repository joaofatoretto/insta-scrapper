// CLI do disjuntor (pnpm breaker): "status" mostra o estado; "reset" fecha o disjuntor antes do prazo. O reset é decisão do
// usuário: só roda num terminal interativo (stdin e stdout TTY) e depois de ele digitar a palavra de confirmação. É o único
// cliente do método breaker_reset do daemon; nenhuma tool MCP o chama ou expõe.
import http from 'node:http';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { BREAKER_RESET_CONFIRM, Method, breakerResetResultSchema, breakerStatusResultSchema } from '@insta/shared';
import type { BreakerSnapshot, RpcResponse } from '@insta/shared';
import { readToken, resolveConfigDir, resolvePort } from '@insta/shared/node';

/** O que o usuário digita para confirmar o reset. */
export const CONFIRM_WORD = 'RESETAR';

export const USAGE = [
  'Uso: pnpm breaker <status|reset>',
  '',
  '  status   estado do disjuntor (aberto ou fechado, causa e prazo).',
  '  reset    fecha o disjuntor antes do prazo. Só num terminal interativo, digitando ' + CONFIRM_WORD + ' para confirmar.',
  '',
  'O disjuntor abre sozinho com um sinal de bloqueio do Instagram (429, feedback_required, checkpoint, /challenge/,',
  'aviso na tela) e fecha sozinho no prazo (24 a 48 h). Resetar antes é por sua conta e risco: confira no Instagram que o',
  'bloqueio acabou. O reset também limpa o bloqueio local da extensão, se ela estiver conectada.',
  'Este comando é o único cliente do método breaker_reset do daemon (nenhuma tool do MCP o usa). O método pede só o token e',
  'uma palavra constante (não é segredo): o que reserva o reset a você é este terminal e a confirmação digitada.',
].join('\n');

export interface Tty {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
}

/** O reset só roda com um humano no terminal: stdin e stdout precisam ser TTY (nada de pipe, script ou agente). */
export function resetAllowed(tty: Tty): { ok: true } | { ok: false; reason: string } {
  if (!tty.stdinIsTTY || !tty.stdoutIsTTY) {
    return { ok: false, reason: 'o reset só roda num terminal interativo (stdin e stdout precisam ser um TTY), digitado por você.' };
  }
  return { ok: true };
}

/** A resposta digitada confirma o reset? (exatamente a palavra, sem diferença de espaços nas pontas) */
export function confirmed(answer: string): boolean {
  return answer.trim() === CONFIRM_WORD;
}

export interface BreakerCliIo extends Tty {
  out(line: string): void;
  err(line: string): void;
  /** Pergunta e devolve a linha digitada. */
  ask(question: string): Promise<string>;
}

export type Rpc = (method: string, params?: unknown) => Promise<RpcResponse>;

export function describe(b: BreakerSnapshot): string {
  if (!b.open) return 'disjuntor fechado';
  return 'disjuntor ABERTO: ' + b.code + ' (' + b.source + ') desde ' + new Date(b.openedAt!).toISOString() + ', fecha sozinho em ' +
    new Date(b.closesAt!).toISOString();
}

function httpRpc(port: number, token: string, timeoutMs = 40_000): Rpc {
  return (method, params) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify(params === undefined ? { method } : { method, params });
      const req = http.request(
        {
          host: '127.0.0.1', port, method: 'POST', path: '/rpc', timeout: timeoutMs,
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            try {
              const r = JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse;
              if (typeof r?.ok !== 'boolean') throw new Error('formato');
              resolve(r);
            } catch {
              reject(new Error('Resposta inesperada do daemon (outro programa na porta ' + port + '?).'));
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('O daemon não respondeu a tempo na porta ' + port + '.')));
      req.on('error', (e) => reject(e.message.startsWith('O daemon') ? e : new Error('O daemon não está no ar na porta ' + port + ' (pnpm daemon).')));
      req.end(body);
    });
}

/** Roda a CLI; devolve o código de saída. rpc injetável nos testes. */
export async function runBreakerCli(argv: string[], io: BreakerCliIo, deps: { env?: NodeJS.ProcessEnv; rpc?: Rpc } = {}): Promise<number> {
  const cmd = argv[0];
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || argv.length > 1 || (cmd !== 'status' && cmd !== 'reset')) {
    (cmd === '--help' || cmd === '-h' ? io.out : io.err)(USAGE);
    return cmd === '--help' || cmd === '-h' ? 0 : 2;
  }
  if (cmd === 'reset') {
    const allowed = resetAllowed(io);
    if (!allowed.ok) {
      io.err('breaker: ' + allowed.reason);
      return 1;
    }
  }
  try {
    let rpc = deps.rpc;
    if (!rpc) {
      const env = deps.env ?? process.env;
      const token = readToken(resolveConfigDir(env));
      if (!token) throw new Error('Token não encontrado (rode pnpm daemon uma vez para criá-lo).');
      rpc = httpRpc(resolvePort(env), token);
    }
    const st = await rpc(Method.breaker_status);
    if (!st.ok) throw new Error('breaker_status falhou: ' + st.error.code);
    const status = breakerStatusResultSchema.parse(st.result);
    io.out(describe(status.breaker) + ' (' + status.recentOpens + ' abertura(s) na janela de repetição)');
    if (cmd === 'status') return 0;
    if (!status.breaker.open) io.out('O disjuntor já está fechado; o reset só limpa o bloqueio local da extensão.');
    io.out('Resetar antes do prazo é decisão sua: confira no Instagram que o bloqueio acabou. Insistir durante um bloqueio piora a conta.');
    const answer = await io.ask('Digite ' + CONFIRM_WORD + ' para confirmar: ');
    if (!confirmed(answer)) {
      io.err('breaker: não confirmado; nada mudou.');
      return 1;
    }
    const r = await rpc(Method.breaker_reset, { confirm: BREAKER_RESET_CONFIRM });
    if (!r.ok) throw new Error('breaker_reset falhou: ' + r.error.code);
    const out = breakerResetResultSchema.parse(r.result);
    io.out(
      'disjuntor fechado' + (out.wasOpen ? '' : ' (já estava)') + '; bloqueio local da extensão: ' +
        (out.localGuardCleared ? 'limpo' : 'não limpo (extensão desconectada: rode de novo com ela conectada)') + '.',
    );
    return 0;
  } catch (err) {
    io.err('breaker: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  }
}

// Executado direto (node packages/daemon/dist/breaker-cli.js).
const entry = process.argv[1];
if (entry) {
  let isMain = false;
  try {
    isMain = import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    isMain = false;
  }
  if (isMain) {
    process.exitCode = await runBreakerCli(process.argv.slice(2), {
      stdinIsTTY: process.stdin.isTTY === true,
      stdoutIsTTY: process.stdout.isTTY === true,
      out: (l) => console.log(l),
      err: (l) => console.error(l),
      async ask(q) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await rl.question(q);
        } finally {
          rl.close();
        }
      },
    });
  }
}

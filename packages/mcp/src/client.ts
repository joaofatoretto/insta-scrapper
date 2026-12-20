import type { RpcResponse } from '@insta/shared';
import { readToken } from '@insta/shared/node';

/** Falha antes de haver resposta do daemon (o MCP decide pelo código). */
export class DaemonError extends Error {
  constructor(
    public readonly code: 'DAEMON_DOWN' | 'NO_TOKEN' | 'BAD_REPLY',
    message: string,
    /** O daemon não respondeu no prazo (pode ainda estar trabalhando no pedido). */
    public readonly timedOut = false,
  ) {
    super(message);
  }
}

export interface DaemonClientOptions {
  port: number;
  configDir: string;
  timeoutMs?: number;
}

/** Cliente HTTP do daemon (POST /rpc com o token). O MCP só fala com o daemon por aqui. */
export class DaemonClient {
  constructor(private readonly opts: DaemonClientOptions) {}

  /** opts.timeoutMs: prazo desta chamada (padrão o do cliente, 40 s). */
  async rpc(method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<RpcResponse> {
    const token = readToken(this.opts.configDir);
    if (!token) {
      throw new DaemonError(
        'NO_TOKEN',
        'Token não encontrado em ~/.config/insta/token (ou em INSTA_CONFIG_DIR). Rode pnpm build e depois pnpm daemon uma vez ' +
          'para criá-lo, e cole-o na página de opções da extensão.',
      );
    }
    let res: Response;
    try {
      res = await fetch('http://127.0.0.1:' + this.opts.port + '/rpc', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, ...(params === undefined ? {} : { params }) }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.opts.timeoutMs ?? 40_000),
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new DaemonError('DAEMON_DOWN', 'O daemon não respondeu a tempo na porta ' + this.opts.port + '. Confira se ele está no ar (pnpm daemon).', true);
      }
      throw new DaemonError(
        'DAEMON_DOWN',
        'O daemon não está no ar na porta ' + this.opts.port + ': rode pnpm build e depois pnpm daemon na raiz do projeto (no WSL) e tente de novo.',
      );
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new DaemonError('BAD_REPLY', 'Resposta inesperada do daemon (outro programa na porta ' + this.opts.port + '?).');
    }
    const r = json as RpcResponse | null;
    if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') {
      throw new DaemonError('BAD_REPLY', 'Resposta inesperada do daemon (outro programa na porta ' + this.opts.port + '?).');
    }
    return r;
  }
}

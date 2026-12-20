// Cliente do /rpc para as CLIs (pnpm breaker, pnpm insta): POST em 127.0.0.1 com o token. Nunca loga params nem resultado.
import http from 'node:http';
import type { RpcResponse } from '@insta/shared';

export type Rpc = (method: string, params?: unknown) => Promise<RpcResponse>;

/** Mensagem de quando o daemon não responde na porta (o que as CLIs mostram). */
export const daemonDownMessage = (port: number): string => 'O daemon não está no ar na porta ' + port + ' (pnpm daemon).';

/** POST /rpc com o token; erro de conexão vira "O daemon não está no ar..." e o prazo, "O daemon não respondeu a tempo...". */
export function httpRpc(port: number, token: string, timeoutMs = 40_000): Rpc {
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
      req.on('error', (e) => reject(e.message.startsWith('O daemon') ? e : new Error(daemonDownMessage(port))));
      req.end(body);
    });
}


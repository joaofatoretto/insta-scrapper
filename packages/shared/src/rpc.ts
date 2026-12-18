import { z } from 'zod';
import { errorSchema } from './errors';
import type { ProtocolError } from './errors';

// HTTP do daemon -----------------------------------------------------------------
// POST /rpc com Authorization: Bearer <token>, corpo { method, params? }.
// Resposta sempre { ok: true, result } ou { ok: false, error: { code, message } }, qualquer que seja o status HTTP.

/** Nome de método: minúsculas, dígitos e _ (cabe em log sem risco de levar conteúdo). */
export const METHOD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export const rpcRequestSchema = z.object({
  method: z.string().regex(METHOD_NAME_PATTERN),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export const rpcOkResponseSchema = z.object({ ok: z.literal(true), result: z.unknown() });
export const rpcErrResponseSchema = z.object({ ok: z.literal(false), error: errorSchema });
export const rpcResponseSchema = z.union([rpcOkResponseSchema, rpcErrResponseSchema]);

export type RpcOk<T = unknown> = { ok: true; result: T };
export type RpcErr = { ok: false; error: ProtocolError };
export type RpcResponse<T = unknown> = RpcOk<T> | RpcErr;

export function rpcOk<T>(result: T): RpcOk<T> {
  return { ok: true, result };
}
export function rpcErr(code: string, message: string, extra: { retryAt?: number } = {}): RpcErr {
  return { ok: false, error: { code, message, ...(extra.retryAt !== undefined ? { retryAt: extra.retryAt } : {}) } };
}

/** GET /health: sem token e sem dados, só se o daemon está no ar e se a extensão está conectada. */
export const healthResponseSchema = z.object({ ok: z.literal(true), extensionConnected: z.boolean() });
export type HealthResponse = z.infer<typeof healthResponseSchema>;

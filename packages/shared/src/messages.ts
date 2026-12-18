import { z } from 'zod';
import { errorSchema } from './errors';

// Mensagens do WebSocket entre daemon e extensão ------------------------------------
// Ordem: a extensão abre o socket e manda auth; o daemon responde auth_ok (ou fecha com 4001/4003);
// depois o daemon manda request e a extensão responde response com o mesmo id; a extensão manda keepalive.

export const authMessageSchema = z.object({
  type: z.literal('auth'),
  token: z.string().min(1).max(256),
  /** PROTOCOL_VERSION da extensão. */
  version: z.string().min(1).max(16),
});
export const authOkMessageSchema = z.object({
  type: z.literal('auth_ok'),
  /** PROTOCOL_VERSION do daemon. */
  version: z.string().min(1).max(16),
});
export const requestMessageSchema = z.object({
  type: z.literal('request'),
  id: z.string().min(1).max(64),
  method: z.string().min(1).max(64),
  params: z.unknown().optional(),
});
export const responseOkMessageSchema = z.object({
  type: z.literal('response'),
  id: z.string().min(1).max(64),
  ok: z.literal(true),
  result: z.unknown().optional(),
});
export const responseErrMessageSchema = z.object({
  type: z.literal('response'),
  id: z.string().min(1).max(64),
  ok: z.literal(false),
  error: errorSchema,
});
export const responseMessageSchema = z.union([responseOkMessageSchema, responseErrMessageSchema]);
export const keepaliveMessageSchema = z.object({ type: z.literal('keepalive') });

/** Mensagens que a extensão envia ao daemon. */
export const extensionMessageSchema = z.union([
  authMessageSchema,
  responseOkMessageSchema,
  responseErrMessageSchema,
  keepaliveMessageSchema,
]);
/** Mensagens que o daemon envia à extensão. */
export const daemonMessageSchema = z.union([authOkMessageSchema, requestMessageSchema]);

export type AuthMessage = z.infer<typeof authMessageSchema>;
export type AuthOkMessage = z.infer<typeof authOkMessageSchema>;
export type RequestMessage = z.infer<typeof requestMessageSchema>;
export type ResponseMessage = z.infer<typeof responseMessageSchema>;
export type KeepaliveMessage = z.infer<typeof keepaliveMessageSchema>;
export type ExtensionMessage = z.infer<typeof extensionMessageSchema>;
export type DaemonMessage = z.infer<typeof daemonMessageSchema>;

export type ParseResult<T> = { success: true; data: T } | { success: false; error: string };

/** Valida uma mensagem (texto JSON ou objeto). O erro nunca inclui o conteúdo da mensagem. */
export function parseWith<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return { success: false, error: 'invalid JSON' };
    }
  }
  const r = schema.safeParse(value);
  return r.success ? { success: true, data: r.data } : { success: false, error: 'invalid message' };
}

export const parseExtensionMessage = (raw: unknown) => parseWith<ExtensionMessage>(extensionMessageSchema, raw);
export const parseDaemonMessage = (raw: unknown) => parseWith<DaemonMessage>(daemonMessageSchema, raw);

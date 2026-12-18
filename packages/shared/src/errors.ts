import { z } from 'zod';

/** Códigos de erro estáveis. O MCP e a extensão decidem pelo código, nunca pelo texto. */
export const ErrorCode = {
  // Instagram e extensão
  /** Nenhuma aba do Instagram aberta no perfil da extensão. */
  NO_IG_TAB: 'NO_IG_TAB',
  /** A aba do Instagram está na tela de login. */
  NOT_LOGGED_IN: 'NOT_LOGGED_IN',
  /** Outra operação já está rodando na aba. */
  BUSY: 'BUSY',
  /** Disjuntor aberto: ações recusadas até o prazo ou reset manual. */
  BLOCKED: 'BLOCKED',
  /** O content script não respondeu na aba. */
  CONTENT_SCRIPT_UNAVAILABLE: 'CONTENT_SCRIPT_UNAVAILABLE',
  /** A extensão respondeu fora do formato esperado. */
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  // Ponte daemon ⇄ extensão
  TIMEOUT: 'TIMEOUT',
  EXTENSION_NOT_CONNECTED: 'EXTENSION_NOT_CONNECTED',
  EXTENSION_DISCONNECTED: 'EXTENSION_DISCONNECTED',
  // HTTP do daemon
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  BAD_REQUEST: 'BAD_REQUEST',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL: 'INTERNAL',
  // Lado do MCP
  /** O daemon não está no ar (rode pnpm daemon). */
  DAEMON_DOWN: 'DAEMON_DOWN',
  /** Arquivo de token ausente (o daemon cria na primeira execução). */
  NO_TOKEN: 'NO_TOKEN',
} as const;
export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Erro no fio. O código é string (não enum) para uma extensão mais nova não quebrar um daemon mais velho;
 * os conhecidos estão em ErrorCode. A mensagem nunca traz conteúdo do Instagram.
 */
export const errorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().max(2_000),
});
export type ProtocolError = z.infer<typeof errorSchema>;

export function isErrorCode(code: string): code is ErrorCodeValue {
  return Object.hasOwn(ErrorCode, code);
}

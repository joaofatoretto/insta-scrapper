import { z } from 'zod';

/**
 * Nomes de todos os métodos do /rpc, num lugar só.
 * Uns o daemon resolve sozinho (ping), outros ele encaminha à extensão (ig_status, reload_extension).
 */
export const Method = {
  /** Resolvido pelo daemon: está no ar e a extensão está conectada? */
  ping: 'ping',
  /** Estado da aba do Instagram (encaminhado à extensão). */
  ig_status: 'ig_status',
  /** A extensão responde e se recarrega lendo os arquivos novos do disco (deploy:win). */
  reload_extension: 'reload_extension',
} as const;
export type MethodName = (typeof Method)[keyof typeof Method];

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(Method, name);
}

/** Métodos sem parâmetros: aceita ausente ou objeto vazio. */
export const noParamsSchema = z.object({}).strict();

// ping (daemon) -----------------------------------------------------------------
export const pingResultSchema = z.object({
  pong: z.literal(true),
  protocolVersion: z.string(),
  extensionConnected: z.boolean(),
});
export type PingResult = z.infer<typeof pingResultSchema>;

// ig_status ---------------------------------------------------------------------
const IG_URL = /^https:\/\/(www\.)?instagram\.com(\/|$)/;

/** URL da aba do Instagram. Só a URL (nunca conteúdo da página) e só de instagram.com. */
export const igUrlSchema = z.string().max(2_048).regex(IG_URL, 'URL fora do instagram.com');

/** O que a extensão responde a ig_status. Campos desconhecidos são descartados. */
export const igTabStatusSchema = z.object({
  tabOpen: z.boolean(),
  loggedIn: z.boolean(),
  /** URL atual da aba do Instagram; null sem aba. */
  url: igUrlSchema.nullable(),
  /** A aba está visível (não minimizada nem em segundo plano: timers e desenho normais). */
  visible: z.boolean(),
});
export type IgTabStatus = z.infer<typeof igTabStatusSchema>;

/** Resultado de ig_status no /rpc: o estado da aba mais se a extensão está conectada ao daemon. */
export const igStatusResultSchema = igTabStatusSchema.extend({
  extensionConnected: z.boolean(),
});
export type IgStatusResult = z.infer<typeof igStatusResultSchema>;

// reload_extension --------------------------------------------------------------
export const reloadExtensionResultSchema = z.object({ reloading: z.literal(true) });
export type ReloadExtensionResult = z.infer<typeof reloadExtensionResultSchema>;

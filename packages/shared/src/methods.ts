import { z } from 'zod';
import {
  NAVIGATE_MAX_TIMEOUT_MS,
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, INSTAGRAM_URL_REGEX, NET_BATCH_MAX_BYTES, NET_DOC_ID_PATTERN, NET_FILTER_MAX_CHARS,
  NET_FRIENDLY_NAME_PATTERN, NET_METHOD_PATTERN, NET_RESPONSES_MAX_LIMIT, NET_WAIT_MAX_TIMEOUT_MS, PAGE_ID_PATTERN,
} from './constants';
import { navigableUrl } from './navigation';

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
  /** Respostas capturadas na aba do Instagram depois de um cursor (encaminhado à extensão; sem tool MCP). */
  net_responses: 'net_responses',
  /** Espera a primeira resposta capturada que case com um filtro (encaminhado à extensão; sem tool MCP). */
  net_wait: 'net_wait',
  /** Leva a aba do Instagram a uma URL como pessoa: clica num link visível da SPA ou usa location (sem tool MCP). */
  navigate: 'navigate',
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
/** URL da aba do Instagram. Só a URL (nunca conteúdo da página) e só de instagram.com. */
export const igUrlSchema = z.string().max(2_048).regex(INSTAGRAM_URL_REGEX, 'URL fora do instagram.com');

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

// Captura de rede: net_responses e net_wait ------------------------------------------------------------------------
// O corpo é conteúdo do Instagram (dado não confiável). Nunca vai para log; só o código que pediu o lê.

export const netKindSchema = z.enum(['fetch', 'xhr']);
const pageIdSchema = z.string().regex(PAGE_ID_PATTERN);
const seqSchema = z.number().int().nonnegative();

/** Uma resposta capturada. seq cresce a cada entrada guardada na página (pageId); body é o texto da resposta. */
export const netEntrySchema = z.object({
  seq: z.number().int().positive(),
  kind: netKindSchema,
  method: z.string().regex(NET_METHOD_PATTERN),
  /** URL como a página pediu, resolvida contra a origem. */
  url: z.string().max(CAPTURE_MAX_URL_CHARS).regex(INSTAGRAM_URL_REGEX),
  status: z.number().int().min(0).max(999),
  docId: z.string().regex(NET_DOC_ID_PATTERN).optional(),
  friendlyName: z.string().regex(NET_FRIENDLY_NAME_PATTERN).optional(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative(),
  body: z.string().max(CAPTURE_MAX_BODY_CHARS),
}).refine((e) => e.endedAt >= e.startedAt, 'endedAt antes de startedAt');
export type NetEntry = z.infer<typeof netEntrySchema>;

/** Contadores do buffer da aba (desde que a página abriu). */
export const netStatsSchema = z.object({
  /** Entradas no buffer agora e a soma dos seus tamanhos (bytes UTF-8 do JSON de cada entrada). */
  count: seqSchema,
  bytes: seqSchema,
  /** Descartadas por teto (as mais antigas saem para caber as novas). */
  dropped: seqSchema,
  /** Recusadas por serem maiores que o teto de uma entrada. */
  rejected: seqSchema,
  /** Puladas pelo hook (corpo grande demais, já consumido ou URL longa demais). */
  skipped: seqSchema,
  /** Mensagens do main world fora do formato (descartadas). */
  invalid: seqSchema,
});
export type NetStats = z.infer<typeof netStatsSchema>;

function compiles(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** Filtro de espera. Todos os campos presentes precisam casar; filtro vazio casa com qualquer resposta. */
export const netFilterSchema = z
  .object({
    /** Prefixo do pathname (ex.: /api/v1/users/). */
    path: z.string().min(1).max(NET_FILTER_MAX_CHARS).startsWith('/').optional(),
    /** Expressão regular testada contra o pathname. */
    pathRegex: z.string().min(1).max(NET_FILTER_MAX_CHARS).refine(compiles, 'regex inválida').optional(),
    docId: z.string().regex(NET_DOC_ID_PATTERN).optional(),
    friendlyName: z.string().regex(NET_FRIENDLY_NAME_PATTERN).optional(),
    /** Método HTTP (maiúsculas ou minúsculas). */
    method: z.string().regex(/^[A-Za-z]{1,16}$/).transform((m) => m.toUpperCase()).optional(),
    kind: netKindSchema.optional(),
  })
  .strict();
export type NetFilter = z.infer<typeof netFilterSchema>;

/** Cursor: entradas com seq > afterSeq. pageId de outra página (navegação completa) zera o cursor. */
export const netResponsesParamsSchema = z
  .object({
    afterSeq: seqSchema.optional(),
    pageId: pageIdSchema.optional(),
    limit: z.number().int().min(1).max(NET_RESPONSES_MAX_LIMIT).optional(),
    maxBytes: z.number().int().min(1).max(NET_BATCH_MAX_BYTES).optional(),
  })
  .strict();
export type NetResponsesParams = z.infer<typeof netResponsesParamsSchema>;

export const netResponsesResultSchema = z.object({
  pageId: pageIdSchema,
  entries: z.array(netEntrySchema).max(NET_RESPONSES_MAX_LIMIT),
  /** Cursor para a próxima chamada (afterSeq). */
  nextSeq: seqSchema,
  /** Ficaram entradas depois deste lote (limite de quantidade ou de bytes). */
  truncated: z.boolean(),
  /** Entradas entre o cursor e a primeira devolvida que já tinham saído do buffer. */
  missed: seqSchema,
  stats: netStatsSchema,
});
export type NetResponsesResult = z.infer<typeof netResponsesResultSchema>;

export const netWaitParamsSchema = z
  .object({
    filter: netFilterSchema,
    /** Prazo total (inclui achar a aba); padrão NET_WAIT_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(NET_WAIT_MAX_TIMEOUT_MS).optional(),
    /** Sem afterSeq: só respostas que chegarem depois do início da espera. */
    afterSeq: seqSchema.optional(),
    pageId: pageIdSchema.optional(),
  })
  .strict();
export type NetWaitParams = z.infer<typeof netWaitParamsSchema>;

export const netWaitResultSchema = z.object({
  pageId: pageIdSchema,
  entry: netEntrySchema,
});
export type NetWaitResult = z.infer<typeof netWaitResultSchema>;

// navigate ----------------------------------------------------------------------------------------------------------

/** URL de destino: só https://www.instagram.com/..., fora de NAVIGATE_BLOCKED_PATHS. */
export const navigateUrlSchema = z.string().max(2_048).refine((u) => navigableUrl(u) !== null, 'URL fora do Instagram ou bloqueada');

export const navigateParamsSchema = z
  .object({
    url: navigateUrlSchema,
    /** Prazo total; padrão NAVIGATE_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(NAVIGATE_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type NavigateParams = z.infer<typeof navigateParamsSchema>;

export const navigateMethodSchema = z.enum(['click', 'location', 'already']);

export const navigateResultSchema = z.object({
  /** click: link visível da SPA; location: location.assign (página nova); already: a aba já estava no destino. */
  method: navigateMethodSchema,
  /** Da ação (clique ou location) até chegar, sem as pausas. */
  ms: z.number().int().nonnegative(),
  /** Tudo, com a escolha da aba e as pausas. */
  totalMs: z.number().int().nonnegative(),
  /** Página onde chegou (cursor da captura: net_responses/net_wait com este pageId). */
  pageId: pageIdSchema,
});
export type NavigateResult = z.infer<typeof navigateResultSchema>;

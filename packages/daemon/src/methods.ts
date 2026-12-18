import {
  ErrorCode, Method, NAVIGATE_DAEMON_MARGIN_MS, NAVIGATE_DEFAULT_TIMEOUT_MS, NET_WAIT_DAEMON_MARGIN_MS, navigateParamsSchema,
  navigateResultSchema, NET_WAIT_DEFAULT_TIMEOUT_MS, PROTOCOL_VERSION, igTabStatusSchema, netResponsesParamsSchema,
  netResponsesResultSchema, netWaitParamsSchema, netWaitResultSchema, noParamsSchema, reloadExtensionResultSchema, rpcErr, rpcOk,
} from '@insta/shared';
import type { IgStatusResult, PingResult, RpcResponse } from '@insta/shared';
import type { z } from 'zod';
import type { ExtensionLink } from './extension-link';

/** O que um método do /rpc pode usar. Sessões futuras somam aqui (banco, jobs, governador, disjuntor). */
export interface MethodContext {
  extension: ExtensionLink;
}

/** Um método do /rpc. Recebe params ainda não validados; devolve sempre um RpcResponse (nunca lança de propósito). */
export type MethodHandler = (params: unknown, ctx: MethodContext) => Promise<RpcResponse> | RpcResponse;

/** Registro de métodos do daemon: uns resolvidos aqui, outros encaminhados à extensão. Método fora daqui é UNKNOWN_METHOD. */
export class MethodRegistry {
  readonly #handlers = new Map<string, MethodHandler>();

  register(name: string, handler: MethodHandler): this {
    if (this.#handlers.has(name)) throw new Error('método já registrado: ' + name);
    this.#handlers.set(name, handler);
    return this;
  }

  has(name: string): boolean {
    return this.#handlers.has(name);
  }

  names(): string[] {
    return [...this.#handlers.keys()];
  }

  async dispatch(name: string, params: unknown, ctx: MethodContext): Promise<RpcResponse> {
    const handler = this.#handlers.get(name);
    if (!handler) return rpcErr(ErrorCode.UNKNOWN_METHOD, 'Método desconhecido.');
    return handler(params, ctx);
  }
}

/** Valida params; sem params conta como objeto vazio. */
export function parseParams<T>(schema: z.ZodType<T>, params: unknown): { ok: true; data: T } | { ok: false; error: RpcResponse } {
  const r = schema.safeParse(params ?? {});
  return r.success ? { ok: true, data: r.data } : { ok: false, error: rpcErr(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos.') };
}

export interface ForwardOptions<P, R> {
  /** Valida os params antes de encaminhar (os validados é que seguem). */
  paramsSchema?: z.ZodType<P>;
  /** Valida o resultado da extensão; fora do formato vira INVALID_RESPONSE. */
  resultSchema?: z.ZodType<R>;
  timeoutMs?: number;
}

/** Método que o daemon só encaminha à extensão, com validação de ida e de volta. */
export function forwardToExtension<P, R>(method: string, options: ForwardOptions<P, R> = {}): MethodHandler {
  return async (params, ctx) => {
    let out: unknown = params;
    if (options.paramsSchema) {
      const p = parseParams(options.paramsSchema, params);
      if (!p.ok) return p.error;
      out = p.data;
    }
    const res = await ctx.extension.request(method, out, options.timeoutMs);
    if (!res.ok || !options.resultSchema) return res;
    const r = options.resultSchema.safeParse(res.result);
    return r.success ? rpcOk(r.data) : rpcErr(ErrorCode.INVALID_RESPONSE, 'A extensão respondeu fora do formato.');
  };
}

/** ping: resolvido pelo daemon, não toca na extensão. */
const ping: MethodHandler = (params, ctx) => {
  const p = parseParams(noParamsSchema, params);
  if (!p.ok) return p.error;
  const result: PingResult = { pong: true, protocolVersion: PROTOCOL_VERSION, extensionConnected: ctx.extension.connected };
  return rpcOk(result);
};

/**
 * ig_status: sem extensão conectada responde o estado (extensionConnected false) em vez de erro;
 * com extensão, encaminha e devolve o que ela disser (inclusive NO_IG_TAB e NOT_LOGGED_IN).
 */
const igStatus: MethodHandler = async (params, ctx) => {
  const p = parseParams(noParamsSchema, params);
  if (!p.ok) return p.error;
  if (!ctx.extension.connected) {
    const offline: IgStatusResult = { extensionConnected: false, tabOpen: false, loggedIn: false, url: null, visible: false };
    return rpcOk(offline);
  }
  const res = await forwardToExtension(Method.ig_status, { resultSchema: igTabStatusSchema })({}, ctx);
  if (!res.ok) return res;
  const tab = res.result as z.infer<typeof igTabStatusSchema>;
  const result: IgStatusResult = { extensionConnected: true, ...tab };
  return rpcOk(result);
};

/**
 * net_wait: encaminha com prazo maior que o da espera (timeoutMs + NET_WAIT_DAEMON_MARGIN_MS), para a extensão responder
 * TIMEOUT antes de o daemon desistir. O resultado traz o corpo da resposta (conteúdo do Instagram): nunca vai para log.
 */
const netWait: MethodHandler = async (params, ctx) => {
  const p = parseParams(netWaitParamsSchema, params);
  if (!p.ok) return p.error;
  const timeoutMs = (p.data.timeoutMs ?? NET_WAIT_DEFAULT_TIMEOUT_MS) + NET_WAIT_DAEMON_MARGIN_MS;
  return forwardToExtension(Method.net_wait, { resultSchema: netWaitResultSchema, timeoutMs })(p.data, ctx);
};

/**
 * navigate: encaminha com prazo maior que o da navegação (timeoutMs + NAVIGATE_DAEMON_MARGIN_MS). A URL é validada
 * (só www.instagram.com, fora dos caminhos bloqueados) e nunca vai para log.
 */
const navigate: MethodHandler = async (params, ctx) => {
  const p = parseParams(navigateParamsSchema, params);
  if (!p.ok) return p.error;
  const timeoutMs = (p.data.timeoutMs ?? NAVIGATE_DEFAULT_TIMEOUT_MS) + NAVIGATE_DAEMON_MARGIN_MS;
  return forwardToExtension(Method.navigate, { resultSchema: navigateResultSchema, timeoutMs })(p.data, ctx);
};

/** Registra os métodos das sessões até aqui. Sessões futuras registram os seus no mesmo registro. */
export function registerBuiltinMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.ping, ping)
    .register(Method.ig_status, igStatus)
    .register(Method.reload_extension, forwardToExtension(Method.reload_extension, {
      paramsSchema: noParamsSchema,
      resultSchema: reloadExtensionResultSchema,
    }))
    // Captura de rede (sessão 1.2): sem tool MCP; quem usa são as tools de leitura das próximas sessões.
    .register(Method.net_responses, forwardToExtension(Method.net_responses, {
      paramsSchema: netResponsesParamsSchema,
      resultSchema: netResponsesResultSchema,
    }))
    .register(Method.net_wait, netWait)
    // Navegação humana (sessão 1.2, T5): sem tool MCP.
    .register(Method.navigate, navigate);
}

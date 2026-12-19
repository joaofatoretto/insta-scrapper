import {
  ErrorCode, Method, NAVIGATE_DAEMON_MARGIN_MS, NAVIGATE_MAX_PACING_MS, breakerResetParamsSchema, detectBlockInResponse,
  detectBlockInUrl, isErrorCode, localGuardResetResultSchema, pageRouteOf, NAVIGATE_DEFAULT_TIMEOUT_MS, NET_WAIT_DAEMON_MARGIN_MS, navigateParamsSchema,
  navigateResultSchema, NET_WAIT_DEFAULT_TIMEOUT_MS, SCROLL_DAEMON_MARGIN_MS, SCROLL_DEFAULT_TIMEOUT_MS, SCROLL_MAX_PACING_MS,
  scrollParamsSchema, scrollResultSchema, SEARCH_BOX_TARGET, SEARCH_TYPE_DAEMON_MARGIN_MS, SEARCH_TYPE_DEFAULT_TIMEOUT_MS,
  SEARCH_TYPE_MAX_PACING_MS, searchTypeParamsSchema, searchTypeResultSchema, PROTOCOL_VERSION, igTabStatusSchema, netResponsesParamsSchema,
  netResponsesResultSchema, netWaitParamsSchema, netWaitResultSchema, noParamsSchema, reloadExtensionResultSchema, rpcErr, rpcOk,
} from '@insta/shared';
import type {
  BreakerResetResult, BreakerStatusResult, IgStatusResult, LimitsResult, NetEntry, NetResponsesResult, NetWaitResult, PingResult, RpcResponse,
} from '@insta/shared';
import type { z } from 'zod';
import type { ExtensionLink } from './extension-link';
import type { Breaker } from './governor/breaker';
import type { EntryScanner } from './scan';
import type { Denial, Governor } from './governor/governor';
import type { Store } from './db/store';
import type { JobQueue } from './jobs/queue';

/** O que um método do /rpc pode usar. Sessões futuras somam aqui (banco, jobs). */
export interface MethodContext {
  extension: ExtensionLink;
  /** Governador de ritmo: toda ação na conta pede licença antes (acquire) e conta o resultado depois (complete). */
  governor: Governor;
  /** Disjuntor: sinais de bloqueio abrem (trip); aberto, o governador recusa tudo com BLOCKED. */
  breaker: Breaker;
  /** Varredura das respostas capturadas (cada uma examinada uma vez). */
  scanner: EntryScanner;
  /** Banco local (sessão 1.5). */
  store: Store;
  /** Fila de jobs (sessão 1.5): start, get, list, cancel, resume, waitForChange. */
  jobs: JobQueue;
  /**
   * Só nas chamadas de um job: aborta quando o job é cancelado ou pausado. O navigate e o scroll o passam ao governor.acquire, para
   * soltar a espera da pausa humana. Pelo /rpc não há signal (nada muda).
   */
  signal?: AbortSignal;
  /** Só nas chamadas de um job: o id dele, para a auditoria ligar as ações ao job. */
  jobId?: string;
}


/** Recusa do governador no fio: o código (BLOCKED, BUDGET_EXHAUSTED...), a mensagem (sem conteúdo) e o retryAt. */
export function denialResponse(d: Denial): RpcResponse {
  return rpcErr(d.code, d.message, d.retryAt !== null ? { retryAt: d.retryAt } : {});
}

/** Resultado de uma ação para o log de auditoria: ok ou um código conhecido (nunca texto vindo da extensão). */
export function outcomeOf(res: RpcResponse): string {
  if (res.ok) return 'ok';
  return isErrorCode(res.error.code) ? res.error.code : 'UNKNOWN';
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
    const offline: IgStatusResult = {
      extensionConnected: false, tabOpen: false, loggedIn: false, url: null, visible: false, breaker: ctx.breaker.snapshot(),
    };
    return rpcOk(offline);
  }
  const res = await forwardToExtension(Method.ig_status, { resultSchema: igTabStatusSchema })({}, ctx);
  if (!res.ok) return res;
  const { block, ...tab } = res.result as z.infer<typeof igTabStatusSchema>;
  // Sinais vistos agora: o aviso na tela ou a URL que o content script mandou, e a URL da aba conferida aqui também.
  try {
    if (block) ctx.breaker.trip(block);
    if (tab.url !== null && detectBlockInUrl(tab.url)) ctx.breaker.trip({ code: 'CHALLENGE_URL', source: 'url' });
  } catch {
    // Breaker.trip não lança; por garantia, o ig_status responde.
  }
  const result: IgStatusResult = { extensionConnected: true, ...tab, breaker: ctx.breaker.snapshot() };
  return rpcOk(result);
};

/** net_responses: encaminha e procura sinais de bloqueio nas entradas (o resultado sai como veio). */
const netResponses: MethodHandler = async (params, ctx) => {
  const res = await forwardToExtension(Method.net_responses, {
    paramsSchema: netResponsesParamsSchema,
    resultSchema: netResponsesResultSchema,
  })(params, ctx);
  if (res.ok) {
    const r = res.result as NetResponsesResult;
    ctx.scanner.scan(r.pageId, r.entries);
  }
  return res;
};

/**
 * net_wait: encaminha com prazo maior que o da espera (timeoutMs + NET_WAIT_DAEMON_MARGIN_MS), para a extensão responder
 * TIMEOUT antes de o daemon desistir. O resultado traz o corpo da resposta (conteúdo do Instagram): nunca vai para log.
 */
const netWait: MethodHandler = async (params, ctx) => {
  const p = parseParams(netWaitParamsSchema, params);
  if (!p.ok) return p.error;
  const timeoutMs = (p.data.timeoutMs ?? NET_WAIT_DEFAULT_TIMEOUT_MS) + NET_WAIT_DAEMON_MARGIN_MS;
  const res = await forwardToExtension(Method.net_wait, { resultSchema: netWaitResultSchema, timeoutMs })(p.data, ctx);
  if (res.ok) {
    const r = res.result as NetWaitResult;
    ctx.scanner.scan(r.pageId, [r.entry]);
  }
  return res;
};

/**
 * navigate: conta um page_view no governador (espera a pausa humana até NAVIGATE_MAX_PACING_MS; recusa = o erro do
 * governador, sem chegar à extensão) e encaminha com prazo maior que o da navegação (timeoutMs + NAVIGATE_DAEMON_MARGIN_MS).
 * A URL é validada (só www.instagram.com, fora dos caminhos bloqueados) e nunca vai para log: o alvo registrado é o tipo
 * de página (pageRouteOf).
 */
const navigate: MethodHandler = async (params, ctx) => {
  const p = parseParams(navigateParamsSchema, params);
  if (!p.ok) return p.error;
  // Sem extensão não há navegação: não gasta orçamento nem pausa.
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const grant = await ctx.governor.acquire('page_view', {
    target: pageRouteOf(p.data.url),
    maxWaitMs: NAVIGATE_MAX_PACING_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  const timeoutMs = (p.data.timeoutMs ?? NAVIGATE_DEFAULT_TIMEOUT_MS) + NAVIGATE_DAEMON_MARGIN_MS;
  let res: RpcResponse | undefined;
  try {
    res = await forwardToExtension(Method.navigate, { resultSchema: navigateResultSchema, timeoutMs })(p.data, ctx);
    return res;
  } finally {
    ctx.governor.complete(grant, res ? outcomeOf(res) : ErrorCode.INTERNAL);
  }
};

/**
 * scroll: conta um list_scroll no governador (espera a pausa humana até SCROLL_MAX_PACING_MS; recusa = o erro do governador,
 * sem chegar à extensão) e encaminha com prazo maior que o da rolagem (timeoutMs + SCROLL_DAEMON_MARGIN_MS). O alvo
 * registrado é o tipo de lista (profile_grid, profile_reels), nunca a URL. Uma extensão anterior à 2.2 responde
 * UNKNOWN_METHOD (a licença fica contada e completada com esse código).
 */
const scroll: MethodHandler = async (params, ctx) => {
  const p = parseParams(scrollParamsSchema, params);
  if (!p.ok) return p.error;
  // Sem extensão não há rolagem: não gasta orçamento nem pausa.
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const grant = await ctx.governor.acquire('list_scroll', {
    target: p.data.target,
    maxWaitMs: SCROLL_MAX_PACING_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  const timeoutMs = (p.data.timeoutMs ?? SCROLL_DEFAULT_TIMEOUT_MS) + SCROLL_DAEMON_MARGIN_MS;
  let res: RpcResponse | undefined;
  try {
    res = await forwardToExtension(Method.scroll, { resultSchema: scrollResultSchema, timeoutMs })(p.data, ctx);
    return res;
  } finally {
    ctx.governor.complete(grant, res ? outcomeOf(res) : ErrorCode.INTERNAL);
  }
};

/**
 * search_type: conta um page_view no governador (espera a pausa humana até SEARCH_TYPE_MAX_PACING_MS; recusa = o erro do
 * governador, sem chegar à extensão) e encaminha com prazo maior que o da digitação (timeoutMs + SEARCH_TYPE_DAEMON_MARGIN_MS).
 * O alvo registrado é só 'search_box': o texto digitado nunca vai para log nem auditoria. Uma extensão anterior à 2.4
 * responde UNKNOWN_METHOD (a licença fica contada e completada com esse código).
 */
const searchType: MethodHandler = async (params, ctx) => {
  const p = parseParams(searchTypeParamsSchema, params);
  if (!p.ok) return p.error;
  // Sem extensão não há digitação: não gasta orçamento nem pausa.
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const grant = await ctx.governor.acquire('page_view', {
    target: SEARCH_BOX_TARGET,
    maxWaitMs: SEARCH_TYPE_MAX_PACING_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  const timeoutMs = (p.data.timeoutMs ?? SEARCH_TYPE_DEFAULT_TIMEOUT_MS) + SEARCH_TYPE_DAEMON_MARGIN_MS;
  let res: RpcResponse | undefined;
  try {
    res = await forwardToExtension(Method.search_type, { resultSchema: searchTypeResultSchema, timeoutMs })(p.data, ctx);
    return res;
  } finally {
    ctx.governor.complete(grant, res ? outcomeOf(res) : ErrorCode.INTERNAL);
  }
};

/** limits: uso e o que falta de cada orçamento, horário ativo, descanso e disjuntor (tool ig_limits). Só números e códigos. */
const limits: MethodHandler = (params, ctx) => {
  const p = parseParams(noParamsSchema, params);
  if (!p.ok) return p.error;
  const l = ctx.governor.limits();
  const result: LimitsResult = { at: l.at, classes: l.classes, activeHours: l.activeHours, rest: l.rest, breaker: ctx.breaker.snapshot() };
  return rpcOk(result);
};

/** breaker_status: o estado do disjuntor (para a CLI pnpm breaker status). */
const breakerStatus: MethodHandler = (params, ctx) => {
  const p = parseParams(noParamsSchema, params);
  if (!p.ok) return p.error;
  const result: BreakerStatusResult = { breaker: ctx.breaker.snapshot(), recentOpens: ctx.breaker.recentOpens() };
  return rpcOk(result);
};

/**
 * breaker_reset: SÓ para a CLI do usuário (packages/daemon/src/breaker-cli.ts, pnpm breaker reset), que exige um terminal
 * interativo e uma confirmação digitada. Nenhuma tool MCP chama este método nem o expõe. Fecha o disjuntor e pede à
 * extensão, se conectada, que limpe o bloqueio local dela (local_guard_reset).
 */
const breakerReset: MethodHandler = async (params, ctx) => {
  const p = parseParams(breakerResetParamsSchema, params);
  if (!p.ok) return p.error;
  const { wasOpen } = ctx.breaker.reset();
  let localGuardCleared = false;
  if (ctx.extension.connected) {
    const r = await forwardToExtension(Method.local_guard_reset, { paramsSchema: noParamsSchema, resultSchema: localGuardResetResultSchema })({}, ctx);
    localGuardCleared = r.ok;
  }
  const result: BreakerResetResult = { wasOpen, localGuardCleared };
  return rpcOk(result);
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
    .register(Method.net_responses, netResponses)
    .register(Method.net_wait, netWait)
    // Navegação humana (sessão 1.2, T5): sem tool MCP.
    .register(Method.navigate, navigate)
    // Rolagem humana (sessão 2.2): sem tool MCP; quem usa é o job de posts.
    .register(Method.scroll, scroll)
    // Digitação na busca (sessão 2.4): sem tool MCP; quem usa é o job de busca.
    .register(Method.search_type, searchType)
    // Governador e disjuntor (sessão 1.4): limits alimenta a tool ig_limits; breaker_reset é só da CLI do usuário.
    .register(Method.limits, limits)
    .register(Method.breaker_status, breakerStatus)
    .register(Method.breaker_reset, breakerReset);
}

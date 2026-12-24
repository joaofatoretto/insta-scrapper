import {
  DIRECT_CALL_MARGIN_MS, DIRECT_CALL_MAX_PACING_MS, DIRECT_CALL_TIMEOUT_MS, classifyDirectResponse, directCallParamsSchema,
  directCallResultSchema, directStatusResultSchema,
  ErrorCode, Method, NAVIGATE_DAEMON_MARGIN_MS, NAVIGATE_MAX_PACING_MS, breakerResetParamsSchema, detectBlockInResponse,
  detectBlockInUrl, isErrorCode, localGuardResetResultSchema, pageRouteOf, NAVIGATE_DEFAULT_TIMEOUT_MS, NET_WAIT_DAEMON_MARGIN_MS, navigateParamsSchema,
  navigateResultSchema, NET_RESPONSES_MAX_LIMIT, NET_WAIT_DEFAULT_TIMEOUT_MS, SCROLL_DAEMON_MARGIN_MS, SCROLL_DEFAULT_TIMEOUT_MS, SCROLL_MAX_PACING_MS,
  scrollClassOf, scrollParamsSchema, scrollResultSchema, CONNECTIONS_DEFAULT_TIMEOUT_MS, CONNECTION_KINDS, CONNECTION_TARGETS, connectionsOpenParamsSchema, connectionsOpenResultSchema, LIKES_DEFAULT_TIMEOUT_MS, LIKES_TARGET, likesOpenParamsSchema, likesOpenResultSchema, REPLIES_DEFAULT_TIMEOUT_MS, REPLIES_TARGET, repliesOpenParamsSchema, repliesOpenResultSchema, SEARCH_BOX_TARGET, SEARCH_TYPE_DAEMON_MARGIN_MS, SEARCH_TYPE_DEFAULT_TIMEOUT_MS,
  SEARCH_TYPE_MAX_PACING_MS, searchTypeParamsSchema, searchTypeResultSchema, SEARCH_OPEN_DAEMON_MARGIN_MS, SEARCH_OPEN_DEFAULT_TIMEOUT_MS,
  SEARCH_OPEN_MAX_PACING_MS, SEARCH_RESULTS_TARGET, searchOpenParamsSchema, searchOpenResultSchema, PROTOCOL_VERSION, igTabStatusSchema, netResponsesParamsSchema,
  netResponsesResultSchema, netWaitParamsSchema, netWaitResultSchema, noParamsSchema, reloadExtensionResultSchema, rpcErr, rpcOk,
} from '@insta/shared';
import type {
  ActionClass, AudienceWeights, ErrorCodeValue, BlockCode, DirectCallParams, DirectCallResult,
  BreakerResetResult, BreakerStatusResult, CustomerProfile, IgStatusResult, LimitsResult, NetEntry, NetResponsesResult, NetWaitResult, PingResult, RpcResponse, Typing,
} from '@insta/shared';
import type { z } from 'zod';
import type { AuditInput } from './audit';
import type { ExtensionLink } from './extension-link';
import type { Breaker } from './governor/breaker';
import type { EntryScanner } from './scan';
import type { AcquireOptions, Denial, Governor, Grant } from './governor/governor';
import type { Store } from './db/store';
import type { JobQueue } from './jobs/queue';
import type { CampaignScheduler } from './campaigns/scheduler';
import type { InboxMemory } from './inbox/memory';
import { enrichDenial } from './people/budget';
import { connectionsBudget, connectionsDenial, peopleRead } from './people/connections-budget';
import type { VideoScriptContext } from './video-script/method';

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
   * soltar a espera da pausa humana (também search_type e direct_call). Pelo /rpc não há signal (nada muda).
   */
  signal?: AbortSignal;
  /** Só nas chamadas de um job: o id dele, para a auditoria ligar as ações ao job. */
  jobId?: string;
  /** Exportação para o video-script (sessão 3.2): a pasta dele (da config), a biblioteca e o conversor de imagens. */
  videoScript?: VideoScriptContext;
  /** Um likes_open mudou o coração de um post (LIKE_CHANGED, sessão 4.2): nenhum outro sai até o daemon reiniciar. */
  likesHalt: { on: boolean };
  /** Um connections_open mudou um botão de seguir ou abriu outro diálogo (sessão 4.3): nenhuma lista de seguidores ou de seguindo abre nem rola até o daemon reiniciar. */
  connectionsHalt: { code: ErrorCodeValue | null };
  /** Um gesto destas listas saiu desde a última carga: a página pode ter respostas que ninguém leu, e elas contam no teto de pessoas. */
  connectionsUnread: { on: boolean };
  /** Escreve uma linha na auditoria (só a lista branca dela é gravada). */
  audit(input: AuditInput): void;
  /** Pesos da audiência engajada com curtidas (sessão 4.2), do config.json. */
  audienceWeights: AudienceWeights;
  /** Perfil de cliente da nota de aderência (sessão 4.5), lido do config.json a cada chamada; null = não configurado. Lança CustomerProfileError. */
  customerProfile?: () => CustomerProfile | null;
  /** Ritmo da digitação (sessão 6.1), lido do config.json a cada chamada. Lança OutreachConfigError. */
  typing: () => Typing;
  /** Agendador das campanhas (sessão 6.2): avisar de uma mudança, e o que o próximo envio espera. */
  campaigns?: CampaignScheduler;
  /** O que se leu do inbox (sessão 6.3): só em memória. */
  inbox: InboxMemory;
  /** Prazo dos leads frios em dias (sessão 5.1), lido do config.json a cada chamada; ausente = o padrão. Lança LeadsConfigError. */
  leadRetentionDays?: () => number;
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
export const igStatus: MethodHandler = async (params, ctx) => {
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

/** Cada resposta nova de uma lista de seguidores ou de seguindo conta no teto de pessoas do dia, venha de onde vier o pedido. */
const countPeople = (ctx: MethodContext) => (e: NetEntry): void => {
  const line = peopleRead(e, ctx.jobId);
  if (line !== null) ctx.audit(line);
};

/** net_responses: encaminha e procura sinais de bloqueio nas entradas (o resultado sai como veio). */
export const netResponses: MethodHandler = async (params, ctx) => {
  const res = await forwardToExtension(Method.net_responses, {
    paramsSchema: netResponsesParamsSchema,
    resultSchema: netResponsesResultSchema,
  })(params, ctx);
  if (res.ok) {
    const r = res.result as NetResponsesResult;
    ctx.scanner.scan(r.pageId, r.entries, countPeople(ctx));
  }
  return res;
};

/** Lê (e conta) o que sobrou no buffer de uma página que abriu ou rolou uma lista de seguidores ou de seguindo, antes de sair dela. */
async function countUnread(ctx: MethodContext): Promise<void> {
  if (!ctx.connectionsUnread.on) return;
  let cursor: { afterSeq: number; pageId?: string } = { afterSeq: 0 };
  for (let more = true; more; ) {
    const res = await netResponses({ ...cursor, limit: NET_RESPONSES_MAX_LIMIT }, ctx);
    if (!res.ok) return;
    const r = res.result as NetResponsesResult;
    more = r.truncated && r.nextSeq > cursor.afterSeq;
    cursor = { afterSeq: r.nextSeq, pageId: r.pageId };
  }
  ctx.connectionsUnread.on = false;
}

/**
 * net_wait: encaminha com prazo maior que o da espera (timeoutMs + NET_WAIT_DAEMON_MARGIN_MS), para a extensão responder
 * TIMEOUT antes de o daemon desistir. O resultado traz o corpo da resposta (conteúdo do Instagram): nunca vai para log.
 */
export const netWait: MethodHandler = async (params, ctx) => {
  const p = parseParams(netWaitParamsSchema, params);
  if (!p.ok) return p.error;
  const timeoutMs = (p.data.timeoutMs ?? NET_WAIT_DEFAULT_TIMEOUT_MS) + NET_WAIT_DAEMON_MARGIN_MS;
  const res = await forwardToExtension(Method.net_wait, { resultSchema: netWaitResultSchema, timeoutMs })(p.data, ctx);
  if (res.ok) {
    const r = res.result as NetWaitResult;
    ctx.scanner.scan(r.pageId, [r.entry], countPeople(ctx));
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
  await countUnread(ctx);
  // Teto próprio do enriquecimento (sessão 4.5), antes do orçamento de page_view, que vale do mesmo jeito.
  const full = enrichDenial(ctx.store, ctx.governor.config, ctx.jobId);
  if (full) return full;
  // Um job de seguidores ou de seguindo com o teto do dia cheio nem abre o perfil (sessão 4.3).
  if (CONNECTION_KINDS.some((k) => k === (ctx.jobId === undefined ? undefined : ctx.store.getJob(ctx.jobId)?.type))) {
    const stop = connectionsStop(ctx, true);
    if (stop) return stop;
  }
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
 * scroll: conta um list_scroll no governador, ou, nas listas de seguidores e seguindo, um connections_scroll, com o teto de pessoas delas (espera a pausa humana até SCROLL_MAX_PACING_MS; recusa = o erro do governador,
 * sem chegar à extensão) e encaminha com prazo maior que o da rolagem (timeoutMs + SCROLL_DAEMON_MARGIN_MS). O alvo
 * registrado é o tipo de lista (profile_grid, profile_reels), nunca a URL. Uma extensão anterior à 2.2 responde
 * UNKNOWN_METHOD (a licença fica contada e completada com esse código).
 */
const scroll: MethodHandler = async (params, ctx) => {
  const p = parseParams(scrollParamsSchema, params);
  if (!p.ok) return p.error;
  // Sem extensão não há rolagem: não gasta orçamento nem pausa.
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const cls = scrollClassOf(p.data.target);
  if (cls === 'connections_scroll') {
    const stop = connectionsStop(ctx, false);
    if (stop) return stop;
  }
  const grant = await acquireList(ctx, cls, {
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
 * replies_open (sessão 4.1): conta um list_scroll no governador, como o scroll (abrir as respostas é fazer a lista baixar mais), e
 * encaminha. O alvo registrado é só 'comment_replies': o post e o comentário nunca vão para log nem auditoria. Uma extensão
 * anterior à 4.1 responde UNKNOWN_METHOD.
 */
const repliesOpen: MethodHandler = (params, ctx) => {
  const p = parseParams(repliesOpenParamsSchema, params);
  return p.ok
    ? listClick(ctx, REPLIES_TARGET, Method.replies_open, { resultSchema: repliesOpenResultSchema, timeoutMs: p.data.timeoutMs ?? REPLIES_DEFAULT_TIMEOUT_MS }, p.data)
    : p.error;
};

/**
 * likes_open (sessão 4.2): abre a lista de quem curtiu o post aberto na aba; conta e encaminha como replies_open. O alvo registrado é só
 * 'likes_list'. Não é uma curtida: nenhuma licença 'like' é pedida nem gasta. LIKE_CHANGED para este método em todos os jobs. Uma extensão anterior à 4.2 responde UNKNOWN_METHOD.
 */
const likesOpen: MethodHandler = async (params, ctx) => {
  const p = parseParams(likesOpenParamsSchema, params);
  if (!p.ok) return p.error;
  if (ctx.likesHalt.on) {
    return rpcErr(ErrorCode.LIKE_CHANGED, 'Um likes_open anterior mudou o coração de um post: nenhum outro sai até o usuário conferir e reiniciar o daemon. Nada foi clicado.');
  }
  const timeoutMs = p.data.timeoutMs ?? LIKES_DEFAULT_TIMEOUT_MS;
  const res = await listClick(ctx, LIKES_TARGET, Method.likes_open, { resultSchema: likesOpenResultSchema, timeoutMs }, p.data);
  if (!res.ok && res.error.code === ErrorCode.LIKE_CHANGED) ctx.likesHalt.on = true;
  return res;
};

/**
 * A licença de um gesto de lista. Em connections_scroll, o teto de gestos do dia cheio é CONNECTIONS_DAY_LIMIT, como o de pessoas (o job pausa e
 * diz quando continuar, em vez de esperar sozinho); o teto por hora continua sendo BUDGET_EXHAUSTED.
 */
async function acquireList(ctx: MethodContext, cls: 'list_scroll' | 'connections_scroll', opts: AcquireOptions): Promise<Grant | Denial> {
  const r = await ctx.governor.acquire(cls, opts);
  if (cls === 'list_scroll') return r;
  if (r.ok) ctx.connectionsUnread.on = true;
  else if (r.code === ErrorCode.BUDGET_EXHAUSTED && ctx.governor.limits().classes.connections_scroll.day.remaining === 0) return { ...r, code: ErrorCode.CONNECTIONS_DAY_LIMIT };
  return r;
}

/** Por que nenhuma lista de seguidores ou de seguindo abre nem rola agora (a parada depois de um clique suspeito, ou o teto de pessoas); null = pode. */
function connectionsStop(ctx: MethodContext, opening: boolean): RpcResponse | null {
  if (ctx.connectionsHalt.code !== null) {
    return rpcErr(ctx.connectionsHalt.code, 'Um connections_open anterior mudou um botão de seguir ou abriu outro diálogo: nenhuma lista abre até o usuário conferir e reiniciar o daemon. Nada foi clicado.');
  }
  return connectionsDenial(ctx.store, ctx.governor.config, opening);
}

/**
 * connections_open (sessão 4.3): abre a lista de seguidores ou de seguindo do perfil aberto na aba. Um connections_scroll, com o alvo da
 * lista na auditoria (nunca o handle), depois do teto de pessoas do dia. Não segue ninguém: nenhuma licença 'follow' é pedida nem gasta.
 * FOLLOW_CHANGED ou UNEXPECTED_DIALOG para estas listas em todos os jobs. Uma extensão anterior à 4.3 responde UNKNOWN_METHOD.
 */
const connectionsOpen: MethodHandler = async (params, ctx) => {
  const p = parseParams(connectionsOpenParamsSchema, params);
  if (!p.ok) return p.error;
  const stop = connectionsStop(ctx, true);
  if (stop) return stop;
  const opts = { resultSchema: connectionsOpenResultSchema, timeoutMs: p.data.timeoutMs ?? CONNECTIONS_DEFAULT_TIMEOUT_MS };
  const res = await listClick(ctx, CONNECTION_TARGETS[p.data.list], Method.connections_open, opts, p.data, 'connections_scroll');
  const code = res.ok ? null : ([ErrorCode.FOLLOW_CHANGED, ErrorCode.UNEXPECTED_DIALOG] as const).find((c) => c === res.error.code);
  if (code) ctx.connectionsHalt.code = code;
  return res;
};

/** Um clique que faz uma lista baixar mais: um gesto da classe cls no governador e o pedido à extensão, com o prazo dela mais a folga. */
async function listClick(
  ctx: MethodContext, target: string, method: string, opts: { resultSchema: typeof repliesOpenResultSchema; timeoutMs: number }, data: unknown,
  cls: Extract<ActionClass, 'list_scroll' | 'connections_scroll'> = 'list_scroll',
): Promise<RpcResponse> {
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const grant = await acquireList(ctx, cls, {
    target,
    maxWaitMs: SCROLL_MAX_PACING_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  let res: RpcResponse | undefined;
  try {
    res = await forwardToExtension(method, { ...opts, timeoutMs: opts.timeoutMs + SCROLL_DAEMON_MARGIN_MS })(data, ctx);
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

/**
 * search_open (sessão 2.7): da caixa (texto já digitado) à página de resultados com um gesto de pessoa. inspect só conta o
 * que a tela oferece: não toca no Instagram, então não passa pelo governador (nenhum page_view, nenhuma linha de auditoria).
 * link, enter e auto abrem uma página: um page_view com o alvo 'search_results' (espera a pausa humana até
 * SEARCH_OPEN_MAX_PACING_MS; recusa = o erro do governador, sem chegar à extensão), encaminhado com prazo maior que o da
 * abertura (timeoutMs + SEARCH_OPEN_DAEMON_MARGIN_MS). O texto nunca vai para log nem auditoria. Uma extensão anterior à 2.7
 * responde UNKNOWN_METHOD (a licença fica contada e completada com esse código).
 */
const searchOpen: MethodHandler = async (params, ctx) => {
  const p = parseParams(searchOpenParamsSchema, params);
  if (!p.ok) return p.error;
  // Sem extensão não há gesto nem leitura: não gasta orçamento nem pausa.
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const timeoutMs = (p.data.timeoutMs ?? SEARCH_OPEN_DEFAULT_TIMEOUT_MS) + SEARCH_OPEN_DAEMON_MARGIN_MS;
  const forward = () => forwardToExtension(Method.search_open, { resultSchema: searchOpenResultSchema, timeoutMs })(p.data, ctx);
  if (p.data.how === 'inspect') return forward();
  const grant = await ctx.governor.acquire('page_view', {
    target: SEARCH_RESULTS_TARGET,
    maxWaitMs: SEARCH_OPEN_MAX_PACING_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  let res: RpcResponse | undefined;
  try {
    res = await forward();
    return res;
  } finally {
    ctx.governor.complete(grant, res ? outcomeOf(res) : ErrorCode.INTERNAL);
  }
};

/** Prazo de direct_status (não toca no Instagram: a extensão só pergunta ao hook da página se há modelo). */
export const DIRECT_STATUS_TIMEOUT_MS = 10_000;

/** Resultado ok de direct_call para quem chama (o job 'post'): o corpo é conteúdo do Instagram e nunca vai para log. */
export interface DirectCallOk {
  kind: DirectCallParams['kind'];
  status: 200;
  body: string;
}

/**
 * Há modelo vivo para o kind? Pergunta direct_status à extensão; erro (extensão anterior à 2.6 = UNKNOWN_METHOD, TIMEOUT,
 * desconexão) ou resposta fora do formato contam como não.
 */
async function directReady(ctx: MethodContext, kind: DirectCallParams['kind']): Promise<boolean> {
  try {
    const res = await ctx.extension.request(Method.direct_status, {}, DIRECT_STATUS_TIMEOUT_MS);
    if (!res.ok) return false;
    const r = directStatusResultSchema.safeParse(res.result);
    return r.success && r.data.ready[kind] === true;
  } catch {
    return false;
  }
}

/** Sinal de bloqueio numa chamada direta: abre o disjuntor na hora (origem network) e responde BLOCKED, sem nova tentativa. */
function directBlocked(ctx: MethodContext, code: BlockCode): RpcResponse {
  let closesAt: number | null = null;
  try {
    closesAt = ctx.breaker.trip({ code, source: 'network' }).closesAt;
  } catch {
    // Breaker.trip não lança; por garantia, a resposta é BLOCKED de qualquer jeito.
  }
  return rpcErr(ErrorCode.BLOCKED, 'Sinal de bloqueio na chamada direta (' + code + '): disjuntor aberto, nenhuma nova tentativa.', closesAt !== null ? { retryAt: closesAt } : {});
}

/**
 * direct_call (sessão 2.6): a aba refaz, de dentro da página, um pedido que a página mesma fez (o modelo); só o alvo muda.
 * Sem método MCP: quem usa é o job 'post'. Nesta ordem:
 * 1) params (kind e alvo); sem extensão = EXTENSION_NOT_CONNECTED; disjuntor aberto = BLOCKED sem tocar na extensão;
 * 2) direct_status: sem modelo vivo para o kind (ou extensão anterior à 2.6, ou erro) = NO_TEMPLATE, sem gastar licença (o
 *    modelo ainda pode vencer durante a pausa humana: aí a licença fica gasta e a extensão responde NO_TEMPLATE sem chamar);
 * 3) licença direct_call do governador (o alvo auditado é o kind, nunca o shortcode nem o id; espera a pausa humana até
 *    DIRECT_CALL_MAX_PACING_MS; page_view e direct_call somam nos tetos de page_view);
 * 4) encaminha com prazo DIRECT_CALL_TIMEOUT_MS + 4 x DIRECT_CALL_MARGIN_MS e valida o resultado;
 * 5) blocked = disjuntor aberto na hora e BLOCKED; ok = o corpo é conferido de novo aqui (classifyDirectResponse) e, com sinal,
 *    também abre o disjuntor; failed com status 0 (o pedido saiu e não voltou) = TIMEOUT; outro failed = DIRECT_CALL_FAILED.
 *    Nunca uma nova tentativa automática;
 * 6) a licença é sempre completada (auditoria), com o resultado.
 * O corpo devolvido (ok) é conteúdo do Instagram: nunca vai para log nem auditoria.
 */
const directCall: MethodHandler = async (params, ctx) => {
  const p = parseParams(directCallParamsSchema, params);
  if (!p.ok) return p.error;
  if (!ctx.extension.connected) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');
  const b = ctx.breaker.status();
  if (b.open) return rpcErr(ErrorCode.BLOCKED, 'Disjuntor aberto (' + b.code + '): nenhuma chamada direta até ' + new Date(b.closesAt).toISOString() + '.', { retryAt: b.closesAt });
  const { kind } = p.data;
  if (!(await directReady(ctx, kind))) {
    return rpcErr(ErrorCode.NO_TEMPLATE, 'A página ainda não fez o pedido que a chamada direta refaria: nada foi chamado.');
  }
  const grant = await ctx.governor.acquire('direct_call', {
    target: kind,
    maxWaitMs: DIRECT_CALL_MAX_PACING_MS,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  let res: RpcResponse | undefined;
  try {
    // Folga maior que o pior caso da extensão (escolha da aba, status, prazo do hook, guarda local): o daemon não desiste antes de
    // a página responder (revisão da sessão 2.6).
    const fwd = await ctx.extension.request(Method.direct_call, p.data, DIRECT_CALL_TIMEOUT_MS + 4 * DIRECT_CALL_MARGIN_MS);
    if (!fwd.ok) {
      res = fwd;
      return res;
    }
    const r = directCallResultSchema.safeParse(fwd.result);
    if (!r.success || r.data.kind !== kind) {
      res = rpcErr(ErrorCode.INVALID_RESPONSE, 'A extensão respondeu fora do formato.');
      return res;
    }
    const out: DirectCallResult = r.data;
    if (out.outcome === 'blocked') {
      res = directBlocked(ctx, out.block);
      return res;
    }
    if (out.outcome === 'failed' && out.status === 0) {
      // O pedido saiu e não voltou (rede, redirecionamento para outra origem): resultado desconhecido. Quem chama não insiste.
      res = rpcErr(ErrorCode.TIMEOUT, 'A chamada direta saiu e não teve resposta legível (status 0): resultado desconhecido, nenhuma nova tentativa.');
      return res;
    }
    if (out.outcome === 'failed') {
      res = rpcErr(ErrorCode.DIRECT_CALL_FAILED, 'A chamada direta voltou sem dados úteis (status ' + out.status + ', ' + out.reason + '): volte para a leitura pela tela.');
      return res;
    }
    // Conferência do daemon: o mesmo classificador sobre o corpo (lado seguro mesmo se a extensão errar).
    const verdict = classifyDirectResponse({ status: 200, finalPath: null, sameOrigin: true, contentType: 'application/json', body: out.body });
    if (verdict.outcome === 'blocked') {
      res = directBlocked(ctx, verdict.block);
      return res;
    }
    if (verdict.outcome === 'failed') {
      res = rpcErr(ErrorCode.DIRECT_CALL_FAILED, 'A chamada direta voltou sem dados úteis (' + verdict.reason + '): volte para a leitura pela tela.');
      return res;
    }
    const result: DirectCallOk = { kind, status: 200, body: out.body };
    res = rpcOk(result);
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
  const result: LimitsResult = { at: l.at, classes: l.classes, activeHours: l.activeHours, rest: l.rest, breaker: ctx.breaker.snapshot(), connections: connectionsBudget(ctx.store, ctx.governor.config) };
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
    // Respostas de um comentário (sessão 4.1): sem tool MCP; quem usa é o job de comentários.
    .register(Method.replies_open, repliesOpen)
    .register(Method.likes_open, likesOpen)
    // Seguidores e seguindo (sessão 4.3): sem tool MCP; quem usa são os jobs followers e following.
    .register(Method.connections_open, connectionsOpen)
    // Digitação na busca (sessão 2.4): sem tool MCP; quem usa é o job de busca.
    .register(Method.search_type, searchType)
    // Da caixa à página de resultados (sessão 2.7): sem tool MCP; quem usa é o job de busca.
    .register(Method.search_open, searchOpen)
    // Chamada direta (sessão 2.6): sem tool MCP; quem usa é o job 'post'. direct_status só pergunta (nada toca no Instagram).
    .register(Method.direct_status, forwardToExtension(Method.direct_status, {
      paramsSchema: noParamsSchema,
      resultSchema: directStatusResultSchema,
      timeoutMs: DIRECT_STATUS_TIMEOUT_MS,
    }))
    .register(Method.direct_call, directCall)
    // Governador e disjuntor (sessão 1.4): limits alimenta a tool ig_limits; breaker_reset é só da CLI do usuário.
    .register(Method.limits, limits)
    .register(Method.breaker_status, breakerStatus)
    .register(Method.breaker_reset, breakerReset);
}

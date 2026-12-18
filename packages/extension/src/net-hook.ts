// Hook de rede no main world: observa fetch e XMLHttpRequest da página e copia as respostas de interesse
// (/graphql/query, /api/graphql, /api/v1/ da própria origem), sem mudar nada do que a página vê.
//
// Transparência:
// - fetch vira um Proxy do original: o trap chama o original e devolve EXATAMENTE a promise que ele devolveu. Só para URL
//   de interesse (decidido pela URL, antes de clonar) um .then anexado em paralelo clona a Response e lê o clone em
//   segundo plano, com teto: passou do teto, cancela o ramo do clone (o da página segue inteiro). Esse .then é anexado antes
//   de a página receber a promise, então roda antes de ela consumir o corpo.
// - XHR: Proxies em open, setRequestHeader e send guardam método, URL, friendly name e corpo num WeakMap privado; no send de
//   URL de interesse entra um ouvinte de loadend (addEventListener original, once) que só lê responseText/response. Reabrir
//   o objeto (open) tira o ouvinte pendente; um segundo send com outro pendente não põe outro.
// - Nada em window além das funções trocadas (mesmo descritor); estado só em closures e WeakMaps. Function.prototype.toString
//   vira um Proxy que devolve o texto do original para os wrappers (e para si mesmo).
// - Tudo do hook em try/catch: um erro do hook nunca quebra a página nem a chamada original.
// - Nada que a página possa trocar é chamado na hora da captura: funções nativas de objetos da página (then, clone, body,
//   getReader, getters de Response/Request/Headers/XHR, addEventListener) são capturadas na instalação, e os intrínsecos
//   (RegExp exec, String.prototype.*, JSON, getters de URL, WeakMap) vêm de intrinsics.ts. Handlers de Proxy, opções e as
//   entradas têm protótipo nulo (getters em Object.prototype não as veem).
// Diferenças conhecidas, pequenas:
// - o .then do hook marca a promise do fetch como tratada (uma rejeição de fetch de interesse que a página ignore não gera
//   unhandledrejection);
// - erros síncronos (ex.: Illegal invocation) passam por um frame do Proxy no stack;
// - Function.prototype.toString de outro realm (um iframe da mesma origem) aplicado ao fetch trocado devolve
//   'function () { [native code] }', sem o nome: a troca do toString só vale no frame principal (o hook só roda nele);
// - XHR com responseType 'json': o hook serializa o objeto da página como os handlers dela o deixaram (getters ou toJSON
//   que a página tenha posto nele rodam). Trade-off aceito: o objeto e os dados já são da página.
import {
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, NET_DOC_ID_PATTERN, NET_FRIENDLY_NAME_PATTERN, NET_METHOD_PATTERN,
} from '@insta/shared/constants';
import {
  SafeURL, SafeWeakMap, apply, createNull, defineProperty, endsWith, getOwnPropertyDescriptor, getPrototypeOf, hasOwn, isArray,
  isInstanceOf, jsonParse, jsonStringify, lower, max, objectKeys, reTest, startsWith, trimStart, upper, urlHref, urlOrigin,
  urlPathname, urlSearch, wmapDelete, wmapGet, wmapSet,
} from './intrinsics';
import type { CapturedResponse } from './net-validate';

/** Caminhos de interesse. Terminado em / = prefixo; senão o caminho exato ou seguido de /. */
export const CAPTURE_PATH_PREFIXES = ['/graphql/query', '/api/graphql', '/api/v1/'] as const;
/** Header com o friendly name da query GraphQL. */
export const FRIENDLY_NAME_HEADER = 'x-fb-friendly-name';
/** Campos do corpo (e da query string) com doc_id e friendly name. */
export const DOC_ID_FIELD = 'doc_id';
export const FRIENDLY_NAME_FIELD = 'fb_api_req_friendly_name';
/** Corpo de requisição maior que isto não é examinado atrás de doc_id. */
const MAX_PARSED_REQUEST_BODY = 64 * 1024;
/** Tipos que não são texto: nem lidos. */
const BINARY_TYPE = /^\s*(image|video|audio|font)\//i;

type AnyFn = (...args: any[]) => any;
type Ctor = abstract new (...args: any[]) => any;
const noop = () => {};

/** URL absoluta de interesse? Mesma origem e caminho na lista. Função pura (o filtro decide antes de clonar). */
export function isCaptureUrl(url: string, origin: string): boolean {
  let u: URL;
  try {
    u = new SafeURL(url);
  } catch {
    return false;
  }
  if (urlOrigin(u) !== origin) return false;
  const path = urlPathname(u);
  for (let i = 0; i < CAPTURE_PATH_PREFIXES.length; i++) {
    const p: string = CAPTURE_PATH_PREFIXES[i]!;
    if (endsWith(p, '/') ? startsWith(path, p) : path === p || startsWith(path, p + '/')) return true;
  }
  return false;
}

function find(obj: object | null | undefined, key: string): PropertyDescriptor | undefined {
  for (let o = obj; o; o = getPrototypeOf(o)) {
    const d = getOwnPropertyDescriptor(o, key);
    if (d) return d;
  }
  return undefined;
}
const getterOf = (proto: object | undefined, key: string): AnyFn | undefined => find(proto, key)?.get;
const methodOf = (proto: object | undefined, key: string): AnyFn | undefined => {
  const v = find(proto, key)?.value;
  return typeof v === 'function' ? v : undefined;
};

/** Lê uma propriedade própria de dados sem disparar getters nem proxies de get (sem efeito colateral para a página). */
function dataProp(obj: unknown, key: string): unknown {
  if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return undefined;
  const d = getOwnPropertyDescriptor(obj, key);
  return d && hasOwn(d, 'value') ? d.value : undefined;
}

/** O que o hook usa de um window (o da página no navegador; um montado à mão nos testes). */
export interface HookWindow {
  location: { href: string };
  URL: typeof URL;
  URLSearchParams?: typeof URLSearchParams;
  Function: { prototype: object };
  Promise?: { prototype: object };
  fetch?: unknown;
  Request?: Ctor;
  Response?: Ctor;
  Headers?: Ctor;
  FormData?: Ctor;
  XMLHttpRequest?: Ctor;
  EventTarget?: { prototype: object };
  ReadableStream?: Ctor;
  ReadableStreamDefaultReader?: Ctor;
  TextDecoder?: Ctor;
}

/** Funções nativas capturadas na instalação. */
export interface Natives {
  URL: typeof URL;
  URLSearchParams?: typeof URLSearchParams;
  uspGet?: AnyFn;
  Request?: Ctor;
  requestUrl?: AnyFn;
  requestMethod?: AnyFn;
  requestHeaders?: AnyFn;
  Headers?: Ctor;
  headersGet?: AnyFn;
  FormData?: Ctor;
  formDataGet?: AnyFn;
  urlHref?: AnyFn;
}

export function captureNatives(win: Omit<HookWindow, 'location' | 'Function'>): Natives {
  const n = createNull<Natives>();
  n.URL = win.URL;
  n.URLSearchParams = win.URLSearchParams;
  n.uspGet = methodOf(win.URLSearchParams?.prototype, 'get');
  n.Request = win.Request;
  n.requestUrl = getterOf(win.Request?.prototype, 'url');
  n.requestMethod = getterOf(win.Request?.prototype, 'method');
  n.requestHeaders = getterOf(win.Request?.prototype, 'headers');
  n.Headers = win.Headers;
  n.headersGet = methodOf(win.Headers?.prototype, 'get');
  n.FormData = win.FormData;
  n.formDataGet = methodOf(win.FormData?.prototype, 'get');
  n.urlHref = getterOf(win.URL.prototype, 'href');
  return n;
}

/** Valor de um header em Headers, array de pares ou objeto (sem disparar getters). */
export function headerValue(src: unknown, name: string, n: Natives): string | undefined {
  if (src === null || src === undefined) return undefined;
  if (isInstanceOf(src, n.Headers) && n.headersGet) {
    const v = apply(n.headersGet, src, [name]);
    return typeof v === 'string' ? v : undefined;
  }
  if (isArray(src)) {
    const len = dataProp(src, 'length');
    for (let i = 0; typeof len === 'number' && i < len && i < 1_000; i++) {
      const pair = dataProp(src, '' + i);
      if (!isArray(pair)) continue;
      const k = dataProp(pair, '0');
      const v = dataProp(pair, '1');
      if (typeof k === 'string' && lower(k) === name && typeof v === 'string') return v;
    }
    return undefined;
  }
  if (typeof src === 'object') {
    const keys = objectKeys(src);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (lower(k) !== name) continue;
      const v = dataProp(src, k);
      if (typeof v === 'string') return v;
    }
  }
  return undefined;
}

interface GraphqlIds {
  docId?: string;
  friendlyName?: string;
}

/** doc_id e friendly name de um corpo string (urlencoded ou JSON), URLSearchParams ou FormData. Nunca lê um stream. */
export function bodyIds(body: unknown, n: Natives): GraphqlIds {
  const out = createNull<GraphqlIds>();
  const take = (doc: unknown, name: unknown) => {
    if (typeof doc === 'string') out.docId = doc;
    else if (typeof doc === 'number') out.docId = '' + doc;
    if (typeof name === 'string') out.friendlyName = name;
  };
  if (typeof body === 'string') {
    if (body.length > MAX_PARSED_REQUEST_BODY) return out;
    if (startsWith(trimStart(body), '{')) {
      try {
        const j: unknown = jsonParse(body);
        take(dataProp(j, DOC_ID_FIELD), dataProp(j, FRIENDLY_NAME_FIELD));
      } catch {
        // não é JSON
      }
      return out;
    }
    if (n.URLSearchParams && n.uspGet) {
      const p = new n.URLSearchParams(body);
      take(apply(n.uspGet, p, [DOC_ID_FIELD]), apply(n.uspGet, p, [FRIENDLY_NAME_FIELD]));
    }
    return out;
  }
  if (isInstanceOf(body, n.URLSearchParams) && n.uspGet) {
    take(apply(n.uspGet, body, [DOC_ID_FIELD]), apply(n.uspGet, body, [FRIENDLY_NAME_FIELD]));
  } else if (isInstanceOf(body, n.FormData) && n.formDataGet) {
    take(apply(n.formDataGet, body, [DOC_ID_FIELD]), apply(n.formDataGet, body, [FRIENDLY_NAME_FIELD]));
  }
  return out;
}

export interface RequestInfo {
  url: string;
  method: string;
  docId?: string;
  friendlyName?: string;
}

/** Resultado de examinar uma requisição: fora do filtro (null), de interesse mas impossível de guardar ('skip'), ou os dados. */
export type Examined = RequestInfo | null | 'skip';

const validDocId = (v: unknown): string | undefined => (typeof v === 'string' && reTest(NET_DOC_ID_PATTERN, v) ? v : undefined);
const validName = (v: unknown): string | undefined => (typeof v === 'string' && reTest(NET_FRIENDLY_NAME_PATTERN, v) ? v : undefined);

/**
 * Examina uma requisição sem consumir nada: URL (resolvida contra base), método e, se a URL for de interesse, doc_id e
 * friendly name (header > corpo > query string; doc_id: corpo > query string). Nunca lê o corpo de um Request.
 * O resultado tem protótipo nulo.
 */
export function examineRequest(
  input: { url: unknown; method: unknown; headers: unknown; body: unknown },
  base: string,
  origin: string,
  n: Natives,
): Examined {
  let rawUrl: string;
  if (typeof input.url === 'string') rawUrl = input.url;
  else if (isInstanceOf(input.url, n.URL) && n.urlHref) rawUrl = apply(n.urlHref, input.url, []) as string;
  else return null;
  let abs: URL;
  try {
    abs = new SafeURL(rawUrl, base);
  } catch {
    return null;
  }
  const href = urlHref(abs);
  if (!isCaptureUrl(href, origin)) return null;
  if (href.length > CAPTURE_MAX_URL_CHARS) return 'skip';
  const method = typeof input.method === 'string' ? upper(input.method) : 'GET';
  if (!reTest(NET_METHOD_PATTERN, method)) return 'skip';
  const ids = bodyIds(input.body, n);
  let docId = validDocId(ids.docId);
  let friendlyName = validName(headerValue(input.headers, FRIENDLY_NAME_HEADER, n)) ?? validName(ids.friendlyName);
  const search = urlSearch(abs);
  if ((docId === undefined || friendlyName === undefined) && search && n.URLSearchParams && n.uspGet) {
    const q = new n.URLSearchParams(search);
    docId ??= validDocId(apply(n.uspGet, q, [DOC_ID_FIELD]));
    friendlyName ??= validName(apply(n.uspGet, q, [FRIENDLY_NAME_FIELD]));
  }
  const info = createNull<RequestInfo>();
  info.url = href;
  info.method = method;
  if (docId !== undefined) info.docId = docId;
  if (friendlyName !== undefined) info.friendlyName = friendlyName;
  return info;
}

/** Argumentos de fetch(input, init) para examineRequest, sem consumir nada (init lido só por propriedades de dados). */
export function examineFetchArgs(args: readonly unknown[], base: string, origin: string, n: Natives): Examined {
  const input = args.length > 0 ? args[0] : undefined;
  const init = args.length > 1 ? args[1] : undefined;
  let url: unknown = input;
  let method: unknown;
  let headers: unknown;
  if (isInstanceOf(input, n.Request)) {
    if (!n.requestUrl) return null;
    url = apply(n.requestUrl, input, []);
    method = n.requestMethod ? apply(n.requestMethod, input, []) : undefined;
    headers = n.requestHeaders ? apply(n.requestHeaders, input, []) : undefined;
  }
  const initMethod = dataProp(init, 'method');
  const initHeaders = dataProp(init, 'headers');
  const req = createNull<{ url: unknown; method: unknown; headers: unknown; body: unknown }>();
  req.url = url;
  req.method = initMethod !== undefined ? initMethod : method;
  req.headers = initHeaders !== undefined ? initHeaders : headers;
  // Corpo de um Request nunca é lido (consumiria); só o init.body.
  req.body = dataProp(init, 'body');
  return examineRequest(req, base, origin, n);
}

/** Entrada capturada com protótipo nulo (getters da página em Object.prototype não a veem). */
function makeEntry(
  kind: 'fetch' | 'xhr',
  info: RequestInfo,
  ids: GraphqlIds,
  status: number,
  startedAt: number,
  endedAt: number,
  body: string,
): CapturedResponse {
  const e = createNull<CapturedResponse>();
  e.kind = kind;
  e.method = info.method;
  e.url = info.url;
  e.status = status;
  if (ids.docId !== undefined) e.docId = ids.docId;
  if (ids.friendlyName !== undefined) e.friendlyName = ids.friendlyName;
  e.startedAt = startedAt;
  e.endedAt = max(startedAt, endedAt);
  e.body = body;
  return e;
}

export interface NetHookOptions {
  /** Origem das URLs de interesse (https://www.instagram.com). */
  origin: string;
  onResponse(response: CapturedResponse): void;
  /** Uma resposta de interesse não foi guardada (grande demais, corpo já consumido, URL longa demais). */
  onSkipped?(): void;
  maxBodyChars?: number;
  now?: () => number;
}

export interface NetHookStats {
  captured: number;
  skipped: number;
  /** Exceções dentro do hook (engolidas). */
  errors: number;
}

export interface NetHookHandle {
  readonly stats: NetHookStats;
  /** Desfaz as trocas (só para testes: em produção o hook fica até a página fechar). */
  uninstall(): void;
}

interface XhrState {
  method: string;
  url: string;
  /** Da query string (open). */
  queryDocId?: string;
  queryFriendlyName?: string;
  /** Do header x-fb-friendly-name (setRequestHeader). */
  headerFriendlyName?: string;
}

/** Proxy com handler de protótipo nulo (sem traps herdados de Object.prototype) que só intercepta apply. */
function applyHandler(trap: (target: AnyFn, thisArg: unknown, args: unknown[]) => unknown): ProxyHandler<AnyFn> {
  const handler = createNull<ProxyHandler<AnyFn>>();
  handler.apply = trap;
  return handler;
}

/** Instala o hook no window dado. Nunca lança: o que não der para trocar fica como está. */
export function installNetHook(win: HookWindow, opts: NetHookOptions): NetHookHandle {
  const stats: NetHookStats = { captured: 0, skipped: 0, errors: 0 };
  const restores: (() => void)[] = [];
  const handle: NetHookHandle = {
    stats,
    uninstall() {
      for (let i = restores.length - 1; i >= 0; i--) {
        try {
          restores[i]!();
        } catch {
          // ignora
        }
      }
      restores.length = 0;
    },
  };
  try {
    install(win, opts, stats, restores);
  } catch {
    stats.errors++;
  }
  return handle;
}

function install(win: HookWindow, opts: NetHookOptions, stats: NetHookStats, restores: (() => void)[]): void {
  // Tudo o que vem de opts e de win é lido aqui, na instalação (antes dos scripts da página).
  const n = captureNatives(win);
  const origin = opts.origin;
  const onResponse = opts.onResponse;
  const onSkipped = opts.onSkipped;
  const max_ = opts.maxBodyChars ?? CAPTURE_MAX_BODY_CHARS;
  const now = opts.now ?? Date.now;
  const promiseThen = methodOf(win.Promise?.prototype ?? Promise.prototype, 'then')!;
  const location = win.location;
  const base = () => location.href;
  const wrappers = new SafeWeakMap<object, AnyFn>();

  const guard = (fn: () => void) => {
    try {
      fn();
    } catch {
      stats.errors++;
    }
  };
  const skip = () => {
    stats.skipped++;
    if (onSkipped) guard(() => onSkipped());
  };
  const emit = (r: CapturedResponse) => {
    stats.captured++;
    guard(() => onResponse(r));
  };

  /** Troca obj[key] (onde quer que esteja na cadeia de protótipos) por um Proxy, mantendo o descritor. */
  const swap = (obj: object | undefined, key: string, handler: ProxyHandler<AnyFn>): void => {
    for (let owner = obj; owner; owner = getPrototypeOf(owner)) {
      const desc = getOwnPropertyDescriptor(owner, key);
      if (!desc) continue;
      if (typeof desc.value !== 'function') return;
      const original = desc.value as AnyFn;
      const proxy = new Proxy(original, handler);
      wmapSet(wrappers, proxy, original);
      defineProperty(owner, key, { ...desc, value: proxy });
      const target = owner;
      restores.push(() => defineProperty(target, key, desc));
      return;
    }
  };

  // Function.prototype.toString: o texto do original para os wrappers (inclusive para o próprio Proxy do toString).
  swap(
    win.Function.prototype,
    'toString',
    applyHandler((target, thisArg, args) => {
      const original = wmapGet(wrappers, thisArg);
      return apply(target, original !== undefined ? original : thisArg, args);
    }),
  );

  // fetch ---------------------------------------------------------------------------------------------------------
  const R = win.Response;
  const rp = R?.prototype as object | undefined;
  const responseType = getterOf(rp, 'type');
  const responseStatus = getterOf(rp, 'status');
  const responseHeaders = getterOf(rp, 'headers');
  const responseBodyUsed = getterOf(rp, 'bodyUsed');
  const responseBody = getterOf(rp, 'body');
  const responseClone = methodOf(rp, 'clone');
  const responseText = methodOf(rp, 'text');
  const getReader = methodOf(win.ReadableStream?.prototype, 'getReader');
  const readerRead = methodOf(win.ReadableStreamDefaultReader?.prototype, 'read');
  const readerCancel = methodOf(win.ReadableStreamDefaultReader?.prototype, 'cancel');
  const TD = win.TextDecoder as (new (label?: string) => object) | undefined;
  const decode = methodOf(win.TextDecoder?.prototype, 'decode');
  const streamOpts = createNull<{ stream: boolean }>();
  streamOpts.stream = true;

  /**
   * Lê o corpo do clone com teto: em pedaços, decodificando como o text() (UTF-8); passou de max caracteres, cancela o
   * ramo do clone (o ramo da página não é afetado) e conta como skipped. Sem leitor nativo, cai para text() inteiro.
   */
  const readBody = (clone: object, done: (body: string) => void) => {
    const stream = responseBody ? apply(responseBody, clone, []) : undefined;
    if (stream === null) return done('');
    if (!stream || !getReader || !readerRead || !readerCancel || !TD || !decode) {
      apply(promiseThen, apply(responseText!, clone, []), [
        (body: unknown) =>
          guard(() => {
            if (typeof body !== 'string') return;
            if (body.length > max_) return skip();
            done(body);
          }),
        noop,
      ]);
      return;
    }
    const reader = apply(getReader, stream, []);
    const decoder = new TD('utf-8');
    let text = '';
    const cancel = () => {
      try {
        apply(promiseThen, apply(readerCancel, reader, []), [noop, noop]);
      } catch {
        // já fechado
      }
    };
    const step = (): void => {
      apply(promiseThen, apply(readerRead, reader, []), [
        (res: { done?: unknown; value?: unknown }) => {
          try {
            if (res.done === true) {
              text += apply(decode, decoder, []) as string;
              if (text.length > max_) return skip();
              return done(text);
            }
            text += apply(decode, decoder, [res.value, streamOpts]) as string;
            if (text.length > max_) {
              cancel();
              return skip();
            }
            step();
          } catch {
            stats.errors++;
            cancel();
          }
        },
        noop, // corpo interrompido (abort, rede): nada a guardar
      ]);
    };
    step();
  };

  const readResponse = (res: unknown, info: RequestInfo, startedAt: number) => {
    if (!R || !isInstanceOf(res, R) || !responseType || !responseStatus || !responseHeaders || !responseBodyUsed) return;
    if (!responseClone || !responseText || !n.headersGet) return;
    const type = apply(responseType, res, []);
    if (type === 'opaque' || type === 'opaqueredirect' || type === 'error') return;
    const headers = apply(responseHeaders, res, []);
    const ct = apply(n.headersGet, headers, ['content-type']);
    if (typeof ct === 'string' && reTest(BINARY_TYPE, ct)) return;
    const cl = apply(n.headersGet, headers, ['content-length']);
    if (typeof cl === 'string' && +cl > max_) return skip();
    if (apply(responseBodyUsed, res, [])) return skip();
    const status = apply(responseStatus, res, []) as number;
    const clone = apply(responseClone, res, []);
    readBody(clone, (body) => emit(makeEntry('fetch', info, info, status, startedAt, now(), body)));
  };

  if (typeof win.fetch === 'function') {
    swap(
      win as object,
      'fetch',
      applyHandler((target, thisArg, args) => {
        const promise = apply(target, thisArg, args);
        guard(() => {
          const info = examineFetchArgs(args, base(), origin, n);
          if (info === null) return;
          if (info === 'skip') return skip();
          const startedAt = now();
          apply(promiseThen, promise, [(res: unknown) => guard(() => readResponse(res, info, startedAt)), noop]);
        });
        return promise;
      }),
    );
  }

  // XMLHttpRequest ------------------------------------------------------------------------------------------------
  const X = win.XMLHttpRequest;
  const xp = X?.prototype as object | undefined;
  const addEventListener = methodOf(win.EventTarget?.prototype, 'addEventListener');
  const removeEventListener = methodOf(win.EventTarget?.prototype, 'removeEventListener');
  if (!xp || !addEventListener || !removeEventListener) return;
  const xhrStatus = getterOf(xp, 'status');
  const xhrResponseType = getterOf(xp, 'responseType');
  const xhrResponseText = getterOf(xp, 'responseText');
  const xhrResponse = getterOf(xp, 'response');
  const xhrGetResponseHeader = methodOf(xp, 'getResponseHeader');
  if (!xhrStatus || !xhrResponseType || !xhrResponseText || !xhrResponse || !xhrGetResponseHeader) return;
  const states = new SafeWeakMap<object, XhrState>();
  const onceOpts = createNull<AddEventListenerOptions>();
  onceOpts.once = true;
  /** Ouvinte de loadend ainda pendente em cada XHR (para tirá-lo se a página reabrir o objeto antes do fim). */
  const pendingListeners = new SafeWeakMap<object, () => void>();
  const listen = (xhr: object, fn: () => void) => {
    apply(addEventListener, xhr, ['loadend', fn, onceOpts]);
    wmapSet(pendingListeners, xhr, fn);
  };
  const dropPending = (xhr: object): (() => void) | undefined => {
    const fn = wmapGet(pendingListeners, xhr);
    if (fn) {
      wmapDelete(pendingListeners, xhr);
      apply(removeEventListener, xhr, ['loadend', fn]);
    }
    return fn;
  };

  const onDone = (xhr: object, st: XhrState, ids: GraphqlIds, startedAt: number) => {
    const status = apply(xhrStatus, xhr, []) as number;
    if (status === 0) return; // abortada ou erro de rede
    const ct = apply(xhrGetResponseHeader, xhr, ['content-type']);
    if (typeof ct === 'string' && reTest(BINARY_TYPE, ct)) return;
    const rt = apply(xhrResponseType, xhr, []);
    let body: string;
    if (rt === '' || rt === 'text') {
      const cl = apply(xhrGetResponseHeader, xhr, ['content-length']);
      if (typeof cl === 'string' && +cl > max_) return skip();
      body = apply(xhrResponseText, xhr, []) as string;
    } else if (rt === 'json') {
      const v = apply(xhrResponse, xhr, []);
      if (v === null || v === undefined) return;
      // Objeto da página: getters ou toJSON dela podem rodar aqui (trade-off documentado no cabeçalho).
      body = jsonStringify(v);
    } else {
      return; // blob, arraybuffer, document: não é o JSON que interessa
    }
    if (typeof body !== 'string') return;
    if (body.length > max_) return skip();
    emit(makeEntry('xhr', st, ids, status, startedAt, now(), body));
  };

  swap(
    xp,
    'open',
    applyHandler((target, xhr, args) => {
      // open() num XHR em andamento aborta a requisição sem disparar loadend: o ouvinte antigo ficaria preso e
      // dispararia no loadend da próxima, com o corpo de outra URL. Sai antes de qualquer outra coisa.
      let dropped: (() => void) | undefined;
      guard(() => {
        dropped = dropPending(xhr as object);
      });
      let result: unknown;
      try {
        result = apply(target, xhr, args);
      } catch (err) {
        // open recusado: a requisição anterior segue; o ouvinte dela volta.
        if (dropped) {
          const fn = dropped;
          guard(() => listen(xhr as object, fn));
        }
        throw err;
      }
      guard(() => {
        wmapDelete(states, xhr as object);
        const req = createNull<{ url: unknown; method: unknown; headers: unknown; body: unknown }>();
        req.url = args.length > 1 ? args[1] : undefined;
        req.method = args.length > 0 ? args[0] : undefined;
        const info = examineRequest(req, base(), origin, n);
        if (info === null) return;
        if (info === 'skip') return skip();
        const st = createNull<XhrState>();
        st.method = info.method;
        st.url = info.url;
        if (info.docId !== undefined) st.queryDocId = info.docId;
        if (info.friendlyName !== undefined) st.queryFriendlyName = info.friendlyName;
        wmapSet(states, xhr as object, st);
      });
      return result;
    }),
  );

  swap(
    xp,
    'setRequestHeader',
    applyHandler((target, xhr, args) => {
      const result = apply(target, xhr, args);
      guard(() => {
        const st = wmapGet(states, xhr);
        const name = args.length > 0 ? args[0] : undefined;
        const value = args.length > 1 ? args[1] : undefined;
        if (st && typeof name === 'string' && lower(name) === FRIENDLY_NAME_HEADER && typeof value === 'string') {
          if (reTest(NET_FRIENDLY_NAME_PATTERN, value)) st.headerFriendlyName = value;
        }
      });
      return result;
    }),
  );

  swap(
    xp,
    'send',
    applyHandler((target, xhr, args) => {
      let listener: (() => void) | undefined;
      guard(() => {
        const st = wmapGet(states, xhr);
        if (!st) return;
        // Já há um send em andamento (este vai lançar InvalidStateError): não mexe no ouvinte dele.
        if (wmapGet(pendingListeners, xhr) !== undefined) return;
        // Mesma prioridade do fetch: friendly name do header > corpo > query string; doc_id do corpo > query string.
        const body = bodyIds(args.length > 0 ? args[0] : undefined, n);
        const docId = validDocId(body.docId) ?? st.queryDocId;
        const friendlyName = st.headerFriendlyName ?? validName(body.friendlyName) ?? st.queryFriendlyName;
        const ids = createNull<GraphqlIds>();
        if (docId !== undefined) ids.docId = docId;
        if (friendlyName !== undefined) ids.friendlyName = friendlyName;
        const startedAt = now();
        const target_ = xhr as object;
        const fn = () => {
          guard(() => {
            if (wmapGet(pendingListeners, target_) === fn) wmapDelete(pendingListeners, target_);
            onDone(target_, st, ids, startedAt);
          });
        };
        listen(target_, fn);
        listener = fn;
      });
      try {
        return apply(target, xhr, args);
      } catch (err) {
        if (listener) {
          const fn = listener;
          guard(() => {
            if (wmapGet(pendingListeners, xhr) === fn) dropPending(xhr as object);
          });
        }
        throw err;
      }
    }),
  );
}

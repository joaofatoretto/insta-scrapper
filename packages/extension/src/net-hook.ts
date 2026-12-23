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
//
// Nomes do pedido (sessão 2.6, T1): cada captura leva request { headers, fields?, variables? }, só NOMES: os cabeçalhos que
// a página pôs (setRequestHeader; no fetch, init.headers ou os do Request, lidos sem getters, com o keys() nativo de Headers),
// em minúsculas, sem repetidos e ordenados; os campos de um corpo urlencoded, URLSearchParams ou FormData, na ordem; as chaves
// de primeiro nível de variables (corpo > query string). Só nomes no padrão (NET_HEADER_NAME_PATTERN, NET_FIELD_NAME_PATTERN),
// até NET_REQUEST_NAMES_MAX por lista. Valores nunca saem daqui, com uma exceção (sessão 4.4): o id numérico da conta nas consultas
// de NET_TARGET_VARIABLES (contas sugeridas e aba de marcados), cuja resposta não diz de quem é. Só dígitos (targetId).
//
// Chamada direta (sessão 2.6, T2): refazer, de dentro da página, um pedido que a própria página fez neste documento.
// - Modelos (só no fechamento do hook, nunca emitidos nem postos em objeto que a página alcance): um XHR assíncrono da página,
//   mesma origem, que terminou com status 200 (loadend), há até DIRECT_TEMPLATE_MAX_AGE_MS; o mais recente substitui o anterior.
//   post_shortcode: POST num caminho de DIRECT_GRAPHQL_PATHS, friendly name (header > corpo > query) DIRECT_POST_QUERY, corpo
//   string urlencoded até DIRECT_TEMPLATE_MAX_BODY_CHARS com um só campo variables cujo JSON é objeto com shortcode válido, e
//   esse shortcode aparece uma vez só no segmento cru variables=... (shortcode só tem caracteres não reservados: aparece
//   literal). media_comments: GET em DIRECT_COMMENTS_PATH, sem corpo, com a query exatamente com os nomes de
//   DIRECT_COMMENTS_PARAMS. Guarda método, URL, os pares [nome, valor] de setRequestHeader na ordem (valores só aqui) e o corpo.
//   fetch nunca vira modelo.
// - Pedidos (do content script, pelo canal com nonce): status = quais modelos estão vivos; call = refazer o modelo do kind com
//   outro alvo: só o shortcode muda (no segmento variables, conferido decodificado depois da troca) ou só o segmento da mídia
//   do caminho, na mesma forma do modelo (<pk>_<dono> ou só o pk); query e cabeçalhos intactos. Um por vez (BUSY); sem modelo
//   vivo, NO_TEMPLATE e nada é chamado.
// - O pedido sai de um XMLHttpRequest novo (construtor capturado na instalação), pelas funções ORIGINAIS de open,
//   setRequestHeader e send (as de antes do Proxy: o hook não captura o próprio pedido, e wrappers que a página ponha depois
//   não o veem), mesmos cabeçalhos na mesma ordem, nada a mais; prazo DIRECT_CALL_TIMEOUT_MS (setTimeout e abort capturados)
//   = TIMEOUT.
// - Volta ao content script só { id, status, finalPath (caminho, sem query), sameOrigin, contentType, body } (corpo até o teto
//   da captura; maior = TOO_LARGE sem corpo); status 0 = FAILED. Nunca a URL, nunca cabeçalhos, nunca o corpo do pedido.
// - Valores de cabeçalho primitivos (string, número, booleano) ficam como a página os passou (o XHR os converte para texto do
//   mesmo jeito no pedido refeito; a página passa alguns números); objeto = não vira modelo. GET de comentários: send() com
//   undefined, null ou '' (o XHR ignora corpo num GET), refeito com o mesmo.
// - Trava do nonce: um cabeçalho com "nonce" no nome (x-fb-entry-nonce) pode ser de uso único. Para cada nome assim, o hook
//   guarda o primeiro valor visto neste documento, em quantos pedidos de interesse da página (XHR ou fetch) ele foi e se
//   algum levou outro valor. Um modelo com um cabeçalho desses só vale com 2+ pedidos e o valor nunca mudado; senão o status
//   diz não pronto (nonce_unseen ou nonce_varies) e call responde NO_TEMPLATE. Os valores nunca saem do hook.
// - Diagnóstico: o status leva, por kind, um código (ok, none, expired, nonce_varies, nonce_unseen ou rejected_<motivo> do
//   último candidato: sync, user, url, query, header, body, variables, shortcode, status). Só códigos.
// - Limite conhecido: o pedido refeito aparece para a página como qualquer XHR na Resource Timing (performance), e o corpo
//   repete os campos do modelo como estavam (inclusive contadores como __req): é o pedido que a página fez, de novo.
import {
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, DIRECT_CALL_TIMEOUT_MS, DIRECT_COMMENTS_PARAMS, DIRECT_COMMENTS_PATH,
  DIRECT_GRAPHQL_PATHS, DIRECT_MEDIA_ID_PATTERN, DIRECT_POST_QUERY, DIRECT_TEMPLATE_MAX_AGE_MS, DIRECT_TEMPLATE_MAX_BODY_CHARS,
  IG_SHORTCODE_PATTERN, NET_DOC_ID_PATTERN, NET_FIELD_NAME_PATTERN, NET_FRIENDLY_NAME_PATTERN, NET_HEADER_NAME_PATTERN,
  NET_METHOD_PATTERN, NET_REQUEST_NAMES_MAX, NET_TARGET_ID_PATTERN, NET_TARGET_VARIABLES,
} from '@insta/shared/constants';
import type { DirectCallKind } from '@insta/shared/constants';
import type { NetRequestNames } from '@insta/shared';
import {
  SafeURL, SafeWeakMap, apply, createNull, defineProperty, endsWith, getOwnPropertyDescriptor, getPrototypeOf, hasOwn, indexOf,
  isArray, isInstanceOf, jsonParse, jsonStringify, lower, max, objectKeys, reExec, reTest, slice, startsWith, trimStart, upper,
  urlHref, urlOrigin, urlPathname, urlSearch, wmapDelete, wmapGet, wmapSet,
} from './intrinsics';
import { DIRECT_FINAL_PATH_MAX } from './net-validate';
import type { CapturedResponse, DirectReason, DirectReject, DirectReply, DirectRequest } from './net-validate';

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
  /** Prazo da chamada direta (sessão 2.6); sem eles, a chamada direta fica desligada (NO_TEMPLATE). */
  setTimeout?: (fn: () => void, ms: number) => number;
  clearTimeout?: (handle: number | undefined) => void;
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
  /** Só nomes (sessão 2.6): URLSearchParams.prototype.toString, keys() de FormData e Headers e o next dos iteradores deles. */
  uspToString?: AnyFn;
  formDataKeys?: AnyFn;
  formDataNext?: AnyFn;
  headersKeys?: AnyFn;
  headersNext?: AnyFn;
}

/** next do iterador que keys() devolve (capturado criando um objeto vazio na instalação). */
function iteratorNext(C: Ctor | undefined, keys: AnyFn | undefined): AnyFn | undefined {
  if (!C || !keys) return undefined;
  try {
    return methodOf(getPrototypeOf(apply(keys, new (C as new () => object)(), [])) as object, 'next');
  } catch {
    return undefined;
  }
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
  n.uspToString = methodOf(win.URLSearchParams?.prototype, 'toString');
  n.formDataKeys = methodOf(win.FormData?.prototype, 'keys');
  n.formDataNext = iteratorNext(win.FormData, n.formDataKeys);
  n.headersKeys = methodOf(win.Headers?.prototype, 'keys');
  n.headersNext = iteratorNext(win.Headers, n.headersKeys);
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
  /** Conta do pedido, só nas consultas de NET_TARGET_VARIABLES (sessão 4.4). */
  targetId?: string;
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

// Nomes do pedido (sessão 2.6, T1) -----------------------------------------------------------------------------------
// Só nomes: cabeçalhos que a página pôs, campos do corpo (urlencoded, URLSearchParams, FormData) e chaves de primeiro nível
// de variables. Nunca valores. Listas sem métodos de Array (a página pode trocá-los, ou pôr um setter em Array.prototype[0]):
// um objeto de protótipo nulo indexado, e o array final é preenchido com defineProperty.

/** Lista de nomes: ordem de chegada, sem repetidos, até NET_REQUEST_NAMES_MAX. */
export interface NameList {
  count: number;
  seen: Record<string, true>;
  items: Record<number, string>;
}

export function newNames(): NameList {
  const l = createNull<NameList>();
  l.count = 0;
  l.seen = createNull<Record<string, true>>();
  l.items = createNull<Record<number, string>>();
  return l;
}

/** Acrescenta um nome se ele casa com o padrão, ainda não está na lista e cabe no teto. */
export function addName(l: NameList, name: unknown, pattern: RegExp): void {
  if (typeof name !== 'string' || l.count >= NET_REQUEST_NAMES_MAX || !reTest(pattern, name) || hasOwn(l.seen, name)) return;
  l.seen[name] = true;
  l.items[l.count] = name;
  l.count++;
}

/** Array (do realm do hook) com os nomes, ordenado se pedido (inserção: listas pequenas), sem passar por Array.prototype. */
export function namesArray(l: NameList, sorted: boolean): string[] {
  const items = l.items;
  if (sorted) {
    for (let i = 1; i < l.count; i++) {
      const v = items[i]!;
      let j = i - 1;
      for (; j >= 0 && items[j]! > v; j--) items[j + 1] = items[j]!;
      items[j + 1] = v;
    }
  }
  const out: string[] = [];
  for (let i = 0; i < l.count; i++) {
    const d = createNull<PropertyDescriptor>();
    d.value = items[i];
    d.writable = true;
    d.enumerable = true;
    d.configurable = true;
    defineProperty(out, '' + i, d);
  }
  return out;
}

/** Percorre um texto urlencoded (a=1&b&c=2) e chama each com o nome cru (antes do =) e o começo e o fim do segmento. */
function eachSegment(s: string, each: (name: string, start: number, end: number) => void): void {
  let pos = 0;
  for (let guard = 0; guard < 10_000; guard++) {
    const amp = indexOf(s, '&', pos);
    const end = amp < 0 ? s.length : amp;
    const eq = indexOf(s, '=', pos);
    each(slice(s, pos, eq >= 0 && eq < end ? eq : end), pos, end);
    if (amp < 0) return;
    pos = amp + 1;
  }
}

/** Percorre um iterador nativo (next capturado), até 1000 itens, lendo value e done só como propriedades de dados. */
function eachIterated(it: unknown, next: AnyFn, each: (v: unknown) => void): void {
  for (let i = 0; i < 1_000; i++) {
    const r = apply(next, it, []);
    if (dataProp(r, 'done') === true) return;
    each(dataProp(r, 'value'));
  }
}

/** Nomes dos cabeçalhos de Headers, array de pares ou objeto, em minúsculas (sem disparar getters). */
export function headerNamesOf(src: unknown, n: Natives): NameList {
  const l = newNames();
  if (src === null || src === undefined) return l;
  const add = (k: unknown) => {
    if (typeof k === 'string') addName(l, lower(k), NET_HEADER_NAME_PATTERN);
  };
  if (isInstanceOf(src, n.Headers)) {
    if (n.headersKeys && n.headersNext) eachIterated(apply(n.headersKeys, src, []), n.headersNext, add);
  } else if (isArray(src)) {
    const len = dataProp(src, 'length');
    for (let i = 0; typeof len === 'number' && i < len && i < 1_000; i++) {
      const pair = dataProp(src, '' + i);
      if (isArray(pair)) add(dataProp(pair, '0'));
    }
  } else if (typeof src === 'object') {
    const keys = objectKeys(src);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (dataProp(src, k) !== undefined) add(k);
    }
  }
  return l;
}

/** Nomes dos campos do corpo (string urlencoded, URLSearchParams ou FormData), na ordem; undefined para outro corpo. */
export function bodyFieldNames(body: unknown, n: Natives): NameList | undefined {
  let text: string | undefined;
  if (typeof body === 'string') {
    if (body.length > MAX_PARSED_REQUEST_BODY || startsWith(trimStart(body), '{')) return undefined;
    text = body;
  } else if (isInstanceOf(body, n.URLSearchParams) && n.uspToString) {
    text = apply(n.uspToString, body, []) as string;
  } else if (isInstanceOf(body, n.FormData) && n.formDataKeys && n.formDataNext) {
    const l = newNames();
    eachIterated(apply(n.formDataKeys, body, []), n.formDataNext, (k) => addName(l, k, NET_FIELD_NAME_PATTERN));
    return l;
  }
  if (typeof text !== 'string') return undefined;
  const l = newNames();
  // Nome cru: um nome no padrão (letras, dígitos, _) é igual decodificado; os outros (com %, +) ficam fora pelo padrão.
  eachSegment(text, (name) => addName(l, name, NET_FIELD_NAME_PATTERN));
  return l;
}

/** variables (corpo > query string) quando é um objeto JSON; senão undefined. */
function variablesObject(body: unknown, search: string, n: Natives): object | undefined {
  let v: unknown;
  if (typeof body === 'string') {
    if (body.length > MAX_PARSED_REQUEST_BODY) return undefined;
    if (startsWith(trimStart(body), '{')) {
      try {
        v = dataProp(jsonParse(body), 'variables');
      } catch {
        // não é JSON
      }
    } else if (n.URLSearchParams && n.uspGet) v = apply(n.uspGet, new n.URLSearchParams(body), ['variables']);
  } else if (isInstanceOf(body, n.URLSearchParams) && n.uspGet) v = apply(n.uspGet, body, ['variables']);
  else if (isInstanceOf(body, n.FormData) && n.formDataGet) v = apply(n.formDataGet, body, ['variables']);
  if ((v === null || v === undefined) && search && n.URLSearchParams && n.uspGet) {
    v = apply(n.uspGet, new n.URLSearchParams(search), ['variables']);
  }
  if (typeof v === 'string') {
    if (v.length > MAX_PARSED_REQUEST_BODY) return undefined;
    try {
      v = jsonParse(v);
    } catch {
      return undefined;
    }
  }
  if (typeof v !== 'object' || v === null || isArray(v)) return undefined;
  return v;
}

/** Id da conta de uma consulta de NET_TARGET_VARIABLES (só dígitos); qualquer outra consulta ou valor = undefined. Nunca lança. */
export function targetIdOf(friendlyName: string | undefined, body: unknown, search: string, n: Natives): string | undefined {
  if (friendlyName === undefined || !hasOwn(NET_TARGET_VARIABLES, friendlyName)) return undefined;
  try {
    const v = dataProp(variablesObject(body, search, n), NET_TARGET_VARIABLES[friendlyName]!);
    return typeof v === 'string' && reTest(NET_TARGET_ID_PATTERN, v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Chaves de primeiro nível de variables (corpo > query string), quando variables é um objeto JSON; senão undefined. */
export function variablesKeys(body: unknown, search: string, n: Natives): NameList | undefined {
  const v = variablesObject(body, search, n);
  if (v === undefined) return undefined;
  const l = newNames();
  const keys = objectKeys(v);
  for (let i = 0; i < keys.length; i++) addName(l, keys[i], NET_FIELD_NAME_PATTERN);
  return l;
}

/** request de uma entrada: { headers (ordenados), fields?, variables? }, protótipo nulo. */
export function requestNames(headers: NameList, body: unknown, search: string, n: Natives): NetRequestNames {
  const out = createNull<NetRequestNames>();
  out.headers = namesArray(headers, true);
  // Cada parte por si: um corpo estranho tira só aquela lista, nunca a captura.
  try {
    const fields = bodyFieldNames(body, n);
    if (fields) out.fields = namesArray(fields, false);
  } catch {
    // sem fields
  }
  try {
    const vars = variablesKeys(body, search, n);
    if (vars) out.variables = namesArray(vars, false);
  } catch {
    // sem variables
  }
  return out;
}

export interface RequestInfo {
  url: string;
  method: string;
  docId?: string;
  friendlyName?: string;
  targetId?: string;
  /** Nomes do pedido (sessão 2.6): no XHR, refeitos no send com os cabeçalhos e o corpo. */
  request: NetRequestNames;
}

/** Resultado de examinar uma requisição: fora do filtro (null), de interesse mas impossível de guardar ('skip'), ou os dados. */
export type Examined = RequestInfo | null | 'skip';

const validDocId = (v: unknown): string | undefined => (typeof v === 'string' && reTest(NET_DOC_ID_PATTERN, v) ? v : undefined);
const validName = (v: unknown): string | undefined => (typeof v === 'string' && reTest(NET_FRIENDLY_NAME_PATTERN, v) ? v : undefined);

/**
 * Examina uma requisição sem consumir nada: URL (resolvida contra base), método e, se a URL for de interesse, doc_id e
 * friendly name (header > corpo > query string; doc_id: corpo > query string) e os nomes do pedido (requestNames). Nunca lê
 * o corpo de um Request. O resultado tem protótipo nulo.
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
  const targetId = targetIdOf(friendlyName, input.body, search, n);
  if (targetId !== undefined) info.targetId = targetId;
  let headerNames: NameList;
  try {
    headerNames = headerNamesOf(input.headers, n);
  } catch {
    headerNames = newNames();
  }
  info.request = requestNames(headerNames, input.body, search, n);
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
  info: { url: string; method: string },
  ids: GraphqlIds,
  request: NetRequestNames,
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
  if (ids.targetId !== undefined) e.targetId = ids.targetId;
  e.request = request;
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

/** Responde um pedido de chamada direta (sessão 2.6). Chamado pelo canal com um pedido já validado; reply é chamada uma vez. */
export type DirectHandler = (req: DirectRequest, reply: (r: DirectReply) => void) => void;

export interface NetHookHandle {
  readonly stats: NetHookStats;
  /** Chamada direta: status dos modelos ou refazer um modelo com outro alvo (ver o cabeçalho). */
  direct: DirectHandler;
  /** Desfaz as trocas (só para testes: em produção o hook fica até a página fechar). */
  uninstall(): void;
}

/** Valor de cabeçalho guardado num modelo: o primitivo que a página passou (o XHR converte para texto igual no pedido refeito). */
type HeaderValue = string | number | boolean;

/** Par [nome, valor] de setRequestHeader, na ordem das chamadas (lista ligada de protótipo nulo). */
interface HeaderPair {
  name: string;
  value: HeaderValue;
  next: HeaderPair | null;
}

/**
 * Trava do nonce (sessão 2.6): para cada cabeçalho com "nonce" no nome (em minúsculas), o primeiro valor visto neste
 * documento, em quantos pedidos de interesse da página ele foi, e se algum levou outro valor. Só no fechamento do hook.
 */
interface NonceRecord {
  first: string;
  count: number;
  varies: boolean;
}

/**
 * Modelo da chamada direta: um XHR da página que pode ser refeito com outro alvo. Rascunho do open ao send; vira modelo no
 * loadend com status 200 (at). Fica só aqui no fechamento do hook: nunca é emitido nem posto em objeto que a página alcance.
 */
interface Template {
  kind: DirectCallKind;
  method: string;
  /** URL absoluta como a página abriu. */
  url: string;
  head: HeaderPair | null;
  tail: HeaderPair | null;
  pairs: number;
  /** Algo fora do padrão (valor não string, pares demais): não vira modelo. */
  dead: boolean;
  /** post_shortcode: corpo cru, o shortcode e onde ele está (dentro do segmento variables), quantas chaves variables tem. */
  body?: string;
  shortcode?: string;
  pos?: number;
  varKeys?: number;
  /** media_comments: a URL é head + segmento da mídia + tail; full = o modelo usou <pk>_<dono>. */
  urlHead?: string;
  urlTail?: string;
  full?: boolean;
  /** media_comments: o corpo que a página passou ao send (null ou ''; o XHR ignora corpo num GET). */
  getBody?: '' | null;
  at?: number;
}
/** Pares de cabeçalho guardados num modelo, no máximo. */
const TEMPLATE_MAX_HEADERS = 64;

interface XhrState {
  method: string;
  url: string;
  /** Da query string (open). */
  queryDocId?: string;
  queryFriendlyName?: string;
  /** Do header x-fb-friendly-name (setRequestHeader). */
  headerFriendlyName?: string;
  /** Nomes dos cabeçalhos postos (setRequestHeader). */
  headerNames: NameList;
  /** Query string da URL (para as chaves de variables de um GET). */
  search: string;
  /** Rascunho de modelo da chamada direta (só POST GraphQL e GET da 1ª página de comentários). */
  draft?: Template;
  /** Cabeçalhos com nonce no nome deste pedido: o valor como o XHR o manda (repetidos juntados com ", "), ou false se não for primitivo. */
  nonces?: Record<string, string | false>;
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
  let direct: DirectHandler | undefined;
  const handle: NetHookHandle = {
    stats,
    direct(req, reply) {
      if (direct) return direct(req, reply);
      const r = createNull<DirectReply>();
      r.id = req.id;
      r.error = 'NO_TEMPLATE';
      reply(r);
    },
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
    direct = install(win, opts, stats, restores);
  } catch {
    stats.errors++;
  }
  return handle;
}

function install(win: HookWindow, opts: NetHookOptions, stats: NetHookStats, restores: (() => void)[]): DirectHandler | undefined {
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

  /**
   * Troca obj[key] (onde quer que esteja na cadeia de protótipos) por um Proxy, mantendo o descritor. Devolve o original
   * (a chamada direta usa os originais de open, setRequestHeader e send: o próprio hook não captura o pedido dela).
   */
  const swap = (obj: object | undefined, key: string, handler: ProxyHandler<AnyFn>): AnyFn | undefined => {
    for (let owner = obj; owner; owner = getPrototypeOf(owner)) {
      const desc = getOwnPropertyDescriptor(owner, key);
      if (!desc) continue;
      if (typeof desc.value !== 'function') return undefined;
      const original = desc.value as AnyFn;
      const proxy = new Proxy(original, handler);
      wmapSet(wrappers, proxy, original);
      defineProperty(owner, key, { ...desc, value: proxy });
      const target = owner;
      restores.push(() => defineProperty(target, key, desc));
      return original;
    }
    return undefined;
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

  // Trava do nonce (sessão 2.6) --------------------------------------------------------------------------------------
  // Um cabeçalho com "nonce" no nome pode ser de uso único: refazer o pedido o mandaria de novo (sinal claro de replay). Um
  // modelo com um cabeçalho assim só vale se, neste documento, pelo menos 2 pedidos de interesse da página (XHR ou fetch) o
  // levaram e o valor nunca mudou. Os valores ficam só aqui (o primeiro de cada nome); nada disso sai do hook.
  const nonces = createNull<Record<string, NonceRecord>>();
  const isNonceName = (lname: string): boolean => indexOf(lname, 'nonce') >= 0;
  /** Texto de um valor primitivo (o que o XHR mandaria); false para objeto (não comparável sem chamar código da página). */
  const nonceText = (v: unknown): string | false =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? '' + v : false;
  const noteNonce = (lname: string, value: string | false) => {
    const rec = hasOwn(nonces, lname) ? nonces[lname]! : undefined;
    if (!rec) {
      const r = createNull<NonceRecord>();
      r.first = value === false ? '' : value;
      r.count = 1;
      r.varies = value === false;
      nonces[lname] = r;
      return;
    }
    rec.count++;
    if (value === false || value !== rec.first) rec.varies = true;
  };
  const noteRequestNonces = (vals: Record<string, string | false>) => {
    const keys = objectKeys(vals);
    for (let i = 0; i < keys.length; i++) noteNonce(keys[i]!, vals[keys[i]!]!);
  };
  /** ok, ou por que a trava segura o modelo (nonce_varies tem precedência sobre nonce_unseen). */
  const nonceGate = (t: Template): DirectReason => {
    let reason: DirectReason = 'ok';
    for (let p = t.head; p !== null; p = p.next) {
      const lname = lower(p.name);
      if (!isNonceName(lname)) continue;
      const rec = hasOwn(nonces, lname) ? nonces[lname]! : undefined;
      if (rec && rec.varies) return 'nonce_varies';
      if (!rec || rec.count < 2) reason = 'nonce_unseen';
    }
    return reason;
  };

  /** Nonces de um fetch de interesse: os cabeçalhos do init ou do Request, lidos como no examineFetchArgs (sem getters). */
  const noteFetchNonces = (args: readonly unknown[], names: readonly string[]) => {
    let any = false;
    for (let i = 0; i < names.length; i++) if (isNonceName(names[i]!)) any = true;
    if (!any) return;
    const input = args.length > 0 ? args[0] : undefined;
    const init = args.length > 1 ? args[1] : undefined;
    let src = dataProp(init, 'headers');
    if (src === undefined && isInstanceOf(input, n.Request) && n.requestHeaders) src = apply(n.requestHeaders, input, []);
    for (let i = 0; i < names.length; i++) {
      const name = names[i]!;
      if (!isNonceName(name)) continue;
      const v = headerValue(src, name, n);
      noteNonce(name, v === undefined ? false : v);
    }
  };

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
    readBody(clone, (body) => emit(makeEntry('fetch', info, info, info.request, status, startedAt, now(), body)));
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
          guard(() => noteFetchNonces(args, info.request.headers));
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
  if (!xp || !addEventListener || !removeEventListener) return undefined;
  const xhrStatus = getterOf(xp, 'status');
  const xhrResponseType = getterOf(xp, 'responseType');
  const xhrResponseText = getterOf(xp, 'responseText');
  const xhrResponse = getterOf(xp, 'response');
  const xhrGetResponseHeader = methodOf(xp, 'getResponseHeader');
  const xhrResponseURL = getterOf(xp, 'responseURL');
  const xhrAbort = methodOf(xp, 'abort');
  if (!xhrStatus || !xhrResponseType || !xhrResponseText || !xhrResponse || !xhrGetResponseHeader) return undefined;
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

  const onDone = (xhr: object, st: XhrState, ids: GraphqlIds, request: NetRequestNames, startedAt: number) => {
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
    emit(makeEntry('xhr', st, ids, request, status, startedAt, now(), body));
  };

  // Modelos da chamada direta (sessão 2.6) -------------------------------------------------------------------------
  /** O modelo mais recente de cada kind (só no fechamento). */
  const templates = createNull<Record<DirectCallKind, Template | undefined>>();
  const isGraphqlPath = (path: string): boolean => {
    for (let i = 0; i < DIRECT_GRAPHQL_PATHS.length; i++) {
      const p = DIRECT_GRAPHQL_PATHS[i]!;
      if (path === p || path === p + '/') return true;
    }
    return false;
  };
  /** A query tem exatamente os nomes de DIRECT_COMMENTS_PARAMS (cada um uma vez, nenhum outro)? */
  const isFirstCommentsQuery = (search: string): boolean => {
    if (search === '') return false;
    const seen = createNull<Record<string, true>>();
    let count = 0;
    let ok = true;
    eachSegment(slice(search, 1), (name) => {
      let known = false;
      for (let i = 0; i < DIRECT_COMMENTS_PARAMS.length; i++) if (DIRECT_COMMENTS_PARAMS[i] === name) known = true;
      if (!known || hasOwn(seen, name)) ok = false;
      else seen[name] = true;
      count++;
    });
    return ok && count === DIRECT_COMMENTS_PARAMS.length;
  };
  /**
   * Por que o último pedido candidato de cada kind não virou modelo (só código, para o diagnóstico do status). Não registra
   * o caso comum de um POST GraphQL de outra consulta (todo o resto do tráfego da página).
   */
  const rejected = createNull<Record<DirectCallKind, DirectReject | undefined>>();
  const reject = (kind: DirectCallKind, why: DirectReject): undefined => {
    rejected[kind] = why;
    return undefined;
  };
  /** Rascunho de modelo no open: XHR assíncrono, mesma origem, sem fragmento; POST GraphQL ou GET da 1ª página de comentários. */
  const draftFor = (method: string, href: string, args: unknown[]): Template | undefined => {
    const u = new SafeURL(href);
    if (urlOrigin(u) !== origin) return undefined;
    const path = urlPathname(u);
    const m = method === 'GET' ? reExec(DIRECT_COMMENTS_PATH, path) : null;
    let kind: DirectCallKind;
    if (method === 'POST' && isGraphqlPath(path)) kind = 'post_shortcode';
    else if (m !== null) kind = 'media_comments';
    else return undefined;
    if (args.length > 2 && args[2] !== true) return reject(kind, 'sync');
    if ((args.length > 3 && args[3] !== undefined && args[3] !== null) || (args.length > 4 && args[4] !== undefined && args[4] !== null)) {
      return reject(kind, 'user');
    }
    if (indexOf(href, '#') >= 0) return reject(kind, 'url');
    const d = createNull<Template>();
    d.kind = kind;
    if (m !== null) {
      const search = urlSearch(u);
      if (!isFirstCommentsQuery(search)) return reject(kind, 'query');
      const seg = m[1]!;
      d.urlHead = origin + '/api/v1/media/';
      d.urlTail = '/comments/' + search;
      // A URL tem que ser exatamente cabeça + segmento + cauda (refeita só com o segmento trocado).
      if (href !== d.urlHead + seg + d.urlTail) return reject(kind, 'url');
      d.full = indexOf(seg, '_') >= 0;
    }
    d.method = method;
    d.url = href;
    d.head = d.tail = null;
    d.pairs = 0;
    d.dead = false;
    return d;
  };
  /**
   * Par de cabeçalho do rascunho. Valor primitivo (string, número, booleano) é guardado como veio: o XHR o converte para texto
   * do mesmo jeito no pedido refeito (a página põe alguns números, como o de toques máximos). Objeto (o XHR chamaria um
   * toString da página) ou pares demais: o rascunho morre.
   */
  const addPair = (d: Template, name: unknown, value: unknown) => {
    if (d.dead) return;
    const t = typeof value;
    if (typeof name !== 'string' || (t !== 'string' && t !== 'number' && t !== 'boolean') || d.pairs >= TEMPLATE_MAX_HEADERS) {
      d.dead = true;
      return;
    }
    const p = createNull<HeaderPair>();
    p.name = name;
    p.value = value as HeaderValue;
    p.next = null;
    if (d.tail) d.tail.next = p;
    else d.head = p;
    d.tail = p;
    d.pairs++;
  };
  /** variables (decodificado) de um corpo urlencoded, como objeto JSON; undefined se não houver. */
  const variablesOf = (body: string): object | undefined => {
    if (!n.URLSearchParams || !n.uspGet) return undefined;
    const raw = apply(n.uspGet, new n.URLSearchParams(body), ['variables']);
    if (typeof raw !== 'string') return undefined;
    let v: unknown;
    try {
      v = jsonParse(raw);
    } catch {
      return undefined;
    }
    return typeof v === 'object' && v !== null && !isArray(v) ? (v as object) : undefined;
  };
  /**
   * No send: completa o rascunho (post_shortcode: corpo string urlencoded até DIRECT_TEMPLATE_MAX_BODY_CHARS, friendly name
   * DIRECT_POST_QUERY, um só segmento variables com shortcode válido que aparece uma vez só, cru, nesse segmento;
   * media_comments: sem corpo, isto é, undefined, null ou '', que o XHR ignora num GET). undefined = não serve de modelo.
   */
  const completeDraft = (d: Template | undefined, body: unknown, friendlyName: string | undefined): Template | undefined => {
    if (!d) return undefined;
    if (d.dead) return reject(d.kind, 'header');
    if (d.kind === 'media_comments') {
      if (body !== undefined && body !== null && body !== '') return reject(d.kind, 'body');
      d.getBody = body === '' ? '' : null;
      return d;
    }
    // Outra consulta GraphQL (quase todo o tráfego): não é candidato, nem registra motivo.
    if (friendlyName !== DIRECT_POST_QUERY) return undefined;
    if (typeof body !== 'string' || body.length > DIRECT_TEMPLATE_MAX_BODY_CHARS) return reject(d.kind, 'body');
    let segs = 0;
    let start = 0;
    let end = 0;
    eachSegment(body, (name, s, e) => {
      if (name !== 'variables') return;
      segs++;
      start = s;
      end = e;
    });
    if (segs !== 1) return reject(d.kind, 'variables');
    const vars = variablesOf(body);
    const sc = vars ? dataProp(vars, 'shortcode') : undefined;
    if (!vars || typeof sc !== 'string' || !reTest(IG_SHORTCODE_PATTERN, sc)) return reject(d.kind, 'variables');
    // Uma ocorrência só (contando sobrepostas) no segmento cru: então ela é o valor, e só ele muda.
    const seg = slice(body, start, end);
    const first = indexOf(seg, sc);
    if (first < 0 || indexOf(seg, sc, first + 1) >= 0) return reject(d.kind, 'shortcode');
    d.body = body;
    d.shortcode = sc;
    d.pos = start + first;
    d.varKeys = objectKeys(vars).length;
    return d;
  };
  /**
   * Estado do modelo do kind: ok (vivo e liberado pela trava do nonce), none (nenhum; ou rejected_<motivo> do último
   * candidato), expired (mais velho que DIRECT_TEMPLATE_MAX_AGE_MS), nonce_varies / nonce_unseen (trava do nonce).
   */
  const reasonOf = (kind: DirectCallKind): DirectReason => {
    const t = templates[kind];
    if (!t || t.at === undefined) {
      const why = rejected[kind];
      return why !== undefined ? (('rejected_' + why) as DirectReason) : 'none';
    }
    const age = now() - t.at;
    if (!(age >= 0 && age <= DIRECT_TEMPLATE_MAX_AGE_MS)) return 'expired';
    return nonceGate(t);
  };
  /** Modelo vivo e liberado do kind, ou undefined. */
  const fresh = (kind: DirectCallKind): Template | undefined => (reasonOf(kind) === 'ok' ? templates[kind] : undefined);

  const origOpen = swap(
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
        st.headerNames = newNames();
        st.search = urlSearch(new SafeURL(info.url));
        guard(() => {
          const d = draftFor(info.method, info.url, args);
          if (d) st.draft = d;
        });
        wmapSet(states, xhr as object, st);
      });
      return result;
    }),
  );

  const origSetRequestHeader = swap(
    xp,
    'setRequestHeader',
    applyHandler((target, xhr, args) => {
      const result = apply(target, xhr, args);
      guard(() => {
        const st = wmapGet(states, xhr);
        if (!st) return;
        const name = args.length > 0 ? args[0] : undefined;
        const value = args.length > 1 ? args[1] : undefined;
        if (typeof name === 'string') {
          addName(st.headerNames, lower(name), NET_HEADER_NAME_PATTERN);
          const lname = lower(name);
          if (isNonceName(lname)) {
            // Como o XHR: o mesmo nome de novo junta os valores com ", ".
            st.nonces ??= createNull<Record<string, string | false>>();
            const prev = hasOwn(st.nonces, lname) ? st.nonces[lname] : undefined;
            const text = nonceText(value);
            st.nonces[lname] = prev === undefined ? text : prev === false || text === false ? false : prev + ', ' + text;
          }
          if (lower(name) === FRIENDLY_NAME_HEADER && typeof value === 'string' && reTest(NET_FRIENDLY_NAME_PATTERN, value)) {
            st.headerFriendlyName = value;
          }
        }
        // Valor só no rascunho do modelo (fechamento do hook), na ordem das chamadas.
        if (st.draft) addPair(st.draft, name, value);
      });
      return result;
    }),
  );

  const origSend = swap(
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
        const sent = args.length > 0 ? args[0] : undefined;
        const body = bodyIds(sent, n);
        const docId = validDocId(body.docId) ?? st.queryDocId;
        const friendlyName = st.headerFriendlyName ?? validName(body.friendlyName) ?? st.queryFriendlyName;
        const ids = createNull<GraphqlIds>();
        if (docId !== undefined) ids.docId = docId;
        if (friendlyName !== undefined) ids.friendlyName = friendlyName;
        const targetId = targetIdOf(friendlyName, sent, st.search, n);
        if (targetId !== undefined) ids.targetId = targetId;
        const request = requestNames(st.headerNames, sent, st.search, n);
        // Trava do nonce: cada pedido de interesse que sai conta uma vez por cabeçalho com nonce no nome.
        if (st.nonces) guard(() => noteRequestNonces(st.nonces!));
        let draft: Template | undefined;
        guard(() => {
          draft = completeDraft(st.draft, sent, friendlyName);
        });
        const startedAt = now();
        const target_ = xhr as object;
        const fn = () => {
          guard(() => {
            if (wmapGet(pendingListeners, target_) === fn) wmapDelete(pendingListeners, target_);
            // O modelo só vale depois que o pedido da página terminou com 200; o mais recente substitui o anterior.
            if (draft) {
              if (apply(xhrStatus, target_, []) === 200) {
                draft.at = now();
                templates[draft.kind] = draft;
                rejected[draft.kind] = undefined;
              } else reject(draft.kind, 'status');
            }
            onDone(target_, st, ids, request, startedAt);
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

  // Chamada direta (sessão 2.6) ------------------------------------------------------------------------------------
  const setTimer = win.setTimeout;
  const clearTimer = win.clearTimeout;
  if (!X || !origOpen || !origSetRequestHeader || !origSend || !xhrAbort || !xhrResponseURL || !setTimer || !clearTimer) {
    return undefined;
  }
  const Xhr = X as new () => object;
  let busy = false;
  const reply0 = (id: string): DirectReply => {
    const r = createNull<DirectReply>();
    r.id = id;
    return r;
  };
  const errorReply = (id: string, error: DirectReply['error']): DirectReply => {
    const r = reply0(id);
    r.error = error;
    return r;
  };

  /** Corpo novo do post_shortcode: o do modelo com o shortcode trocado (só no segmento variables), conferido decodificado. */
  const postBody = (t: Template, target: string): string | undefined => {
    const body = t.body!;
    const next = slice(body, 0, t.pos!) + target + slice(body, t.pos! + t.shortcode!.length);
    const vars = variablesOf(next);
    if (!vars || dataProp(vars, 'shortcode') !== target || objectKeys(vars).length !== t.varKeys) return undefined;
    return next;
  };

  /** O que a página recebeu: status, caminho final (sem query), mesma origem, content-type e corpo (com teto). */
  const answer = (id: string, xhr: object): DirectReply => {
    const status = apply(xhrStatus, xhr, []) as number;
    if (typeof status !== 'number' || status === 0) return errorReply(id, 'FAILED');
    const r = reply0(id);
    r.status = status;
    r.finalPath = null;
    r.sameOrigin = false;
    const finalUrl = apply(xhrResponseURL, xhr, []);
    if (typeof finalUrl === 'string') {
      try {
        const u = new SafeURL(finalUrl);
        const path = urlPathname(u);
        r.finalPath = path.length <= DIRECT_FINAL_PATH_MAX ? path : null;
        r.sameOrigin = urlOrigin(u) === origin;
      } catch {
        // URL final ilegível: caminho desconhecido, origem não confirmada
      }
    }
    const ct = apply(xhrGetResponseHeader, xhr, ['content-type']);
    r.contentType = typeof ct === 'string' ? lower(slice(ct, 0, 256)) : null;
    const body = apply(xhrResponseText, xhr, []);
    if (typeof body !== 'string') return errorReply(id, 'FAILED');
    if (body.length > max_) r.error = 'TOO_LARGE';
    else r.body = body;
    return r;
  };

  const call = (req: DirectRequest, reply: (r: DirectReply) => void): void => {
    const id = req.id;
    const kind = req.kind;
    const target = req.target;
    if (busy) return reply(errorReply(id, 'BUSY'));
    if ((kind !== 'post_shortcode' && kind !== 'media_comments') || typeof target !== 'string') return reply(errorReply(id, 'BAD_REQUEST'));
    const t = fresh(kind);
    if (!t) return reply(errorReply(id, 'NO_TEMPLATE'));
    let url = t.url;
    let body: string | null = t.getBody ?? null;
    if (kind === 'post_shortcode') {
      if (!reTest(IG_SHORTCODE_PATTERN, target)) return reply(errorReply(id, 'BAD_REQUEST'));
      const b = postBody(t, target);
      if (b === undefined) return reply(errorReply(id, 'NO_TEMPLATE'));
      body = b;
    } else {
      if (!reTest(DIRECT_MEDIA_ID_PATTERN, target)) return reply(errorReply(id, 'BAD_REQUEST'));
      const us = indexOf(target, '_');
      // Mesma forma do modelo: <pk>_<dono> exige o alvo inteiro; só o pk usa só o pk do alvo.
      if (t.full && us < 0) return reply(errorReply(id, 'BAD_REQUEST'));
      url = t.urlHead! + (t.full || us < 0 ? target : slice(target, 0, us)) + t.urlTail!;
    }
    busy = true;
    let finished = false;
    let timer: number | undefined;
    const xhr = new Xhr();
    const finish = (r: DirectReply) => {
      if (finished) return;
      finished = true;
      busy = false;
      guard(() => reply(r));
    };
    const onEnd = () => {
      if (finished) return;
      try {
        apply(clearTimer, win, [timer]);
        finish(answer(id, xhr));
      } catch {
        stats.errors++;
        finish(errorReply(id, 'FAILED'));
      }
    };
    try {
      // Os originais (de antes do Proxy): o hook não vê este pedido. Mesmos método, URL, cabeçalhos (ordem e valores) e
      // corpo do modelo; só o alvo mudou. Assíncrono, responseType padrão (texto).
      apply(origOpen, xhr, [t.method, url, true]);
      for (let p = t.head; p !== null; p = p.next) apply(origSetRequestHeader, xhr, [p.name, p.value]);
      apply(addEventListener, xhr, ['loadend', onEnd, onceOpts]);
      timer = apply(setTimer, win, [
        () => {
          if (finished) return;
          finish(errorReply(id, 'TIMEOUT'));
          try {
            apply(xhrAbort, xhr, []);
          } catch {
            stats.errors++;
          }
        },
        DIRECT_CALL_TIMEOUT_MS,
      ]);
      apply(origSend, xhr, [body]);
    } catch {
      stats.errors++;
      try {
        if (timer !== undefined) apply(clearTimer, win, [timer]);
      } catch {
        // ignora
      }
      finish(errorReply(id, 'FAILED'));
    }
  };

  return (req, reply) => {
    try {
      if (req.op === 'status') {
        const r = reply0(req.id);
        const reasons = createNull<{ post_shortcode: DirectReason; media_comments: DirectReason }>();
        reasons.post_shortcode = reasonOf('post_shortcode');
        reasons.media_comments = reasonOf('media_comments');
        const ready = createNull<{ post_shortcode: boolean; media_comments: boolean }>();
        ready.post_shortcode = reasons.post_shortcode === 'ok';
        ready.media_comments = reasons.media_comments === 'ok';
        r.ready = ready;
        r.reasons = reasons;
        return reply(r);
      }
      if (req.op === 'call') return call(req, reply);
      reply(errorReply(req.id, 'BAD_REQUEST'));
    } catch {
      stats.errors++;
      try {
        reply(errorReply(req.id, 'FAILED'));
      } catch {
        // ignora
      }
    }
  };
}

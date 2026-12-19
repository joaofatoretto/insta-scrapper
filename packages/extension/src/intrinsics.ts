// Intrínsecos capturados quando o módulo carrega. No hook (main world) isso é em document_start, antes de qualquer script da
// página: depois a página pode trocar RegExp.prototype.exec, String.prototype.*, Array.prototype.*, JSON, getters de URL ou
// pôr getters em Object.prototype, e o hook não chama nada disso na hora de capturar (a página não vê o nonce nem alarga o
// filtro). Regras para o código do hook: nada de métodos de protótipo na hora da chamada (só estes), nada de for...of,
// spread de arrays ou desestruturação de arrays (usam o iterador da página), objetos de opções e handlers de Proxy com
// protótipo nulo, e nunca ler uma chave que pode faltar num objeto comum (a leitura iria até Object.prototype).
/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyFn = (...args: any[]) => any;

export const apply = Reflect.apply;
export const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
export const defineProperty = Object.defineProperty;
export const getPrototypeOf = Object.getPrototypeOf;
export const objectKeys = Object.keys;
export const hasOwn = Object.hasOwn;
export const isArray = Array.isArray;
export const jsonParse = JSON.parse;
/** Só para primitivos (string): JSON.stringify de string não procura toJSON. */
export const jsonStringify = JSON.stringify;
export const SafeURL = URL;
export const SafeWeakMap = WeakMap;
const objectCreate = Object.create;
/** Objeto sem protótipo: ler uma chave ausente não chega a Object.prototype, e um dicionário de opções não vê getters da página. */
export const createNull = <T>(): T => objectCreate(null) as T;

const SP = String.prototype;
const exec = RegExp.prototype.exec;
const startsWithFn = SP.startsWith;
const endsWithFn = SP.endsWith;
const toLowerCaseFn = SP.toLowerCase;
const toUpperCaseFn = SP.toUpperCase;
const trimStartFn = SP.trimStart;
const indexOfFn = SP.indexOf;
const sliceFn = SP.slice;
const hasInstance = Function.prototype[Symbol.hasInstance] as AnyFn;
const urlProto = URL.prototype;
const getter = (key: string): AnyFn => getOwnPropertyDescriptor(urlProto, key)!.get as AnyFn;
const urlHrefGet = getter('href');
const urlOriginGet = getter('origin');
const urlPathnameGet = getter('pathname');
const urlSearchGet = getter('search');
const wmGet = WeakMap.prototype.get;
const wmSet = WeakMap.prototype.set;
const wmDelete = WeakMap.prototype.delete;

/** RegExp.prototype.exec capturado (test/match da página não entram). */
export const reTest = (re: RegExp, s: string): boolean => apply(exec, re, [s]) !== null;
/** exec capturado: o resultado (array do motor) só é lido por índice próprio. */
export const reExec = (re: RegExp, s: string): RegExpExecArray | null => apply(exec, re, [s]) as RegExpExecArray | null;
/** indexOf e slice de String.prototype capturados (nada de split: ele procura Symbol.split, que a página pode pôr). */
export const indexOf = (s: string, sub: string, from = 0): number => apply(indexOfFn, s, [sub, from]) as number;
export const slice = (s: string, start: number, end?: number): string =>
  (end === undefined ? apply(sliceFn, s, [start]) : apply(sliceFn, s, [start, end])) as string;
export const startsWith = (s: string, prefix: string): boolean => apply(startsWithFn, s, [prefix]) as boolean;
export const endsWith = (s: string, suffix: string): boolean => apply(endsWithFn, s, [suffix]) as boolean;
export const lower = (s: string): string => apply(toLowerCaseFn, s, []) as string;
export const upper = (s: string): string => apply(toUpperCaseFn, s, []) as string;
export const trimStart = (s: string): string => apply(trimStartFn, s, []) as string;
/** instanceof sem passar por Symbol.hasInstance que a página tenha posto no construtor. */
export const isInstanceOf = (v: unknown, C: unknown): boolean =>
  typeof C === 'function' && typeof v === 'object' && v !== null && apply(hasInstance, C, [v]) === true;
export const urlHref = (u: URL): string => apply(urlHrefGet, u, []) as string;
export const urlOrigin = (u: URL): string => apply(urlOriginGet, u, []) as string;
export const urlPathname = (u: URL): string => apply(urlPathnameGet, u, []) as string;
export const urlSearch = (u: URL): string => apply(urlSearchGet, u, []) as string;
export const wmapGet = <K extends object, V>(m: WeakMap<K, V>, k: unknown): V | undefined => apply(wmGet, m, [k]) as V | undefined;
export const wmapSet = <K extends object, V>(m: WeakMap<K, V>, k: K, v: V): void => void apply(wmSet, m, [k, v]);
export const wmapDelete = <K extends object, V>(m: WeakMap<K, V>, k: K): void => void apply(wmDelete, m, [k]);
export const max = (a: number, b: number): number => (a > b ? a : b);

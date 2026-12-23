// Regras de URL da navegação (sem zod: o content script usa também).
import { IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, INSTAGRAM_ORIGIN, NAVIGATE_BLOCKED_PATHS, PROFILE_RESERVED_SEGMENTS } from './constants';

/** Decodificações seguidas no máximo (%256C -> %6C -> l ...); passou disso sem estabilizar = recusa. */
const MAX_DECODE_ROUNDS = 5;
/** Profundidade máxima de URLs dentro de valores da query (next=/x/?next=...). */
const MAX_NESTED_URLS = 3;
/** Parâmetros da query que costumam levar a um redirecionamento. */
const REDIRECT_PARAMS: readonly string[] = ['next', 'redirect', 'redirect_to', 'redirect_url', 'u', 'url', 'return_to', 'continue', 'target'];

/** Decodifica até estabilizar (com limite); null se não estabilizar ou se a decodificação falhar. */
function decodeFully(s: string): string | null {
  let cur = s;
  for (let i = 0; i < MAX_DECODE_ROUNDS; i++) {
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return null;
    }
    if (next === cur) return cur;
    cur = next;
  }
  return null;
}

/**
 * Caminho normalizado para comparar com a lista de bloqueados: decodificado até estabilizar, \ vira /, barras repetidas
 * viram uma, segmentos . e .. resolvidos, minúsculas. null se não der para normalizar (aí a URL é recusada).
 */
export function normalizedPath(pathname: string): string | null {
  const decoded = decodeFully(pathname);
  if (decoded === null) return null;
  const out: string[] = [];
  for (const seg of decoded.replace(/\\/g, '/').toLowerCase().split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/**
 * O caminho está na lista de bloqueados? Prefixo inteiro: /accounts/logout bloqueia /accounts/logout, /accounts/logout/...,
 * /accounts/logout? e /accounts/logout. (qualquer coisa que não seja letra, dígito, _ ou -), mas não /accounts/logoutx.
 * Caminho que não dá para normalizar conta como bloqueado.
 */
export function isBlockedPath(pathname: string): boolean {
  const path = normalizedPath(pathname);
  if (path === null) return true;
  return NAVIGATE_BLOCKED_PATHS.some((b) => {
    if (!path.startsWith(b)) return false;
    const next = path.charAt(b.length);
    return next === '' || !/[a-z0-9_-]/.test(next);
  });
}

/**
 * O caminho é o da lista de seguidores ou de seguindo de um perfil (/<handle>/followers/...)? navigate nunca vai para lá: a lista só abre
 * por connections_open, com a classe e os tetos dela (sessão 4.3).
 */
export function isConnectionsPath(pathname: string): boolean {
  const [handle, list] = (normalizedPath(pathname) ?? '/').split('/').filter((s) => s !== '');
  return handle !== undefined && (list === 'followers' || list === 'following') && !PROFILE_RESERVED_SEGMENTS.includes(handle);
}

/**
 * Algum valor da query aponta para um caminho bloqueado? Confere os parâmetros de redirecionamento (next, redirect, u,
 * url...) e qualquer valor que comece com / ou http, resolvidos contra o Instagram, inclusive aninhados (até um limite).
 */
function queryPointsToBlocked(search: string, depth: number): boolean {
  if (search === '' || search === '?') return false;
  if (depth >= MAX_NESTED_URLS) return true;
  for (const [key, raw] of new URLSearchParams(search)) {
    const value = decodeFully(raw);
    if (value === null) return true;
    const v = value.trim().replace(/\\/g, '/');
    const lowered = v.toLowerCase();
    if (!REDIRECT_PARAMS.includes(key.toLowerCase()) && !lowered.startsWith('/') && !lowered.startsWith('http')) continue;
    if (targetBlocked(v, depth + 1)) return true;
  }
  return false;
}

/** Um destino (absoluto ou relativo ao Instagram) cai num caminho bloqueado, no caminho ou na query? */
function targetBlocked(target: string, depth: number): boolean {
  let u: URL;
  try {
    u = new URL(target, INSTAGRAM_ORIGIN + '/');
  } catch {
    return false;
  }
  return isBlockedPath(u.pathname) || isConnectionsPath(u.pathname) || queryPointsToBlocked(u.search, depth);
}

/**
 * URL para onde navigate pode ir: https://www.instagram.com/..., sem usuário/senha nem porta, com caminho fora da lista
 * de bloqueados e sem valor de query que leve a um deles. Devolve a URL normalizada (href), ou null.
 */
export function navigableUrl(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length > 2_048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.origin !== INSTAGRAM_ORIGIN || u.username !== '' || u.password !== '') return null;
  if (isBlockedPath(u.pathname) || isConnectionsPath(u.pathname) || queryPointsToBlocked(u.search, 0)) return null;
  return u.href;
}

/** Tipos de página do Instagram, sem dados: é o alvo que o governador registra num page_view (nunca a URL, que leva handles). */
export const PAGE_ROUTES = [
  'home', 'profile', 'post', 'reel', 'reels', 'explore', 'tag', 'location', 'direct', 'stories', 'search', 'accounts', 'other',
] as const;
export type PageRoute = (typeof PAGE_ROUTES)[number];

/** Seções do perfil que vêm depois do handle (/handle/tagged/ etc.). */
const PROFILE_TABS: readonly string[] = ['tagged', 'reels', 'followers', 'following', 'saved', 'featured'];

/** Tipo de página de uma URL do Instagram (só pelo formato do caminho; o handle nunca sai daqui). URL ilegível = 'other'. */
export function pageRouteOf(url: string): PageRoute {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'other';
  }
  const segs = u.pathname.split('/').filter((s) => s !== '').map((s) => s.toLowerCase());
  const [a, b, c] = segs;
  if (a === undefined) return 'home';
  if (a === 'p' || a === 'tv') return b !== undefined ? 'post' : 'other';
  if (a === 'reel') return b !== undefined ? 'reel' : 'reels';
  if (a === 'reels') return b !== undefined ? 'reel' : 'reels';
  if (a === 'explore') {
    if (b === 'tags') return 'tag';
    if (b === 'locations') return 'location';
    if (b === 'search') return 'search';
    return 'explore';
  }
  if (a === 'direct') return 'direct';
  if (a === 'stories') return 'stories';
  if (a === 'accounts') return 'accounts';
  if (/^[a-z0-9._]{1,30}$/.test(a)) {
    if (b === undefined || (PROFILE_TABS.includes(b) && c === undefined)) return 'profile';
    if ((b === 'p' || b === 'reel') && c !== undefined) return b === 'p' ? 'post' : 'reel';
  }
  return 'other';
}

function normPath(pathname: string): string {
  const p = pathname.replace(/\/+$/, '');
  return p === '' ? '/' : p;
}

function sortedQuery(search: string): string {
  return [...new URLSearchParams(search)].map(([k, v]) => k + '=' + v).sort().join('&');
}

/**
 * current já está no destino target? Mesma origem e caminho (barra final indiferente); a query só conta se o destino
 * tiver query (aí precisa ser igual, em qualquer ordem). O fragmento (#) não conta.
 */
export function sameDestination(current: string, target: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(current);
    b = new URL(target);
  } catch {
    return false;
  }
  if (a.origin !== b.origin || normPath(a.pathname) !== normPath(b.pathname)) return false;
  return b.search === '' || sortedQuery(a.search) === sortedQuery(b.search);
}

// Perfil (sessão 2.1) -------------------------------------------------------------------------------------------------

/**
 * Handle de perfil normalizado (minúsculas), ou null. Vale exatamente quando tem a forma de handle (IG_HANDLE_PATTERN) e
 * https://www.instagram.com/<handle>/ é uma página de perfil navegável (pageRouteOf 'profile', fora dos caminhos
 * bloqueados) e não é uma rota do Instagram (PROFILE_RESERVED_SEGMENTS: p, reel, explore, accounts, about, legal...).
 * Um nome só de pontos também fica de fora.
 */
export function profileHandle(raw: string): string | null {
  if (typeof raw !== 'string' || !IG_HANDLE_PATTERN.test(raw) || /^\.+$/.test(raw)) return null;
  const h = raw.toLowerCase();
  if (PROFILE_RESERVED_SEGMENTS.includes(h)) return null;
  const url = INSTAGRAM_ORIGIN + '/' + h + '/';
  if (navigableUrl(url) === null || pageRouteOf(url) !== 'profile') return null;
  // '.' e '..' somem na normalização da URL: o caminho precisa continuar sendo o handle.
  return new URL(url).pathname === '/' + h + '/' ? h : null;
}

/** Começo de uma URL do Instagram (https, http ou sem esquema; com ou sem www), seguido de /, ?, # ou do fim. */
const PROFILE_URL_PREFIX = /^(?:https?:\/\/)?(?:www\.)?instagram\.com(?=[/?#]|$)/i;

/**
 * Entrada de quem pede um perfil → handle normalizado, ou null. Aceita "@handle", "handle" e a URL do perfil
 * (https://www.instagram.com/<handle>/, com ou sem www e esquema, com query, e as abas do perfil como /<handle>/reels/).
 * URL de post, de outra rota ou de outro site = null.
 */
export function profileHandleFromInput(input: string): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (s === '' || s.length > 2_048) return null;
  if (s.startsWith('@')) return profileHandle(s.slice(1));
  if (!PROFILE_URL_PREFIX.test(s)) return profileHandle(s);
  let u: URL;
  try {
    u = new URL(s.replace(PROFILE_URL_PREFIX, INSTAGRAM_ORIGIN));
  } catch {
    return null;
  }
  if (u.origin !== INSTAGRAM_ORIGIN || u.username !== '' || u.password !== '') return null;
  if (pageRouteOf(INSTAGRAM_ORIGIN + u.pathname) !== 'profile') return null;
  const seg = u.pathname.split('/').filter((x) => x !== '')[0];
  return seg === undefined ? null : profileHandle(seg);
}

// Post avulso (sessão 2.3) --------------------------------------------------------------------------------------------

/** Um post ou reel pedido: o shortcode e se a URL era de reel (/reel/, /reels/, /<handle>/reel/). */
export interface PostRef {
  kind: 'post' | 'reel';
  shortcode: string;
}

/** Post ou reel pelos segmentos do caminho: /p/<sc>/, /<handle>/p/<sc>/, /reel/<sc>/, /reels/<sc>/, /<handle>/reel/<sc>/. */
function postRefOfSegments(segs: readonly string[]): PostRef | null {
  let ref: PostRef | null = null;
  const [a, b, c] = segs;
  if (segs.length === 2 && a === 'p') ref = { kind: 'post', shortcode: b! };
  else if (segs.length === 2 && (a === 'reel' || a === 'reels')) ref = { kind: 'reel', shortcode: b! };
  else if (segs.length === 3 && profileHandle(a!) !== null && (b === 'p' || b === 'reel')) ref = { kind: b === 'p' ? 'post' : 'reel', shortcode: c! };
  return ref !== null && IG_SHORTCODE_PATTERN.test(ref.shortcode) ? ref : null;
}

/**
 * Entrada de quem pede um post → { kind, shortcode }, ou null. Aceita o shortcode puro e a URL do post ou reel do
 * Instagram (https, http ou sem esquema; com ou sem www; com query e fragmento): /p/<sc>/, /reel/<sc>/, /reels/<sc>/,
 * /<handle>/p/<sc>/ e /<handle>/reel/<sc>/, com ou sem a barra final. Outra rota (perfil, /p/<sc>/c/<id>/, /explore/...),
 * outro site ou um shortcode com caracteres fora de [A-Za-z0-9_-] = null. O shortcode diferencia maiúsculas.
 */
export function postRefFromInput(input: string): PostRef | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (s === '' || s.length > 2_048) return null;
  if (!PROFILE_URL_PREFIX.test(s)) return IG_SHORTCODE_PATTERN.test(s) ? { kind: 'post', shortcode: s } : null;
  let u: URL;
  try {
    u = new URL(s.replace(PROFILE_URL_PREFIX, INSTAGRAM_ORIGIN));
  } catch {
    return null;
  }
  if (u.origin !== INSTAGRAM_ORIGIN || u.username !== '' || u.password !== '') return null;
  // Sem decodificar: um shortcode nunca tem %, e um caminho codificado não é URL de post.
  return postRefOfSegments(u.pathname.split('/').filter((x) => x !== ''));
}

/** Shortcode de uma entrada de get_post (URL de post ou reel, ou o shortcode puro), ou null. Ver postRefFromInput. */
export function postShortcodeFromInput(input: string): string | null {
  return postRefFromInput(input)?.shortcode ?? null;
}

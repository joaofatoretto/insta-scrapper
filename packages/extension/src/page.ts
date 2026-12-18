// Lógica do content script, sem APIs do Chrome (testável com DOM inventado).
import type { ContentStatus } from './messages';
import { LOGGED_IN_COOKIE, SELECTORS } from './selectors';

/** O pedaço do document que o content script usa. */
export interface PageLike {
  querySelector(selector: string): unknown;
  readonly cookie: string;
  readonly visibilityState: string;
}

/** Existe um cookie com esse nome e valor não vazio? Só devolve sim ou não; o valor nunca sai daqui. */
export function hasCookie(cookieHeader: string, name: string): boolean {
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name && part.slice(eq + 1).trim().length > 0) return true;
  }
  return false;
}

/**
 * Sessão aberta na aba? Checagem mínima e sem conteúdo:
 * formulário de login na tela = não; senão o cookie de sessão sem HttpOnly ou o link da caixa de DMs = sim.
 */
export function detectLoggedIn(doc: PageLike): boolean {
  const loginForm = doc.querySelector(SELECTORS.loginUsername) !== null && doc.querySelector(SELECTORS.loginPassword) !== null;
  if (loginForm) return false;
  return hasCookie(doc.cookie, LOGGED_IN_COOKIE) || doc.querySelector(SELECTORS.loggedInNav) !== null;
}

/** Resposta a CONTENT_STATUS. */
export function answerStatus(doc: PageLike): ContentStatus {
  return { loggedIn: detectLoggedIn(doc), visibility: doc.visibilityState === 'visible' ? 'visible' : 'hidden' };
}

/** Chave global da guarda contra registro duplo do content script. */
export const CONTENT_GUARD_KEY = '__instaContentScript';

interface Guard {
  /** A cópia que registrou ainda está ligada à extensão (não ficou órfã por um reload). */
  alive(): boolean;
}

/**
 * Decide se esta cópia do content script registra o listener e manda o HELLO. Registra se nenhuma cópia viva já registrou.
 * A guarda guarda o objeto runtime da cópia que registrou: depois de um reload da extensão ele perde o id (cópia órfã),
 * e a cópia nova registra no lugar dela.
 */
export function shouldRegister(scope: Record<string, unknown>, runtime: { readonly id?: string }): boolean {
  const existing = scope[CONTENT_GUARD_KEY] as Guard | undefined;
  if (existing && typeof existing.alive === 'function' && existing.alive()) return false;
  const guard: Guard = {
    alive: () => {
      try {
        return typeof runtime.id === 'string' && runtime.id.length > 0;
      } catch {
        return false;
      }
    },
  };
  scope[CONTENT_GUARD_KEY] = guard;
  return true;
}

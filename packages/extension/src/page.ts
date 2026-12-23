// Lógica do content script, sem APIs do Chrome (testável com DOM inventado).
import { detectBlockInPath } from '@insta/shared/block';
import type { BlockCode, BlockSource } from '@insta/shared/block';
import { IG_USER_ID_PATTERN, INSTAGRAM_ORIGIN } from '@insta/shared/constants';
import { pageRouteOf } from '@insta/shared/navigation';
import type { AccountReason, PageNotice } from '@insta/shared/constants';
import type { ActiveAccount } from '@insta/shared';
import type { ContentStatus } from './messages';
import { LOGGED_IN_COOKIE, NOTICE_CONTAINER, SELECTORS, connectionsListOpen, findPageUnavailable, findProfileHandle, findScreenNotice } from './selectors';
import type { RootLike } from './selectors';

/** O pedaço do document que o content script usa. Sem querySelectorAll, o link Perfil não é procurado (handle null). */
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

/**
 * Aviso de bloqueio na tela: "Tente novamente mais tarde" = SCREEN_TRY_AGAIN_LATER; restrição de atividade =
 * SCREEN_RESTRICTED. Só diálogos e alertas curtos contam (findScreenNotice). Sem nenhum diálogo ou alerta na página, não
 * procura nada (custa um querySelector).
 */
export function detectScreenBlock(root: RootLike & { querySelector(selector: string): unknown }): BlockCode | null {
  if (root.querySelector(NOTICE_CONTAINER) === null) return null;
  const n = findScreenNotice(root);
  return n === 'restricted' ? 'SCREEN_RESTRICTED' : n === 'try_again_later' ? 'SCREEN_TRY_AGAIN_LATER' : null;
}

/** Sinal de bloqueio na página agora: a URL em /challenge/ (origem url) ou um aviso na tela (origem screen). */
export function detectPageBlock(
  doc: PageLike & Partial<RootLike>,
  pathname: string | undefined,
): { code: BlockCode; source: BlockSource } | null {
  if (pathname !== undefined && detectBlockInPath(pathname)) return { code: 'CHALLENGE_URL', source: 'url' };
  if (typeof doc.querySelectorAll !== 'function') return null;
  const code = detectScreenBlock(doc as PageLike & RootLike);
  return code ? { code, source: 'screen' } : null;
}

/**
 * Valor de um cookie, ou null se ausente ou vazio. Só para o ds_user_id (id numérico da conta ativa, dado local): o valor
 * vai na resposta do ig_status e nunca para log.
 */
export function cookieValue(cookieHeader: string, name: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (value.length > 0) return value;
  }
  return null;
}

/** Id da conta ativa pelo cookie ds_user_id (validado por IG_USER_ID_PATTERN), ou null. */
export function cookieAccountId(cookieHeader: string): string | null {
  const v = cookieValue(cookieHeader, LOGGED_IN_COOKIE);
  return v !== null && IG_USER_ID_PATTERN.test(v) ? v : null;
}

/** O último data.viewer visto nesta página e o id do cookie no momento em que ele foi visto. */
export interface ViewerSeen {
  viewerId: string;
  cookieId: string | null;
}

/**
 * Lembra o último data.viewer.user visto numa resposta capturada ou num dado embutido desta página (uma instância por
 * content script: nada passa de uma carga de página para outra), junto com o id do cookie naquele momento. O id nunca vai
 * para log.
 */
export class ViewerTracker {
  #last: ViewerSeen | null = null;

  /** Anota um viewer (id já validado pelo extrator) com o id do cookie de agora. null não muda nada. */
  note(viewerId: string | null, cookieId: string | null): void {
    if (viewerId === null || !IG_USER_ID_PATTERN.test(viewerId)) return;
    this.#last = { viewerId, cookieId };
  }

  get last(): ViewerSeen | null {
    return this.#last;
  }
}

/** Conta ativa e, quando ela (ou o handle) não pôde ser lida, o motivo. */
export interface AccountReading {
  account: ActiveAccount | null;
  accountReason?: AccountReason;
}

/**
 * Lê a conta ativa agora, sem cache (uma troca de página nunca deixa uma conta velha): id pelo cookie ds_user_id, handle
 * pelo link Perfil da barra lateral (findProfileHandle), conferidos com o último data.viewer desta página. Um viewer
 * anotado com o mesmo cookie de agora e outro id = viewer_mismatch (página em transição); um viewer anotado com outro
 * cookie (a conta mudou depois dele) é ignorado.
 */
export function readActiveAccount(doc: PageLike & Partial<RootLike>, loggedIn: boolean, viewer: ViewerSeen | null = null): AccountReading {
  if (!loggedIn) return { account: null, accountReason: 'not_logged_in' };
  const id = cookieAccountId(doc.cookie);
  if (id === null) return { account: null, accountReason: 'no_id' };
  const sameCookie = viewer !== null && viewer.cookieId === id;
  if (sameCookie && viewer.viewerId !== id) return { account: null, accountReason: 'viewer_mismatch' };
  const viewerChecked = sameCookie && viewer.viewerId === id;
  let handle: string | null = null;
  if (typeof doc.querySelectorAll === 'function') {
    try {
      handle = findProfileHandle(doc as RootLike);
    } catch {
      handle = null;
    }
  }
  if (handle === null) return { account: { id, handle: null, viewerChecked }, accountReason: 'no_profile_link' };
  return { account: { id, handle, viewerChecked } };
}

/**
 * Rotas em que o aviso de página indisponível é procurado: perfil (sessão 2.1) e post ou reel aberto pela URL (sessão 2.3:
 * /p/<sc>/, /reel/<sc>/, /reels/<sc>/, /<handle>/p/<sc>/, /<handle>/reel/<sc>/; pageRouteOf 'post' ou 'reel'). O feed
 * /reels/ sem shortcode fica de fora.
 */
const NOTICE_ROUTES: readonly string[] = ['profile', 'post', 'reel'];

/**
 * Aviso de página visto agora: 'unavailable' = o título "Esta página não está disponível" (perfil inexistente, sessão 2.1; o
 * mesmo aviso visto ao vivo num shortcode inventado aberto por /p/<sc>/, sessão 2.3). Só numa rota de NOTICE_ROUTES: em outra, ou
 * sem caminho, nada é procurado. Sem querySelectorAll (o PageLike mínimo), nada. Só o tipo do aviso sai daqui, nunca texto
 * da página.
 */
export function detectPageNotice(doc: PageLike & Partial<RootLike>, pathname: string | undefined): PageNotice | null {
  if (pathname === undefined || typeof doc.querySelectorAll !== 'function') return null;
  if (!NOTICE_ROUTES.includes(pageRouteOf(INSTAGRAM_ORIGIN + (pathname.startsWith('/') ? pathname : '/' + pathname)))) return null;
  try {
    return findPageUnavailable(doc as RootLike) ? 'unavailable' : null;
  } catch {
    return null;
  }
}

/**
 * Resposta a CONTENT_STATUS (com o sinal de bloqueio da página, se houver: só código e origem, a conta ativa lida agora e,
 * desde a sessão 2.1, o aviso de página indisponível). viewer: o último data.viewer desta página (ViewerTracker.last).
 */
export function answerStatus(doc: PageLike & Partial<RootLike>, pathname?: string, viewer: ViewerSeen | null = null): ContentStatus {
  const block = detectPageBlock(doc, pathname);
  const loggedIn = detectLoggedIn(doc);
  const { account, accountReason } = readActiveAccount(doc, loggedIn, viewer);
  const pageNotice = detectPageNotice(doc, pathname);
  return {
    loggedIn,
    visibility: doc.visibilityState === 'visible' ? 'visible' : 'hidden',
    ...(block ? { block } : {}),
    account,
    ...(accountReason !== undefined ? { accountReason } : {}),
    ...(pageNotice !== null ? { pageNotice } : {}),
    ...(typeof doc.querySelectorAll === 'function' && connectionsListOpen(doc as RootLike) ? { listOpen: true } : {}),
  };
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

// Abrir a lista de seguidores ou de seguindo do perfil aberto (sessão 4.3), sem APIs do Chrome: o gesto é o de post-click.ts, no contador
// que findConnectionsLink acha. O botão de seguir fica ao lado, e num perfil já seguido ele diz "Seguindo": além de achar o contador de novo
// logo antes do clique, confere depois que o rótulo do botão é o mesmo (senão FOLLOW_CHANGED) e que o diálogo aberto é o da lista (outro =
// UNEXPECTED_DIALOG, e nada nele é clicado, nem para fechar). Nos dois casos o job para e nenhuma outra lista abre.
import { CONNECTIONS_MAX_TIMEOUT_MS, CONNECTION_KINDS, IG_HANDLE_PATTERN } from '@insta/shared/constants';
import type { ConnectionKind } from '@insta/shared/constants';
import { POST_CLICK_REPLY_RESERVE_MS, clickOnPage, domClickPage, oneAtATime } from './post-click';
import type { ClickPage, PostClickAnswer } from './post-click';
import { connectionsDialogState, findConnectionsLink, handleFromProfileHref, profileFollowLabel } from './selectors';

export interface ConnectionsRequest {
  /** Em minúsculas. */
  handle: string;
  list: ConnectionKind;
  /** A contagem do perfil, para conferir com o contador. */
  count: number;
  budgetMs: number;
}

export interface ConnectionsPage<E> extends ClickPage<E> {
  /** O perfil aberto (/<handle>/), em minúsculas, ou null em qualquer outra página. */
  profile(): string | null;
  /** O contador que abre a lista agora, ou null. */
  control(req: ConnectionsRequest): E | null;
  /** O botão de seguir do perfil agora; null = não dá para dizer. */
  followLabel(handle: string): string | null;
  dialog(list: ConnectionKind): 'list' | 'other' | 'none';
}

export interface ConnectionsRefusal {
  /** FOLLOW_CHANGED e UNEXPECTED_DIALOG só vêm depois de um clique; TIMEOUT também pode vir (o diálogo não abriu). */
  error: 'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_LIST' | 'FOLLOW_CHANGED' | 'UNEXPECTED_DIALOG';
}

/** Depois do clique: o botão de seguir é conferido no mínimo depois disto, e o diálogo da lista tem até CONNECTIONS_DIALOG_MS para abrir. */
export const CONNECTIONS_CHECK_MS = 600;
export const CONNECTIONS_DIALOG_MS = 4_000;
/** O perfil recém-carregado pode ainda não ter desenhado o cabeçalho: espera o contador até isto. */
export const CONNECTIONS_APPEAR_MS = 3_000;
const POLL_MS = 200;

export async function performConnections<E>(page: ConnectionsPage<E>, req: ConnectionsRequest): Promise<PostClickAnswer | ConnectionsRefusal> {
  const deadline = page.now() + req.budgetMs - POST_CLICK_REPLY_RESERVE_MS;
  const left = () => deadline - page.now();
  const onPage = () => page.profile() === req.handle;
  // Sem reconhecer o botão de seguir antes, não há como conferir depois: não clica.
  let before: string | null = null;
  const find = () => {
    before = page.followLabel(req.handle);
    return before === null ? null : page.control(req);
  };
  const until = page.now() + Math.min(CONNECTIONS_APPEAR_MS, left() / 3);
  while (onPage() && find() === null && page.now() + POLL_MS <= until) await page.sleep(POLL_MS);
  const out = await clickOnPage(page, { budgetMs: Math.floor(left() - CONNECTIONS_DIALOG_MS) }, onPage, find, 'NO_LIST');
  if ('error' in out) return out;
  const clicked = page.now();
  await page.sleep(CONNECTIONS_CHECK_MS);
  while (page.dialog(req.list) !== 'list' && page.now() + POLL_MS <= Math.min(clicked + CONNECTIONS_DIALOG_MS, deadline)) await page.sleep(POLL_MS);
  if (page.followLabel(req.handle) !== before) return { error: 'FOLLOW_CHANGED' };
  const dialog = page.dialog(req.list);
  if (dialog === 'other') return { error: 'UNEXPECTED_DIALOG' };
  return dialog === 'none' ? { error: 'TIMEOUT' } : { visible: page.visible() };
}

/** Um pedido por vez nesta aba: o segundo responde BUSY sem agir. */
export function createConnectionsOpener<E>(page: ConnectionsPage<E>): (req: ConnectionsRequest) => Promise<PostClickAnswer | ConnectionsRefusal> {
  return oneAtATime((req) => performConnections(page, req));
}

/** Pedido CONNECTIONS_GO do service worker, ou null se fora do formato. */
export function parseConnectionsRequest(raw: unknown): ConnectionsRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { handle, list, count, budgetMs } = raw as Record<string, unknown>;
  if (typeof handle !== 'string' || !IG_HANDLE_PATTERN.test(handle) || handle !== handle.toLowerCase()) return null;
  if (!(CONNECTION_KINDS as readonly unknown[]).includes(list)) return null;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > CONNECTIONS_MAX_TIMEOUT_MS) return null;
  return { handle, list: list as ConnectionKind, count, budgetMs };
}

/** ConnectionsPage sobre o DOM de verdade. */
export function domConnectionsPage(win: Window & typeof globalThis): ConnectionsPage<Element> {
  const doc = win.document;
  return {
    ...domClickPage(win),
    profile: () => handleFromProfileHref(win.location.pathname)?.toLowerCase() ?? null,
    control: (req) => findConnectionsLink(doc, req.handle, req.list, req.count) as Element | null,
    followLabel: (handle) => profileFollowLabel(doc, handle),
    dialog: (list) => connectionsDialogState(doc, list),
  };
}

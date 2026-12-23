// Abrir a lista de quem curtiu o post aberto (sessão 4.2), sem APIs do Chrome: o gesto é o de post-click.ts, no controle que
// findLikesControl acha (a contagem de curtidas, ou o link "outras pessoas" quando o criador esconde a contagem). O coração fica ao lado:
// além de achar o controle de novo logo antes do clique, confere depois dele que o rótulo do coração é o mesmo. Mudou = LIKE_CHANGED: o
// job para na hora, nada mais é clicado.
import { IG_SHORTCODE_PATTERN, LIKES_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import { POST_CLICK_REPLY_RESERVE_MS, clickInPost, domPostClickPage, oneAtATime } from './post-click';
import type { PostClickAnswer, PostClickPage, PostClickRequest } from './post-click';
import { findLikesControl, postHeartChanged, postHeartLabel } from './selectors';

export interface LikesPage<E> extends PostClickPage<E> {
  /** O controle que abre a lista de curtidas deste post agora, ou null. */
  control(shortcode: string): E | null;
  /** O rótulo do coração do post agora; null = nenhum reconhecido. */
  heart(): string | null;
  /** O coração deixou de ter o rótulo before. */
  heartChanged(before: string): boolean;
}

export interface LikesRefusal {
  /** Só LIKE_CHANGED vem depois de um clique. */
  error: 'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_LIKES' | 'LIKE_CHANGED';
}

/** Depois do clique, quanto esperar para conferir o coração (o Instagram o pinta na hora). */
export const LIKES_CHECK_MS = 400;
/** A página recém-carregada pode ainda não ter desenhado a fila de ações: espera o controle aparecer até isto, olhando a cada LIKES_POLL_MS. */
export const LIKES_APPEAR_MS = 3_000;
const LIKES_POLL_MS = 300;

export async function performLikes<E>(page: LikesPage<E>, req: PostClickRequest): Promise<PostClickAnswer | LikesRefusal> {
  const deadline = page.now() + req.budgetMs - POST_CLICK_REPLY_RESERVE_MS;
  const left = () => deadline - page.now();
  // Sem reconhecer o coração antes, não há como conferir depois: não clica.
  let before: string | null = null;
  const find = () => {
    before = page.heart();
    return before === null ? null : page.control(req.shortcode);
  };
  const until = page.now() + Math.min(LIKES_APPEAR_MS, left() / 2);
  while (page.shortcode() === req.shortcode && find() === null && page.now() + LIKES_POLL_MS <= until) await page.sleep(LIKES_POLL_MS);
  const out = await clickInPost(page, { ...req, budgetMs: Math.floor(left() - LIKES_CHECK_MS + POST_CLICK_REPLY_RESERVE_MS) }, find, 'NO_LIKES');
  if ('error' in out) return out;
  await page.sleep(Math.max(0, Math.min(LIKES_CHECK_MS, left())));
  return page.heartChanged(before!) ? { error: 'LIKE_CHANGED' } : out;
}

/** Um pedido por vez nesta aba: o segundo responde BUSY sem agir. */
export function createLikesOpener<E>(page: LikesPage<E>): (req: PostClickRequest) => Promise<PostClickAnswer | LikesRefusal> {
  return oneAtATime((req) => performLikes(page, req));
}

/** Pedido LIKES_GO do service worker, ou null se fora do formato. */
export function parseLikesRequest(raw: unknown): PostClickRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { shortcode, budgetMs } = raw as Record<string, unknown>;
  if (typeof shortcode !== 'string' || !IG_SHORTCODE_PATTERN.test(shortcode)) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > LIKES_MAX_TIMEOUT_MS) return null;
  return { shortcode, budgetMs };
}

/** LikesPage sobre o DOM de verdade. */
export function domLikesPage(win: Window & typeof globalThis): LikesPage<Element> {
  return {
    ...domPostClickPage(win),
    control: (shortcode) => findLikesControl(win.document, shortcode) as Element | null,
    heart: () => postHeartLabel(win.document),
    heartChanged: (before) => postHeartChanged(win.document, before),
  };
}

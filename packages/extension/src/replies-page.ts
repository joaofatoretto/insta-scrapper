// Abrir as respostas de um comentário no content script (sessão 4.1), sem APIs do Chrome: o gesto é o de post-click.ts (acha, rola,
// pausa, acha de novo e clica) no botão "Ver N respostas" do comentário pedido (findRepliesButton, só selectors.ts conhece o DOM). É o
// único clique que a extensão dá na área de comentários. O DOM entra por RepliesPage (testável com a medição injetada).
import { IG_COMMENT_ID_PATTERN, IG_SHORTCODE_PATTERN, REPLIES_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import { POST_CLICK_MIN_ACT_MS, POST_CLICK_REPLY_RESERVE_MS, clickInPost, domPostClickPage, oneAtATime } from './post-click';
import type { PostClickAnswer, PostClickPage, PostClickRequest } from './post-click';
import { findRepliesButton } from './selectors';

export interface RepliesPage<E> extends PostClickPage<E> {
  /** O botão de respostas do comentário deste post agora, ou null. */
  button(shortcode: string, commentId: string): E | null;
}

export interface RepliesRequest extends PostClickRequest {
  commentId: string;
}
export type RepliesAnswer = PostClickAnswer;
/** Recusa sem clicar. */
export interface RepliesRefusal {
  error: 'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_REPLIES';
}

export const REPLIES_REPLY_RESERVE_MS = POST_CLICK_REPLY_RESERVE_MS;
export const REPLIES_MIN_ACT_MS = POST_CLICK_MIN_ACT_MS;

export function performReplies<E>(page: RepliesPage<E>, req: RepliesRequest): Promise<RepliesAnswer | RepliesRefusal> {
  return clickInPost(page, req, () => page.button(req.shortcode, req.commentId), 'NO_REPLIES');
}

/** Um pedido por vez nesta aba: o segundo responde BUSY sem agir. */
export function createRepliesOpener<E>(page: RepliesPage<E>): (req: RepliesRequest) => Promise<RepliesAnswer | RepliesRefusal> {
  return oneAtATime((req) => performReplies(page, req));
}

/** Pedido REPLIES_GO do service worker, ou null se fora do formato. */
export function parseRepliesRequest(raw: unknown): RepliesRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { shortcode, commentId, budgetMs } = raw as Record<string, unknown>;
  if (typeof shortcode !== 'string' || !IG_SHORTCODE_PATTERN.test(shortcode)) return null;
  if (typeof commentId !== 'string' || !IG_COMMENT_ID_PATTERN.test(commentId)) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > REPLIES_MAX_TIMEOUT_MS) return null;
  return { shortcode, commentId, budgetMs };
}

/** RepliesPage sobre o DOM de verdade. */
export function domRepliesPage(win: Window & typeof globalThis): RepliesPage<Element> {
  return {
    ...domPostClickPage(win),
    button: (shortcode, commentId) => findRepliesButton(win.document, shortcode, commentId) as Element | null,
  };
}

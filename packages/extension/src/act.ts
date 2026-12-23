// Escrever e agir na tela, no service worker (sessão 6.1): cada método confere a aba, a página e a guarda local (listGesture) e pede o gesto ao
// content script (act-page.ts). Nunca loga o texto, o handle nem a URL.
//
// box_submit é o único que diz com certeza que nada foi enviado: qualquer recusa de antes do clique volta como resultado (refused), nunca como
// erro. Um erro dele quer dizer que não dá para saber, e o daemon trata a mensagem como talvez enviada.
import {
  ACT_TIMEOUT_MS, ErrorCode, PAGE_ID_PATTERN, THREAD_OPEN_TIMEOUT_MS, FOLLOW_STATES, THREAD_STATES, boxSubmitParamsSchema, boxTypeParamsSchema,
  followSetParamsSchema, likeSetParamsSchema, pageRouteOf, threadOpenParamsSchema,
} from '@insta/shared';
import type { ActionClass, Box, BoxSubmitResult, BoxTypeResult, FollowSetResult, FollowState, LikeSetResult, ThreadOpenResult, ThreadState } from '@insta/shared';
import { ACT_GO } from './messages';
import type { ActRequest } from './messages';
import { listGesture } from './scroll';
import type { ScrollTabOptions } from './scroll';
import { PATHS, isThreadPath, openPostOf } from './selectors';
import type { BrowserApi } from './tabs';

type Failure = { ok: false; error: { code: string; message: string; retryAt?: number } };
export type ActOutcome<R> = { ok: true; result: R } | Failure;

const bad = (what: string): Failure => ({ ok: false, error: { code: ErrorCode.BAD_REQUEST, message: 'Parâmetros inválidos (' + what + ').' } });
const pathOf = (url: string | undefined): string | null => {
  try {
    return url === undefined ? null : new URL(url).pathname;
  } catch {
    return null;
  }
};
const onProfile = (handle: string) => (url: string | undefined) => pathOf(url)?.toLowerCase().replace(/\/$/, '') === '/' + handle;
const onPost = (shortcode: string) => (url: string | undefined) => openPostOf(pathOf(url) ?? '') === shortcode;
/** A caixa de comentário só existe no post; a conversa pode estar na página dela ou na janela sobre o perfil: quem confere de quem é, é a página. */
const onBox = (box: Box) => ('post' in box ? onPost(box.post) : (url: string | undefined) => onProfile(box.thread)(url) || isThreadPath(pathOf(url) ?? ''));

const NOTHING = 'nada foi clicado nem digitado.';
const REFUSALS: Readonly<Record<string, { code: string; message: string }>> = {
  WRONG_PAGE: { code: ErrorCode.WRONG_PAGE, message: 'A aba do Instagram não está na página pedida; ' + NOTHING },
  NO_CONTROL: { code: ErrorCode.NO_CONTROL, message: 'A página não mostra o controle na forma conhecida (docs/dom-map.md).' },
  BOX_NOT_EMPTY: { code: ErrorCode.BOX_NOT_EMPTY, message: 'A caixa já tem outro texto; ' + NOTHING },
  BOX_MISMATCH: { code: ErrorCode.BOX_MISMATCH, message: 'O texto da caixa não ficou igual ao pedido: a digitação parou. Nada foi enviado.' },
  NOT_CHANGED: { code: ErrorCode.NOT_CHANGED, message: 'O controle não mudou depois do clique.' },
};

type Go = ActRequest extends infer T ? (T extends { budgetMs: number } ? Omit<T, 'budgetMs'> : never) : never;
type Answer = { visible: boolean; pageId: string } & Record<string, unknown>;

/** A resposta do gesto, só com os campos dele, no formato; senão null. */
function parser(fields: (r: Record<string, unknown>) => Record<string, unknown> | null) {
  return (raw: unknown): Answer | null => {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.pageId !== 'string' || !PAGE_ID_PATTERN.test(r.pageId)) return null;
    // Uma recusa de submit não tem visible.
    if (typeof r.visible !== 'boolean' && typeof r.refused !== 'string') return null;
    const own = fields(r);
    return own === null ? null : { visible: r.visible === true, pageId: r.pageId, ...own };
  };
}
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

async function act(
  api: BrowserApi, go: Go, g: { cls: ActionClass | null; timeoutMs: number; onPage: (url: string | undefined) => boolean; parse: (raw: unknown) => Answer | null; onSend?: () => void },
  opts: ScrollTabOptions,
): Promise<{ ok: true; answer: Answer; common: { pageId: string; visible: boolean; ms: number } } | Failure> {
  const r = await listGesture(api, {
    cls: g.cls,
    timeoutMs: g.timeoutMs,
    onPage: g.onPage,
    wrongPage: REFUSALS.WRONG_PAGE!.message,
    timeout: 'O gesto não coube no prazo.',
    message: (budgetMs) => {
      g.onSend?.();
      return { type: ACT_GO, ...go, budgetMs };
    },
    refusals: REFUSALS,
    parse: g.parse,
  }, opts);
  return r.ok ? { ok: true, answer: r.answer, common: { pageId: r.answer.pageId, visible: r.visible, ms: r.ms } } : r;
}

/** thread_open { handle, via }: conta um page_view. */
export async function threadOpenTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ActOutcome<ThreadOpenResult>> {
  const p = threadOpenParamsSchema.safeParse(params ?? {});
  if (!p.success) return bad('handle e via profile ou new_message');
  const { handle, via } = p.data;
  const r = await act(api, { op: 'open', handle, via }, {
    cls: 'page_view', timeoutMs: THREAD_OPEN_TIMEOUT_MS, onPage: via === 'profile' ? onProfile(handle) : (url) => pathOf(url) === PATHS.inbox,
    parse: parser((a) => ((THREAD_STATES as readonly unknown[]).includes(a.state) ? { state: a.state } : null)),
  }, opts);
  if (!r.ok) return r;
  api.log?.('thread_open: ' + String(r.answer.state));
  return { ok: true, result: { ...r.common, state: r.answer.state as ThreadState } };
}

/** box_type { box, text, typing, timeoutMs }: digitar não envia nem muda a conta, então nenhuma classe é contada. */
export async function boxTypeTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ActOutcome<BoxTypeResult>> {
  const p = boxTypeParamsSchema.safeParse(params ?? {});
  if (!p.success) return bad('box, text, typing e timeoutMs');
  const { box, text, typing, timeoutMs } = p.data;
  const r = await act(api, { op: 'type', box, text, typing }, { cls: null, timeoutMs, onPage: onBox(box), parse: parser((a) => (isCount(a.typed) ? { typed: a.typed } : null)) }, opts);
  if (!r.ok) return r;
  api.log?.('box_type: ' + String(r.answer.typed) + ' teclas');
  return { ok: true, result: { ...r.common, typed: r.answer.typed as number } };
}

/** box_submit { box, text, accountId, cls }: um clique em enviar, no máximo. */
export async function boxSubmitTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ActOutcome<BoxSubmitResult>> {
  const p = boxSubmitParamsSchema.safeParse(params ?? {});
  if (!p.success) return { ok: true, result: { outcome: 'refused', code: ErrorCode.BAD_REQUEST } };
  const { box, text, accountId, cls } = p.data;
  let asked = false;
  const r = await act(api, { op: 'submit', box, text, accountId }, {
    cls, timeoutMs: ACT_TIMEOUT_MS, onPage: onBox(box), onSend: () => (asked = true),
    parse: parser((a) => {
      if (typeof a.refused === 'string') return { refused: a.refused };
      return a.clicked === true && typeof a.cleared === 'boolean' && typeof a.shown === 'boolean' && isCount(a.afterSeq) ? { cleared: a.cleared, shown: a.shown, afterSeq: a.afterSeq } : null;
    }),
  }, opts);
  if (!r.ok) {
    if (asked) return r;
    return { ok: true, result: { outcome: 'refused', code: r.error.code, ...(r.error.retryAt !== undefined ? { retryAt: r.error.retryAt } : {}) } };
  }
  const { refused, cleared, shown, afterSeq } = r.answer;
  if (typeof refused === 'string') return { ok: true, result: { outcome: 'refused', code: refused } };
  api.log?.('box_submit: clicado' + (cleared === true ? ', caixa vazia' : '') + (shown === true ? ', na tela' : ''));
  return { ok: true, result: { outcome: 'clicked', ...r.common, cleared: cleared as boolean, shown: shown as boolean, afterSeq: afterSeq as number } };
}

/** follow_set { handle, action }: conta um follow. */
export async function followSetTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ActOutcome<FollowSetResult>> {
  const p = followSetParamsSchema.safeParse(params ?? {});
  if (!p.success) return bad('handle e action follow ou unfollow');
  const { handle, action } = p.data;
  const known = (v: unknown) => (FOLLOW_STATES as readonly unknown[]).includes(v);
  const r = await act(api, { op: 'follow', handle, action }, {
    cls: 'follow', timeoutMs: ACT_TIMEOUT_MS, onPage: onProfile(handle), parse: parser((a) => (known(a.before) && known(a.after) ? { before: a.before, after: a.after } : null)),
  }, opts);
  if (!r.ok) return r;
  api.log?.('follow_set: ' + String(r.answer.before) + ' -> ' + String(r.answer.after));
  return { ok: true, result: { ...r.common, before: r.answer.before as FollowState, after: r.answer.after as FollowState } };
}

/** like_set { shortcode, action }: conta um like. */
export async function likeSetTab(api: BrowserApi, params: unknown, opts: ScrollTabOptions = {}): Promise<ActOutcome<LikeSetResult>> {
  const p = likeSetParamsSchema.safeParse(params ?? {});
  if (!p.success) return bad('shortcode e action like ou unlike');
  const { shortcode, action } = p.data;
  const r = await act(api, { op: 'like', shortcode, action }, {
    cls: 'like', timeoutMs: ACT_TIMEOUT_MS, onPage: onPost(shortcode),
    parse: parser((a) => (typeof a.before === 'boolean' && typeof a.after === 'boolean' ? { before: a.before, after: a.after } : null)),
  }, opts);
  if (!r.ok) return r;
  api.log?.('like_set: ' + action);
  return { ok: true, result: { ...r.common, before: r.answer.before as boolean, after: r.answer.after as boolean } };
}

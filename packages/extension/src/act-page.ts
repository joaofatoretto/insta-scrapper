// Escrever e agir na tela (sessão 6.1), sem APIs do Chrome: abrir uma conversa, digitar numa caixa, enviar, seguir e curtir.
// O gesto é o de post-click.ts: acha o controle, pausa e o acha de novo logo antes do clique. A página entra por ActPage (testável sem layout).
//
// Regras: digitar nunca envia (nenhuma tecla Enter é mandada, em lugar nenhum); cada tecla só sai se a caixa tem exatamente o que já foi
// digitado; o envio só clica com a caixa igual ao texto pedido e a conta pedida; depois do clique, performSubmit nunca responde com uma recusa.
// O texto digitado e o da página nunca vão para log.
import {
  ACT_TIMEOUT_MS, BOX_TYPE_MAX_TIMEOUT_MS, FOLLOW_ACTIONS, IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, IG_USER_ID_PATTERN, LIKE_ACTIONS, THREAD_OPEN_TIMEOUT_MS, THREAD_VIAS,
} from '@insta/shared/constants';
import type { FollowState, ThreadState } from '@insta/shared/constants';
import { MESSAGE_MAX_CHARS, graphemes, messageText } from '@insta/shared/text';
import type { Box, Typing } from '@insta/shared';
import { inViewport, isRendered } from './navigate-page';
import { POST_CLICK_REPLY_RESERVE_MS, clickOnPage, domClickPage, oneAtATime } from './post-click';
import type { ClickPage } from './post-click';
import {
  PAUSE_AFTER_SEARCH_CLICK, PAUSE_BEFORE_CLICK, PAUSE_BEFORE_SEND, PAUSE_BETWEEN_KEYS, PAUSE_WRITING, PAUSE_WRITING_SENTENCE, PAUSE_WRITING_THINK, PAUSE_WRITING_TYPO,
  PAUSE_WRITING_WORD, WRITING_THINK_CHANCE,
} from './pause';
import type { DelaySpec } from './pause';
import type { ActRequest } from './messages';
import { cookieAccountId } from './page';
import {
  PATHS, findCommentSubmit, findFollowControl, findHeart, findMessageButton, findNewMessage, findOne, findRecipientOption, findStartChat, findThread,
  findThreadSend, findUnfollowConfirm, handleFromProfileHref, openPostOf, shownInPost, shownInThread, threadState,
} from './selectors';
import { keyCodeOf } from './search-type-page';

/** Os controles que se clica, por nome: cada um é achado de novo a cada uso. */
export type Control =
  | { kind: 'message'; handle: string } | { kind: 'newMessage' } | { kind: 'recipient'; handle: string } | { kind: 'startChat'; handle: string }
  | { kind: 'send'; box: Box } | { kind: 'follow'; handle: string } | { kind: 'unfollowConfirm'; handle: string } | { kind: 'heart' };

export interface ActPage<E extends object> extends ClickPage<E> {
  /** O perfil aberto (minúsculas), o post aberto, ou se a aba está no inbox. */
  profile(): string | null;
  post(): string | null;
  inbox(): boolean;
  find(c: Control): E | null;
  /** A conversa com handle aberta na tela; null = nenhuma, ou dúvida. */
  thread(handle: string): ThreadState | null;
  followState(handle: string): FollowState | null;
  liked(): boolean | null;
  /** A caixa de escrever, ou null. */
  box(b: Box): E | null;
  /** O campo de busca do diálogo Nova mensagem. */
  query(): E | null;
  read(el: E): string;
  focused(el: E): boolean;
  /** Foco com o cursor no fim. */
  focus(el: E): void;
  /** Uma tecla (um caractere como a pessoa o vê, ou uma quebra de linha). */
  type(el: E, key: string): void;
  backspace(el: E): void;
  /** Quantas vezes o texto aparece na conversa, ou nos comentários. */
  shown(b: Box, text: string): number;
  accountId(): string | null;
  lastSeq(): number;
  random(): number;
}

type Refused<M extends string> = { error: M };

const POLL_MS = 150;
/** A página acabada de abrir pode ainda não ter desenhado o controle. */
export const APPEAR_MS = 5_000;
/** Depois do clique que abre a conversa, quanto ela tem para aparecer; sem compositor, espera mais isto para ele surgir. */
export const THREAD_MS = 15_000;
export const COMPOSER_MS = 6_000;
/** O editor redesenha a cada tecla: quanto esperar até ele mostrar o que foi digitado. */
export const SETTLE_MS = 2_000;
const SETTLE_POLL_MS = 25;
/** Depois de pôr o foco, o editor precisa de um instante para notar o cursor. */
const FOCUS_MS = 80;
/** Conta de antes de começar: quanto tempo uma tecla leva, com as pausas e a cauda. */
export const KEY_ESTIMATE_MS = 400;
/** Depois do clique em enviar, quanto a mensagem tem para aparecer na conversa. */
export const SHOWN_MS = 10_000;
/** Depois de um clique que muda um botão, quanto ele tem para mudar. */
export const CHANGE_MS = 6_000;

const clock = (page: ClickPage<never>, budgetMs: number) => {
  const deadline = page.now() + budgetMs - POST_CLICK_REPLY_RESERVE_MS;
  return { left: () => deadline - page.now() };
};

/** Espera until ficar pronto (não null) por até ms, sem passar do prazo. */
async function poll<T>(page: ClickPage<never>, ms: number, get: () => T | null, every = POLL_MS): Promise<T | null> {
  const until = page.now() + Math.max(0, ms);
  for (;;) {
    const v = get();
    if (v !== null || page.now() + every > until) return v;
    await page.sleep(every);
  }
}

const same = (a: string, b: string): boolean => a.normalize('NFC') === b.normalize('NFC');

// Digitar ------------------------------------------------------------------------------------------------------------------------

const NEIGHBOURS: Readonly<Record<string, string>> = {
  a: 's', b: 'v', c: 'x', d: 'f', e: 'r', f: 'g', g: 'h', h: 'j', i: 'o', j: 'k', k: 'l', l: 'k', m: 'n', n: 'm', o: 'p', p: 'o', q: 'w', r: 't', s: 'd', t: 'y', u: 'i', v: 'b',
  w: 'e', x: 'c', y: 'u', z: 'x',
};

/** A pausa antes de uma tecla, pelo que veio antes dela. */
function pauseAfter(prev: string, random: number): DelaySpec {
  if (random < WRITING_THINK_CHANCE) return PAUSE_WRITING_THINK;
  if (/[.!?\n]$/.test(prev)) return PAUSE_WRITING_SENTENCE;
  return /[\s,;:]$/.test(prev) ? PAUSE_WRITING_WORD : PAUSE_WRITING;
}

export type TypeAnswer = { typed: number; visible: boolean } | Refused<'TIMEOUT' | 'BUSY' | 'NO_CONTROL' | 'BOX_NOT_EMPTY' | 'BOX_MISMATCH'>;

/**
 * Deixa a caixa com exatamente text, digitando o que falta: ela vazia, ou com o começo dele (um trecho anterior). Com qualquer outra coisa não
 * toca nela. Se a caixa deixar de ter o que foi digitado (o usuário mexeu, o editor trocou algo), para ali.
 */
export async function performType<E extends object>(page: ActPage<E>, req: Extract<ActRequest, { op: 'type' }>): Promise<TypeAnswer> {
  const { left } = clock(page as ClickPage<never>, req.budgetMs);
  const box = () => page.box(req.box);
  const first = await poll(page as ClickPage<never>, Math.min(APPEAR_MS, left() / 4), box);
  if (first === null || !isRendered(page.measure(first))) return { error: 'NO_CONTROL' };
  let done = page.read(first);
  if (!req.text.startsWith(done)) return { error: 'BOX_NOT_EMPTY' };
  const keys = graphemes(req.text.slice(done.length));
  if (left() < 2_000 + (keys.length * KEY_ESTIMATE_MS) / req.typing.speed) return { error: 'TIMEOUT' };
  const pause = (spec: DelaySpec) => page.sleep(Math.max(0, Math.min(page.delay(spec) / req.typing.speed, left())));
  /** A caixa, quando ela tiver exatamente what. */
  const settled = (what: string) =>
    poll(page as ClickPage<never>, Math.min(SETTLE_MS, left()), () => {
      const el = box();
      return el !== null && same(page.read(el), what) ? el : null;
    }, SETTLE_POLL_MS);
  const ready = async (what: string): Promise<E | null> => {
    const el = await settled(what);
    if (el === null || page.focused(el)) return el;
    page.focus(el);
    await page.sleep(FOCUS_MS);
    return settled(what);
  };
  if (keys.length > 0 && !page.focused(first)) {
    page.scrollIntoView(first);
    await page.sleep(page.delay(PAUSE_BEFORE_CLICK));
    const el = await settled(done);
    if (el === null) return { error: 'BOX_MISMATCH' };
    page.click(el);
    await page.sleep(page.delay(PAUSE_AFTER_SEARCH_CLICK));
  }
  let typed = 0;
  for (const key of keys) {
    if (typed > 0 || done !== '') await pause(pauseAfter(done, page.random()));
    if (left() <= 0) return { error: 'TIMEOUT' };
    let el = await ready(done);
    const wrong = NEIGHBOURS[key];
    if (el !== null && wrong !== undefined && page.random() < req.typing.typoChance) {
      page.type(el, wrong);
      await pause(PAUSE_WRITING_TYPO);
      el = await ready(done + wrong);
      if (el !== null) page.backspace(el);
      await pause(PAUSE_WRITING);
      el = await ready(done);
    }
    if (el === null) return { error: 'BOX_MISMATCH' };
    page.type(el, key);
    done += key;
    typed++;
  }
  return (await settled(req.text)) === null ? { error: 'BOX_MISMATCH' } : { typed, visible: page.visible() };
}

// Enviar -------------------------------------------------------------------------------------------------------------------------

/** refused = nada foi clicado. clicked = o clique saiu, e o que se viu depois. */
export type SubmitAnswer =
  | { refused: 'TIMEOUT' | 'BUSY' | 'NO_CONTROL' | 'BOX_MISMATCH' | 'ACCOUNT_CHANGED' }
  | { clicked: true; cleared: boolean; shown: boolean; visible: boolean; afterSeq: number };

export async function performSubmit<E extends object>(page: ActPage<E>, req: Extract<ActRequest, { op: 'submit' }>): Promise<SubmitAnswer> {
  const { left } = clock(page as ClickPage<never>, req.budgetMs);
  const look = (): { send: E } | { refused: 'NO_CONTROL' | 'BOX_MISMATCH' | 'ACCOUNT_CHANGED' } => {
    if (page.accountId() !== req.accountId) return { refused: 'ACCOUNT_CHANGED' };
    const el = page.box(req.box);
    if (el === null) return { refused: 'NO_CONTROL' };
    if (!same(page.read(el), req.text)) return { refused: 'BOX_MISMATCH' };
    const send = page.find({ kind: 'send', box: req.box });
    return send !== null && isRendered(page.measure(send)) && inViewport(page.measure(send)) ? { send } : { refused: 'NO_CONTROL' };
  };
  const first = look();
  if ('refused' in first) return first;
  const pause = page.delay(PAUSE_BEFORE_SEND);
  // Sem tempo de ver a mensagem aparecer depois, nem clica.
  if (left() < pause + SHOWN_MS) return { refused: 'TIMEOUT' };
  await page.sleep(pause);
  const now = look();
  if ('refused' in now) return now;
  const before = page.shown(req.box, req.text);
  const afterSeq = page.lastSeq();
  const seen = { cleared: false, shown: false };
  page.click(now.send);
  try {
    await poll(page as ClickPage<never>, Math.min(SHOWN_MS, left()), () => {
      const el = page.box(req.box);
      seen.cleared ||= el !== null && page.read(el) === '';
      seen.shown ||= page.shown(req.box, req.text) > before;
      return seen.cleared && seen.shown ? true : null;
    });
  } catch {
    // O clique já saiu: responde o que viu.
  }
  return { clicked: true, ...seen, visible: page.visible(), afterSeq };
}

// Abrir a conversa ---------------------------------------------------------------------------------------------------------------

export type OpenAnswer = { state: ThreadState; visible: boolean } | Refused<'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_CONTROL'>;

/** O gesto de um clique num controle, esperando ele aparecer. */
async function clickControl<E extends object>(page: ActPage<E>, c: Control, onPage: () => boolean, budgetMs: number, appearMs = APPEAR_MS) {
  const until = page.now() + budgetMs;
  // Desenhado, e não só no DOM: enquanto carrega, a página esconde o que já estava na tela.
  await poll(page as ClickPage<never>, Math.min(appearMs, budgetMs / 2), () => {
    const el = onPage() ? page.find(c) : null;
    return el !== null && isRendered(page.measure(el)) ? el : null;
  });
  return clickOnPage(page, { budgetMs: until - page.now() }, onPage, () => page.find(c), 'NO_CONTROL' as const);
}

export async function performOpen<E extends object>(page: ActPage<E>, req: Extract<ActRequest, { op: 'open' }>): Promise<OpenAnswer> {
  const { left } = clock(page as ClickPage<never>, req.budgetMs);
  const { handle } = req;
  /** A conversa apareceu: sem onde escrever, dá um tempo para a caixa surgir antes de dizer que não há. */
  const opened = async (): Promise<OpenAnswer> => {
    if ((await poll(page as ClickPage<never>, Math.min(THREAD_MS, left() - COMPOSER_MS), () => page.thread(handle))) === null) return { error: 'TIMEOUT' };
    await poll(page as ClickPage<never>, Math.min(COMPOSER_MS, left()), () => (['ready', 'restricted'].includes(page.thread(handle) ?? '') ? true : null));
    const state = page.thread(handle);
    return state === null ? { error: 'TIMEOUT' } : { state, visible: page.visible() };
  };
  if (req.via === 'profile') {
    const r = await clickControl(page, { kind: 'message', handle }, () => page.profile() === handle, left() - THREAD_MS - COMPOSER_MS);
    return 'error' in r ? r : opened();
  }
  const inbox = () => page.inbox();
  const start = await clickControl(page, { kind: 'newMessage' }, inbox, left() - THREAD_MS);
  if ('error' in start) return start;
  const input = await poll(page as ClickPage<never>, Math.min(APPEAR_MS, left()), () => page.query());
  if (input === null || page.read(input) !== '') return { error: 'NO_CONTROL' };
  page.focus(input);
  let done = '';
  for (const key of graphemes(handle)) {
    await page.sleep(page.delay(PAUSE_BETWEEN_KEYS));
    const el = page.query();
    if (el === null || page.read(el) !== done) return { error: 'NO_CONTROL' };
    if (!page.focused(el)) page.focus(el);
    page.type(el, key);
    done += key;
  }
  // A lista se refaz a cada letra, e a pessoa pode sumir dela entre achar e clicar: sem clique, tenta de novo.
  const recipient = () => clickControl(page, { kind: 'recipient', handle }, inbox, Math.min(8_000, left() - COMPOSER_MS), 6_000);
  let pick = await recipient();
  for (let i = 0; i < 2 && 'error' in pick && pick.error === 'NO_CONTROL'; i++) pick = await recipient();
  if ('error' in pick) return pick;
  const go = await clickControl(page, { kind: 'startChat', handle }, inbox, left() - COMPOSER_MS);
  return 'error' in go ? go : opened();
}

// Seguir e curtir ------------------------------------------------------------------------------------------------------------------

export type FollowAnswer = { before: FollowState; after: FollowState; visible: boolean } | Refused<'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_CONTROL' | 'NOT_CHANGED'>;

const followed = (s: FollowState): boolean => s === 'following' || s === 'requested';

/** Clica no botão de seguir só se o estado pede; já como pedido = nada clicado. Deixar de seguir tem um segundo clique, no diálogo de handle. */
export async function performFollow<E extends object>(page: ActPage<E>, req: Extract<ActRequest, { op: 'follow' }>): Promise<FollowAnswer> {
  const { left } = clock(page as ClickPage<never>, req.budgetMs);
  const { handle } = req;
  const want = req.action === 'follow';
  const onPage = () => page.profile() === handle;
  const before = await poll(page as ClickPage<never>, Math.min(APPEAR_MS, left() / 3), () => page.followState(handle));
  if (!onPage()) return { error: 'WRONG_PAGE' };
  if (before === null) return { error: 'NO_CONTROL' };
  if (followed(before) === want) return { before, after: before, visible: page.visible() };
  const r = await clickOnPage(page, { budgetMs: left() - CHANGE_MS }, onPage, () => (page.followState(handle) === before ? page.find({ kind: 'follow', handle }) : null), 'NO_CONTROL' as const);
  if ('error' in r) return r;
  const changed = (ms: number) =>
    poll(page as ClickPage<never>, Math.min(ms, left()), () => {
      const s = page.followState(handle);
      return s !== null && followed(s) === want ? s : null;
    });
  let after: FollowState | null = null;
  if (!want) {
    const c = await clickControl(page, { kind: 'unfollowConfirm', handle }, onPage, left() - 2 * CHANGE_MS);
    if ('error' in c) return c;
    // Uma conta privada pede para confirmar mais uma vez.
    after = await changed(CHANGE_MS / 2);
    if (after === null && page.find({ kind: 'unfollowConfirm', handle }) !== null) {
      const again = await clickControl(page, { kind: 'unfollowConfirm', handle }, onPage, left() - CHANGE_MS);
      if ('error' in again) return again;
    }
  }
  after ??= await changed(CHANGE_MS);
  return after === null ? { error: 'NOT_CHANGED' } : { before, after, visible: page.visible() };
}

export type LikeAnswer = { before: boolean; after: boolean; visible: boolean } | Refused<'TIMEOUT' | 'BUSY' | 'WRONG_PAGE' | 'NO_CONTROL' | 'NOT_CHANGED'>;

export async function performLike<E extends object>(page: ActPage<E>, req: Extract<ActRequest, { op: 'like' }>): Promise<LikeAnswer> {
  const { left } = clock(page as ClickPage<never>, req.budgetMs);
  const want = req.action === 'like';
  const onPage = () => page.post() === req.shortcode;
  const before = await poll(page as ClickPage<never>, Math.min(APPEAR_MS, left() / 3), () => page.liked());
  if (!onPage()) return { error: 'WRONG_PAGE' };
  if (before === null) return { error: 'NO_CONTROL' };
  if (before === want) return { before, after: before, visible: page.visible() };
  const r = await clickOnPage(page, { budgetMs: left() - CHANGE_MS }, onPage, () => (page.liked() === before ? page.find({ kind: 'heart' }) : null), 'NO_CONTROL' as const);
  if ('error' in r) return r;
  const after = await poll(page as ClickPage<never>, Math.min(CHANGE_MS, left()), () => (page.liked() === want ? true : null));
  return after === null ? { error: 'NOT_CHANGED' } : { before, after: want, visible: page.visible() };
}

// O pedido -------------------------------------------------------------------------------------------------------------------------

export type ActAnswer = OpenAnswer | TypeAnswer | SubmitAnswer | FollowAnswer | LikeAnswer;

/** Um gesto por vez nesta aba: o segundo não age. */
export function createActor<E extends object>(page: ActPage<E>): (req: ActRequest) => Promise<ActAnswer> {
  const run = oneAtATime((req: ActRequest): Promise<ActAnswer> => {
    switch (req.op) {
      case 'open': return performOpen(page, req);
      case 'type': return performType(page, req);
      case 'submit': return performSubmit(page, req);
      case 'follow': return performFollow(page, req);
      case 'like': return performLike(page, req);
    }
  });
  return async (req) => {
    const r = await run(req);
    return req.op === 'submit' && 'error' in r && r.error === 'BUSY' ? { refused: 'BUSY' } : r;
  };
}

const isHandle = (v: unknown): v is string => typeof v === 'string' && IG_HANDLE_PATTERN.test(v) && v === v.toLowerCase();
const isShortcode = (v: unknown): v is string => typeof v === 'string' && IG_SHORTCODE_PATTERN.test(v);
const oneOf = <T extends string>(v: unknown, all: readonly T[]): v is T => (all as readonly unknown[]).includes(v);

function parseBox(raw: unknown): Box | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { thread, post } = raw as Record<string, unknown>;
  if (isHandle(thread) && post === undefined) return { thread };
  return isShortcode(post) && thread === undefined ? { post } : null;
}

/** Pedido ACT_GO do service worker, ou null se fora do formato. */
export function parseActRequest(raw: unknown): ActRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { op, handle, via, action, shortcode, text, accountId, budgetMs } = r;
  const max = op === 'type' ? BOX_TYPE_MAX_TIMEOUT_MS : op === 'open' ? THREAD_OPEN_TIMEOUT_MS : ACT_TIMEOUT_MS;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > max) return null;
  if (op === 'open') return isHandle(handle) && oneOf(via, THREAD_VIAS) ? { op, handle, via, budgetMs } : null;
  if (op === 'follow') return isHandle(handle) && oneOf(action, FOLLOW_ACTIONS) ? { op, handle, action, budgetMs } : null;
  if (op === 'like') return isShortcode(shortcode) && oneOf(action, LIKE_ACTIONS) ? { op, shortcode, action, budgetMs } : null;
  const box = parseBox(r['box']);
  if (box === null || typeof text !== 'string') return null;
  if (op === 'type') {
    const t = r['typing'] as Partial<Typing> | null | undefined;
    if (typeof t !== 'object' || t === null || typeof t.speed !== 'number' || !(t.speed >= 0.5 && t.speed <= 3) || typeof t.typoChance !== 'number' || !(t.typoChance >= 0 && t.typoChance <= 0.1)) return null;
    return text.length >= 1 && text.length <= MESSAGE_MAX_CHARS ? { op, box, text, typing: { speed: t.speed, typoChance: t.typoChance }, budgetMs } : null;
  }
  if (messageText(text) !== text) return null;
  return op === 'submit' && typeof accountId === 'string' && IG_USER_ID_PATTERN.test(accountId) ? { op, box, text, accountId, budgetMs } : null;
}

// O DOM de verdade -----------------------------------------------------------------------------------------------------------------

/** O texto da caixa de mensagem: o editor (Lexical) quebra linhas com <br>, e põe um <br> só dele no fim de uma linha vazia. */
export function editorText(el: Element): string {
  let out = '';
  const walk = (n: Node): void => {
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === 3) out += c.textContent ?? '';
      else if (c.nodeType === 1) {
        const e = c as Element;
        const tag = e.tagName.toLowerCase();
        if (tag === 'br') out += e.hasAttribute('data-lexical-managed-linebreak') ? '' : '\n';
        else if (tag === 'img') out += e.getAttribute('alt') ?? '';
        else {
          if (tag === 'p' && out !== '') out += '\n';
          walk(e);
        }
      }
    }
  };
  walk(el);
  return out.replace(/\xa0/g, ' ');
}

/** ActPage sobre o DOM de verdade. lastSeq: o fim do buffer da captura. */
export function domActPage(win: Window & typeof globalThis, lastSeq: () => number): ActPage<Element> {
  const doc = win.document;
  const path = () => win.location.pathname;
  const isField = (el: Element): el is HTMLTextAreaElement | HTMLInputElement => el instanceof win.HTMLTextAreaElement || el instanceof win.HTMLInputElement;
  const key = (el: Element, type: 'keydown' | 'keyup', k: string, code: string) =>
    el.dispatchEvent(new win.KeyboardEvent(type, { key: k, code, bubbles: true, cancelable: true, composed: true, view: win, ...(k === 'Backspace' ? { keyCode: 8 } : {}) }));
  /** execCommand é o que faz o navegador mandar beforeinput e input de verdade, que o editor e o React ouvem. */
  const insert = (text: string) => doc.execCommand('insertText', false, text);
  const backspace = (el: Element): void => {
    const untouched = key(el, 'keydown', 'Backspace', 'Backspace');
    if (untouched && isField(el)) doc.execCommand('delete');
    key(el, 'keyup', 'Backspace', 'Backspace');
  };
  const control = (c: Control): unknown => {
    switch (c.kind) {
      case 'message': return findMessageButton(doc, c.handle);
      case 'newMessage': return findNewMessage(doc);
      case 'recipient': return findRecipientOption(doc, c.handle);
      case 'startChat': return findStartChat(doc, c.handle);
      case 'follow': return findFollowControl(doc, c.handle)?.el ?? null;
      case 'unfollowConfirm': return findUnfollowConfirm(doc, c.handle);
      case 'heart': return findHeart(doc)?.el ?? null;
      case 'send': {
        if ('post' in c.box) return openPostOf(path()) === c.box.post ? findCommentSubmit(doc) : null;
        const t = findThread(doc, c.box.thread);
        return t === null ? null : findThreadSend(t.root);
      }
    }
  };
  return {
    ...domClickPage(win),
    profile: () => handleFromProfileHref(path())?.toLowerCase() ?? null,
    post: () => openPostOf(path()),
    inbox: () => path() === PATHS.inbox,
    find: (c) => control(c) as Element | null,
    thread: (handle) => {
      const t = findThread(doc, handle);
      return t === null ? null : threadState(t);
    },
    followState: (handle) => findFollowControl(doc, handle)?.state ?? null,
    liked: () => findHeart(doc)?.liked ?? null,
    box: (b) => ('post' in b ? (openPostOf(path()) === b.post ? findOne(doc, 'postCommentBox') : null) : (findThread(doc, b.thread)?.composer ?? null)) as Element | null,
    query: () => findOne(doc, 'newMessageQuery') as Element | null,
    read: (el) => (isField(el) ? el.value : editorText(el)),
    focused: (el) => doc.activeElement === el,
    focus: (el) => {
      (el as HTMLElement).focus({ preventScroll: true });
      if (isField(el)) {
        el.setSelectionRange(el.value.length, el.value.length);
        return;
      }
      const sel = win.getSelection();
      sel?.selectAllChildren(el);
      sel?.collapseToEnd();
    },
    type: (el, k) => {
      if (k === '\n') {
        // Nunca a tecla Enter: ela envia. O editor aceita o pedido de quebra de linha direto; num campo comum, é um caractere.
        if (isField(el)) insert('\n');
        else el.dispatchEvent(new win.InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true, composed: true }));
        return;
      }
      const code = keyCodeOf(k);
      key(el, 'keydown', k, code);
      insert(k);
      key(el, 'keyup', k, code);
    },
    backspace,
    shown: (b, text) => {
      if ('post' in b) return shownInPost(doc, text);
      const t = findThread(doc, b.thread);
      return t === null ? 0 : shownInThread(t, text);
    },
    accountId: () => cookieAccountId(doc.cookie),
    lastSeq,
    random: () => Math.random(),
  };
}

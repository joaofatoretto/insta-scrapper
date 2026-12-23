// Digitação humana na caixa de busca, no content script (sessão 2.4), sem APIs do Chrome: acha a caixa visível (seletor
// searchInput), clica no ponto dela como pessoa (quem recebe o clique é o div[role=button] que cobre o input: o elemento
// em document.elementFromPoint), espera o foco e digita uma tecla por vez com pausas log-normais. Nunca aperta Enter, nunca
// clica num resultado e nunca abre um perfil: a página busca sozinha a cada tecla. O texto digitado e o da página nunca vão
// para log. O DOM entra por SearchBoxPage (testável com uma página inventada ou com o jsdom, que não faz layout).
import { SEARCH_QUERY_FORBIDDEN, SEARCH_QUERY_MAX_CHARS, SEARCH_TYPE_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import { dispatchClick, inViewport, isRendered } from './navigate-page';
import type { Measure } from './navigate-page';
import {
  KEY_HESITATION_CHANCE, PAUSE_AFTER_SEARCH_CLEAR, PAUSE_AFTER_SEARCH_CLICK, PAUSE_BEFORE_CLICK, PAUSE_BETWEEN_KEYS,
  PAUSE_KEY_HESITATION, randomDelay, sleep,
} from './pause';
import type { DelaySpec } from './pause';
import { inPeopleDialog, SELECTORS } from './selectors';

export interface SearchBoxPage<E extends object> {
  /** Inputs da caixa de busca (SELECTORS.searchInput). */
  inputs(): E[];
  measure(el: E): Measure;
  /** Elemento no ponto da janela (document.elementFromPoint), ou null. */
  elementAt(x: number, y: number): E | null;
  /** O ancestral levels níveis acima (parentElement), ou null. */
  ancestor(el: E, levels: number): E | null;
  /** O elemento está dentro de um link (clicar nele navegaria). */
  insideLink(el: E): boolean;
  /** Clique como pessoa (pointer e mouse: over, down, up, click). */
  click(el: E): void;
  /** O input de texto com o foco agora (document.activeElement), ou null. */
  activeInput(): E | null;
  focus(el: E): void;
  /** Texto atual do input (só para saber se está vazio e para somar a próxima tecla; nunca sai daqui). */
  value(el: E): string;
  /** Apaga o texto como pessoa: selecionar tudo (Ctrl+A) e um Backspace, com o evento input deleteContentBackward. */
  clear(el: E): void;
  /** Uma tecla: keydown, o valor novo pelo setter nativo, o evento input insertText e keyup. */
  typeChar(el: E, ch: string): void;
  /** A página está visível (document.visibilityState). */
  visible(): boolean;
  sleep(ms: number): Promise<void>;
  delay(spec: DelaySpec): number;
  /** Sorteio em [0, 1) (a hesitação ocasional entre teclas). */
  random(): number;
  now(): number;
}

/** Folga entre a última pausa e o fim do prazo (a resposta precisa caber). */
export const SEARCH_REPLY_RESERVE_MS = 50;
/** Espaço mínimo para achar, clicar e focar a caixa antes das teclas (o resto das pausas encolhe para caber). */
export const SEARCH_MIN_PREP_MS = 1_000;
/** Tempo por tecla na conta de antes de começar (conservador: mediana 140 ms mais as hesitações e a cauda). */
export const SEARCH_KEY_ESTIMATE_MS = 250;
/** Tempo mínimo guardado para cada tecla que falta: as pausas de antes nunca comem o tempo das teclas. */
export const SEARCH_KEY_MIN_MS = 60;
/** Depois do clique, espera o foco chegar a um input lendo neste intervalo, por no máximo SEARCH_FOCUS_WAIT_MS. */
export const SEARCH_FOCUS_POLL_MS = 100;
export const SEARCH_FOCUS_WAIT_MS = 1_500;
/**
 * O elemento no ponto do input conta como a cobertura da caixa se ele e o input tiverem um ancestral comum a até estes
 * níveis acima de cada um (o div[role=button] que cobre o input é vizinho dele na mesma caixa). Mais longe (só o body ou um
 * contêiner grande em comum), é outra coisa da página.
 */
export const SEARCH_COVER_MAX_LEVELS = 5;

export interface SearchTypeDiag {
  candidates: number;
  visibleCandidates: number;
  pointHit: boolean;
  clickedCover: boolean;
  pointForeign: boolean;
  focusedByClick: boolean;
  focusCalled: boolean;
  activeMatched: boolean;
  inputSwapped: boolean;
}

export interface SearchTypeAnswer {
  /** Teclas digitadas. */
  typed: number;
  /** Hora da última tecla (relógio da página). */
  lastKeyAt: number;
  /** O input tinha o foco quando a digitação terminou. */
  focused: boolean;
  visible: boolean;
  /** Havia texto e ele foi apagado antes. */
  cleared: boolean;
  diag: SearchTypeDiag;
}

/** Recusa sem agir: prazo curto demais para o texto todo, outra digitação em andamento, ou nenhuma caixa visível. */
export interface SearchTypeRefusal {
  error: 'TIMEOUT' | 'BUSY' | 'NO_SEARCH_BOX';
}

export interface SearchTypeOptions {
  /** Texto (já validado: sem espaços nas pontas, 1 a SEARCH_QUERY_MAX_CHARS, sem controle). */
  query: string;
  /** Prazo (ms a partir de agora): as pausas encolhem para caber; sem espaço para o texto todo = TIMEOUT sem agir. */
  budgetMs: number;
}

/** Caixas de busca desenhadas com o centro na janela (a pessoa as vê sem rolar). */
export function visibleSearchInputs<E extends object>(page: SearchBoxPage<E>): { all: number; visible: E[] } {
  const all = page.inputs();
  const visible = all.filter((el) => {
    const m = page.measure(el);
    return isRendered(m) && inViewport(m);
  });
  return { all: all.length, visible };
}

/** O elemento no ponto e o input têm um ancestral comum a até SEARCH_COVER_MAX_LEVELS níveis acima de cada um. */
export function nearInput<E extends object>(page: SearchBoxPage<E>, input: E, at: E): boolean {
  const up = new Set<E>();
  for (let i = 0; i <= SEARCH_COVER_MAX_LEVELS; i++) {
    const a = i === 0 ? input : page.ancestor(input, i);
    if (a === null) break;
    up.add(a);
  }
  for (let i = 0; i <= SEARCH_COVER_MAX_LEVELS; i++) {
    const a = i === 0 ? at : page.ancestor(at, i);
    if (a === null) break;
    if (up.has(a)) return true;
  }
  return false;
}

/**
 * Quem recebe o clique no centro do input: o próprio input; a cobertura (o elemento no ponto, perto do input pela regra de
 * nearInput), se não estiver num link; ou, sem nada no ponto ou com outra coisa da página nele, o próprio input (nunca
 * clica fora da caixa).
 */
export function pointTarget<E extends object>(page: SearchBoxPage<E>, input: E, m: Measure): { el: E; hit: boolean; cover: boolean; foreign: boolean } {
  const x = Math.round(m.rect.left + m.rect.width / 2);
  const y = Math.round(m.rect.top + m.rect.height / 2);
  const at = page.elementAt(x, y);
  if (at === null) return { el: input, hit: false, cover: false, foreign: false };
  if (at === input) return { el: input, hit: true, cover: false, foreign: false };
  if (nearInput(page, input, at) && !page.insideLink(at)) return { el: at, hit: true, cover: true, foreign: false };
  return { el: input, hit: true, cover: false, foreign: true };
}

/**
 * Digita como pessoa: pausa e clica no ponto da caixa, espera o foco (um input com foco depois do clique; senão a caixa
 * visível de novo e focus()), apaga o texto anterior se houver e digita uma tecla por vez com pausas de ~140 ms e uma
 * hesitação de vez em quando. Nunca passa do prazo: sem espaço para o texto todo responde TIMEOUT antes de agir; depois do
 * clique, as pausas encolhem e cada tecla que falta tem o seu tempo guardado.
 */
export async function performSearchType<E extends object>(page: SearchBoxPage<E>, opts: SearchTypeOptions): Promise<SearchTypeAnswer | SearchTypeRefusal> {
  const deadline = page.now() + opts.budgetMs;
  const room = () => deadline - page.now() - SEARCH_REPLY_RESERVE_MS;
  const chars = Array.from(opts.query);
  // Tempo guardado para as teclas que faltam.
  const keep = (left: number) => left * SEARCH_KEY_MIN_MS;
  const pause = async (spec: DelaySpec, reserve: number) => {
    const d = Math.max(0, Math.min(page.delay(spec), room() - reserve));
    if (d > 0) await page.sleep(d);
  };

  const found = visibleSearchInputs(page);
  if (found.visible.length === 0) return { error: 'NO_SEARCH_BOX' };
  if (room() < SEARCH_MIN_PREP_MS + chars.length * SEARCH_KEY_ESTIMATE_MS) return { error: 'TIMEOUT' };

  await pause(PAUSE_BEFORE_CLICK, keep(chars.length) + SEARCH_MIN_PREP_MS / 2);
  // A página pode ter mudado na pausa: mede de novo e, se a caixa sumiu, procura outra; nenhuma = nada feito.
  let input = found.visible[0]!;
  let m = page.measure(input);
  if (!isRendered(m) || !inViewport(m)) {
    const again = visibleSearchInputs(page).visible[0];
    if (again === undefined) return { error: 'NO_SEARCH_BOX' };
    input = again;
    m = page.measure(input);
  }
  const point = pointTarget(page, input, m);
  page.click(point.el);

  // Espera o foco chegar a um input (pode ser outro elemento: a caixa troca de input ao abrir).
  await pause(PAUSE_AFTER_SEARCH_CLICK, keep(chars.length));
  // Só vale o foco numa caixa de busca (searchInput): outro campo de texto com o foco (que o clique não tirou) nunca recebe o
  // texto; aí a caixa visível ganha focus().
  const boxFocused = (): E | null => {
    const a = page.activeInput();
    return a !== null && page.inputs().includes(a) ? a : null;
  };
  let target: E | null = boxFocused();
  const focusUntil = Math.min(page.now() + SEARCH_FOCUS_WAIT_MS, deadline - SEARCH_REPLY_RESERVE_MS - keep(chars.length));
  while (target === null && page.now() + SEARCH_FOCUS_POLL_MS <= focusUntil) {
    await page.sleep(SEARCH_FOCUS_POLL_MS);
    target = boxFocused();
  }
  const focusedByClick = target !== null;
  let focusCalled = false;
  if (target === null) {
    target = visibleSearchInputs(page).visible[0] ?? input;
    page.focus(target);
    focusCalled = true;
  }
  const el = target;
  const activeMatched = page.inputs().includes(el);

  let cleared = false;
  if (page.value(el) !== '') {
    page.clear(el);
    cleared = true;
    await pause(PAUSE_AFTER_SEARCH_CLEAR, keep(chars.length));
  }

  let typed = 0;
  let lastKeyAt = page.now();
  for (const ch of chars) {
    if (typed > 0) {
      const spec = page.random() < KEY_HESITATION_CHANCE ? PAUSE_KEY_HESITATION : PAUSE_BETWEEN_KEYS;
      await pause(spec, keep(chars.length - typed - 1));
    }
    page.typeChar(el, ch);
    typed++;
    lastKeyAt = page.now();
  }
  return {
    typed,
    lastKeyAt,
    focused: page.activeInput() === el,
    visible: page.visible(),
    cleared,
    diag: {
      candidates: Math.min(found.all, 1_000),
      visibleCandidates: Math.min(found.visible.length, 1_000),
      pointHit: point.hit,
      clickedCover: point.cover,
      pointForeign: point.foreign,
      focusedByClick,
      focusCalled,
      activeMatched,
      inputSwapped: el !== input,
    },
  };
}

/** Digitador da aba com trava: uma segunda digitação enquanto outra não terminou responde BUSY sem agir. */
export function createSearchTyper<E extends object>(page: SearchBoxPage<E>): (opts: SearchTypeOptions) => Promise<SearchTypeAnswer | SearchTypeRefusal> {
  let busy = false;
  return async (opts) => {
    if (busy) return { error: 'BUSY' };
    busy = true;
    try {
      return await performSearchType(page, opts);
    } finally {
      busy = false;
    }
  };
}

/** Texto de busca válido no content script (as mesmas regras do schema do daemon, sem zod). */
export function isSearchQuery(q: unknown): q is string {
  if (typeof q !== 'string' || q !== q.trim() || q.length < 1 || q.length > SEARCH_QUERY_MAX_CHARS) return false;
  return !SEARCH_QUERY_FORBIDDEN.test(q);
}

/** Pedido SEARCH_TYPE_GO do service worker: { query, budgetMs }. null se fora do formato. */
export function parseSearchTypeRequest(raw: unknown): SearchTypeOptions | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { query, budgetMs } = raw as { query?: unknown; budgetMs?: unknown };
  if (!isSearchQuery(query)) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > SEARCH_TYPE_MAX_TIMEOUT_MS) return null;
  return { query, budgetMs };
}

/** Tipos de input onde se digita texto (o activeElement só conta se for um destes). */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(['', 'text', 'search']);

/** code de KeyboardEvent para um caractere (letras e dígitos ASCII e espaço; o resto fica vazio, como num layout sem tecla). */
export function keyCodeOf(ch: string): string {
  if (/^[a-z]$/i.test(ch)) return 'Key' + ch.toUpperCase();
  if (/^[0-9]$/.test(ch)) return 'Digit' + ch;
  if (ch === ' ') return 'Space';
  return '';
}

/** SearchBoxPage sobre o DOM de verdade (o content script usa esta; os testes injetam a medição e o elementFromPoint). */
export function domSearchPage(win: Window & typeof globalThis): SearchBoxPage<HTMLElement> {
  const doc = win.document;
  // O setter nativo do value: no mundo isolado, é o que faz o onChange do React disparar com o evento input.
  const nativeSet = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set;
  const setValue = (el: HTMLElement, v: string) => {
    if (!(el instanceof win.HTMLInputElement)) return;
    if (nativeSet) nativeSet.call(el, v);
    else el.value = v;
  };
  const key = (el: HTMLElement, type: 'keydown' | 'keyup', k: string, code: string, extra: KeyboardEventInit = {}) =>
    el.dispatchEvent(new win.KeyboardEvent(type, { key: k, code, bubbles: true, cancelable: true, composed: true, view: win, ...extra }));
  const input = (el: HTMLElement, inputType: string, data: string | null) =>
    el.dispatchEvent(new win.InputEvent('input', { bubbles: true, composed: true, inputType, data }));
  return {
    inputs: () => Array.from(doc.querySelectorAll<HTMLElement>(SELECTORS.searchInput)).filter((el) => !inPeopleDialog(el)),
    measure: (el) => {
      const r = el.getBoundingClientRect();
      const s = win.getComputedStyle(el);
      return {
        rect: { top: r.top, left: r.left, width: r.width, height: r.height },
        display: s.display,
        visibility: s.visibility,
        viewport: { width: win.innerWidth, height: win.innerHeight },
      };
    },
    elementAt: (x, y) => {
      if (typeof doc.elementFromPoint !== 'function') return null;
      const at = doc.elementFromPoint(x, y);
      return at instanceof win.HTMLElement ? at : null;
    },
    ancestor: (el, levels) => {
      let cur: HTMLElement | null = el;
      for (let i = 0; i < levels && cur !== null; i++) cur = cur.parentElement;
      return cur;
    },
    insideLink: (el) => el.closest(SELECTORS.link) !== null,
    click: (el) => dispatchClick(el, win),
    activeInput: () => {
      const a = doc.activeElement;
      return a instanceof win.HTMLInputElement && TEXT_INPUT_TYPES.has((a.getAttribute('type') ?? '').toLowerCase()) ? a : null;
    },
    focus: (el) => el.focus({ preventScroll: true }),
    value: (el) => (el instanceof win.HTMLInputElement ? el.value : ''),
    clear: (el) => {
      key(el, 'keydown', 'Control', 'ControlLeft', { ctrlKey: true });
      key(el, 'keydown', 'a', 'KeyA', { ctrlKey: true });
      if (el instanceof win.HTMLInputElement) el.select();
      key(el, 'keyup', 'a', 'KeyA', { ctrlKey: true });
      key(el, 'keyup', 'Control', 'ControlLeft');
      key(el, 'keydown', 'Backspace', 'Backspace');
      setValue(el, '');
      input(el, 'deleteContentBackward', null);
      key(el, 'keyup', 'Backspace', 'Backspace');
    },
    typeChar: (el, ch) => {
      const code = keyCodeOf(ch);
      key(el, 'keydown', ch, code);
      setValue(el, (el instanceof win.HTMLInputElement ? el.value : '') + ch);
      input(el, 'insertText', ch);
      key(el, 'keyup', ch, code);
    },
    visible: () => doc.visibilityState === 'visible',
    sleep,
    delay: (spec) => randomDelay(spec),
    random: () => Math.random(),
    now: () => Date.now(),
  };
}

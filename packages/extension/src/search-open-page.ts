// Da caixa de busca à página de resultados, no content script (sessão 2.7), sem APIs do Chrome. Com o texto já digitado por
// search_type, conta o que a tela oferece (inputs, links visíveis por classe de href, itens "ver todos os resultados") e, se
// pedido, faz UM gesto de pessoa: clica na sugestão que leva à página de resultados do texto exato (o link de
// /explore/search/keyword/?q=<texto>, ou o item da hashtag /explore/tags/<tag>/) ou aperta Enter na caixa que tem o texto
// (com o envio implícito do formulário, como o navegador faz). Na interface de 2026-12-19, o Enter não abriu a página de
// resultados (nenhum pedido saiu, e a caixa não fica num form); o job usa só o link. Nunca clica em perfil, post, local ou
// outra sugestão. O inspect também conta, só para sondagem, a linha com o texto buscado e os clicáveis perto da caixa. O que
// sai daqui são só contagens, sim/não e classes curtas: nenhum texto da página, href, handle ou o texto buscado. O DOM entra por SearchOpenPage (testável com uma página inventada; o
// jsdom não faz layout, então os testes injetam a medição).
import {
  SEARCH_LINK_CLASSES, SEARCH_OPEN_DIAG_MAX, SEARCH_OPEN_HOWS, SEARCH_OPEN_MAX_TIMEOUT_MS, SEARCH_ROW_CLICKABLE_MAX_LEVELS, SEARCH_ROW_TAGS,
  SEARCH_TARGET_NEAR_MAX_LEVELS,
} from '@insta/shared/constants';
import type { SearchLinkClass, SearchOpenHow, SearchRowTag } from '@insta/shared/constants';
import type { SearchOpenDiag, SearchOpenRow, SearchOpenTarget } from '@insta/shared';
import { dispatchClick, inViewport, isRendered } from './navigate-page';
import type { Measure } from './navigate-page';
import { PAUSE_BEFORE_CLICK, PAUSE_BEFORE_ENTER, randomDelay, sleep } from './pause';
import type { DelaySpec } from './pause';
import { isSearchQuery } from './search-type-page';
import {
  inPeopleDialog,
  SEARCH_NEAR_CLICKABLES, SEARCH_ROW_CLICKABLE, SELECTORS, classifySearchHref, findQueryText, findSearchSeeAll, searchRoleOf,
} from './selectors';
import type { ElementLike } from './selectors';

export interface SearchOpenPage<E extends object> {
  /** Inputs da caixa de busca (SELECTORS.searchInput). */
  inputs(): E[];
  /** Links candidatos (SELECTORS.link). */
  links(): E[];
  /** href resolvido do link (absoluto), ou null. Só para classificar: nunca sai daqui. */
  href(el: E): string | null;
  /** Itens com o texto "ver todos os resultados" (findSearchSeeAll). */
  seeAll(): E[];
  /** Elementos (os mais internos) com o texto buscado: exato e que o contêm (findQueryText). */
  queryText(query: string): { exact: E[]; contains: E[] };
  /** O clicável mais próximo (SEARCH_ROW_CLICKABLE), o próprio elemento ou até SEARCH_ROW_CLICKABLE_MAX_LEVELS acima, ou null. */
  clickableOf(el: E): E | null;
  /** Candidatos a item da lista de sugestões (SEARCH_NEAR_CLICKABLES). */
  nearClickables(): E[];
  /** O elemento tem o atributo tabindex. */
  hasTabindex(el: E): boolean;
  /** Filhos do pai do elemento (ele incluído); 0 sem pai. */
  siblingCount(el: E): number;
  /** O input está num form (input.form) e esse form tem botão de envio. */
  form(el: E): { inForm: boolean; hasSubmit: boolean };
  /** O link que contém o elemento (ele mesmo incluído), ou null. */
  linkOf(el: E): E | null;
  measure(el: E): Measure;
  /** Texto atual do input (só para comparar com o texto buscado; nunca sai daqui). */
  value(el: E): string;
  /** O elemento com o foco (document.activeElement), ou null. */
  activeElement(): E | null;
  focus(el: E): void;
  /** O ancestral levels níveis acima (parentElement), ou null. */
  ancestor(el: E, levels: number): E | null;
  /** tagName do elemento. */
  tagName(el: E): string;
  /** Atributo role, ou null. */
  role(el: E): string | null;
  /** Dentro de um [role=dialog]. */
  inDialog(el: E): boolean;
  /** Clique como pessoa (dispatchClick: pointer e mouse, over, down, up, click). */
  click(el: E): void;
  /**
   * Enter como pessoa no elemento (key e code Enter, keyCode 13): keydown, keypress e, como o envio implícito do navegador,
   * form.requestSubmit() se o input estiver num form e nenhum dos dois for cancelado; depois keyup.
   */
  pressEnter(el: E): void;
  sleep(ms: number): Promise<void>;
  delay(spec: DelaySpec): number;
  /** Roda depois de a resposta sair (setTimeout 0): o service worker recebe a resposta antes de a página mudar. */
  defer(fn: () => void): void;
  now(): number;
}

/** Folga entre a última pausa e o fim do prazo (o gesto e a resposta precisam caber). */
export const SEARCH_OPEN_REPLY_RESERVE_MS = 50;
/** Espaço mínimo para a pausa (encolhida) e o gesto; menos que isto = TIMEOUT sem agir. */
export const SEARCH_OPEN_MIN_ACT_MS = 300;

export interface SearchOpenAnswer {
  /** link: clique na sugestão; enter: Enter na caixa; none: inspect. O gesto roda logo depois desta resposta (defer). */
  method: 'link' | 'enter' | 'none';
  diag: SearchOpenDiag;
}

/**
 * Recusa sem agir: prazo curto, outra abertura em andamento, nenhuma caixa visível com o texto, ou (link) nenhuma sugestão
 * para os resultados do texto exato.
 */
export interface SearchOpenRefusal {
  error: 'TIMEOUT' | 'BUSY' | 'NO_SEARCH_BOX' | 'NO_RESULTS_LINK';
}

export interface SearchOpenOptions {
  /** O texto que search_type digitou (já validado). */
  query: string;
  how: SearchOpenHow;
  /** Prazo (ms a partir de agora): a pausa encolhe para caber; sem espaço = TIMEOUT sem agir. */
  budgetMs: number;
}

const cap = (n: number) => Math.min(n, SEARCH_OPEN_DIAG_MAX);

/** Desenhado e com o centro na janela (a pessoa vê sem rolar). */
function seen<E extends object>(page: SearchOpenPage<E>, el: E): boolean {
  const m = page.measure(el);
  return isRendered(m) && inViewport(m);
}

/** O input tem exatamente o texto buscado (NFC dos dois lados). */
function holdsQuery<E extends object>(page: SearchOpenPage<E>, el: E, query: string): boolean {
  return page.value(el).normalize('NFC') === query.normalize('NFC');
}

/**
 * Menor nível de um ancestral comum aos dois elementos, olhando até max níveis acima de cada um: o primeiro ancestral de b
 * (subindo) que também é ancestral de a é o mais baixo em comum; o nível é o maior dos dois lados. null = mais longe.
 */
export function nearLevel<E extends object>(page: SearchOpenPage<E>, a: E, b: E, max = SEARCH_TARGET_NEAR_MAX_LEVELS): number | null {
  return levelFrom(page, ancestorDepths(page, a, max), b, max);
}

/** a e os ancestrais dele até max níveis acima, com o nível de cada um. */
function ancestorDepths<E extends object>(page: SearchOpenPage<E>, a: E, max: number): Map<E, number> {
  const depth = new Map<E, number>();
  for (let i = 0; i <= max; i++) {
    const x = i === 0 ? a : page.ancestor(a, i);
    if (x === null) break;
    depth.set(x, i);
  }
  return depth;
}

/** nearLevel com os ancestrais de a já calculados (vários b contra o mesmo input). */
function levelFrom<E extends object>(page: SearchOpenPage<E>, depth: Map<E, number>, b: E, max: number): number | null {
  for (let j = 0; j <= max; j++) {
    const y = j === 0 ? b : page.ancestor(b, j);
    if (y === null) break;
    const i = depth.get(y);
    if (i !== undefined) return Math.max(i, j);
  }
  return null;
}

/** role do ancestral mais próximo que tem um (até SEARCH_TARGET_NEAR_MAX_LEVELS níveis), na lista curta; nenhum = 'none'. */
function containerRoleOf<E extends object>(page: SearchOpenPage<E>, el: E): SearchOpenTarget['role'] {
  for (let i = 1; i <= SEARCH_TARGET_NEAR_MAX_LEVELS; i++) {
    const a = page.ancestor(el, i);
    if (a === null) break;
    const r = page.role(a);
    if (r !== null && r.trim() !== '') return searchRoleOf(r);
  }
  return 'none';
}

export interface SearchScan<E extends object> {
  /** Diagnóstico sem focusCalled (é do gesto); willSubmit vem false (só o enter o calcula). */
  diag: Omit<SearchOpenDiag, 'focusCalled'>;
  /** O 1º input visível com o texto exato, ou null. */
  input: E | null;
  /** A 1ª sugestão visível para os resultados do texto (resultsExact antes de tagExact), ou null. */
  target: { el: E; kind: 'results' | 'tag' } | null;
}

function rowTagOf(tagName: string): SearchRowTag {
  const t = tagName.toLowerCase();
  return (SEARCH_ROW_TAGS as readonly string[]).includes(t) && t !== 'other' ? (t as SearchRowTag) : 'other';
}

/**
 * A linha com o texto buscado (só diagnóstico: nenhum gesto clica nela): o 1º elemento visível com o texto exato (senão o 1º
 * que o contém) e o clicável em volta.
 */
function scanRow<E extends object>(page: SearchOpenPage<E>, query: string, ref: E | null): { shape: SearchOpenRow | null; exact: number; contains: number } {
  const found = page.queryText(query);
  const exact = found.exact.filter((el) => seen(page, el));
  const contains = found.contains.filter((el) => seen(page, el));
  const el = exact[0] ?? contains[0];
  if (el === undefined) return { shape: null, exact: exact.length, contains: contains.length };
  const kind = exact[0] !== undefined ? 'exact' : 'contains';
  const clickable = page.clickableOf(el);
  const subject = clickable ?? el;
  const link = page.linkOf(subject);
  const href = link === null ? null : page.href(link);
  const hrefClass: SearchOpenRow['hrefClass'] = link === null ? 'none' : href === null ? 'other' : classifySearchHref(href, query);
  const shape: SearchOpenRow = {
    kind,
    clickable: clickable !== null,
    tag: rowTagOf(page.tagName(subject)),
    role: searchRoleOf(page.role(subject)),
    hrefClass,
    hasTabindex: page.hasTabindex(subject),
    inDialog: page.inDialog(subject),
    nearInput: ref === null ? null : nearLevel(page, ref, subject),
    siblingRows: cap(page.siblingCount(subject)),
  };
  return { shape, exact: exact.length, contains: contains.length };
}

/** Lê a tela sem mexer em nada: caixas, links visíveis por classe, itens "ver todos" e a forma do link alvo. */
export function scanSearchPage<E extends object>(page: SearchOpenPage<E>, query: string): SearchScan<E> {
  const all = page.inputs();
  const visible = all.filter((el) => seen(page, el));
  const input = visible.find((el) => holdsQuery(page, el, query)) ?? null;
  // O input de referência (foco e distância do alvo): o que tem o texto, ou o 1º visível.
  const ref = input ?? visible[0] ?? null;
  const counts = Object.fromEntries(SEARCH_LINK_CLASSES.map((c) => [c, 0])) as Record<SearchLinkClass, number>;
  let links = 0;
  let results: E | null = null;
  let tag: E | null = null;
  for (const el of page.links()) {
    if (!seen(page, el)) continue;
    links++;
    const href = page.href(el);
    const cls = href === null ? 'other' : classifySearchHref(href, query);
    counts[cls]++;
    if (cls === 'resultsExact') results ??= el;
    if (cls === 'tagExact') tag ??= el;
  }
  let seeAll = 0;
  let seeAllLinks = 0;
  let seeAllLinkClass: SearchOpenDiag['seeAllLinkClass'] = 'none';
  for (const el of page.seeAll()) {
    if (!seen(page, el)) continue;
    seeAll++;
    const link = page.linkOf(el);
    if (link === null) continue;
    seeAllLinks++;
    if (seeAllLinkClass === 'none') {
      const href = page.href(link);
      seeAllLinkClass = href === null ? 'other' : classifySearchHref(href, query);
    }
  }
  const pick = results !== null ? { el: results, kind: 'results' as const } : tag !== null ? { el: tag, kind: 'tag' as const } : null;
  const target: SearchOpenTarget | null = pick === null ? null : {
    kind: pick.kind,
    tag: page.tagName(pick.el).toLowerCase() === 'a' ? 'a' : 'other',
    role: searchRoleOf(page.role(pick.el)),
    containerRole: containerRoleOf(page, pick.el),
    inDialog: page.inDialog(pick.el),
    nearInput: ref === null ? null : nearLevel(page, ref, pick.el),
  };
  const row = scanRow(page, query, ref);
  // Itens da lista de sugestões: clicáveis visíveis perto da caixa.
  let nearClickables = 0;
  let nearNoHref = 0;
  if (ref !== null) {
    const depths = ancestorDepths(page, ref, SEARCH_TARGET_NEAR_MAX_LEVELS);
    for (const el of page.nearClickables()) {
      if (!seen(page, el) || levelFrom(page, depths, el, SEARCH_TARGET_NEAR_MAX_LEVELS) === null) continue;
      nearClickables++;
      if (page.linkOf(el) === null) nearNoHref++;
    }
  }
  const form = ref === null ? { inForm: false, hasSubmit: false } : page.form(ref);
  const active = page.activeElement();
  return {
    diag: {
      inputs: cap(all.length),
      visibleInputs: cap(visible.length),
      valueMatches: input !== null,
      inputFocused: ref !== null && active === ref,
      links: cap(links),
      resultsExact: cap(counts.resultsExact),
      resultsOther: cap(counts.resultsOther),
      tagExact: cap(counts.tagExact),
      tagOther: cap(counts.tagOther),
      profile: cap(counts.profile),
      post: cap(counts.post),
      location: cap(counts.location),
      other: cap(counts.other),
      seeAll: cap(seeAll),
      seeAllLinks: cap(seeAllLinks),
      seeAllLinkClass,
      target,
      queryTextExact: cap(row.exact),
      queryTextContains: cap(row.contains),
      queryRow: row.shape,
      nearClickables: cap(nearClickables),
      nearNoHref: cap(nearNoHref),
      inputInForm: form.inForm,
      formHasSubmit: form.inForm && form.hasSubmit,
      willSubmit: false,
    },
    input,
    target: pick,
  };
}

/**
 * Um gesto de pessoa da caixa para a página de resultados. inspect: só a leitura (nada clicado, nenhuma tecla, foco
 * intocado). link: pausa como antes de um clique, lê de novo e clica só no link alvo (resultados do texto exato, senão o
 * item da hashtag); sem alvo = NO_RESULTS_LINK. enter: o input com o texto recebe o foco se não tiver (focus(), marcado no
 * diag), pausa curta e Enter nele (com o envio implícito do form, se houver: willSubmit no diag; na interface de
 * 2026-12-19 o Enter não abriu a página de resultados). auto: link se houver alvo, senão enter (também se o alvo sumir na
 * pausa). Sem caixa
 * visível com o texto exato = NO_SEARCH_BOX sem agir. O clique e o Enter rodam depois de a resposta sair (defer), como no
 * navigate: o gesto pode trocar a página, e a resposta precisa chegar antes.
 */
export async function performSearchOpen<E extends object>(page: SearchOpenPage<E>, opts: SearchOpenOptions): Promise<SearchOpenAnswer | SearchOpenRefusal> {
  const deadline = page.now() + opts.budgetMs;
  const room = () => deadline - page.now() - SEARCH_OPEN_REPLY_RESERVE_MS;
  const pause = async (spec: DelaySpec) => {
    const d = Math.max(0, Math.min(page.delay(spec), room()));
    if (d > 0) await page.sleep(d);
  };
  const late = () => room() < 0;

  let scan = scanSearchPage(page, opts.query);
  if (opts.how === 'inspect') return { method: 'none', diag: { ...scan.diag, focusCalled: false } };
  if (scan.input === null) return { error: 'NO_SEARCH_BOX' };
  if (opts.how === 'link' && scan.target === null) return { error: 'NO_RESULTS_LINK' };
  if (room() < SEARCH_OPEN_MIN_ACT_MS) return { error: 'TIMEOUT' };


  if (opts.how === 'link' || (opts.how === 'auto' && scan.target !== null)) {
    await pause(PAUSE_BEFORE_CLICK);
    // As sugestões mudam enquanto a página busca: lê de novo e clica só no alvo que estiver lá agora.
    const again = scanSearchPage(page, opts.query);
    if (again.target !== null) {
      if (late()) return { error: 'TIMEOUT' };
      const el = again.target.el;
      page.defer(() => page.click(el));
      return { method: 'link', diag: { ...again.diag, focusCalled: false } };
    }
    if (opts.how === 'link') return { error: 'NO_RESULTS_LINK' };
    // auto: a sugestão sumiu na pausa; segue para o Enter na caixa que ainda tiver o texto.
    if (again.input === null) return { error: 'NO_SEARCH_BOX' };
    scan = again;
  }

  const input = scan.input!;
  let focusCalled = false;
  if (page.activeElement() !== input) {
    page.focus(input);
    focusCalled = true;
  }
  await pause(PAUSE_BEFORE_ENTER);
  // A caixa ainda está lá, visível e com o texto? Senão, nada.
  if (!seen(page, input) || !holdsQuery(page, input, opts.query)) return { error: 'NO_SEARCH_BOX' };
  if (late()) return { error: 'TIMEOUT' };
  const willSubmit = page.form(input).inForm;
  page.defer(() => page.pressEnter(input));
  return { method: 'enter', diag: { ...scan.diag, focusCalled, willSubmit } };
}

/**
 * Abridor da aba com trava: um segundo pedido enquanto outro não terminou (inclusive o gesto adiado) responde BUSY sem agir.
 * A trava sai quando o gesto roda, ou quando o pedido termina sem gesto (inspect, recusa, erro).
 */
export function createSearchOpener<E extends object>(page: SearchOpenPage<E>): (opts: SearchOpenOptions) => Promise<SearchOpenAnswer | SearchOpenRefusal> {
  let busy = false;
  return async (opts) => {
    if (busy) return { error: 'BUSY' };
    busy = true;
    let deferred = false;
    const release = () => {
      busy = false;
    };
    const guarded: SearchOpenPage<E> = {
      ...page,
      defer: (fn) => {
        deferred = true;
        page.defer(() => {
          try {
            fn();
          } finally {
            release();
          }
        });
      },
    };
    try {
      const out = await performSearchOpen(guarded, opts);
      if (!deferred) release();
      return out;
    } catch (err) {
      if (!deferred) release();
      throw err;
    }
  };
}

/** Pedido SEARCH_OPEN_GO do service worker: { query, how, budgetMs }. null se fora do formato. */
export function parseSearchOpenRequest(raw: unknown): SearchOpenOptions | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { query, how, budgetMs } = raw as { query?: unknown; how?: unknown; budgetMs?: unknown };
  if (!isSearchQuery(query)) return null;
  if (typeof how !== 'string' || !(SEARCH_OPEN_HOWS as readonly string[]).includes(how)) return null;
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > SEARCH_OPEN_MAX_TIMEOUT_MS) return null;
  return { query, how: how as SearchOpenHow, budgetMs };
}

/** SearchOpenPage sobre o DOM de verdade (o content script usa esta; os testes injetam a medição). */
export function domSearchOpenPage(win: Window & typeof globalThis): SearchOpenPage<HTMLElement> {
  const doc = win.document;
  // true = o evento não foi cancelado (dispatchEvent devolve false com preventDefault).
  const enterKey = (el: HTMLElement, type: 'keydown' | 'keypress' | 'keyup'): boolean =>
    el.dispatchEvent(
      new win.KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, ...(type === 'keypress' ? { charCode: 13 } : {}),
        bubbles: true, cancelable: true, composed: true, view: win,
      }),
    );
  return {
    inputs: () => Array.from(doc.querySelectorAll<HTMLElement>(SELECTORS.searchInput)).filter((el) => !inPeopleDialog(el)),
    links: () => Array.from(doc.querySelectorAll<HTMLElement>(SELECTORS.link)),
    href: (el) => {
      try {
        return new URL(el.getAttribute('href') ?? '', doc.baseURI).href;
      } catch {
        return null;
      }
    },
    seeAll: () => findSearchSeeAll(doc as unknown as Parameters<typeof findSearchSeeAll>[0]).filter((e): e is ElementLike & HTMLElement => e instanceof win.HTMLElement),
    queryText: (query) => {
      const found = findQueryText(doc as unknown as Parameters<typeof findQueryText>[0], query);
      const html = (list: ElementLike[]) => list.filter((e): e is ElementLike & HTMLElement => e instanceof win.HTMLElement);
      return { exact: html(found.exact), contains: html(found.contains) };
    },
    clickableOf: (el) => {
      let cur: HTMLElement | null = el;
      for (let i = 0; i <= SEARCH_ROW_CLICKABLE_MAX_LEVELS && cur !== null; i++, cur = cur.parentElement) {
        if (cur.matches(SEARCH_ROW_CLICKABLE)) return cur;
      }
      return null;
    },
    nearClickables: () => Array.from(doc.querySelectorAll<HTMLElement>(SEARCH_NEAR_CLICKABLES)),
    hasTabindex: (el) => el.hasAttribute('tabindex'),
    siblingCount: (el) => el.parentElement?.children.length ?? 0,
    form: (el) => {
      const form = el instanceof win.HTMLInputElement ? el.form : null;
      if (form === null) return { inForm: false, hasSubmit: false };
      // Botão de envio pela semântica do form (form.elements: também os de fora com form=...): button sem type ou
      // type=submit (o type padrão é submit) e input[type=submit].
      const hasSubmit = Array.from(form.elements).some(
        (e) => (e instanceof win.HTMLButtonElement || e instanceof win.HTMLInputElement) && e.type === 'submit',
      );
      return { inForm: true, hasSubmit };
    },
    linkOf: (el) => el.closest<HTMLElement>(SELECTORS.link),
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
    value: (el) => (el instanceof win.HTMLInputElement ? el.value : ''),
    activeElement: () => {
      const a = doc.activeElement;
      return a instanceof win.HTMLElement ? a : null;
    },
    focus: (el) => el.focus({ preventScroll: true }),
    ancestor: (el, levels) => {
      let cur: HTMLElement | null = el;
      for (let i = 0; i < levels && cur !== null; i++) cur = cur.parentElement;
      return cur;
    },
    tagName: (el) => el.tagName,
    role: (el) => el.getAttribute('role'),
    inDialog: (el) => el.closest(SELECTORS.dialog) !== null,
    click: (el) => dispatchClick(el, win),
    pressEnter: (el) => {
      // Como o navegador: keydown cancelado = nem keypress nem envio; keypress não cancelado num input de form = envio
      // implícito, aqui form.requestSubmit() (dispara o submit e o onSubmit da página; nunca form.submit(), nunca clique).
      try {
        if (!enterKey(el, 'keydown')) return;
        const pressed = enterKey(el, 'keypress');
        const form = el instanceof win.HTMLInputElement ? el.form : null;
        if (pressed && form !== null) form.requestSubmit();
      } finally {
        enterKey(el, 'keyup');
      }
    },
    sleep,
    delay: (spec) => randomDelay(spec),
    defer: (fn) => void win.setTimeout(fn, 0),
    now: () => Date.now(),
  };
}

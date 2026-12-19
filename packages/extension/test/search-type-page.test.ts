// Digitação na busca no content script: página inventada (sem layout) com elementos simples, relógio falso e um registro
// do que foi feito; e o domSearchPage sobre o jsdom (eventos de tecla e input, setter nativo), com medição injetada.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { SEARCH_QUERY_MAX_CHARS, SEARCH_TYPE_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import type { Measure } from '../src/navigate-page';
import {
  KEY_HESITATION_CHANCE, PAUSE_AFTER_SEARCH_CLEAR, PAUSE_AFTER_SEARCH_CLICK, PAUSE_BEFORE_CLICK, PAUSE_BETWEEN_KEYS, PAUSE_KEY_HESITATION,
} from '../src/pause';
import type { DelaySpec } from '../src/pause';
import {
  SEARCH_FOCUS_WAIT_MS, SEARCH_KEY_ESTIMATE_MS, SEARCH_MIN_PREP_MS, SEARCH_REPLY_RESERVE_MS, createSearchTyper, domSearchPage, isSearchQuery,
  keyCodeOf, nearInput, parseSearchTypeRequest, performSearchType, pointTarget,
} from '../src/search-type-page';
import type { SearchBoxPage } from '../src/search-type-page';

interface El {
  name: string;
  parent: El | null;
  link?: boolean;
}

const VIEW = { width: 1_280, height: 800 };
const shown = (top = 20): Measure => ({ rect: { top, left: 100, width: 260, height: 36 }, display: 'block', visibility: 'visible', viewport: VIEW });
const hidden: Measure = { rect: { top: 0, left: 0, width: 0, height: 0 }, display: 'none', visibility: 'visible', viewport: VIEW };

interface FakeOpts {
  /** O que fica no ponto do input: 'cover' (vizinho na caixa), 'input', 'none', 'foreign' (longe) ou 'link' (cobertura num link). */
  point?: 'cover' | 'input' | 'none' | 'foreign' | 'link';
  /** Quem recebe o foco com o clique: o próprio input, outro input (a caixa troca de input), nenhum. */
  focusOnClick?: 'input' | 'other' | 'none' | 'stray';
  /** Depois de quantos ms (do clique) o foco chega. */
  focusDelayMs?: number;
  /** focus() funciona. */
  focusWorks?: boolean;
  /** Texto já na caixa. */
  initial?: string;
  /** Caixas: medidas (padrão: uma visível). */
  measures?: Measure[];
  /** Pausa devolvida por spec (padrão: a mediana). */
  delay?: (spec: DelaySpec) => number;
  randoms?: number[];
  visible?: boolean;
}

function fakePage(o: FakeOpts = {}) {
  const root: El = { name: 'root', parent: null };
  const box: El = { name: 'box', parent: root };
  const wrap: El = { name: 'wrap', parent: box };
  const measures = o.measures ?? [shown()];
  const inputs: El[] = measures.map((_, i) => ({ name: 'input' + i, parent: wrap }));
  const other: El = { name: 'other-input', parent: box };
  // Outro campo de texto da página (fora da caixa de busca), que fica com o foco.
  const stray: El = { name: 'stray-input', parent: root };
  const cover: El = { name: 'cover', parent: o.point === 'link' ? { name: 'a', parent: box, link: true } : box };
  const far: El = { name: 'far', parent: { name: 'x1', parent: { name: 'x2', parent: { name: 'x3', parent: { name: 'x4', parent: { name: 'x5', parent: { name: 'x6', parent: root } } } } } } };
  let clock = 50_000;
  let active: El | null = null;
  let clickedAt: number | null = null;
  const values = new Map<El, string>();
  for (const i of inputs) values.set(i, o.initial ?? '');
  values.set(other, o.initial ?? '');
  const log: string[] = [];
  const settleFocus = () => {
    if (clickedAt === null || active !== null) return;
    if (clock - clickedAt < (o.focusDelayMs ?? 0)) return;
    const f = o.focusOnClick ?? 'input';
    if (f === 'input') active = inputs[0]!;
    else if (f === 'other') active = other;
    else if (f === 'stray') active = stray;
  };
  const page: SearchBoxPage<El> = {
    inputs: () => (o.focusOnClick === 'other' && clickedAt !== null ? [...inputs, other] : inputs),
    measure: (el) => (el === other ? shown(80) : measures[inputs.indexOf(el)] ?? hidden),
    elementAt: () => {
      const p = o.point ?? 'cover';
      return p === 'none' ? null : p === 'input' ? inputs[0]! : p === 'foreign' ? far : cover;
    },
    ancestor: (el, n) => {
      let cur: El | null = el;
      for (let i = 0; i < n && cur !== null; i++) cur = cur.parent;
      return cur;
    },
    insideLink: (el) => {
      for (let cur: El | null = el; cur !== null; cur = cur.parent) if (cur.link) return true;
      return false;
    },
    click: (el) => {
      log.push('click:' + el.name);
      clickedAt = clock;
      settleFocus();
    },
    activeInput: () => {
      settleFocus();
      return active;
    },
    focus: (el) => {
      log.push('focus:' + el.name);
      if (o.focusWorks ?? true) active = el;
    },
    value: (el) => values.get(el) ?? '',
    clear: (el) => {
      log.push('clear:' + el.name);
      values.set(el, '');
    },
    typeChar: (el, ch) => {
      const v = (values.get(el) ?? '') + ch;
      values.set(el, v);
      log.push('key:' + el.name + ':' + v + '@' + clock);
    },
    visible: () => o.visible ?? true,
    sleep: async (ms) => {
      log.push('sleep:' + ms);
      clock += ms;
    },
    delay: (spec) => {
      const name = spec === PAUSE_BEFORE_CLICK ? 'antes' : spec === PAUSE_AFTER_SEARCH_CLICK ? 'clique' : spec === PAUSE_AFTER_SEARCH_CLEAR ? 'apagou'
        : spec === PAUSE_BETWEEN_KEYS ? 'tecla' : spec === PAUSE_KEY_HESITATION ? 'hesita' : '?';
      log.push('delay:' + name);
      return o.delay ? o.delay(spec) : spec.medianMs;
    },
    random: (() => {
      let r = 0;
      const list = o.randoms ?? [0.5];
      return () => list[Math.min(r++, list.length - 1)]!;
    })(),
    now: () => clock,
  };
  return { page, log, values, inputs, other, cover, get clock() { return clock; }, keys: () => log.filter((l) => l.startsWith('key:')) };
}

describe('performSearchType', () => {
  it('clica na cobertura da caixa, espera o foco e digita uma tecla por vez com pausas; nunca Enter', async () => {
    const f = fakePage();
    const start = f.clock;
    const out = await performSearchType(f.page, { query: 'bolo', budgetMs: 10_000 });
    expect(out).toEqual({
      typed: 4,
      lastKeyAt: f.clock,
      focused: true,
      visible: true,
      cleared: false,
      diag: {
        candidates: 1, visibleCandidates: 1, pointHit: true, clickedCover: true, pointForeign: false, focusedByClick: true, focusCalled: false,
        activeMatched: true, inputSwapped: false,
      },
    });
    expect(f.log.filter((l) => l.startsWith('click:'))).toEqual(['click:cover']);
    expect(f.keys().map((k) => k.split('@')[0])).toEqual(['key:input0:b', 'key:input0:bo', 'key:input0:bol', 'key:input0:bolo']);
    // Pausa antes do clique, depois dele, e uma entre cada tecla (não antes da primeira).
    const delays = f.log.filter((l) => l.startsWith('delay:'));
    expect(delays).toEqual(['delay:antes', 'delay:clique', 'delay:tecla', 'delay:tecla', 'delay:tecla']);
    expect(f.log.indexOf('click:cover')).toBeGreaterThan(f.log.indexOf('delay:antes'));
    expect(f.log.join()).not.toMatch(/Enter|focus:/);
    expect(f.clock - start).toBeLessThanOrEqual(10_000 - SEARCH_REPLY_RESERVE_MS);
  });

  it('as teclas saem espaçadas (60 a 450 ms) e de vez em quando com uma hesitação (400 a 1200 ms)', async () => {
    expect(PAUSE_BETWEEN_KEYS.medianMs).toBe(140);
    expect(PAUSE_BETWEEN_KEYS.minMs).toBe(60);
    expect(PAUSE_BETWEEN_KEYS.maxMs).toBe(450);
    expect(PAUSE_KEY_HESITATION.minMs).toBe(400);
    expect(PAUSE_KEY_HESITATION.maxMs).toBe(1_200);
    expect(KEY_HESITATION_CHANCE).toBe(0.05);
    const f = fakePage({ randoms: [0.5, 0.01, 0.5] });
    await performSearchType(f.page, { query: 'abcd', budgetMs: 10_000 });
    expect(f.log.filter((l) => l === 'delay:tecla' || l === 'delay:hesita')).toEqual(['delay:tecla', 'delay:hesita', 'delay:tecla']);
    const at = f.keys().map((k) => Number(k.split('@')[1]));
    expect(at[1]! - at[0]!).toBe(140);
    expect(at[2]! - at[1]!).toBe(650);
  });

  it('texto anterior na caixa: apaga (selecionar tudo e Backspace) e pausa antes da primeira tecla', async () => {
    const f = fakePage({ initial: 'antigo' });
    const out = await performSearchType(f.page, { query: 'novo', budgetMs: 10_000 });
    expect(out).toMatchObject({ typed: 4, cleared: true });
    const clear = f.log.indexOf('clear:input0');
    expect(clear).toBeGreaterThan(-1);
    expect(f.log[clear + 1]).toBe('delay:apagou');
    expect(f.values.get(f.inputs[0]!)).toBe('novo');
  });

  it('o clique leva o foco a outro input (a caixa troca de input ao abrir): digita nele', async () => {
    const f = fakePage({ focusOnClick: 'other' });
    const out = await performSearchType(f.page, { query: 'xy', budgetMs: 10_000 });
    expect(out).toMatchObject({ typed: 2, focused: true, diag: { focusedByClick: true, focusCalled: false, inputSwapped: true, activeMatched: true } });
    expect(f.values.get(f.other)).toBe('xy');
    expect(f.values.get(f.inputs[0]!)).toBe('');
  });

  it('o foco fica num campo que não é a caixa de busca: nunca digita nele; focus() na caixa visível', async () => {
    const f = fakePage({ focusOnClick: 'stray' });
    const out = await performSearchType(f.page, { query: 'xy', budgetMs: 10_000 });
    expect(out).toMatchObject({ typed: 2, focused: true, diag: { focusedByClick: false, focusCalled: true, activeMatched: true } });
    expect(f.log).toContain('focus:input0');
    expect(f.values.get(f.inputs[0]!)).toBe('xy');
    expect(f.keys().every((k) => k.startsWith('key:input0:'))).toBe(true);
  });

  it('o foco demora um pouco: espera (até 1,5 s) sem chamar focus()', async () => {
    const f = fakePage({ focusDelayMs: 900 });
    const out = await performSearchType(f.page, { query: 'ab', budgetMs: 10_000 });
    expect(out).toMatchObject({ focused: true, diag: { focusedByClick: true, focusCalled: false } });
    expect(f.log).not.toContain('focus:input0');
  });

  it('o clique não dá foco: depois da espera, focus() na caixa visível', async () => {
    const f = fakePage({ focusOnClick: 'none' });
    const t0 = f.clock;
    const out = await performSearchType(f.page, { query: 'ab', budgetMs: 10_000 });
    expect(out).toMatchObject({ typed: 2, focused: true, diag: { focusedByClick: false, focusCalled: true, inputSwapped: false } });
    const focusAt = f.log.indexOf('focus:input0');
    expect(focusAt).toBeGreaterThan(f.log.indexOf('click:cover'));
    // Esperou o foco: a pausa antes do clique, a de depois e a espera (até SEARCH_FOCUS_WAIT_MS).
    expect(f.clock - t0).toBeGreaterThanOrEqual(PAUSE_BEFORE_CLICK.medianMs + PAUSE_AFTER_SEARCH_CLICK.medianMs + SEARCH_FOCUS_WAIT_MS - 100);
  });

  it('nem focus() pega o foco: digita mesmo assim e responde focused false', async () => {
    const f = fakePage({ focusOnClick: 'none', focusWorks: false });
    expect(await performSearchType(f.page, { query: 'ab', budgetMs: 10_000 })).toMatchObject({ typed: 2, focused: false, diag: { focusCalled: true } });
  });

  it('alvo do clique: o próprio input, nada no ponto, algo longe da caixa ou num link = clica no input', async () => {
    for (const [point, want] of [
      ['input', { pointHit: true, clickedCover: false, pointForeign: false }],
      ['none', { pointHit: false, clickedCover: false, pointForeign: false }],
      ['foreign', { pointHit: true, clickedCover: false, pointForeign: true }],
      ['link', { pointHit: true, clickedCover: false, pointForeign: true }],
    ] as const) {
      const f = fakePage({ point });
      expect(await performSearchType(f.page, { query: 'a', budgetMs: 5_000 }), point).toMatchObject({ diag: want });
      expect(f.log.filter((l) => l.startsWith('click:')), point).toEqual(['click:input0']);
    }
  });

  it('pointTarget: mira o centro do input', () => {
    const f = fakePage();
    const seen: [number, number][] = [];
    const page = { ...f.page, elementAt: (x: number, y: number) => (seen.push([x, y]), null) };
    pointTarget(page, f.inputs[0]!, shown(20));
    expect(seen).toEqual([[230, 38]]);
  });

  it('nenhuma caixa visível (ausente, escondida ou fora da janela): NO_SEARCH_BOX sem clicar nem digitar', async () => {
    for (const measures of [[], [hidden], [shown(-200)], [shown(5_000)]]) {
      const f = fakePage({ measures });
      expect(await performSearchType(f.page, { query: 'abc', budgetMs: 10_000 })).toEqual({ error: 'NO_SEARCH_BOX' });
      expect(f.log).toEqual([]);
    }
  });

  it('várias caixas: usa a primeira visível e conta as candidatas', async () => {
    const f = fakePage({ measures: [hidden, shown(40)] });
    const page = { ...f.page, elementAt: () => f.inputs[1]! };
    const out = await performSearchType(page, { query: 'a', budgetMs: 5_000 });
    expect(out).toMatchObject({ diag: { candidates: 2, visibleCandidates: 1 } });
    expect(f.log).toContain('click:input1');
  });

  it('prazo curto para o texto todo: TIMEOUT antes de clicar ou digitar', async () => {
    const q = 'a'.repeat(20);
    const need = SEARCH_MIN_PREP_MS + 20 * SEARCH_KEY_ESTIMATE_MS;
    const f = fakePage();
    expect(await performSearchType(f.page, { query: q, budgetMs: need + SEARCH_REPLY_RESERVE_MS - 1 })).toEqual({ error: 'TIMEOUT' });
    expect(f.log).toEqual([]);
    const g = fakePage();
    expect(await performSearchType(g.page, { query: q, budgetMs: need + SEARCH_REPLY_RESERVE_MS })).toMatchObject({ typed: 20 });
  });

  it('nunca passa do prazo: pausas grandes encolhem e todas as teclas saem', async () => {
    const q = 'a'.repeat(SEARCH_QUERY_MAX_CHARS);
    const budget = SEARCH_MIN_PREP_MS + SEARCH_QUERY_MAX_CHARS * SEARCH_KEY_ESTIMATE_MS + SEARCH_REPLY_RESERVE_MS;
    const f = fakePage({ delay: (s) => s.maxMs * 3, focusOnClick: 'none', initial: 'x' });
    const t0 = f.clock;
    const out = await performSearchType(f.page, { query: q, budgetMs: budget });
    expect(out).toMatchObject({ typed: SEARCH_QUERY_MAX_CHARS });
    expect(f.clock - t0).toBeLessThanOrEqual(budget - SEARCH_REPLY_RESERVE_MS);
  });

  it('caracteres fora do ASCII (acento, emoji) contam como uma tecla cada', async () => {
    const f = fakePage();
    const q = 'pão ' + String.fromCodePoint(0x1f35e);
    const out = await performSearchType(f.page, { query: q, budgetMs: 10_000 });
    expect(out).toMatchObject({ typed: 5 });
    expect(f.values.get(f.inputs[0]!)).toBe(q);
  });

  it('página escondida: digita e responde visible false', async () => {
    const f = fakePage({ visible: false });
    expect(await performSearchType(f.page, { query: 'a', budgetMs: 5_000 })).toMatchObject({ visible: false, typed: 1 });
  });
});

describe('createSearchTyper: uma digitação por vez', () => {
  it('a segunda enquanto a primeira não terminou responde BUSY sem agir; depois a aba fica livre', async () => {
    const f = fakePage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: SearchBoxPage<El> = { ...f.page, sleep: async (ms) => { await gate; await f.page.sleep(ms); } };
    const type = createSearchTyper(slow);
    const first = type({ query: 'ab', budgetMs: 10_000 });
    expect(await type({ query: 'cd', budgetMs: 10_000 })).toEqual({ error: 'BUSY' });
    release();
    expect(await first).toMatchObject({ typed: 2 });
    expect(await type({ query: 'cd', budgetMs: 10_000 })).toMatchObject({ typed: 2 });
  });

  it('erro inesperado solta a trava', async () => {
    const f = fakePage();
    let fail = true;
    const type = createSearchTyper({ ...f.page, click: (el) => { if (fail) throw new Error('x'); f.page.click(el); } });
    await expect(type({ query: 'a', budgetMs: 5_000 })).rejects.toThrow('x');
    fail = false;
    expect(await type({ query: 'a', budgetMs: 5_000 })).toMatchObject({ typed: 1 });
  });
});

describe('parseSearchTypeRequest e isSearchQuery', () => {
  it('aceita { query válida, budgetMs 1..60 s }; o resto é null', () => {
    expect(parseSearchTypeRequest({ type: 'insta:searchType', query: 'torta de exemplo', budgetMs: 9_000 })).toEqual({ query: 'torta de exemplo', budgetMs: 9_000 });
    const ctl = (n: number) => String.fromCharCode(n);
    for (const bad of [
      null, 'x', {}, { query: 'a' }, { query: '', budgetMs: 1 }, { query: ' a', budgetMs: 1 }, { query: 'a ', budgetMs: 1 },
      { query: 'a'.repeat(61), budgetMs: 1 }, { query: 'a' + ctl(10) + 'b', budgetMs: 1 }, { query: 'a' + ctl(0x2029), budgetMs: 1 },
      { query: 'a', budgetMs: 0 }, { query: 'a', budgetMs: SEARCH_TYPE_MAX_TIMEOUT_MS + 1 }, { query: 'a', budgetMs: 1.5 }, { query: 5, budgetMs: 1 },
    ]) {
      expect(parseSearchTypeRequest(bad)).toBeNull();
    }
    expect(isSearchQuery('a'.repeat(60))).toBe(true);
  });

  it('keyCodeOf: letras, dígitos e espaço; o resto vazio', () => {
    expect(keyCodeOf('b')).toBe('KeyB');
    expect(keyCodeOf('Q')).toBe('KeyQ');
    expect(keyCodeOf('7')).toBe('Digit7');
    expect(keyCodeOf(' ')).toBe('Space');
    expect(keyCodeOf('#')).toBe('');
    expect(keyCodeOf('ã')).toBe('');
  });
});

describe('domSearchPage (jsdom)', () => {
  function dom(html: string) {
    const d = new JSDOM('<!doctype html><html><body>' + html + '</body></html>', { url: 'https://www.instagram.com/explore/' });
    const win = d.window as unknown as Window & typeof globalThis;
    return { win, doc: win.document };
  }
  const BOX = '<div id="box"><div id="wrap"><input id="q" type="text" aria-label="Entrada da pesquisa" placeholder="Pesquisar"></div><div id="cover" role="button"></div></div>';

  it('acha a caixa pelo aria-label (pt-BR e en), nunca o campo Pesquisar do inbox', () => {
    const { win } = dom(BOX + '<input id="inbox" placeholder="Pesquisar"><input id="en" aria-label="Search input">');
    const page = domSearchPage(win);
    expect(page.inputs().map((e) => e.id)).toEqual(['q', 'en']);
  });

  it('cada tecla: keydown, valor novo pelo setter nativo, um input insertText com o caractere e keyup', () => {
    const { win, doc } = dom(BOX);
    const el = doc.getElementById('q') as HTMLInputElement;
    const seen: string[] = [];
    for (const t of ['keydown', 'keyup']) el.addEventListener(t, (e) => seen.push(t + ':' + (e as KeyboardEvent).key + ':' + el.value));
    el.addEventListener('input', (e) => {
      const ie = e as InputEvent;
      seen.push('input:' + ie.inputType + ':' + ie.data + ':' + el.value + ':' + String(ie.bubbles));
    });
    // Um setter próprio no elemento (como o rastreador de valor do React) não é usado: o nativo do protótipo é.
    let own = 0;
    Object.defineProperty(el, 'value', {
      configurable: true,
      get() { return Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.get!.call(el); },
      set() { own++; },
    });
    const page = domSearchPage(win);
    page.typeChar(el, 'o');
    page.typeChar(el, 'i');
    expect(seen).toEqual([
      'keydown:o:', 'input:insertText:o:o:true', 'keyup:o:o',
      'keydown:i:o', 'input:insertText:i:oi:true', 'keyup:i:oi',
    ]);
    expect(own).toBe(0);
    expect(page.value(el)).toBe('oi');
  });

  it('apagar: Ctrl+A, Backspace, valor vazio e um input deleteContentBackward', () => {
    const { win, doc } = dom(BOX);
    const el = doc.getElementById('q') as HTMLInputElement;
    el.value = 'antigo';
    const seen: string[] = [];
    for (const t of ['keydown', 'keyup']) el.addEventListener(t, (e) => seen.push(t + ':' + (e as KeyboardEvent).key));
    el.addEventListener('input', (e) => seen.push('input:' + (e as InputEvent).inputType + ':' + el.value));
    domSearchPage(win).clear(el);
    expect(seen).toEqual(['keydown:Control', 'keydown:a', 'keyup:a', 'keyup:Control', 'keydown:Backspace', 'input:deleteContentBackward:', 'keyup:Backspace']);
    expect(el.value).toBe('');
  });

  it('clique como pessoa (pointer e mouse) no elemento; activeInput só para input de texto; nenhum Enter', () => {
    const { win, doc } = dom(BOX + '<input id="cb" type="checkbox">');
    const cover = doc.getElementById('cover')!;
    const seen: string[] = [];
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) cover.addEventListener(t, () => seen.push(t));
    const keys: string[] = [];
    doc.addEventListener('keydown', (e) => keys.push((e as KeyboardEvent).key), true);
    const page = domSearchPage(win);
    page.click(cover);
    expect(seen).toEqual(expect.arrayContaining(['mousedown', 'mouseup', 'click']));
    expect(seen.at(-1)).toBe('click');
    const q = doc.getElementById('q')!;
    page.focus(q);
    expect(page.activeInput()).toBe(q);
    (doc.getElementById('cb') as HTMLInputElement).focus();
    expect(page.activeInput()).toBeNull();
    page.typeChar(q, 'a');
    expect(keys).not.toContain('Enter');
  });

  it('ancestor, contains, insideLink e elementFromPoint (ausente no jsdom = null; injetado = o elemento)', () => {
    const { win, doc } = dom(BOX + '<a href="/conta_exemplo/"><span id="in-link">x</span></a><div><div><div><div><div><div><span id="deep">y</span></div></div></div></div></div></div>');
    const page = domSearchPage(win);
    const q = doc.getElementById('q')!;
    expect(page.ancestor(q, 2)!.id).toBe('box');
    expect(nearInput(page, q, doc.getElementById('cover')!)).toBe(true);
    // Longe da caixa (o único ancestral comum fica a mais de 5 níveis do elemento): não é a cobertura.
    expect(nearInput(page, q, doc.getElementById('deep')!)).toBe(false);
    expect(page.insideLink(doc.getElementById('in-link')!)).toBe(true);
    expect(page.insideLink(doc.getElementById('cover')!)).toBe(false);
    expect(page.elementAt(10, 10)).toBeNull();
    (doc as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () => doc.getElementById('cover');
    expect(page.elementAt(10, 10)).toBe(doc.getElementById('cover'));
  });

  it('de ponta a ponta no jsdom (medição injetada): clica na cobertura, foca o input e digita', async () => {
    const { win, doc } = dom(BOX);
    const q = doc.getElementById('q') as HTMLInputElement;
    const cover = doc.getElementById('cover')!;
    (doc as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => cover;
    // A cobertura passa o foco ao input no clique (como a caixa do Instagram faz).
    cover.addEventListener('click', () => q.focus());
    const values: string[] = [];
    q.addEventListener('input', () => values.push(q.value));
    const real = domSearchPage(win);
    const page: SearchBoxPage<HTMLElement> = { ...real, measure: () => shown(), sleep: async () => {}, delay: () => 0 };
    const out = await performSearchType(page, { query: 'bolo', budgetMs: 10_000 });
    expect(out).toMatchObject({ typed: 4, focused: true, cleared: false, diag: { clickedCover: true, focusedByClick: true, focusCalled: false } });
    expect(values).toEqual(['b', 'bo', 'bol', 'bolo']);
  });
});

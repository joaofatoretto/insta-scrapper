// Da caixa aos resultados no content script (sessão 2.7): página inventada (sem layout) com elementos simples, relógio falso
// e um registro do que foi feito; e o domSearchOpenPage sobre o jsdom, com medição injetada. Só dados inventados.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { SEARCH_OPEN_MAX_TIMEOUT_MS } from '@insta/shared/constants';
import type { Measure } from '../src/navigate-page';
import { PAUSE_BEFORE_CLICK, PAUSE_BEFORE_ENTER } from '../src/pause';
import { queryTextMatch } from '../src/selectors';
import type { DelaySpec } from '../src/pause';
import {
  SEARCH_OPEN_MIN_ACT_MS, SEARCH_OPEN_REPLY_RESERVE_MS, createSearchOpener, domSearchOpenPage, nearLevel, parseSearchOpenRequest,
  performSearchOpen, scanSearchPage,
} from '../src/search-open-page';
import type { SearchOpenPage } from '../src/search-open-page';

const IG = 'https://www.instagram.com';
const VIEW = { width: 1_280, height: 800 };
const shown = (top = 20): Measure => ({ rect: { top, left: 100, width: 260, height: 36 }, display: 'block', visibility: 'visible', viewport: VIEW });
const hidden: Measure = { rect: { top: 0, left: 0, width: 0, height: 0 }, display: 'none', visibility: 'visible', viewport: VIEW };

interface El {
  name: string;
  parent: El | null;
  tag?: string;
  role?: string;
  href?: string;
  m?: Measure;
  /** Texto visível (só nas folhas de texto). */
  text?: string;
  tabindex?: boolean;
}

interface RowSpec {
  name: string;
  /** Texto da linha (num span dentro do clicável). */
  text: string;
  /** O clicável em volta do texto: div[role=button], link (com href), li[tabindex] ou nenhum. */
  as?: 'button' | 'link' | 'tabindex' | 'none';
  href?: string;
  m?: Measure;
}

interface LinkSpec {
  name: string;
  href: string;
  m?: Measure;
  role?: string;
  /** Pai: a lista de sugestões (padrão) ou a página. */
  under?: 'list' | 'page';
}

interface FakeOpts {
  /** Valor de cada input (padrão: um input visível com o texto). */
  values?: string[];
  inputMeasures?: Measure[];
  links?: LinkSpec[];
  /** Itens "ver todos": dentro de um link (o nome do link) ou soltos. */
  seeAll?: { name: string; link?: string; m?: Measure }[];
  /** Quem tem o foco no começo: o índice do input, ou nenhum. */
  focused?: number | null;
  delay?: (spec: DelaySpec) => number;
  /** Roda na 1ª pausa (a tela muda enquanto a pessoa olha). */
  onSleep?: () => void;
  /** Linhas de sugestão com texto (na lista), depois dos links. */
  rows?: RowSpec[];
  /** Os inputs estão num form, com ou sem botão de envio. */
  form?: 'none' | 'form' | 'form-submit';
}

const Q = '#tag_falsa';
const RESULTS = IG + '/explore/search/keyword/?q=%23tag_falsa';
const TAG = IG + '/explore/tags/tag_falsa/';

function fakePage(o: FakeOpts = {}) {
  const root: El = { name: 'root', parent: null, tag: 'div' };
  const box: El = { name: 'box', parent: root, tag: 'div' };
  const wrap: El = { name: 'wrap', parent: box, tag: 'div' };
  const dialog: El = { name: 'dialog', parent: box, tag: 'div', role: 'dialog' };
  const list: El = { name: 'list', parent: dialog, tag: 'div', role: 'listbox' };
  const values = o.values ?? [Q];
  const inputs: El[] = values.map((_, i) => ({ name: 'input' + i, parent: wrap, tag: 'input', m: o.inputMeasures?.[i] ?? shown() }));
  const value = new Map<El, string>(inputs.map((el, i) => [el, values[i]!]));
  let links: El[] = (o.links ?? []).map((l) => ({ name: l.name, parent: l.under === 'page' ? root : list, tag: 'a', href: l.href, m: l.m ?? shown(100), ...(l.role ? { role: l.role } : {}) }));
  const seeAll: El[] = (o.seeAll ?? []).map((s) => ({ name: s.name, parent: s.link ? links.find((l) => l.name === s.link)! : list, tag: 'span', m: s.m ?? shown(200) }));
  let rowEls: El[] = [];
  const texts: El[] = [];
  for (const r of o.rows ?? []) {
    const as = r.as ?? 'button';
    const wrapper: El = as === 'button' ? { name: r.name, parent: list, tag: 'div', role: 'button', m: r.m ?? shown(300) }
      : as === 'link' ? { name: r.name, parent: list, tag: 'a', href: r.href ?? '/conta_inventada/', m: r.m ?? shown(300) }
      : as === 'tabindex' ? { name: r.name, parent: list, tag: 'li', tabindex: true, m: r.m ?? shown(300) }
      : { name: r.name, parent: list, tag: 'div', m: r.m ?? shown(300) };
    rowEls.push(wrapper);
    texts.push({ name: r.name + '-texto', parent: wrapper, tag: 'span', text: r.text, m: r.m ?? shown(300) });
  }
  // Um botão bem longe da caixa (fora da lista de sugestões): nunca conta em nearClickables.
  let far: El = { name: 'longe', parent: root, tag: 'div' };
  for (let i = 0; i < 14; i++) far = { name: 'nivel' + i, parent: far, tag: 'div' };
  const farButton: El = { name: 'botao-longe', parent: far, tag: 'button', m: shown(400) };
  const isClickable = (el: El, withTabindex: boolean) =>
    el.href !== undefined || el.tag === 'button' || ['button', 'link', 'option'].includes(el.role ?? '') || (withTabindex && el.tabindex === true);
  let active: El | null = o.focused === null ? null : inputs[o.focused ?? 0] ?? null;
  let clock = 80_000;
  const log: string[] = [];
  const deferred: (() => void)[] = [];
  let slept = false;
  const page: SearchOpenPage<El> = {
    inputs: () => inputs,
    links: () => links,
    href: (el) => (el.href === undefined ? null : new URL(el.href, IG + '/').href),
    seeAll: () => seeAll,
    queryText: (query) => {
      const shownTexts = texts.filter((el) => rowEls.includes(el.parent!) || el.parent === list);
      return {
        exact: shownTexts.filter((el) => queryTextMatch(el.text ?? '', query) === 'exact'),
        contains: shownTexts.filter((el) => queryTextMatch(el.text ?? '', query) !== null),
      };
    },
    clickableOf: (el) => {
      let cur: El | null = el;
      for (let i = 0; i <= 8 && cur !== null; i++, cur = cur.parent) if (isClickable(cur, true)) return cur;
      return null;
    },
    nearClickables: () => [...links, ...rowEls, farButton].filter((el) => isClickable(el, false)),
    hasTabindex: (el) => el.tabindex === true,
    siblingCount: (el) => [...links, ...rowEls].filter((x) => x.parent === el.parent).length,
    form: () => ({ inForm: (o.form ?? 'none') !== 'none', hasSubmit: o.form === 'form-submit' }),
    linkOf: (el) => {
      for (let cur: El | null = el; cur !== null; cur = cur.parent) if (cur.href !== undefined) return cur;
      return null;
    },
    measure: (el) => el.m ?? hidden,
    value: (el) => value.get(el) ?? '',
    activeElement: () => active,
    focus: (el) => {
      log.push('focus:' + el.name);
      active = el;
    },
    ancestor: (el, n) => {
      let cur: El | null = el;
      for (let i = 0; i < n && cur !== null; i++) cur = cur.parent;
      return cur;
    },
    tagName: (el) => (el.tag ?? 'div').toUpperCase(),
    role: (el) => el.role ?? null,
    inDialog: (el) => {
      for (let cur: El | null = el; cur !== null; cur = cur.parent) if (cur.role === 'dialog') return true;
      return false;
    },
    click: (el) => log.push('click:' + el.name),
    pressEnter: (el) => log.push('enter:' + el.name),
    sleep: async (ms) => {
      log.push('sleep:' + ms);
      clock += ms;
      if (!slept) {
        slept = true;
        o.onSleep?.();
      }
    },
    delay: (spec) => {
      log.push('delay:' + (spec === PAUSE_BEFORE_CLICK ? 'clique' : spec === PAUSE_BEFORE_ENTER ? 'enter' : '?'));
      return o.delay ? o.delay(spec) : spec.medianMs;
    },
    defer: (fn) => {
      log.push('defer');
      deferred.push(fn);
    },
    now: () => clock,
  };
  return {
    page, log, inputs, list,
    setLinks: (next: El[]) => { links = next; },
    setRows: (next: El[]) => { rowEls = next; },
    get links() { return links; },
    get clock() { return clock; },
    /** Roda os gestos adiados (o que a página faria depois de a resposta sair). */
    flush: () => { for (const fn of deferred.splice(0)) fn(); },
    actions: () => log.filter((l) => /^(click|focus|enter):/.test(l)),
  };
}

const MIXED: LinkSpec[] = [
  { name: 'perfil', href: '/conta_inventada/' },
  { name: 'post', href: '/p/AbC123xyz/' },
  { name: 'outra-tag', href: '/explore/tags/outra_tag/' },
  { name: 'tag', href: TAG },
  { name: 'local', href: '/explore/locations/123/lugar-inventado/' },
  { name: 'outros-resultados', href: '/explore/search/keyword/?q=outra' },
  { name: 'resultados', href: RESULTS, role: 'link' },
  { name: 'nav', href: '/explore/', under: 'page' },
  { name: 'escondido', href: '/conta_escondida/', m: hidden },
  { name: 'fora', href: RESULTS, m: shown(5_000) },
];

describe('scanSearchPage e inspect', () => {
  it('inspect só conta: links visíveis por classe, a caixa com o texto, o foco e a forma do alvo; nada clicado, teclado nem focado', async () => {
    const f = fakePage({ links: MIXED, seeAll: [{ name: 'ver-todos', link: 'resultados' }, { name: 'ver-todos-solto' }, { name: 'ver-todos-escondido', m: hidden }] });
    const out = await performSearchOpen(f.page, { query: Q, how: 'inspect', budgetMs: 10_000 });
    expect(out).toEqual({
      method: 'none',
      diag: {
        inputs: 1, visibleInputs: 1, valueMatches: true, inputFocused: true,
        links: 8, resultsExact: 1, resultsOther: 1, tagExact: 1, tagOther: 1, profile: 1, post: 1, location: 1, other: 1,
        seeAll: 2, seeAllLinks: 1, seeAllLinkClass: 'resultsExact',
        // input: wrap(1), box(2); link: list(1), dialog(2), box(3) -> nível 3.
        target: { kind: 'results', tag: 'a', role: 'link', containerRole: 'listbox', inDialog: true, nearInput: 3 },
        focusCalled: false,
        queryTextExact: 0, queryTextContains: 0, queryRow: null,
        // Os 8 links visíveis estão perto da caixa; o botão a 15 níveis não.
        nearClickables: 8, nearNoHref: 0,
        inputInForm: false, formHasSubmit: false, willSubmit: false,
      },
    });
    expect(f.log).toEqual([]);
    // Nada da página nem o texto buscado na resposta.
    expect(JSON.stringify(out)).not.toMatch(/tag_falsa|conta_inventada|instagram|explore|AbC123/);
  });

  it('inspect com a caixa vazia, outro texto ou sem caixa: conta mesmo assim (valueMatches false), sem agir', async () => {
    for (const values of [[''], ['outro texto'], []]) {
      const f = fakePage({ values, links: [{ name: 'tag', href: TAG }], focused: null });
      const out = await performSearchOpen(f.page, { query: Q, how: 'inspect', budgetMs: 10_000 });
      expect(out, JSON.stringify(values)).toMatchObject({ method: 'none', diag: { valueMatches: false, inputFocused: false, tagExact: 1, target: { kind: 'tag', role: 'none' } } });
      expect(f.log).toEqual([]);
    }
  });

  it('o texto comparado é exato (NFC); hashtag e resultados sem diferença de caixa', () => {
    const decomposed = '#pa' + String.fromCodePoint(0x303) + 'o';
    const composed = '#p' + String.fromCodePoint(0xe3) + 'o';
    const f = fakePage({ values: [decomposed], links: [{ name: 'tag', href: '/explore/tags/P%C3%83O/' }] });
    expect(scanSearchPage(f.page, composed).diag).toMatchObject({ valueMatches: true, tagExact: 1 });
    const g = fakePage({ values: [composed.toUpperCase()] });
    expect(scanSearchPage(g.page, composed).diag.valueMatches).toBe(false);
  });

  it('nearLevel: o ancestral comum mais baixo; longe demais = null', () => {
    const f = fakePage({ links: [{ name: 'na-lista', href: RESULTS }, { name: 'na-pagina', href: RESULTS, under: 'page' }] });
    expect(nearLevel(f.page, f.inputs[0]!, f.links[0]!)).toBe(3);
    expect(nearLevel(f.page, f.inputs[0]!, f.links[1]!)).toBe(3);
    expect(nearLevel(f.page, f.inputs[0]!, f.inputs[0]!)).toBe(0);
    expect(nearLevel(f.page, f.inputs[0]!, f.links[0]!, 2)).toBeNull();
  });
});

describe('performSearchOpen: link', () => {
  it('pausa como antes de um clique, lê de novo e clica só no link dos resultados do texto exato, depois da resposta (defer)', async () => {
    const f = fakePage({ links: MIXED });
    const out = await performSearchOpen(f.page, { query: Q, how: 'link', budgetMs: 10_000 });
    expect(out).toMatchObject({ method: 'link', diag: { target: { kind: 'results' }, focusCalled: false } });
    expect(f.log).toEqual(['delay:clique', 'sleep:' + PAUSE_BEFORE_CLICK.medianMs, 'defer']);
    f.flush();
    expect(f.actions()).toEqual(['click:resultados']);
  });

  it('sem o link dos resultados, o item da hashtag do texto', async () => {
    const f = fakePage({ links: MIXED.filter((l) => l.name !== 'resultados') });
    expect(await performSearchOpen(f.page, { query: Q, how: 'link', budgetMs: 10_000 })).toMatchObject({ method: 'link', diag: { target: { kind: 'tag' } } });
    f.flush();
    expect(f.actions()).toEqual(['click:tag']);
  });

  it('só perfil, post, local, outra tag e outros resultados na tela: NO_RESULTS_LINK sem clicar em nada', async () => {
    const f = fakePage({ links: MIXED.filter((l) => l.name !== 'resultados' && l.name !== 'tag') });
    expect(await performSearchOpen(f.page, { query: Q, how: 'link', budgetMs: 10_000 })).toEqual({ error: 'NO_RESULTS_LINK' });
    f.flush();
    expect(f.log).toEqual([]);
  });

  it('texto comum: o item da hashtag de mesmo nome não serve (só com #)', async () => {
    const f = fakePage({ values: ['tag_falsa'], links: [{ name: 'tag', href: TAG }] });
    expect(await performSearchOpen(f.page, { query: 'tag_falsa', how: 'link', budgetMs: 10_000 })).toEqual({ error: 'NO_RESULTS_LINK' });
    expect(f.log).toEqual([]);
  });

  it('a sugestão some durante a pausa: NO_RESULTS_LINK sem clicar; trocada por um perfil, idem', async () => {
    const f = fakePage({ links: [{ name: 'resultados', href: RESULTS }], onSleep: () => f.setLinks([{ name: 'perfil', parent: null, href: '/conta_inventada/', m: shown() }]) });
    expect(await performSearchOpen(f.page, { query: Q, how: 'link', budgetMs: 10_000 })).toEqual({ error: 'NO_RESULTS_LINK' });
    f.flush();
    expect(f.actions()).toEqual([]);
  });
});

describe('performSearchOpen: pré-condição e prazo', () => {
  it('sem caixa visível com o texto exato (ausente, escondida, fora da janela, vazia, outro texto): NO_SEARCH_BOX sem agir, em link, enter e auto', async () => {
    const cases: FakeOpts[] = [
      { values: [] }, { inputMeasures: [hidden] }, { inputMeasures: [shown(-300)] }, { values: [''] }, { values: ['#tag_falsa2'] }, { values: [' #tag_falsa'] },
    ];
    for (const how of ['link', 'enter', 'auto'] as const) {
      for (const c of cases) {
        const f = fakePage({ ...c, links: [{ name: 'resultados', href: RESULTS }] });
        expect(await performSearchOpen(f.page, { query: Q, how, budgetMs: 10_000 }), how + JSON.stringify(c)).toEqual({ error: 'NO_SEARCH_BOX' });
        f.flush();
        expect(f.log).toEqual([]);
      }
    }
  });

  it('prazo sem espaço para a pausa e o gesto: TIMEOUT antes de agir', async () => {
    for (const how of ['link', 'enter', 'auto'] as const) {
      const f = fakePage({ links: [{ name: 'resultados', href: RESULTS }], focused: null });
      expect(await performSearchOpen(f.page, { query: Q, how, budgetMs: SEARCH_OPEN_MIN_ACT_MS + SEARCH_OPEN_REPLY_RESERVE_MS - 1 })).toEqual({ error: 'TIMEOUT' });
      expect(f.log).toEqual([]);
    }
  });

  it('pausas grandes encolhem para caber: o gesto sai dentro do prazo', async () => {
    for (const how of ['link', 'enter'] as const) {
      const f = fakePage({ links: [{ name: 'resultados', href: RESULTS }], delay: (s) => s.maxMs * 10 });
      const t0 = f.clock;
      const budget = 1_000;
      expect(await performSearchOpen(f.page, { query: Q, how, budgetMs: budget })).toMatchObject({ method: how });
      expect(f.clock - t0).toBeLessThanOrEqual(budget - SEARCH_OPEN_REPLY_RESERVE_MS);
    }
  });
});

describe('performSearchOpen: enter e auto', () => {
  it('enter: o input com o texto já tem o foco: pausa curta e Enter nele, depois da resposta; nada clicado', async () => {
    const f = fakePage({ links: MIXED });
    const out = await performSearchOpen(f.page, { query: Q, how: 'enter', budgetMs: 10_000 });
    expect(out).toMatchObject({ method: 'enter', diag: { focusCalled: false, inputFocused: true } });
    expect(f.log).toEqual(['delay:enter', 'sleep:' + PAUSE_BEFORE_ENTER.medianMs, 'defer']);
    f.flush();
    expect(f.actions()).toEqual(['enter:input0']);
  });

  it('enter: sem foco, focus() no input que tem o texto (não no outro) antes da pausa; marcado no diag', async () => {
    const f = fakePage({ values: ['', Q], inputMeasures: [shown(20), shown(60)], focused: 0 });
    const out = await performSearchOpen(f.page, { query: Q, how: 'enter', budgetMs: 10_000 });
    expect(out).toMatchObject({ method: 'enter', diag: { focusCalled: true, inputFocused: false, visibleInputs: 2, valueMatches: true } });
    f.flush();
    expect(f.actions()).toEqual(['focus:input1', 'enter:input1']);
    expect(f.log.indexOf('focus:input1')).toBeLessThan(f.log.indexOf('delay:enter'));
  });

  it('enter: a caixa perde o texto durante a pausa: NO_SEARCH_BOX sem tecla', async () => {
    const f = fakePage({ focused: null, onSleep: () => { f.inputs[0]!.m = hidden; } });
    expect(await performSearchOpen(f.page, { query: Q, how: 'enter', budgetMs: 10_000 })).toEqual({ error: 'NO_SEARCH_BOX' });
    f.flush();
    expect(f.actions()).toEqual(['focus:input0']);
  });

  it('auto: com a sugestão dos resultados, clica; sem ela, Enter; sugestão some na pausa, Enter', async () => {
    const a = fakePage({ links: MIXED });
    expect(await performSearchOpen(a.page, { query: Q, how: 'auto', budgetMs: 10_000 })).toMatchObject({ method: 'link' });
    a.flush();
    expect(a.actions()).toEqual(['click:resultados']);

    const b = fakePage({ links: MIXED.filter((l) => l.name !== 'resultados' && l.name !== 'tag') });
    expect(await performSearchOpen(b.page, { query: Q, how: 'auto', budgetMs: 10_000 })).toMatchObject({ method: 'enter', diag: { target: null } });
    b.flush();
    expect(b.actions()).toEqual(['enter:input0']);

    const c = fakePage({ links: [{ name: 'resultados', href: RESULTS }], onSleep: () => c.setLinks([]) });
    expect(await performSearchOpen(c.page, { query: Q, how: 'auto', budgetMs: 10_000 })).toMatchObject({ method: 'enter' });
    c.flush();
    expect(c.actions()).toEqual(['enter:input0']);
    expect(c.log.filter((l) => l.startsWith('delay:'))).toEqual(['delay:clique', 'delay:enter']);
  });
});

describe('linha com o texto buscado e a lista perto da caixa (só diagnóstico)', () => {
  it('inspect: conta o texto exato (com ou sem #) e o que o contém, descreve a 1ª linha exata e os clicáveis perto da caixa', async () => {
    const f = fakePage({
      links: [{ name: 'perfil', href: '/conta_inventada/' }],
      rows: [
        { name: 'contem', text: 'tag_falsa e mais' },
        { name: 'exata', text: '#Tag_Falsa' },
        { name: 'sem-hash', text: 'tag_falsa', as: 'tabindex' },
        { name: 'escondida', text: '#tag_falsa', m: hidden },
      ],
    });
    const out = await performSearchOpen(f.page, { query: Q, how: 'inspect', budgetMs: 10_000 });
    expect(out).toMatchObject({
      method: 'none',
      diag: {
        queryTextExact: 2, queryTextContains: 3,
        // div[role=button] da linha: pai = a lista (1 link e 4 linhas); list(1), dialog(2), box(3).
        queryRow: { kind: 'exact', clickable: true, tag: 'div', role: 'button', hrefClass: 'none', hasTabindex: false, inDialog: true, nearInput: 3, siblingRows: 5 },
        // perfil e as linhas div[role=button] visíveis (a de tabindex não entra; a escondida não conta).
        nearClickables: 3, nearNoHref: 2,
      },
    });
    expect(f.log).toEqual([]);
    expect(JSON.stringify(out)).not.toMatch(/tag_falsa|Tag_Falsa|conta_inventada/);
  });

  it('só texto que contém: queryRow contains; linha sem clicável: clickable false e a forma do próprio texto', async () => {
    const f = fakePage({ rows: [{ name: 'contem', text: 'mais tag_falsa' }] });
    expect(scanSearchPage(f.page, Q).diag.queryRow).toMatchObject({ kind: 'contains', clickable: true });
    const g = fakePage({ rows: [{ name: 'solta', text: '#tag_falsa', as: 'none' }] });
    expect(scanSearchPage(g.page, Q).diag.queryRow).toMatchObject({ kind: 'exact', clickable: false, tag: 'span', role: 'none', hrefClass: 'none' });
  });

  it('auto: link, senão enter; nunca clica na linha com o texto (nem em link sem a classe certa)', async () => {
    const f = fakePage({ rows: [{ name: 'linha', text: '#tag_falsa' }] });
    expect(await performSearchOpen(f.page, { query: Q, how: 'auto', budgetMs: 10_000 })).toMatchObject({ method: 'enter' });
    f.flush();
    expect(f.actions()).toEqual(['enter:input0']);
  });
});

describe('form da caixa e envio implícito (enter)', () => {
  it('inputInForm e formHasSubmit no diag; willSubmit só no enter e só com form', async () => {
    const none = fakePage();
    expect(await performSearchOpen(none.page, { query: Q, how: 'enter', budgetMs: 10_000 })).toMatchObject({ diag: { inputInForm: false, formHasSubmit: false, willSubmit: false } });
    const form = fakePage({ form: 'form' });
    expect(await performSearchOpen(form.page, { query: Q, how: 'inspect', budgetMs: 10_000 })).toMatchObject({ diag: { inputInForm: true, formHasSubmit: false, willSubmit: false } });
    expect(await performSearchOpen(form.page, { query: Q, how: 'enter', budgetMs: 10_000 })).toMatchObject({ diag: { inputInForm: true, willSubmit: true } });
    const submit = fakePage({ form: 'form-submit' });
    expect(await performSearchOpen(submit.page, { query: Q, how: 'inspect', budgetMs: 10_000 })).toMatchObject({ diag: { inputInForm: true, formHasSubmit: true } });
  });
});

describe('createSearchOpener: um pedido por vez', () => {
  it('o segundo enquanto o primeiro pausa, ou antes de o gesto adiado rodar, responde BUSY; depois a aba fica livre', async () => {
    const f = fakePage({ links: [{ name: 'resultados', href: RESULTS }] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: SearchOpenPage<typeof f.inputs[0]> = { ...f.page, sleep: async (ms) => { await gate; await f.page.sleep(ms); } };
    const open = createSearchOpener(slow);
    const first = open({ query: Q, how: 'link', budgetMs: 10_000 });
    expect(await open({ query: Q, how: 'inspect', budgetMs: 10_000 })).toEqual({ error: 'BUSY' });
    release();
    expect(await first).toMatchObject({ method: 'link' });
    // O clique ainda não rodou: continua ocupado.
    expect(await open({ query: Q, how: 'link', budgetMs: 10_000 })).toEqual({ error: 'BUSY' });
    f.flush();
    expect(f.actions()).toEqual(['click:resultados']);
    expect(await open({ query: Q, how: 'inspect', budgetMs: 10_000 })).toMatchObject({ method: 'none' });
    // inspect e recusas soltam a trava na hora.
    expect(await open({ query: 'outro', how: 'link', budgetMs: 10_000 })).toEqual({ error: 'NO_SEARCH_BOX' });
    expect(await open({ query: Q, how: 'inspect', budgetMs: 10_000 })).toMatchObject({ method: 'none' });
  });

  it('erro inesperado solta a trava', async () => {
    const f = fakePage();
    let boom = true;
    const open = createSearchOpener({ ...f.page, links: () => { if (boom) throw new Error('x'); return []; } });
    await expect(open({ query: Q, how: 'inspect', budgetMs: 5_000 })).rejects.toThrow('x');
    boom = false;
    expect(await open({ query: Q, how: 'inspect', budgetMs: 5_000 })).toMatchObject({ method: 'none' });
  });
});

describe('parseSearchOpenRequest', () => {
  it('aceita { query válida, how, budgetMs 1..40 s }; o resto é null', () => {
    expect(parseSearchOpenRequest({ type: 'insta:searchOpen', query: '#tag_falsa', how: 'auto', budgetMs: 9_000 })).toEqual({ query: '#tag_falsa', how: 'auto', budgetMs: 9_000 });
    for (const bad of [
      null, 'x', {}, { query: 'a', budgetMs: 1 }, { query: 'a', how: 'click', budgetMs: 1 }, { query: '', how: 'link', budgetMs: 1 },
      { query: ' a', how: 'link', budgetMs: 1 }, { query: 'a', how: 'link', budgetMs: 0 }, { query: 'a', how: 'link', budgetMs: SEARCH_OPEN_MAX_TIMEOUT_MS + 1 },
      { query: 'a', how: 'link', budgetMs: 1.5 }, { query: 'a' + String.fromCharCode(10), how: 'enter', budgetMs: 1 },
    ]) {
      expect(parseSearchOpenRequest(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('domSearchOpenPage (jsdom)', () => {
  function dom(html: string) {
    const d = new JSDOM('<!doctype html><html><body>' + html + '</body></html>', { url: IG + '/explore/' });
    const win = d.window as unknown as Window & typeof globalThis;
    return { win, doc: win.document };
  }
  const PAGE =
    '<div id="box"><div><input id="q" type="text" aria-label="Entrada da pesquisa"></div>' +
    '<div role="dialog"><div role="listbox">' +
    '<a href="/conta_inventada/" id="perfil"><span>conta_inventada</span></a>' +
    '<a href="/explore/tags/tag_falsa/" id="tag" role="link"><span>#tag_falsa</span></a>' +
    '<a href="/explore/search/keyword/?q=%23tag_falsa" id="todos"><span>Ver todos os resultados</span></a>' +
    '</div></div></div><a href="/p/AbC123xyz/" id="post">post</a>';

  it('Enter: keydown, keypress e keyup com key e code Enter e keyCode 13, que sobem e podem ser cancelados; nenhum clique', () => {
    const { win, doc } = dom(PAGE);
    const q = doc.getElementById('q')!;
    const seen: string[] = [];
    for (const t of ['keydown', 'keypress', 'keyup']) {
      doc.addEventListener(t, (e) => {
        const k = e as KeyboardEvent;
        seen.push([t, k.key, k.code, k.keyCode, k.bubbles, k.cancelable, (k.target as HTMLElement).id].join(':'));
      });
    }
    doc.addEventListener('click', () => seen.push('click'), true);
    domSearchOpenPage(win).pressEnter(q);
    expect(seen).toEqual(['keydown:Enter:Enter:13:true:true:q', 'keypress:Enter:Enter:13:true:true:q', 'keyup:Enter:Enter:13:true:true:q']);
  });

  const FORM = (extra: string) => '<form id="f"><input id="q" type="text" aria-label="Entrada da pesquisa">' + extra + '</form>';
  function enterLog(html: string, cancelKeydown = false) {
    const { win, doc } = dom(html);
    const q = doc.getElementById('q')!;
    const seen: string[] = [];
    for (const t of ['keydown', 'keypress', 'keyup']) {
      doc.addEventListener(t, (e) => {
        seen.push(t);
        if (t === 'keydown' && cancelKeydown) e.preventDefault();
      });
    }
    doc.addEventListener('submit', (e) => { e.preventDefault(); seen.push('submit'); });
    const form = doc.getElementById('f') as HTMLFormElement | null;
    let requested = 0;
    let submitted = 0;
    if (form) {
      const real = form.requestSubmit.bind(form);
      form.requestSubmit = (s?: HTMLElement | null) => { requested++; real(s); };
      form.submit = () => { submitted++; };
    }
    domSearchOpenPage(win).pressEnter(q);
    return { seen, requested, submitted };
  }

  it('Enter sem form: keydown, keypress e keyup; nenhum envio', () => {
    expect(enterLog(PAGE)).toEqual({ seen: ['keydown', 'keypress', 'keyup'], requested: 0, submitted: 0 });
  });

  it('Enter num form: requestSubmit uma vez (o submit e o onSubmit da página rodam) entre o keypress e o keyup; nunca form.submit()', () => {
    expect(enterLog(FORM(''))).toEqual({ seen: ['keydown', 'keypress', 'submit', 'keyup'], requested: 1, submitted: 0 });
    expect(enterLog(FORM('<button>ir</button>'))).toEqual({ seen: ['keydown', 'keypress', 'submit', 'keyup'], requested: 1, submitted: 0 });
  });

  it('Enter num form com o keydown cancelado pela página: nem keypress nem envio; o keyup sai', () => {
    expect(enterLog(FORM(''), true)).toEqual({ seen: ['keydown', 'keyup'], requested: 0, submitted: 0 });
  });

  it('form(): o input num form e o botão de envio (sem type ou type=submit, input submit; type=button não)', () => {
    for (const [extra, hasSubmit] of [['', false], ['<button type="button">x</button>', false], ['<button>x</button>', true], ['<button type="submit">x</button>', true], ['<input type="submit">', true]] as const) {
      const { win, doc } = dom(FORM(extra));
      expect(domSearchOpenPage(win).form(doc.getElementById('q')!), extra).toEqual({ inForm: true, hasSubmit });
    }
    const { win, doc } = dom(PAGE);
    expect(domSearchOpenPage(win).form(doc.getElementById('q')!)).toEqual({ inForm: false, hasSubmit: false });
  });

  it('queryText, clickableOf, nearClickables, hasTabindex e siblingCount', () => {
    const { win, doc } = dom(
      '<div id="box"><input id="q" aria-label="Entrada da pesquisa"><ul id="lista">' +
      '<li tabindex="0" id="l1"><div><span id="t1">#tag_falsa</span></div></li>' +
      '<li id="l2"><div role="button" id="b2"><span id="t2">tag_falsa mais</span></div></li>' +
      '<li id="l3"><span id="t3">sem nada</span></li></ul></div>',
    );
    const page = domSearchOpenPage(win);
    const found = page.queryText(Q);
    expect(found.exact.map((e) => e.id)).toEqual(['t1']);
    expect(found.contains.map((e) => e.id)).toEqual(['t1', 't2']);
    expect(page.clickableOf(doc.getElementById('t1')!)!.id).toBe('l1');
    expect(page.clickableOf(doc.getElementById('t2')!)!.id).toBe('b2');
    expect(page.clickableOf(doc.getElementById('t3')!)).toBeNull();
    expect(page.nearClickables().map((e) => e.id)).toEqual(['b2']);
    expect(page.hasTabindex(doc.getElementById('l1')!)).toBe(true);
    expect(page.siblingCount(doc.getElementById('l1')!)).toBe(3);
  });

  it('inspect no jsdom: descreve a linha exata sem href e os clicáveis perto da caixa; link sem alvo não clica em nada', async () => {
    const { win, doc } = dom(
      '<div id="box"><input id="q" aria-label="Entrada da pesquisa"><div role="dialog">' +
      '<a href="/conta_inventada/" id="perfil"><span>conta_inventada</span></a>' +
      '<div role="button" tabindex="0" id="linha"><span>#tag_falsa</span></div></div></div>',
    );
    (doc.getElementById('q') as HTMLInputElement).value = Q;
    const clicks: string[] = [];
    for (const id of ['perfil', 'linha']) doc.getElementById(id)!.addEventListener('click', (e) => { e.preventDefault(); clicks.push(id); });
    const deferred: (() => void)[] = [];
    const page: SearchOpenPage<HTMLElement> = { ...domSearchOpenPage(win), measure: () => shown(), sleep: async () => {}, delay: () => 0, defer: (fn) => void deferred.push(fn) };
    const out = await performSearchOpen(page, { query: Q, how: 'inspect', budgetMs: 10_000 });
    expect(out).toMatchObject({
      method: 'none',
      diag: {
        queryTextExact: 1, queryRow: { kind: 'exact', clickable: true, tag: 'div', role: 'button', hrefClass: 'none', hasTabindex: true, inDialog: true, nearInput: 2, siblingRows: 2 },
        nearClickables: 2, nearNoHref: 1, inputInForm: false,
      },
    });
    expect(await performSearchOpen(page, { query: Q, how: 'link', budgetMs: 10_000 })).toEqual({ error: 'NO_RESULTS_LINK' });
    for (const fn of deferred.splice(0)) fn();
    expect(clicks).toEqual([]);
  });

  it('links, href resolvido, linkOf, role, diálogo e o item "ver todos" (hipótese)', () => {
    const { win, doc } = dom(PAGE);
    const page = domSearchOpenPage(win);
    expect(page.inputs().map((e) => e.id)).toEqual(['q']);
    expect(page.links().map((e) => e.id)).toEqual(['perfil', 'tag', 'todos', 'post']);
    expect(page.href(doc.getElementById('tag')!)).toBe(TAG);
    const all = page.seeAll();
    expect(all.map((e) => e.tagName)).toEqual(['SPAN']);
    expect(page.linkOf(all[0]!)!.id).toBe('todos');
    expect(page.role(doc.getElementById('tag')!)).toBe('link');
    expect(page.inDialog(doc.getElementById('tag')!)).toBe(true);
    expect(page.inDialog(doc.getElementById('post')!)).toBe(false);
    expect(page.tagName(doc.getElementById('tag')!)).toBe('A');
  });

  it('de ponta a ponta no jsdom (medição injetada): inspect conta; link clica só no link dos resultados do texto, depois da resposta', async () => {
    const { win, doc } = dom(PAGE);
    (doc.getElementById('q') as HTMLInputElement).value = Q;
    doc.getElementById('q')!.focus();
    const clicks: string[] = [];
    for (const id of ['perfil', 'tag', 'todos', 'post']) doc.getElementById(id)!.addEventListener('click', (e) => { e.preventDefault(); clicks.push(id); });
    const deferred: (() => void)[] = [];
    const real = domSearchOpenPage(win);
    const page: SearchOpenPage<HTMLElement> = { ...real, measure: () => shown(), sleep: async () => {}, delay: () => 0, defer: (fn) => void deferred.push(fn) };
    const ins = await performSearchOpen(page, { query: Q, how: 'inspect', budgetMs: 10_000 });
    expect(ins).toMatchObject({
      method: 'none',
      diag: {
        inputs: 1, visibleInputs: 1, valueMatches: true, inputFocused: true, links: 4, resultsExact: 1, tagExact: 1, profile: 1, post: 1,
        seeAll: 1, seeAllLinks: 1, seeAllLinkClass: 'resultsExact',
        target: { kind: 'results', tag: 'a', role: 'none', containerRole: 'listbox', inDialog: true, nearInput: 3 },
      },
    });
    const out = await performSearchOpen(page, { query: Q, how: 'link', budgetMs: 10_000 });
    expect(out).toMatchObject({ method: 'link' });
    expect(clicks).toEqual([]);
    for (const fn of deferred.splice(0)) fn();
    expect(clicks).toEqual(['todos']);
  });
});

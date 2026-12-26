// Montar a tela da página de revisão. Todo texto entra como texto (nunca como HTML), e o que vem do Instagram vai num <bdi>: caracteres que invertem a
// direção da escrita não alcançam o resto da linha.

import type { Span } from './reading';

export type Child = Node | string | null | false | undefined | Child[];
type Props = Record<string, string | number | boolean | null | undefined | ((e: Event) => void)>;

const SVG = 'http://www.w3.org/2000/svg';

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  add(el, children);
  return el;
}

function add(el: Element, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) add(el, c);
    else el.append(c);
  }
}

function draw(tag: string, props: Record<string, string | number>, ...children: Child[]): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(props)) el.setAttribute(k, String(v));
  add(el, children);
  return el;
}

/** Onde o sol aparece, de cima para baixo: o resto são as listras. Com iniciais, elas ficam mais perto do pé, para as letras caberem. */
const FACE = ['0 0h68v38H0', '0 42h68v6H0', '0 53h68v6H0', '0 65h68v3H0'];
const LETTERS = ['0 0h68v44H0', '0 47h68v4H0', '0 55h68v4H0', '0 64h68v4H0'];

/** O que os sóis da página usam em comum: entra uma vez no documento. */
export const sunDefs = (): SVGElement =>
  draw('svg', { class: 'defs', width: 0, height: 0, 'aria-hidden': 'true' }, draw('defs', {},
    draw('linearGradient', { id: 'sun', x1: 0, y1: 0, x2: 0, y2: 1 }, [['0', '#ffd36e'], ['.5', '#ff7a4f'], ['1', '#ff4f7b']].map(([offset, color]) => draw('stop', { offset: offset!, 'stop-color': color! }))),
    [['sun-face', FACE], ['sun-letters', LETTERS]].map(([id, parts]) => draw('clipPath', { id: id as string }, draw('path', { d: (parts as string[]).map((p) => 'M' + p + 'z').join('') })))));

/** O sol da marca: com os olhos ou, para uma pessoa, com as iniciais dela. Só enfeite: o nome está sempre ao lado. */
export const sun = (size: number, letters: string | null = null): SVGElement =>
  draw('svg', { class: 'sun', viewBox: '0 0 68 68', width: size, height: size, 'aria-hidden': 'true' },
    draw('circle', { cx: 34, cy: 34, r: 34, fill: 'url(#sun)', 'clip-path': letters === null ? 'url(#sun-face)' : 'url(#sun-letters)' }),
    letters === null ? draw('path', { class: 'eyes', d: 'M20 22l-6 6 6 6M48 22l6 6-6 6' }) : draw('text', { x: 34, y: 34, 'text-anchor': 'middle' }, letters));

const ICONS = {
  down: 'm6 8 4 4 4-4', check: 'm4.5 10.5 3.6 3.6 7.4-8', x: 'm5.5 5.5 9 9m0-9-9 9', stop: 'M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm-4.5 2 9 9', look: 'M10 5v6m0 3.6v.1',
};
export const icon = (name: keyof typeof ICONS, size = 20): SVGElement => draw('svg', { class: 'ic', viewBox: '0 0 20 20', width: size, height: size, 'aria-hidden': 'true' }, draw('path', { d: ICONS[name] }));

/** Texto que alguém de fora escreveu. */
export const foreign = (text: string): HTMLElement => h('bdi', null, text);

export const $ = (id: string): HTMLElement => document.getElementById(id)!;

/**
 * Troca o conteúdo de uma região só se ele mudou. Quem estava com o foco (data-k) continua com ele, e um <details> (data-k) aberto continua aberto.
 */
export function paint(region: HTMLElement, ...children: Child[]): void {
  const next = region.cloneNode(false) as HTMLElement;
  add(next, children);
  for (const d of region.querySelectorAll<HTMLDetailsElement>('details[data-k][open]')) {
    next.querySelector(`details[data-k="${CSS.escape(d.dataset.k!)}"]`)?.setAttribute('open', '');
  }
  if (next.isEqualNode(region)) return;
  const focused = region.contains(document.activeElement) ? document.activeElement!.getAttribute('data-k') : null;
  region.replaceChildren(...next.childNodes);
  if (focused !== null) region.querySelector<HTMLElement>(`[data-k="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

/** As linhas de um texto, onde estão agora na janela. */
export function linesOf(text: Text): Span[] {
  const range = document.createRange();
  range.selectNodeContents(text);
  const lines: Span[] = [];
  for (const r of range.getClientRects()) {
    const last = lines.at(-1);
    if (r.height === 0) continue;
    // Na mesma linha, um trecho na outra direção vem à parte.
    if (last !== undefined && r.top < (last.top + last.bottom) / 2) Object.assign(last, { top: Math.min(last.top, r.top), bottom: Math.max(last.bottom, r.bottom) });
    else lines.push({ top: r.top, bottom: r.bottom });
  }
  return lines;
}

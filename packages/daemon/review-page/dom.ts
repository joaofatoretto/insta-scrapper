// Montar a tela da página de revisão. Todo texto entra como texto (nunca como HTML), e o que vem do Instagram vai num <bdi>: caracteres que invertem a
// direção da escrita não alcançam o resto da linha.

export type Child = Node | string | null | false | undefined | Child[];
type Props = Record<string, string | number | boolean | null | undefined | ((e: Event) => void)>;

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

function add(el: HTMLElement, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) add(el, c);
    else el.append(c);
  }
}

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

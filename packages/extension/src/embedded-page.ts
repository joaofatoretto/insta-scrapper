// JSON embutido no HTML da carga do zero (sessão 1.6), lado do content script e sem APIs do Chrome (testável com DOM
// inventado). Uma vez por carga, lê o textContent dos <script type="application/json"> (sem rede, sem mudar a página, sem
// global novo), acha os data reconhecíveis (@insta/shared/ig/embedded, sem zod) e devolve entradas kind 'embedded' para o
// buffer da captura, na mesma forma das respostas de rede. O conteúdo é do Instagram (dado não confiável): nada vai para log.
import {
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, EMBEDDED_MAX_BLOCK_CHARS, EMBEDDED_MAX_PAGE_CHARS, EMBEDDED_MAX_PAGE_ENTRIES,
  INSTAGRAM_ORIGIN, NET_FRIENDLY_NAME_PATTERN,
} from '@insta/shared/constants';
import { extractEmbeddedData, mightHoldEmbeddedData } from '@insta/shared/ig/embedded';
import { EMBEDDED_JSON_SCRIPTS } from './selectors';
import type { CapturedResponse } from './net-validate';

/** Onde estão os blocos (o document). */
export interface ScriptRoot {
  querySelectorAll(selector: string): ArrayLike<{ readonly textContent: string | null }>;
}

/** O pedaço do document que decide quando ler. */
export interface LoadTiming {
  readonly readyState: string;
  addEventListener(type: 'DOMContentLoaded', listener: () => void, options: { once: true }): void;
}

export interface EmbeddedLimits {
  maxBlockChars?: number;
  maxPageChars?: number;
  maxPageEntries?: number;
}

export interface EmbeddedItem {
  /** A entrada para o buffer (kind 'embedded'; o buffer numera). */
  response: CapturedResponse;
  /** O data já parseado (para a conferência do data.viewer, sem parsear de novo). */
  data: Record<string, unknown>;
}

export interface EmbeddedCollection {
  items: EmbeddedItem[];
  /** Blocos com cara de dado do Instagram, mas acima do teto por bloco ou além do teto da página (não lidos). */
  skipped: number;
  /** Data achado cujo corpo passaria de CAPTURE_MAX_BODY_CHARS (recusado). */
  rejected: number;
}

/**
 * URL da página para as entradas: só origem e caminho (sem query nem fragmento), e só se for do Instagram; senão null.
 */
export function embeddedPageUrl(href: string | undefined | null): string | null {
  if (typeof href !== 'string' || !href.startsWith(INSTAGRAM_ORIGIN + '/')) return null;
  const cut = href.search(/[?#]/);
  const url = cut < 0 ? href : href.slice(0, cut);
  return url.length <= CAPTURE_MAX_URL_CHARS ? url : null;
}

/**
 * Lê os blocos e monta as entradas, com teto por bloco (caracteres, antes do parse), por página (caracteres parseados e
 * entradas) e por corpo. Só blocos que passam no filtro barato (__bbox e uma chave conhecida) contam para os tetos.
 */
export function collectEmbedded(root: ScriptRoot, pageUrl: string, now: number, limits: EmbeddedLimits = {}): EmbeddedCollection {
  const maxBlock = limits.maxBlockChars ?? EMBEDDED_MAX_BLOCK_CHARS;
  const maxPage = limits.maxPageChars ?? EMBEDDED_MAX_PAGE_CHARS;
  const maxEntries = limits.maxPageEntries ?? EMBEDDED_MAX_PAGE_ENTRIES;
  const out: EmbeddedCollection = { items: [], skipped: 0, rejected: 0 };
  let chars = 0;
  let blocks: ArrayLike<{ readonly textContent: string | null }>;
  try {
    blocks = root.querySelectorAll(EMBEDDED_JSON_SCRIPTS);
  } catch {
    return out;
  }
  for (let i = 0; i < blocks.length; i++) {
    if (out.items.length >= maxEntries) break;
    const text = blocks[i]?.textContent;
    if (typeof text !== 'string' || !mightHoldEmbeddedData(text)) continue;
    if (text.length > maxBlock || chars + text.length > maxPage) {
      out.skipped++;
      continue;
    }
    chars += text.length;
    for (const e of extractEmbeddedData(text, { maxChars: maxBlock, maxEntries: maxEntries - out.items.length })) {
      let body: string;
      try {
        body = JSON.stringify({ data: e.data });
      } catch {
        out.rejected++;
        continue;
      }
      if (body.length > CAPTURE_MAX_BODY_CHARS) {
        out.rejected++;
        continue;
      }
      const friendly = e.queryName !== undefined && NET_FRIENDLY_NAME_PATTERN.test(e.queryName) ? e.queryName : undefined;
      out.items.push({
        response: {
          kind: 'embedded',
          method: 'GET',
          url: pageUrl,
          status: 200,
          ...(friendly !== undefined ? { friendlyName: friendly } : {}),
          startedAt: now,
          endedAt: now,
          body,
        },
        data: e.data,
      });
    }
  }
  return out;
}

export interface EmbeddedReadDeps {
  doc: ScriptRoot & LoadTiming;
  /** URL da página agora (location.href). */
  href: () => string;
  /** URL da carga do documento (performance.getEntriesByType('navigation')[0].name), para a leitura tardia. */
  navigationUrl: () => string | undefined;
  now: () => number;
  /** Cada entrada achada (vai ao buffer) e o data dela (vai à conferência do viewer). */
  onItem: (item: EmbeddedItem) => void;
  onSkipped?: (n: number) => void;
  onRejected?: (n: number) => void;
  limits?: EmbeddedLimits;
}

/**
 * Lê o JSON embutido uma vez por carga (por instância do content script). O content script começa em document_start, então
 * o normal é ler no DOMContentLoaded, com a URL daquele momento. Se ele começou depois (reinjetado após um reload da
 * extensão), lê na hora, com a URL da entrada de navegação do documento (a carga que trouxe aqueles blocos; a SPA pode ter
 * mudado location desde então); sem essa URL, não lê. Devolve 'scheduled', 'read' ou 'skipped'. Nunca lança.
 */
export function startEmbeddedRead(deps: EmbeddedReadDeps): 'scheduled' | 'read' | 'skipped' {
  let done = false;
  const run = (url: string | null): boolean => {
    if (done) return false;
    done = true;
    if (url === null) return false;
    try {
      const got = collectEmbedded(deps.doc, url, deps.now(), deps.limits);
      for (const item of got.items) deps.onItem(item);
      if (got.skipped > 0) deps.onSkipped?.(got.skipped);
      if (got.rejected > 0) deps.onRejected?.(got.rejected);
      return true;
    } catch {
      return false;
    }
  };
  try {
    if (deps.doc.readyState === 'loading') {
      deps.doc.addEventListener('DOMContentLoaded', () => void run(embeddedPageUrl(safe(deps.href))), { once: true });
      return 'scheduled';
    }
    return run(embeddedPageUrl(safe(deps.navigationUrl))) ? 'read' : 'skipped';
  } catch {
    return 'skipped';
  }
}

function safe(fn: () => string | undefined): string | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** URL da entrada de navegação do documento (a carga), ou undefined. */
export function navigationEntryUrl(perf: { getEntriesByType(type: string): ArrayLike<{ readonly name: string }> } | undefined): string | undefined {
  try {
    const e = perf?.getEntriesByType('navigation')[0];
    return typeof e?.name === 'string' ? e.name : undefined;
  } catch {
    return undefined;
  }
}

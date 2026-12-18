// Vigia de sinais de bloqueio no content script, sem APIs do Chrome: confere cada resposta capturada (barato: filtro de
// texto antes de parsear), a URL e a tela, e avisa o service worker (só código e origem). Cada código sai uma vez por página
// (instância do content script); se o aviso não chegar, a próxima detecção tenta de novo.
import { detectBlockInResponse } from '@insta/shared/block';
import type { BlockCode, BlockSource } from '@insta/shared/block';
import { BLOCK_SIGNAL } from './messages';
import type { BlockSignalRequest } from './messages';
import { detectPageBlock } from './page';
import type { PageLike } from './page';
import { NOTICE_CONTAINER } from './selectors';
import type { RootLike } from './selectors';

/** Intervalo da checagem leve da página (URL e avisos). */
export const PAGE_WATCH_INTERVAL_MS = 2_000;

export interface BlockWatch {
  /** Avisa o service worker (uma vez por código nesta página). true = mandou agora. */
  report(code: BlockCode, source: BlockSource): boolean;
  /** Confere uma resposta capturada; devolve o código achado (e avisa), ou null. */
  checkResponse(r: { status: number; url: string; body: string }): BlockCode | null;
  /** Confere a URL e a tela agora. */
  checkPage(doc: PageLike & Partial<RootLike>, pathname: string): BlockCode | null;
  /** Códigos já avisados nesta página. */
  readonly reported: readonly BlockCode[];
}

/** send devolve uma Promise que rejeita se o aviso não chegou (o código volta a poder ser avisado). */
export function createBlockWatch(send: (msg: BlockSignalRequest) => Promise<unknown>): BlockWatch {
  const reported = new Set<BlockCode>();
  const report = (code: BlockCode, source: BlockSource): boolean => {
    if (reported.has(code)) return false;
    reported.add(code);
    let p: Promise<unknown>;
    try {
      p = send({ type: BLOCK_SIGNAL, code, source });
    } catch {
      reported.delete(code);
      return false;
    }
    p.catch(() => reported.delete(code));
    return true;
  };
  return {
    report,
    checkResponse(r) {
      const code = detectBlockInResponse(r);
      if (code) report(code, 'network');
      return code;
    },
    checkPage(doc, pathname) {
      const b = detectPageBlock(doc, pathname);
      if (b) report(b.code, b.source);
      return b?.code ?? null;
    },
    get reported() {
      return [...reported];
    },
  };
}

export interface PageWatchDeps {
  doc: PageLike & Partial<RootLike>;
  location: { readonly pathname: string };
  watch: BlockWatch;
  setInterval(fn: () => void, ms: number): unknown;
  intervalMs?: number;
}

/**
 * Checagem periódica leve: a cada intervalo, só olha a página se o caminho mudou ou se existe algum diálogo/alerta
 * (sem nenhum dos dois, custa um querySelector). Devolve a função de um tick (os testes chamam direto).
 */
export function startPageWatch(deps: PageWatchDeps): () => void {
  let lastPath: string | null = null;
  const tick = () => {
    try {
      const path = deps.location.pathname;
      const changed = path !== lastPath;
      lastPath = path;
      if (!changed && deps.doc.querySelector(NOTICE_CONTAINER) === null) return;
      deps.watch.checkPage(deps.doc, path);
    } catch {
      // Página no meio de uma troca: o próximo tick confere.
    }
  };
  deps.setInterval(tick, deps.intervalMs ?? PAGE_WATCH_INTERVAL_MS);
  tick();
  return tick;
}

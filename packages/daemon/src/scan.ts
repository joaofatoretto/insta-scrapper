// Varredura das respostas capturadas que passam pelo daemon (net_responses, net_wait) atrás de sinais de bloqueio.
// Cada resposta (pageId, seq) é examinada uma vez só: net_responses sem cursor devolve o buffer inteiro da página, e uma
// resposta de bloqueio antiga, examinada de novo depois de um reset ou do fechamento pelo prazo, reabriria o disjuntor (e
// cada reabertura aumenta o prazo). Memória limitada: MAX_PAGES páginas e MAX_SEQS_PER_PAGE seqs por página (o buffer de
// uma página guarda bem menos que isso).
import { CAPTURE_BUFFER_MAX_ENTRIES, detectBlockInResponse } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import type { Breaker } from './governor/breaker';

export const MAX_PAGES = 32;
export const MAX_SEQS_PER_PAGE = CAPTURE_BUFFER_MAX_ENTRIES * 5;

/**
 * Margem somada ao endedAt de uma resposta para tratá-la como reprise (depois de um reinício do daemon, quando a memória
 * das já vistas se perdeu): só respostas que terminaram bem antes do último reset ou fechamento são ignoradas.
 */
export class EntryScanner {
  readonly #breaker: Breaker;
  /** pageId -> seqs já examinados (ordem de inserção = do mais antigo ao mais novo). */
  readonly #seen = new Map<string, Set<number>>();

  constructor(breaker: Breaker) {
    this.#breaker = breaker;
  }

  /** Examina as entradas ainda não vistas desta página; abre o disjuntor no que achar. Nunca lança. Devolve quantos achou. onNew: cada entrada nova. */
  scan(pageId: string, entries: readonly NetEntry[], onNew: (e: NetEntry) => void = () => {}): number {
    let seen = this.#seen.get(pageId);
    if (seen) this.#seen.delete(pageId);
    else seen = new Set();
    this.#seen.set(pageId, seen); // a página mais recente vai para o fim
    while (this.#seen.size > MAX_PAGES) this.#seen.delete(this.#seen.keys().next().value!);
    let found = 0;
    for (const e of entries) {
      if (seen.has(e.seq)) continue;
      seen.add(e.seq);
      if (seen.size > MAX_SEQS_PER_PAGE) seen.delete(seen.values().next().value!);
      onNew(e);
      const code = detectBlockInResponse(e);
      if (!code) continue;
      found++;
      try {
        // replay: se o daemon reiniciou e perdeu a memória, uma resposta de antes do último reset ou fechamento é ignorada.
        this.#breaker.trip({ code, source: 'network', at: e.endedAt, replay: true });
      } catch {
        // Breaker.trip não lança; por garantia, a leitura segue.
      }
    }
    return found;
  }
}

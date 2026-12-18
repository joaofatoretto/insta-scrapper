// Buffer circular das respostas capturadas numa aba. Vive no content script: cada aba tem o seu e ele sobrevive a quedas
// do service worker. Sem APIs do Chrome nem zod: testável direto.
import {
  CAPTURE_BUFFER_MAX_BYTES, CAPTURE_BUFFER_MAX_ENTRIES, CAPTURE_MAX_ENTRY_BYTES, NET_BATCH_MAX_BYTES, NET_MAX_WAITERS,
  NET_RESPONSES_DEFAULT_LIMIT, NET_RESPONSES_MAX_LIMIT,
} from '@insta/shared/constants';
import type { ErrorCodeValue, NetEntry, NetFilter, NetResponsesResult, NetStats } from '@insta/shared';
import { compileFilter } from './net-validate';
import type { CapturedResponse } from './net-validate';

// Códigos de errors.ts sem importar o módulo (ele leva o zod); o tipo confere que existem lá.
const TIMEOUT = 'TIMEOUT' satisfies ErrorCodeValue;
const BUSY = 'BUSY' satisfies ErrorCodeValue;

/** Tamanho em bytes UTF-8 de um texto (sem TextEncoder, para não copiar megabytes). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** Tamanho de uma entrada no buffer: bytes UTF-8 do JSON dela, que é o que ela custa no fio até o daemon. */
export function entryBytes(entry: NetEntry): number {
  return utf8Length(JSON.stringify(entry));
}

/** 128 bits aleatórios em hex (pageId e nonce). */
export function randomHex128(crypto: { getRandomValues(array: Uint8Array<ArrayBuffer>): unknown }): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Erro de uma espera: código estável de errors.ts (TIMEOUT ou BUSY). */
export class NetWaitError extends Error {
  constructor(
    readonly code: ErrorCodeValue,
    message: string,
  ) {
    super(message);
  }
}

export interface CaptureBufferOptions {
  /** Id desta página (instância do content script). Cursores de outra página não valem aqui. */
  pageId: string;
  maxEntries?: number;
  /** Soma máxima dos tamanhos (entryBytes) das entradas guardadas. */
  maxBytes?: number;
  /** Entrada maior que isto é recusada (contada em rejected). */
  maxEntryBytes?: number;
  maxWaiters?: number;
}

export interface ListOptions {
  afterSeq?: number;
  pageId?: string;
  limit?: number;
  maxBytes?: number;
}

export interface WaitOptions {
  timeoutMs: number;
  /** Só entradas com seq > afterSeq. Sem afterSeq: só as que chegarem depois do início da espera. */
  afterSeq?: number;
  /** pageId de quem tirou o cursor: se não for esta página, o cursor zera (tudo desta página conta). */
  pageId?: string;
  /** Predicado extra, para quem chama do mesmo contexto. Exceção conta como "não casa". */
  predicate?: (entry: NetEntry) => boolean;
}

interface Stored {
  entry: NetEntry;
  size: number;
}

interface Waiter {
  after: number;
  matches: (entry: NetEntry) => boolean;
  resolve: (entry: NetEntry) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Guarda as respostas capturadas desta página, numeradas por seq (1, 2, 3...), com teto por quantidade e por bytes:
 * ao passar de um teto, saem as mais antigas (contadas em dropped). Uma entrada maior que maxEntryBytes é recusada.
 */
export class CaptureBuffer {
  readonly pageId: string;
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #maxEntryBytes: number;
  readonly #maxWaiters: number;
  readonly #entries: Stored[] = [];
  readonly #waiters = new Set<Waiter>();
  #lastSeq = 0;
  #bytes = 0;
  #dropped = 0;
  #rejected = 0;
  #skipped = 0;
  #invalid = 0;

  constructor(opts: CaptureBufferOptions) {
    this.pageId = opts.pageId;
    this.#maxEntries = Math.max(1, opts.maxEntries ?? CAPTURE_BUFFER_MAX_ENTRIES);
    this.#maxBytes = Math.max(1, opts.maxBytes ?? CAPTURE_BUFFER_MAX_BYTES);
    this.#maxEntryBytes = Math.min(opts.maxEntryBytes ?? CAPTURE_MAX_ENTRY_BYTES, this.#maxBytes);
    this.#maxWaiters = opts.maxWaiters ?? NET_MAX_WAITERS;
  }

  /** seq da última entrada guardada (0 se nenhuma). */
  get lastSeq(): number {
    return this.#lastSeq;
  }

  stats(): NetStats {
    return {
      count: this.#entries.length,
      bytes: this.#bytes,
      dropped: this.#dropped,
      rejected: this.#rejected,
      skipped: this.#skipped,
      invalid: this.#invalid,
    };
  }

  /** O hook pulou respostas (grandes demais, corpo já consumido...). */
  noteSkipped(n = 1): void {
    if (Number.isInteger(n) && n > 0) this.#skipped += n;
  }

  /** Mensagem do main world fora do formato. */
  noteInvalid(): void {
    this.#invalid++;
  }

  /** Mensagem grande demais para sequer ser lida (contada como recusada). */
  noteRejected(): void {
    this.#rejected++;
  }

  /** Guarda uma resposta (já validada). Devolve a entrada numerada, ou null se ela passar do teto de uma entrada. */
  push(response: CapturedResponse): NetEntry | null {
    const entry: NetEntry = { seq: this.#lastSeq + 1, ...response };
    const size = entryBytes(entry);
    if (size > this.#maxEntryBytes) {
      this.#rejected++;
      return null;
    }
    this.#lastSeq = entry.seq;
    this.#entries.push({ entry, size });
    this.#bytes += size;
    while (this.#entries.length > this.#maxEntries || this.#bytes > this.#maxBytes) {
      const old = this.#entries.shift()!;
      this.#bytes -= old.size;
      this.#dropped++;
    }
    for (const w of [...this.#waiters]) {
      if (entry.seq > w.after && w.matches(entry)) this.#settle(w, entry);
    }
    return entry;
  }

  /** Cursor efetivo: pageId de outra página zera; cursor além do fim vira o fim. */
  #cursor(afterSeq: number | undefined, pageId: string | undefined, fallback: number): number {
    if (pageId !== undefined && pageId !== this.pageId) return 0;
    return Math.min(afterSeq ?? fallback, this.#lastSeq);
  }

  /**
   * Lote de entradas depois do cursor, até limit entradas e maxBytes bytes (a primeira entrada sempre vai: ela cabe no fio
   * porque o buffer recusa entradas acima de maxEntryBytes). nextSeq é o cursor da próxima chamada.
   */
  list(opts: ListOptions = {}): NetResponsesResult {
    const cursor = this.#cursor(opts.afterSeq, opts.pageId, 0);
    const limit = Math.min(Math.max(1, opts.limit ?? NET_RESPONSES_DEFAULT_LIMIT), NET_RESPONSES_MAX_LIMIT);
    const maxBytes = Math.min(Math.max(1, opts.maxBytes ?? NET_BATCH_MAX_BYTES), NET_BATCH_MAX_BYTES);
    const after = this.#entries.filter((s) => s.entry.seq > cursor);
    const entries: NetEntry[] = [];
    let bytes = 0;
    for (const s of after) {
      if (entries.length >= limit) break;
      if (entries.length > 0 && bytes + s.size > maxBytes) break;
      entries.push(s.entry);
      bytes += s.size;
    }
    const first = after[0]?.entry.seq;
    return {
      pageId: this.pageId,
      entries,
      nextSeq: entries.length > 0 ? entries[entries.length - 1]!.seq : cursor,
      truncated: entries.length < after.length,
      missed: first !== undefined && first > cursor + 1 ? first - cursor - 1 : 0,
      stats: this.stats(),
    };
  }

  /**
   * Primeira entrada depois do cursor que casa com o filtro (e com o predicado). Olha primeiro as já guardadas, depois espera.
   * Rejeita com NetWaitError TIMEOUT no prazo, ou BUSY se já houver esperas demais.
   */
  waitFor(filter: NetFilter, opts: WaitOptions): Promise<NetEntry> {
    const after = this.#cursor(opts.afterSeq, opts.pageId, this.#lastSeq);
    const byFilter = compileFilter(filter);
    const predicate = opts.predicate;
    const matches = (e: NetEntry): boolean => {
      if (!byFilter(e)) return false;
      if (!predicate) return true;
      try {
        return predicate(e) === true;
      } catch {
        return false;
      }
    };
    const found = this.#entries.find((s) => s.entry.seq > after && matches(s.entry));
    if (found) return Promise.resolve(found.entry);
    if (this.#waiters.size >= this.#maxWaiters) {
      return Promise.reject(new NetWaitError(BUSY, 'Esperas demais ao mesmo tempo nesta aba.'));
    }
    return new Promise<NetEntry>((resolve, reject) => {
      const waiter: Waiter = {
        after,
        matches,
        resolve,
        timer: setTimeout(() => {
          this.#waiters.delete(waiter);
          reject(new NetWaitError(TIMEOUT, 'Nenhuma resposta capturada casou com o filtro no prazo.'));
        }, Math.max(0, opts.timeoutMs)),
      };
      this.#waiters.add(waiter);
    });
  }

  /** Esperas em andamento (para testes e diagnóstico). */
  get pendingWaits(): number {
    return this.#waiters.size;
  }

  #settle(w: Waiter, entry: NetEntry): void {
    clearTimeout(w.timer);
    this.#waiters.delete(w);
    w.resolve(entry);
  }
}

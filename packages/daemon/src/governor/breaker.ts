// Disjuntor: um sinal de bloqueio (429, feedback_required, checkpoint, /challenge/, aviso na tela) abre; aberto, toda ação
// governada recebe BLOCKED. Fecha sozinho no prazo (sem timers: confere a hora quando alguém pergunta, o que funciona com o
// relógio falso) ou pelo reset manual, que só a CLI do usuário chama (pnpm breaker reset). Nunca insistir durante um bloqueio.
// Estado em <dataDir>/state/breaker.json (atômico, 600). Arquivo ilegível = o daemon não sobe (nunca fecha em silêncio).
import { join } from 'node:path';
import { BLOCK_CODES, BLOCK_SOURCES } from '@insta/shared';
import type { BlockCode, BlockSignal, BlockSource, BreakerSnapshot } from '@insta/shared';
import { z } from 'zod';
import { readJsonState, stateDir, StateFileError, writeJsonAtomic } from '../state-file';
import { systemClock } from './clock';
import type { Clock } from './clock';
import type { GovernorConfig } from './config';
import type { BreakerGate } from './governor';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type BreakerConfig = GovernorConfig['breaker'];

/** Folga de relógio entre a extensão (Windows) e o daemon (WSL) para considerar uma reprise velha. */
export const REPLAY_SKEW_MS = 2 * 60_000;

export interface BreakerCause {
  code: BlockCode;
  source: BlockSource;
  /** Quando o sinal foi visto (epoch ms). */
  at: number;
}

/** Eventos do disjuntor para o log de auditoria (só códigos, origens e horários). */
export type BreakerEvent =
  | { type: 'opened' | 'repeat'; code: BlockCode; source: BlockSource; closesAt: number }
  | { type: 'closed'; code: BlockCode | null; closesAt: number }
  | { type: 'reset'; wasOpen: boolean };

export interface BreakerOptions {
  dataDir: string;
  config: BreakerConfig;
  clock?: Clock;
  /** Só códigos, origens e horários. */
  log?: (msg: string) => void;
  /** Cada abertura, repetição, fechamento pelo prazo e reset (auditoria). Erro aqui não muda nada. */
  onEvent?: (e: BreakerEvent) => void;
}

export interface TripResult {
  /** Este sinal abriu o disjuntor (false = já estava aberto, ou o sinal foi ignorado). */
  opened: boolean;
  /** Prazo em vigor (null = fechado: o sinal era de antes do último reset ou fechamento). */
  closesAt: number | null;
  /** O sinal foi visto antes do último reset ou fechamento pelo prazo: é velho e não conta. */
  ignored?: true;
}

const ts = z.number().int().nonnegative();
const stateSchema = z.object({
  version: z.literal(1),
  open: z.boolean(),
  cause: z.object({ code: z.enum(BLOCK_CODES), source: z.enum(BLOCK_SOURCES), at: ts }).strict().nullable(),
  openedAt: ts.nullable(),
  closesAt: ts.nullable(),
  /** Aberturas dentro da janela de repetição (o prazo cresce com elas). */
  opens: z.array(ts).max(1_000),
  /** Última abertura, mesmo fora da janela (a rampa do governador conta dela). */
  lastOpenedAt: ts.nullable(),
  /** Sinais que chegaram com o disjuntor já aberto (não estendem o prazo). */
  repeats: z.number().int().nonnegative(),
  /** Último reset manual. */
  resetAt: ts.nullable(),
  /** Último fechamento pelo prazo (= o closesAt daquela abertura). */
  closedAt: ts.nullable().optional(),
}).refine((s) => !s.open || (s.cause !== null && s.openedAt !== null && s.closesAt !== null), 'aberto sem causa ou prazo');
type State = z.infer<typeof stateSchema>;

export function breakerStatePath(dataDir: string): string {
  return join(stateDir(dataDir), 'breaker.json');
}

const iso = (t: number) => new Date(t).toISOString();

export class Breaker implements BreakerGate {
  readonly #config: BreakerConfig;
  readonly #clock: Clock;
  readonly #log: (msg: string) => void;
  readonly #onEvent: BreakerOptions['onEvent'];
  readonly #path: string;
  readonly #listeners = new Set<(cause: BreakerCause, closesAt: number) => void>();
  #state: State;

  constructor(opts: BreakerOptions) {
    this.#config = opts.config;
    this.#clock = opts.clock ?? systemClock;
    this.#log = opts.log ?? (() => {});
    this.#onEvent = opts.onEvent;
    this.#path = breakerStatePath(opts.dataDir);
    const raw = readJsonState(this.#path);
    if (raw === null) {
      this.#state = {
        version: 1, open: false, cause: null, openedAt: null, closesAt: null, opens: [], lastOpenedAt: null, repeats: 0, resetAt: null, closedAt: null,
      };
    } else {
      const r = stateSchema.safeParse(raw);
      // Lado seguro: nunca tratar um estado ilegível como "fechado". O daemon não sobe até alguém olhar o arquivo.
      if (!r.success) throw new StateFileError(this.#path + ': estado do disjuntor fora do formato (confira o arquivo; apagá-lo FECHA o disjuntor)');
      this.#state = r.data;
    }
  }

  /** Estado agora; fecha (e grava) se o prazo passou. */
  status(now: number = this.#clock.now()): { open: false } | { open: true; code: BlockCode; closesAt: number } {
    this.#closeIfDue(now);
    const s = this.#state;
    return s.open ? { open: true, code: s.cause!.code, closesAt: s.closesAt! } : { open: false };
  }

  /** Resumo para ig_status e a CLI. */
  snapshot(now: number = this.#clock.now()): BreakerSnapshot {
    this.#closeIfDue(now);
    const s = this.#state;
    if (!s.open) return { open: false };
    return { open: true, code: s.cause!.code, source: s.cause!.source, openedAt: s.openedAt!, closesAt: s.closesAt! };
  }

  /** Aberturas dentro da janela de repetição. */
  recentOpens(now: number = this.#clock.now()): number {
    return this.#inWindow(now).length;
  }

  lastOpenedAt(): number | null {
    return this.#state.lastOpenedAt;
  }

  /**
   * Avisa quando o disjuntor abre. É o gancho para cancelar ou pausar o que estiver rodando: as esperas do governador já
   * assinam; os jobs da sessão 1.5 assinam por daemon.breaker.onOpen. Devolve a função que cancela a inscrição.
   */
  onOpen(listener: (cause: BreakerCause, closesAt: number) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Um sinal de bloqueio. Fechado: abre por min(maxHours, baseHours + stepHours x (aberturas na janela - 1)), contando esta.
   * Já aberto: continua com o mesmo prazo (o sinal repetido é contado, não estende: o prazo já é o de um bloqueio inteiro, e
   * estender a cada sinal deixaria o disjuntor preso enquanto a aba mostrasse o mesmo aviso).
   */
  trip(signal: { code: BlockCode; source: BlockSource; at?: number; replay?: false }): { opened: boolean; closesAt: number };
  trip(signal: { code: BlockCode; source: BlockSource; at?: number; replay?: boolean }): TripResult;
  trip(signal: { code: BlockCode; source: BlockSource; at?: number; replay?: boolean }): TripResult {
    const now = this.#clock.now();
    this.#closeIfDue(now);
    const s = this.#state;
    const seenAt = signal.at !== undefined && Number.isFinite(signal.at) ? Math.min(now, Math.floor(signal.at)) : null;
    // Reprise (sinal que ficou na fila da extensão, resposta antiga do buffer) vista antes do último reset ou fechamento
    // pelo prazo: é do bloqueio que já passou, e reabrir por ela puniria de novo o mesmo bloqueio. A folga REPLAY_SKEW_MS
    // cobre o relógio do Windows atrás do WSL: na dúvida, reabre (lado seguro). Sinal ao vivo nunca é ignorado.
    const boundary = Math.max(s.resetAt ?? -1, s.closedAt ?? -1);
    if (!s.open && signal.replay === true && seenAt !== null && seenAt + REPLAY_SKEW_MS <= boundary) {
      this.#log('sinal antigo ignorado: ' + signal.code + ' (' + signal.source + ')');
      return { opened: false, closesAt: null, ignored: true };
    }
    if (s.open) {
      s.repeats++;
      this.#persist(now);
      this.#log('disjuntor já aberto: ' + signal.code + ' (' + signal.source + ')');
      this.#emit({ type: 'repeat', code: signal.code, source: signal.source, closesAt: s.closesAt! });
      return { opened: false, closesAt: s.closesAt! };
    }
    // A hora do sinal vem de quem viu (pode ter ficado na fila da extensão): nunca no futuro nem mais velha que a janela.
    const windowStart = now - this.#config.repeatWindowDays * DAY_MS;
    const at = seenAt !== null ? Math.max(windowStart, seenAt) : now;
    const opens = [...this.#inWindow(now), now];
    const hours = Math.min(this.#config.maxHours, this.#config.baseHours + this.#config.stepHours * (opens.length - 1));
    const closesAt = now + Math.round(hours * HOUR_MS);
    const cause: BreakerCause = { code: signal.code, source: signal.source, at };
    // Aberto em memória antes de gravar: se a gravação falhar, o disjuntor continua aberto e os ouvintes são avisados.
    this.#state = { ...s, open: true, cause, openedAt: now, closesAt, opens, lastOpenedAt: now, repeats: 0 };
    this.#persist(now);
    this.#log('disjuntor aberto: ' + cause.code + ' (' + cause.source + ') até ' + iso(closesAt));
    this.#emit({ type: 'opened', code: cause.code, source: cause.source, closesAt });
    for (const l of [...this.#listeners]) {
      try {
        l(cause, closesAt);
      } catch {
        // Um ouvinte com erro não impede os outros.
      }
    }
    return { opened: true, closesAt };
  }

  /**
   * Reset manual: SÓ pelo comando do usuário (pnpm breaker reset, num terminal). Fecha agora e guarda o histórico de
   * aberturas, para o próximo prazo continuar crescendo.
   */
  reset(): { wasOpen: boolean } {
    const now = this.#clock.now();
    this.#closeIfDue(now);
    const wasOpen = this.#state.open;
    this.#state = { ...this.#state, open: false, closesAt: null, resetAt: now };
    this.#persist(now);
    this.#log('disjuntor resetado pelo usuário' + (wasOpen ? '' : ' (já estava fechado)'));
    this.#emit({ type: 'reset', wasOpen });
    return { wasOpen };
  }

  #emit(e: BreakerEvent): void {
    try {
      this.#onEvent?.(e);
    } catch {
      // A auditoria nunca muda o disjuntor.
    }
  }

  #inWindow(now: number): number[] {
    const from = now - this.#config.repeatWindowDays * DAY_MS;
    // Sem limite superior: com o relógio voltando, uma abertura "no futuro" continua contando (lado seguro).
    return this.#state.opens.filter((t) => t > from);
  }

  #closeIfDue(now: number): void {
    const s = this.#state;
    if (s.open && s.closesAt !== null && now >= s.closesAt) {
      this.#state = { ...s, open: false, closedAt: s.closesAt };
      this.#persist(now);
      this.#log('disjuntor fechado pelo prazo');
      this.#emit({ type: 'closed', code: s.cause?.code ?? null, closesAt: s.closesAt });
    }
  }

  /**
   * Grava o estado. Nunca lança: uma falha de disco vira uma linha de log (sem conteúdo) e o estado em memória vale. Se o
   * daemon reiniciar depois de uma falha ao abrir, o arquivo antigo pode dizer "fechado": por isso a gravação tenta de
   * novo a cada mudança.
   */
  #persist(now: number): void {
    this.#state.opens = this.#inWindow(now);
    try {
      writeJsonAtomic(this.#path, this.#state);
    } catch (err) {
      this.#log('disjuntor: falha ao gravar o estado (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + ')');
    }
  }
}

export type { BlockSignal };

// Governador de ritmo: toda ação na conta pede licença aqui (acquire) e recebe uma Grant ou uma Denial. Fonte única no
// daemon; a extensão tem só um teto local de reserva. Aplica, nesta ordem: disjuntor, horário ativo, descanso entre blocos
// de uso, orçamentos por hora e por dia (janelas móveis, com rampa de aquecimento) e o intervalo humano desde a última ação.
// Orçamentos compartilhados (SHARED_BUDGETS, sessão 2.6): page_view e direct_call, além do teto de cada classe, somam as
// licenças contra os tetos de page_view (uma chamada direta conta como uma página aberta).
// Os pedidos passam um de cada vez (fila). O estado (contagens, bloco de uso, primeira execução) persiste em
// <dataDir>/state/governor.json e sobrevive a um reinício. Nada de conteúdo: o alvo é um id ou um tipo de página.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ACTION_CLASSES, ErrorCode, SHARED_BUDGETS, isActionClass, randomDelay } from '@insta/shared';
import type { ActionClass, ErrorCodeValue } from '@insta/shared';
import { z } from 'zod';
import { readJsonState, stateDir, StateFileError, writeJsonAtomic } from '../state-file';
import { activeHoursStatus } from './active-hours';
import type { ActiveHoursStatus } from './active-hours';
import { systemClock } from './clock';
import type { Clock } from './clock';
import type { GovernorConfig } from './config';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** O que o governador precisa do disjuntor (sessão 1.4, T4). Sem disjuntor = sempre fechado. */
export interface BreakerGate {
  /** Estado agora; o disjuntor fecha sozinho quando passa do prazo. */
  status(now: number): { open: false } | { open: true; code: string; closesAt: number };
  /** Última vez que abriu (zera a rampa), ou null. */
  lastOpenedAt(): number | null;
  /** Avisa quando abre (aborta as esperas em andamento). Devolve a função que cancela a inscrição. */
  onOpen(listener: () => void): () => void;
}

export interface AcquireOptions {
  /** Alvo sem conteúdo: id numérico ou tipo de página (nunca URL, handle ou texto). */
  target?: string;
  /** Quanto quem pede aguenta esperar (fila + intervalo humano). Passou disso = PACING com retryAt. Padrão: sem limite. */
  maxWaitMs?: number;
  signal?: AbortSignal;
  /** Job que pediu (uuid): vai para a auditoria da licença, da recusa e do resultado. */
  jobId?: string;
}

export interface Grant {
  ok: true;
  id: string;
  cls: ActionClass;
  /** Quando a licença saiu (epoch ms). */
  at: number;
  target?: string;
  /** Quanto esperou desde o pedido (fila + intervalo humano). */
  waitedMs: number;
  /** Job que pediu, se houver. */
  jobId?: string;
}

export interface Denial {
  ok: false;
  cls: ActionClass;
  code: ErrorCodeValue;
  message: string;
  /** Quando tentar de novo (epoch ms); null = não há prazo (classe desligada na config). */
  retryAt: number | null;
  /** Job que pediu, se houver. */
  jobId?: string;
}

export type AcquireResult = Grant | Denial;

export interface ClassLimits {
  hour: { used: number; limit: number; remaining: number };
  /** limit = perDay da config; cap = teto efetivo hoje (rampa). */
  day: { used: number; limit: number; cap: number; remaining: number };
  /** Dias sem bloqueio contados pela rampa. */
  rampDay: number;
}

export interface LimitsSnapshot {
  at: number;
  classes: Record<ActionClass, ClassLimits>;
  activeHours: ActiveHoursStatus;
  rest: { resting: boolean; until: number | null };
  breaker: { open: boolean; code?: string; closesAt?: number };
}

export interface GovernorOptions {
  /** Pasta de dados (o estado fica em <dataDir>/state/governor.json). */
  dataDir: string;
  config: GovernorConfig;
  clock?: Clock;
  /** Sorteios em [0, 1) (pausas, blocos); os testes passam um gerador com semente. */
  rng?: () => number;
  breaker?: BreakerGate;
  /** Chamado em complete() (log de auditoria, sessão 1.4 T5). */
  onComplete?: (grant: Grant, outcome: string, at: number) => void;
  /** Chamado com cada licença ou recusa (log de auditoria). Erro aqui não muda o resultado. */
  onDecision?: (result: AcquireResult, target: string | undefined) => void;
}

const tsList = z.array(z.number().int().nonnegative()).max(10_000);
const stateSchema = z.object({
  version: z.literal(1),
  firstRunAt: z.number().int().nonnegative(),
  lastActionAt: z.number().int().nonnegative().nullable(),
  grants: z.object(Object.fromEntries(ACTION_CLASSES.map((c) => [c, tsList.optional()]))).strict(),
  block: z.object({ startedAt: z.number().int().nonnegative(), endsAt: z.number().int().nonnegative() }).strict().nullable(),
  restUntil: z.number().int().nonnegative().nullable(),
});
type PersistedState = z.infer<typeof stateSchema>;

interface State {
  firstRunAt: number;
  lastActionAt: number | null;
  grants: Record<ActionClass, number[]>;
  block: { startedAt: number; endsAt: number } | null;
  restUntil: number | null;
}

export function governorStatePath(dataDir: string): string {
  return join(stateDir(dataDir), 'governor.json');
}

/**
 * Intervalo humano antes de uma ação da classe: a pausa da classe (com burst, a pausa dentro da rajada ou, com a chance
 * stopChance, uma parada entre rajadas) mais, com a probabilidade configurada, uma pausa longa (a da classe, se houver; senão
 * a global). stop = o intervalo foi uma parada; long = levou a pausa longa.
 */
export function sampleGap(config: GovernorConfig, cls: ActionClass, rng: () => number): { ms: number; long: boolean; stop: boolean } {
  const c = config.classes[cls];
  const stop = c.burst != null && rng() < c.burst.stopChance;
  const base = randomDelay(stop ? c.burst!.stop : c.pause, rng);
  const lp = c.longPause ?? config.longPause;
  const long = rng() < lp.probability;
  return { ms: base + (long ? randomDelay(lp.spec, rng) : 0), long, stop };
}

const iso = (t: number) => new Date(t).toISOString();

export class Governor {
  readonly #config: GovernorConfig;
  readonly #clock: Clock;
  readonly #rng: () => number;
  readonly #breaker: BreakerGate | undefined;
  readonly #onComplete: GovernorOptions['onComplete'];
  readonly #onDecision: GovernorOptions['onDecision'];
  readonly #path: string;
  readonly #state: State;
  /** Intervalo já sorteado por classe e ainda não usado: repetir o pedido não sorteia outro (nada de "tentar até sair curto"). */
  readonly #pendingGap = new Map<ActionClass, number>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: GovernorOptions) {
    this.#config = opts.config;
    this.#clock = opts.clock ?? systemClock;
    this.#rng = opts.rng ?? Math.random;
    this.#breaker = opts.breaker;
    this.#onComplete = opts.onComplete;
    this.#onDecision = opts.onDecision;
    this.#path = governorStatePath(opts.dataDir);
    const loaded = this.#load();
    if (loaded) this.#state = loaded;
    else {
      this.#state = { firstRunAt: this.#clock.now(), lastActionAt: null, grants: emptyGrants(), block: null, restUntil: null };
      this.#persist();
    }
  }

  get config(): GovernorConfig {
    return this.#config;
  }

  /** Pede licença para uma ação da classe. Nunca lança por causa do Instagram: recusa vem como Denial. */
  acquire(cls: ActionClass, opts: AcquireOptions = {}): Promise<AcquireResult> {
    if (!isActionClass(cls)) throw new Error('classe de ação desconhecida');
    const requestedAt = this.#clock.now();
    const run = this.#queue
      .then(() => this.#acquireLocked(cls, opts, requestedAt))
      .then((r) => {
        if (opts.jobId !== undefined) r.jobId = opts.jobId;
        try {
          this.#onDecision?.(r, opts.target);
        } catch {
          // A auditoria nunca muda o resultado.
        }
        return r;
      });
    this.#queue = run.catch(() => {});
    return run;
  }

  /** O que impediria uma ação desta classe agora, fora o intervalo humano; null = nada. Só pergunta: nenhuma licença sai. */
  check(cls: ActionClass): Denial | null {
    return this.#gate(cls, this.#clock.now());
  }

  /** Registra o resultado de uma ação licenciada (ok ou o código de erro). Vai para o log de auditoria. */
  complete(grant: Grant, outcome: string): void {
    try {
      this.#onComplete?.(grant, outcome, this.#clock.now());
    } catch {
      // A auditoria nunca quebra a ação.
    }
  }

  /** Uso e o que falta de cada orçamento, horário ativo, descanso e disjuntor (alimenta ig_limits). */
  limits(): LimitsSnapshot {
    const now = this.#clock.now();
    this.#normalizeUsage(now);
    const classes = {} as Record<ActionClass, ClassLimits>;
    for (const cls of ACTION_CLASSES) {
      const c = this.#caps(cls, now);
      const dayUsed = this.#window(cls, now, DAY_MS).length;
      const hourUsed = this.#window(cls, now, HOUR_MS).length;
      let hourLeft = Math.min(c.hourCap - hourUsed, c.dayCap - dayUsed);
      let dayLeft = c.dayCap - dayUsed;
      // Orçamento compartilhado: o que sobra é também limitado pela soma do grupo contra os tetos da classe capsOf.
      for (const g of sharedBudgetsOf(cls)) {
        const sc = this.#caps(g.capsOf, now);
        const times = this.#sharedTimes(g.classes);
        const sDay = times.filter((t) => t > now - DAY_MS).length;
        const sHour = times.filter((t) => t > now - HOUR_MS).length;
        dayLeft = Math.min(dayLeft, sc.dayCap - sDay);
        hourLeft = Math.min(hourLeft, sc.hourCap - sHour, sc.dayCap - sDay);
      }
      classes[cls] = {
        hour: { used: hourUsed, limit: c.hourCap, remaining: Math.max(0, hourLeft) },
        day: { used: dayUsed, limit: this.#config.classes[cls].perDay, cap: c.dayCap, remaining: Math.max(0, dayLeft) },
        rampDay: c.rampDay,
      };
    }
    const b = this.#breaker?.status(now) ?? { open: false as const };
    const resting = this.#state.restUntil !== null && now < this.#state.restUntil;
    return {
      at: now,
      classes,
      activeHours: activeHoursStatus(now, this.#config.activeHours),
      rest: { resting, until: resting ? this.#state.restUntil : null },
      breaker: b.open ? { open: true, code: b.code, closesAt: b.closesAt } : { open: false },
    };
  }

  async #acquireLocked(cls: ActionClass, opts: AcquireOptions, requestedAt: number): Promise<AcquireResult> {
    const deadline = requestedAt + (opts.maxWaitMs ?? Number.POSITIVE_INFINITY);
    let now = this.#clock.now();
    if (opts.signal?.aborted) return this.#deny(cls, ErrorCode.TIMEOUT, 'Pedido cancelado antes da licença.', null);
    const gate = this.#gate(cls, now);
    if (gate) return gate;

    let gap = this.#pendingGap.get(cls);
    if (gap === undefined) {
      gap = sampleGap(this.#config, cls, this.#rng).ms;
      this.#pendingGap.set(cls, gap);
    }
    const last = this.#state.lastActionAt;
    const wait = last === null ? 0 : Math.max(0, last + gap - now);
    if (wait > deadline - now) {
      const at = now + wait;
      return this.#deny(cls, ErrorCode.PACING, 'Pausa humana antes de ' + cls + ': a próxima ação cabe a partir de ' + iso(at) + '.', at);
    }
    if (wait > 0) {
      const ac = new AbortController();
      const off = this.#breaker?.onOpen(() => ac.abort());
      try {
        await this.#clock.sleep(wait, opts.signal ? AbortSignal.any([ac.signal, opts.signal]) : ac.signal);
      } finally {
        off?.();
      }
      now = this.#clock.now();
      // Depois da pausa confere de novo: o disjuntor pode ter aberto e o horário pode ter acabado.
      const again = this.#gate(cls, now);
      if (again) return again;
      if (opts.signal?.aborted) return this.#deny(cls, ErrorCode.TIMEOUT, 'Pedido cancelado durante a pausa.', null);
    }
    return this.#grant(cls, now, requestedAt, opts.target);
  }

  #gate(cls: ActionClass, now: number): Denial | null {
    const b = this.#breaker?.status(now);
    if (b?.open) {
      return this.#deny(cls, ErrorCode.BLOCKED, 'Disjuntor aberto (' + b.code + ') até ' + iso(b.closesAt) + ': nenhuma ação até lá.', b.closesAt);
    }
    const hours = activeHoursStatus(now, this.#config.activeHours);
    if (!hours.inside) {
      // Só com uma janela configurada (sem janela, inside é sempre true).
      const w = hours.window!;
      const next = hours.nextChangeAt!;
      return this.#deny(
        cls,
        ErrorCode.OUTSIDE_ACTIVE_HOURS,
        'Fora do horário ativo (' + w.start + '–' + w.end + ', ' + hours.timeZone + '): volta em ' + iso(next) + '.',
        next,
      );
    }
    this.#normalizeUsage(now);
    const rest = this.#state.restUntil;
    if (rest !== null && now < rest) {
      return this.#deny(cls, ErrorCode.RESTING, 'Descanso entre blocos de uso até ' + iso(rest) + '.', rest);
    }
    return this.#budget(cls, now);
  }

  /**
   * Orçamentos: primeiro os tetos da própria classe; depois, em cada orçamento compartilhado do qual a classe faz parte, a soma
   * das licenças do grupo contra os tetos da classe capsOf. Recusado pelos dois: vale a recusa de retryAt mais tarde (antes
   * dele a outra ainda recusaria); sem retryAt (teto 0 na config) vence sempre.
   */
  #budget(cls: ActionClass, now: number): Denial | null {
    let denial = this.#capDenial(cls, cls, this.#state.grants[cls], now);
    for (const g of sharedBudgetsOf(cls)) {
      const d = this.#capDenial(cls, g.capsOf, this.#sharedTimes(g.classes), now, g.classes.join(' + '));
      if (d === null) continue;
      if (denial === null || (denial.retryAt !== null && (d.retryAt === null || d.retryAt > denial.retryAt))) denial = d;
    }
    return denial;
  }

  /**
   * Recusa por orçamento de cls, contando as licenças times (em ordem) contra os tetos de capsOf (dia, com a rampa, e hora).
   * shared = nome do grupo na mensagem (orçamento compartilhado); ausente = orçamento da própria classe.
   */
  #capDenial(cls: ActionClass, capsOf: ActionClass, times: readonly number[], now: number, shared?: string): Denial | null {
    const c = this.#caps(capsOf, now);
    const day = times.filter((t) => t > now - DAY_MS);
    const hour = times.filter((t) => t > now - HOUR_MS);
    const name = shared === undefined ? cls : shared + ' (soma, tetos de ' + capsOf + ')';
    if (day.length >= c.dayCap) {
      const candidates: number[] = [];
      if (c.dayCap > 0) candidates.push(day[day.length - c.dayCap]! + DAY_MS);
      // A rampa sobe no próximo dia sem bloqueio: o teto maior pode abrir espaço antes de a janela andar.
      const ramp = this.#config.classes[capsOf].ramp;
      if (ramp && ramp.stepPerDay > 0 && c.dayCap < this.#config.classes[capsOf].perDay) {
        const nextCap = Math.min(this.#config.classes[capsOf].perDay, c.dayCap + ramp.stepPerDay);
        if (nextCap > day.length) candidates.push(c.rampBase + (c.rampDay + 1) * DAY_MS);
      }
      const retryAt = candidates.length > 0 ? Math.min(...candidates) : null;
      const used = day.length + '/' + c.dayCap;
      return this.#deny(
        cls,
        ErrorCode.BUDGET_EXHAUSTED,
        retryAt === null
          ? 'Classe ' + capsOf + ' desligada na config (teto diário 0).'
          : 'Orçamento por dia de ' + name + ' esgotado (' + used + '): tente de novo a partir de ' + iso(retryAt) + '.',
        retryAt,
      );
    }
    if (hour.length >= c.hourCap) {
      const retryAt = c.hourCap > 0 ? hour[hour.length - c.hourCap]! + HOUR_MS : null;
      return this.#deny(
        cls,
        ErrorCode.BUDGET_EXHAUSTED,
        retryAt === null
          ? 'Classe ' + capsOf + ' desligada na config (teto por hora 0).'
          : 'Orçamento por hora de ' + name + ' esgotado (' + hour.length + '/' + c.hourCap + '): tente de novo a partir de ' + iso(retryAt) + '.',
        retryAt,
      );
    }
    return null;
  }

  /** Licenças de todas as classes do grupo, em ordem (as de cada classe já estão em ordem). */
  #sharedTimes(classes: readonly ActionClass[]): number[] {
    return classes.flatMap((k) => this.#state.grants[k]).sort((a, b) => a - b);
  }

  /** Tetos efetivos: dia = min(perDay, inicial + passo x dias sem bloqueio); hora = min(perHour, teto do dia). */
  #caps(cls: ActionClass, now: number): { dayCap: number; hourCap: number; rampDay: number; rampBase: number } {
    const c = this.#config.classes[cls];
    const rampBase = Math.max(this.#state.firstRunAt, this.#breaker?.lastOpenedAt() ?? Number.NEGATIVE_INFINITY);
    const rampDay = Math.max(0, Math.floor((now - rampBase) / DAY_MS));
    const dayCap = c.ramp ? Math.min(c.perDay, c.ramp.initial + c.ramp.stepPerDay * rampDay) : c.perDay;
    return { dayCap, hourCap: Math.min(c.perHour, dayCap), rampDay, rampBase };
  }

  /**
   * Licenças da classe na janela móvel (now - size, ...), em ordem. Sem limite superior: se o relógio voltar, licenças
   * "do futuro" continuam contando (nunca devolvem orçamento).
   */
  #window(cls: ActionClass, now: number, size: number): number[] {
    return this.#state.grants[cls].filter((t) => t > now - size);
  }

  /**
   * Blocos de uso: um bloco começa na primeira licença depois de um descanso (ou de uma pausa ociosa de pelo menos o
   * descanso mínimo) e dura um tempo sorteado; quando acaba, vem um descanso sorteado, contado do fim do bloco.
   */
  #normalizeUsage(now: number): void {
    const s = this.#state;
    let changed = false;
    if (s.block && s.lastActionAt !== null && now - s.lastActionAt >= this.#config.usageBlocks.break.minMs) {
      // Ficou parado pelo menos o descanso mínimo: isso já foi o descanso, e o próximo pedido começa um bloco novo.
      s.block = null;
      changed = true;
    }
    if (s.block && now >= s.block.endsAt) {
      // O bloco acabou com uso contínuo: descanso sorteado, contado do fim do bloco.
      s.restUntil = s.block.endsAt + randomDelay(this.#config.usageBlocks.break, this.#rng);
      s.block = null;
      changed = true;
    }
    if (s.restUntil !== null && now >= s.restUntil) {
      s.restUntil = null;
      changed = true;
    }
    if (changed) this.#persist();
  }

  #grant(cls: ActionClass, now: number, requestedAt: number, target: string | undefined): Grant {
    const s = this.#state;
    s.grants[cls].push(now);
    s.lastActionAt = now;
    if (!s.block) s.block = { startedAt: now, endsAt: now + randomDelay(this.#config.usageBlocks.block, this.#rng) };
    this.#pendingGap.delete(cls);
    this.#persist();
    return { ok: true, id: randomUUID(), cls, at: now, ...(target !== undefined ? { target } : {}), waitedMs: Math.max(0, now - requestedAt) };
  }

  #deny(cls: ActionClass, code: ErrorCodeValue, message: string, retryAt: number | null): Denial {
    return { ok: false, cls, code, message, retryAt };
  }

  #load(): State | null {
    const raw = readJsonState(this.#path);
    if (raw === null) return null;
    const r = stateSchema.safeParse(raw);
    if (!r.success) {
      throw new StateFileError(this.#path + ': estado do governador fora do formato (apague o arquivo para zerar as contagens)');
    }
    const p: PersistedState = r.data;
    const grants = emptyGrants();
    for (const cls of ACTION_CLASSES) grants[cls] = [...(p.grants[cls] ?? [])].sort((a, b) => a - b);
    return { firstRunAt: p.firstRunAt, lastActionAt: p.lastActionAt, grants, block: p.block, restUntil: p.restUntil };
  }

  #persist(): void {
    const now = this.#clock.now();
    const s = this.#state;
    for (const cls of ACTION_CLASSES) s.grants[cls] = s.grants[cls].filter((t) => t > now - DAY_MS);
    const out: PersistedState = { version: 1, firstRunAt: s.firstRunAt, lastActionAt: s.lastActionAt, grants: s.grants, block: s.block, restUntil: s.restUntil };
    writeJsonAtomic(this.#path, out);
  }
}

/** Orçamentos compartilhados (SHARED_BUDGETS) dos quais a classe faz parte. */
function sharedBudgetsOf(cls: ActionClass): readonly Readonly<{ classes: readonly ActionClass[]; capsOf: ActionClass }>[] {
  return SHARED_BUDGETS.filter((g) => g.classes.includes(cls));
}

function emptyGrants(): Record<ActionClass, number[]> {
  return Object.fromEntries(ACTION_CLASSES.map((c) => [c, [] as number[]])) as Record<ActionClass, number[]>;
}

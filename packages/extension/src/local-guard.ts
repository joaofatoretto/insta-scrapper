// Guarda local da extensão: a rede de segurança para quando o daemon erra. Conta as ações por classe em janelas móveis de
// 1 h e 24 h contra os tetos absolutos (LOCAL_HARD_CAPS) e tem o próprio bloqueio, ligado por qualquer sinal de bloqueio
// que a extensão veja (fica 24 h). Só o local_guard_reset (que vem do breaker_reset do daemon, pedido pelo usuário) o
// limpa antes. Sem APIs do Chrome: o storage (chrome.storage.local no background.ts) e o relógio são injetados.
import { ACTION_CLASSES, LOCAL_HARD_CAPS, isActionClass } from '@insta/shared/actions';
import type { ActionClass, HardCap } from '@insta/shared/actions';
import { isBlockCode, isBlockSource } from '@insta/shared/block';
import type { BlockCode, BlockSource } from '@insta/shared/block';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Quanto o bloqueio local dura depois do último sinal. */
export const LOCAL_BLOCK_MS = DAY_MS;
/** Chave no storage. */
export const LOCAL_GUARD_KEY = 'localGuard';

export interface GuardStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export interface LocalBlock {
  code: BlockCode;
  source: BlockSource;
  at: number;
  until: number;
}

interface GuardState {
  grants: Record<ActionClass, number[]>;
  block: LocalBlock | null;
}

export type GuardDecision =
  | { ok: true }
  | { ok: false; code: 'BLOCKED' | 'LOCAL_CAP'; message: string; retryAt: number };

export interface LocalGuardOptions {
  storage: GuardStorage;
  now?: () => number;
  caps?: Readonly<Record<ActionClass, Readonly<HardCap>>>;
}

const iso = (t: number) => new Date(t).toISOString();
const isTs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Lê o estado guardado. Formato estranho: o que não dá para ler vira vazio (o disjuntor do daemon é a proteção principal;
 * esta é a reserva), mas um bloqueio legível nunca se perde.
 */
export function parseGuardState(raw: unknown): GuardState {
  const grants = Object.fromEntries(ACTION_CLASSES.map((c) => [c, [] as number[]])) as Record<ActionClass, number[]>;
  let block: LocalBlock | null = null;
  if (typeof raw === 'object' && raw !== null) {
    const r = raw as { grants?: unknown; block?: unknown };
    if (typeof r.grants === 'object' && r.grants !== null) {
      for (const [cls, list] of Object.entries(r.grants as Record<string, unknown>)) {
        if (isActionClass(cls) && Array.isArray(list)) grants[cls] = list.filter(isTs).slice(-Math.max(2_000, LOCAL_HARD_CAPS[cls].perDay));
      }
    }
    const b = r.block as Partial<LocalBlock> | null | undefined;
    if (b && isBlockCode(b.code) && isBlockSource(b.source) && isTs(b.at) && isTs(b.until)) {
      block = { code: b.code, source: b.source, at: b.at, until: b.until };
    }
  }
  return { grants, block };
}

export class LocalGuard {
  readonly #storage: GuardStorage;
  readonly #now: () => number;
  readonly #caps: Readonly<Record<ActionClass, Readonly<HardCap>>>;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: LocalGuardOptions) {
    this.#storage = opts.storage;
    this.#now = opts.now ?? Date.now;
    this.#caps = opts.caps ?? LOCAL_HARD_CAPS;
  }

  /** Confere e, se pode, conta a ação (uma por vez; o estado vem do storage a cada chamada: o worker pode ter reiniciado). */
  acquire(cls: ActionClass): Promise<GuardDecision> {
    return this.#serial(async () => {
      const now = this.#now();
      const s = await this.#load(now);
      const d = this.#decide(s, cls, now);
      if (d.ok) {
        s.grants[cls].push(now);
        await this.#save(s);
      }
      return d;
    });
  }

  /** Só confere, sem contar. */
  check(cls: ActionClass): Promise<GuardDecision> {
    return this.#serial(async () => {
      const now = this.#now();
      return this.#decide(await this.#load(now), cls, now);
    });
  }

  /** Um sinal de bloqueio: bloqueia por LOCAL_BLOCK_MS a partir de agora (nunca encurta um bloqueio que já vai mais longe). */
  block(code: BlockCode, source: BlockSource): Promise<LocalBlock> {
    return this.#serial(async () => {
      const now = this.#now();
      const s = await this.#load(now);
      const until = Math.max(now + LOCAL_BLOCK_MS, s.block?.until ?? 0);
      s.block = { code, source, at: now, until };
      await this.#save(s);
      return s.block;
    });
  }

  /** Limpa o bloqueio local (só pelo local_guard_reset, que vem do reset do usuário). As contagens ficam. */
  reset(): Promise<{ wasBlocked: boolean }> {
    return this.#serial(async () => {
      const now = this.#now();
      const s = await this.#load(now);
      const wasBlocked = s.block !== null;
      s.block = null;
      await this.#save(s);
      return { wasBlocked };
    });
  }

  /** Bloqueio em vigor, ou null. */
  current(): Promise<LocalBlock | null> {
    return this.#serial(async () => (await this.#load(this.#now())).block);
  }

  #decide(s: GuardState, cls: ActionClass, now: number): GuardDecision {
    if (s.block) {
      return {
        ok: false, code: 'BLOCKED', retryAt: s.block.until,
        message: 'Bloqueio local da extensão (' + s.block.code + ') até ' + iso(s.block.until) + ': nenhuma ação até lá.',
      };
    }
    const cap = this.#caps[cls];
    const list = s.grants[cls];
    const day = list.filter((t) => t > now - DAY_MS);
    const hour = day.filter((t) => t > now - HOUR_MS);
    if (day.length >= cap.perDay) {
      const retryAt = (day[day.length - cap.perDay] ?? now) + DAY_MS;
      return { ok: false, code: 'LOCAL_CAP', retryAt, message: 'Teto diário absoluto da extensão para ' + cls + ' (' + cap.perDay + ') até ' + iso(retryAt) + '.' };
    }
    if (hour.length >= cap.perHour) {
      const retryAt = (hour[hour.length - cap.perHour] ?? now) + HOUR_MS;
      return { ok: false, code: 'LOCAL_CAP', retryAt, message: 'Teto por hora absoluto da extensão para ' + cls + ' (' + cap.perHour + ') até ' + iso(retryAt) + '.' };
    }
    return { ok: true };
  }

  async #load(now: number): Promise<GuardState> {
    // Storage que falha: o erro sobe e a ação é recusada (nunca liberar sem saber se há bloqueio).
    const s = parseGuardState(await this.#storage.get(LOCAL_GUARD_KEY));
    // Sem limite superior: com o relógio voltando, as ações "do futuro" continuam contando e nunca são descartadas.
    for (const c of ACTION_CLASSES) s.grants[c] = s.grants[c].filter((t) => t > now - DAY_MS).sort((a, b) => a - b);
    if (s.block && now >= s.block.until) s.block = null;
    return s;
  }

  #save(s: GuardState): Promise<void> {
    return this.#storage.set(LOCAL_GUARD_KEY, s);
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }
}

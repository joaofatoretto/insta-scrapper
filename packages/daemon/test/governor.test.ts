// Governador de ritmo com relógio falso, pastas temporárias e sorteios com semente. Nada toca no Instagram.
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, randomDelay } from '@insta/shared';
import type { ActionClass } from '@insta/shared';
import {
  DAY_MS, Governor, HOUR_MS, activeHoursStatus, defaultGovernorConfig, governorStatePath, resolveGovernorConfig, sampleGap,
} from '../src/index';
import type { AcquireResult, BreakerGate, Denial, GovernorConfig, Grant } from '../src/index';
import { FakeClock, TEST_EPOCH, seededRng, testGovernorConfig } from '../src/testing';

const MIN = 60_000;
const SEC = 1_000;
const fixed = (ms: number) => ({ medianMs: ms, sigma: 0, minMs: ms, maxMs: ms });

const dirs: string[] = [];
function dataDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-gov-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Config permissiva dos testes (sem pausas, horário 00:00–23:59 UTC) com um override parcial por cima. */
function cfg(over: unknown = {}): GovernorConfig {
  return resolveGovernorConfig(over, testGovernorConfig());
}

function rig(over: unknown = {}, opts: { dir?: string; clock?: FakeClock; breaker?: BreakerGate; seed?: number } = {}) {
  const clock = opts.clock ?? new FakeClock();
  const dir = opts.dir ?? dataDir();
  const gov = new Governor({
    dataDir: dir, config: cfg(over), clock, rng: seededRng(opts.seed ?? 1), ...(opts.breaker ? { breaker: opts.breaker } : {}),
  });
  return { gov, clock, dir };
}

function granted(r: AcquireResult): Grant {
  if (!r.ok) throw new Error('esperava licença, veio ' + r.code + ': ' + r.message);
  return r;
}
function denied(r: AcquireResult): Denial {
  if (r.ok) throw new Error('esperava recusa, veio licença');
  return r;
}

/** Disjuntor de mentira (o real é da T4): abre na hora com um código e um prazo. */
function fakeBreaker() {
  let open: { code: string; closesAt: number } | null = null;
  let last: number | null = null;
  const listeners = new Set<() => void>();
  const gate: BreakerGate & { trip(at: number, code: string, closesAt: number): void } = {
    status: (now) => (open && now < open.closesAt ? { open: true, ...open } : { open: false }),
    lastOpenedAt: () => last,
    onOpen(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    trip(at, code, closesAt) {
      open = { code, closesAt };
      last = at;
      for (const l of listeners) l();
    },
  };
  return gate;
}

describe('orçamentos por hora e por dia (T1)', () => {
  it('teto por hora: passou de perHour na hora móvel = BUDGET_EXHAUSTED com retryAt = licença mais antiga + 1 h', async () => {
    const { gov, clock } = rig({ classes: { page_view: { perHour: 3, perDay: 10 } } });
    const t0 = clock.now();
    for (let i = 0; i < 3; i++) {
      clock.setNow(t0 + i * MIN);
      granted(await gov.acquire('page_view'));
    }
    clock.setNow(t0 + 3 * MIN);
    const d = denied(await gov.acquire('page_view'));
    expect(d.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(d.retryAt).toBe(t0 + HOUR_MS);
    expect(d.message).toContain('por hora');
    expect(d.message).toContain(new Date(t0 + HOUR_MS).toISOString());
    clock.setNow(t0 + HOUR_MS - 1);
    expect(denied(await gov.acquire('page_view')).code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    clock.setNow(t0 + HOUR_MS);
    granted(await gov.acquire('page_view'));
    // Outras classes têm orçamento próprio.
    granted(await gov.acquire('like'));
  });

  it('teto por dia: passou de perDay nas 24 h móveis = BUDGET_EXHAUSTED com retryAt = licença mais antiga + 24 h', async () => {
    const { gov, clock } = rig({ classes: { direct_call: { perHour: 4, perDay: 6 } } });
    const t0 = clock.now();
    for (let i = 0; i < 6; i++) {
      clock.setNow(t0 + i * 2 * HOUR_MS);
      granted(await gov.acquire('direct_call'));
    }
    clock.setNow(t0 + 13 * HOUR_MS);
    const d = denied(await gov.acquire('direct_call'));
    expect(d.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(d.message).toContain('por dia');
    expect(d.retryAt).toBe(t0 + DAY_MS);
    const lim = gov.limits().classes.direct_call;
    expect(lim.day).toEqual({ used: 6, limit: 6, cap: 6, remaining: 0 });
    expect(lim.hour).toEqual({ used: 0, limit: 4, remaining: 0 });
    clock.setNow(t0 + DAY_MS);
    granted(await gov.acquire('direct_call'));
  });

  it('as contagens de hora e dia sobrevivem a um novo Governor na mesma pasta de dados (arquivo 600, pasta 700)', async () => {
    const over = { classes: { like: { perHour: 2, perDay: 50 } } };
    const a = rig(over);
    const t0 = a.clock.now();
    granted(await a.gov.acquire('like', { target: '1234567890' }));
    a.clock.setNow(t0 + MIN);
    granted(await a.gov.acquire('like'));
    const path = governorStatePath(a.dir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(a.dir, 'state')).mode & 0o777).toBe(0o700);
    // O estado só tem horários: nem o alvo vai para o arquivo.
    expect(readFileSync(path, 'utf8')).not.toContain('1234567890');

    const clock = new FakeClock(t0 + 2 * MIN);
    const b = rig(over, { dir: a.dir, clock });
    expect(b.gov.limits().classes.like.hour.used).toBe(2);
    const d = denied(await b.gov.acquire('like'));
    expect(d.retryAt).toBe(t0 + HOUR_MS);
  });

  it('relógio voltando 1 h não devolve orçamento: as licenças "do futuro" continuam contando e não saem do estado', async () => {
    const { gov, clock, dir } = rig({ classes: { page_view: { perHour: 2, perDay: 10 } } });
    const t0 = clock.now();
    granted(await gov.acquire('page_view'));
    clock.setNow(t0 + MIN);
    granted(await gov.acquire('page_view'));
    clock.setNow(t0 - HOUR_MS);
    expect(gov.limits().classes.page_view.hour).toEqual({ used: 2, limit: 2, remaining: 0 });
    expect(denied(await gov.acquire('page_view')).code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(JSON.parse(readFileSync(governorStatePath(dir), 'utf8')).grants.page_view).toEqual([t0, t0 + MIN]);
  });

  it('licenças com mais de 24 h saem do arquivo de estado', async () => {
    const { gov, clock, dir } = rig();
    const t0 = clock.now();
    granted(await gov.acquire('follow'));
    clock.setNow(t0 + DAY_MS + MIN);
    granted(await gov.acquire('follow'));
    const state = JSON.parse(readFileSync(governorStatePath(dir), 'utf8'));
    expect(state.grants.follow).toEqual([t0 + DAY_MS + MIN]);
  });

  it('rampa: dia 0 = inicial, dia k = inicial + passo x k, preso em perDay', async () => {
    const { gov, clock } = rig({ classes: { follow: { perHour: 16, perDay: 40, ramp: { initial: 10, stepPerDay: 2 } } } });
    const t0 = clock.now();
    const capAt = (day: number) => {
      clock.setNow(t0 + day * DAY_MS + 5 * MIN);
      const l = gov.limits().classes.follow;
      return [l.rampDay, l.day.cap];
    };
    expect(capAt(0)).toEqual([0, 10]);
    expect(capAt(1)).toEqual([1, 12]);
    expect(capAt(7)).toEqual([7, 24]);
    expect(capAt(15)).toEqual([15, 40]);
    expect(capAt(30)).toEqual([30, 40]);
    // O teto da hora nunca passa do teto do dia.
    clock.setNow(t0);
    expect(gov.limits().classes.follow.hour.limit).toBe(10);
  });

  it('rampa: passou do teto do dia 0 = BUDGET_EXHAUSTED; retryAt é o próximo degrau da rampa', async () => {
    const { gov, clock } = rig({ classes: { dm_new: { perHour: 10, perDay: 35, ramp: { initial: 3, stepPerDay: 1 } } } });
    const t0 = clock.now();
    for (let i = 0; i < 3; i++) {
      clock.setNow(t0 + 6 * HOUR_MS + i * MIN);
      granted(await gov.acquire('dm_new'));
    }
    const d = denied(await gov.acquire('dm_new'));
    expect(d.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    // A janela libera em t0 + 30 h, mas o degrau do dia 1 (t0 + 24 h) chega antes.
    expect(d.retryAt).toBe(t0 + DAY_MS);
    clock.setNow(t0 + DAY_MS);
    granted(await gov.acquire('dm_new'));
  });

  it('rampa recomeça do inicial quando o disjuntor abre (dias sem bloqueio contam da última abertura)', () => {
    const breaker = fakeBreaker();
    const { gov, clock } = rig({ classes: { like: { perHour: 30, perDay: 100, ramp: { initial: 20, stepPerDay: 5 } } } }, { breaker });
    const t0 = clock.now();
    clock.setNow(t0 + 10 * DAY_MS);
    expect(gov.limits().classes.like.day.cap).toBe(70);
    breaker.trip(clock.now(), 'FEEDBACK_REQUIRED', clock.now() + 1); // fecha 1 ms depois
    clock.setNow(t0 + 10 * DAY_MS + 2);
    expect(gov.limits().classes.like).toMatchObject({ rampDay: 0, day: { cap: 20 } });
    clock.setNow(t0 + 12 * DAY_MS + 2);
    expect(gov.limits().classes.like).toMatchObject({ rampDay: 2, day: { cap: 30 } });
  });

  it('classe com teto 0 na config: recusa sem retryAt', async () => {
    const { gov } = rig({ classes: { comment: { perHour: 0, perDay: 0 } } });
    const d = denied(await gov.acquire('comment'));
    expect(d).toMatchObject({ code: ErrorCode.BUDGET_EXHAUSTED, retryAt: null });
  });

  it('classe desconhecida lança (erro de programação, não recusa)', () => {
    const { gov } = rig();
    expect(() => gov.acquire('scrape_all' as ActionClass)).toThrow('classe de ação desconhecida');
  });
});

describe('horário ativo (T2)', () => {
  const day = Date.UTC(2026, 5, 10); // 10/06/2026, meia-noite UTC
  const at = (h: number, m = 0, s = 0, ms = 0) => day + ((h * 60 + m) * 60 + s) * SEC + ms;
  const utc = { window: { start: '09:00', end: '21:00' }, timeZone: 'UTC' };

  it('antes do início, no início, logo antes do fim e no fim (09:00–21:00 UTC)', () => {
    expect(activeHoursStatus(at(8, 59, 59, 999), utc)).toEqual({ window: utc.window, inside: false, nextChangeAt: at(9), timeZone: 'UTC' });
    expect(activeHoursStatus(at(9), utc)).toEqual({ window: utc.window, inside: true, nextChangeAt: at(21), timeZone: 'UTC' });
    expect(activeHoursStatus(at(20, 59, 59, 999), utc)).toEqual({ window: utc.window, inside: true, nextChangeAt: at(21), timeZone: 'UTC' });
    expect(activeHoursStatus(at(21), utc)).toEqual({ window: utc.window, inside: false, nextChangeAt: at(9) + DAY_MS, timeZone: 'UTC' });
    expect(activeHoursStatus(at(0, 30), utc)).toMatchObject({ inside: false, nextChangeAt: at(9) });
  });

  it('janela que cruza a meia-noite (22:00–06:00)', () => {
    const night = { window: { start: '22:00', end: '06:00' }, timeZone: 'UTC' };
    expect(activeHoursStatus(at(21, 59), night)).toMatchObject({ inside: false, nextChangeAt: at(22) });
    expect(activeHoursStatus(at(22), night)).toMatchObject({ inside: true, nextChangeAt: at(6) + DAY_MS });
    expect(activeHoursStatus(at(23, 30), night)).toMatchObject({ inside: true, nextChangeAt: at(6) + DAY_MS });
    expect(activeHoursStatus(at(3), night)).toMatchObject({ inside: true, nextChangeAt: at(6) });
    expect(activeHoursStatus(at(5, 59, 59, 999), night)).toMatchObject({ inside: true, nextChangeAt: at(6) });
    expect(activeHoursStatus(at(6), night)).toMatchObject({ inside: false, nextChangeAt: at(22) });
    expect(activeHoursStatus(at(12), night)).toMatchObject({ inside: false, nextChangeAt: at(22) });
  });

  it('fuso fora do UTC: 09:00–21:00 em America/Sao_Paulo (UTC-3) e Asia/Tokyo (UTC+9)', () => {
    const sp = { window: { start: '09:00', end: '21:00' }, timeZone: 'America/Sao_Paulo' };
    expect(activeHoursStatus(at(11, 59), sp)).toMatchObject({ inside: false, nextChangeAt: at(12) });
    expect(activeHoursStatus(at(12), sp)).toMatchObject({ inside: true, nextChangeAt: at(24) });
    expect(activeHoursStatus(at(23, 59), sp)).toMatchObject({ inside: true, nextChangeAt: at(24) });
    expect(activeHoursStatus(at(24), sp)).toMatchObject({ inside: false, nextChangeAt: at(12) + DAY_MS });
    const tk = { window: { start: '09:00', end: '21:00' }, timeZone: 'Asia/Tokyo' };
    expect(activeHoursStatus(at(0), tk)).toMatchObject({ inside: true, nextChangeAt: at(12) });
    expect(activeHoursStatus(at(12), tk)).toMatchObject({ inside: false, nextChangeAt: at(24) });
  });

  it('troca de horário de verão: o próximo 09:00 em Europe/Berlin depois do adiantamento do relógio', () => {
    const berlin = { window: { start: '09:00', end: '21:00' }, timeZone: 'Europe/Berlin' };
    // 28/03/2026 23:00 CET (22:00 UTC); em 29/03 o relógio adianta (CEST, UTC+2): 09:00 local = 07:00 UTC.
    expect(activeHoursStatus(Date.UTC(2026, 2, 28, 22), berlin)).toMatchObject({ inside: false, nextChangeAt: Date.UTC(2026, 2, 29, 7) });
  });

  it('padrão sem janela: nenhuma hora do dia recusa por horário (OUTSIDE_ACTIVE_HOURS nunca sai)', async () => {
    const config = defaultGovernorConfig('America/Sao_Paulo');
    expect(config.activeHours).toEqual({ window: null, timeZone: 'America/Sao_Paulo' });
    // O governador com os padrões reais (pausas, orçamentos e blocos podem recusar; o horário, nunca).
    const clock = new FakeClock(day);
    const gov = new Governor({ dataDir: dataDir(), config, clock, rng: seededRng(7) });
    const codes = new Set<string>();
    // De 15 em 15 minutos por dois dias, inclusive madrugada, meia-noite e a antiga janela das 21h.
    for (let t = day; t < day + 2 * DAY_MS; t += 15 * MIN) {
      expect(activeHoursStatus(t, config.activeHours)).toEqual({ window: null, inside: true, nextChangeAt: null, timeZone: 'America/Sao_Paulo' });
      clock.setNow(t);
      const r = await gov.acquire('page_view', { maxWaitMs: 0 });
      codes.add(r.ok ? 'ok' : r.code);
    }
    expect(codes.has('ok')).toBe(true);
    expect(codes.has(ErrorCode.OUTSIDE_ACTIVE_HOURS)).toBe(false);
    expect(gov.limits().activeHours).toMatchObject({ window: null, inside: true, nextChangeAt: null });
  });

  it('governador: fora do horário = OUTSIDE_ACTIVE_HOURS com retryAt no próximo início; no início, licença', async () => {
    const { gov, clock } = rig({ activeHours: { window: { start: '09:00', end: '21:00' }, timeZone: 'America/Sao_Paulo' } });
    clock.setNow(at(11, 30)); // 08:30 em São Paulo
    const d = denied(await gov.acquire('page_view'));
    expect(d.code).toBe(ErrorCode.OUTSIDE_ACTIVE_HOURS);
    expect(d.retryAt).toBe(at(12));
    expect(d.message).toContain(new Date(at(12)).toISOString());
    expect(gov.limits().activeHours).toEqual({ window: { start: '09:00', end: '21:00' }, inside: false, nextChangeAt: at(12), timeZone: 'America/Sao_Paulo' });
    clock.setNow(at(12));
    granted(await gov.acquire('page_view'));
  });
});

describe('pausas humanas (T2)', () => {
  it('distribuição com rng de semente (classe sem rajada): mediana perto da da config, presa entre min e max; pausas longas globais com ~a probabilidade', () => {
    const config = defaultGovernorConfig('UTC');
    const rng = seededRng(42);
    const spec = config.classes.follow.pause;
    expect(config.classes.follow.burst).toBeUndefined();
    expect(config.classes.follow.longPause).toBeUndefined();
    const base: number[] = [];
    let longs = 0;
    const N = 20_000;
    for (let i = 0; i < N; i++) {
      const g = sampleGap(config, 'follow', rng);
      expect(g.stop).toBe(false);
      if (g.long) {
        longs++;
        expect(g.ms).toBeGreaterThanOrEqual(spec.minMs + config.longPause.spec.minMs);
      } else base.push(g.ms);
    }
    base.sort((a, b) => a - b);
    const median = base[Math.floor(base.length / 2)]!;
    expect(Math.abs(median - spec.medianMs) / spec.medianMs).toBeLessThan(0.05);
    expect(base[0]).toBeGreaterThanOrEqual(spec.minMs);
    expect(base[base.length - 1]).toBeLessThanOrEqual(spec.maxMs);
    const p = config.longPause.probability;
    expect(longs / N).toBeGreaterThan(p - 0.01);
    expect(longs / N).toBeLessThan(p + 0.01);
  });

  it('rajadas (sessão 2.9): a maioria dos intervalos dentro da rajada, as paradas com ~stopChance; pausa longa da própria classe', () => {
    const config = defaultGovernorConfig('UTC');
    for (const cls of ['page_view', 'list_scroll'] as const) {
      const c = config.classes[cls];
      const burst = c.burst!;
      const lp = c.longPause!;
      const rng = seededRng(11);
      const inBurst: number[] = [];
      const stops: number[] = [];
      let longs = 0;
      const N = 20_000;
      for (let i = 0; i < N; i++) {
        const g = sampleGap(config, cls, rng);
        if (g.long) {
          longs++;
          // A pausa longa da classe (8 a 60 s), não a global (15 s a 2 min).
          expect(g.ms).toBeGreaterThanOrEqual(Math.min(c.pause.minMs, burst.stop.minMs) + lp.spec.minMs);
          expect(g.ms).toBeLessThanOrEqual(Math.max(c.pause.maxMs, burst.stop.maxMs) + lp.spec.maxMs);
          continue;
        }
        (g.stop ? stops : inBurst).push(g.ms);
      }
      expect(inBurst.length).toBeGreaterThan(stops.length * 3);
      const stopShare = stops.length / (inBurst.length + stops.length);
      expect(Math.abs(stopShare - burst.stopChance), cls).toBeLessThan(0.01);
      inBurst.sort((a, b) => a - b);
      stops.sort((a, b) => a - b);
      const med = (xs: number[]) => xs[Math.floor(xs.length / 2)]!;
      expect(Math.abs(med(inBurst) - c.pause.medianMs) / c.pause.medianMs).toBeLessThan(0.05);
      expect(Math.abs(med(stops) - burst.stop.medianMs) / burst.stop.medianMs).toBeLessThan(0.05);
      expect(inBurst[0]).toBeGreaterThanOrEqual(c.pause.minMs);
      expect(inBurst.at(-1)).toBeLessThanOrEqual(c.pause.maxMs);
      expect(stops[0]).toBeGreaterThanOrEqual(burst.stop.minMs);
      expect(stops.at(-1)).toBeLessThanOrEqual(burst.stop.maxMs);
      expect(Math.abs(longs / N - lp.probability)).toBeLessThan(0.005);
    }
  });

  it('pausa longa: a da classe quando há (page_view, list_scroll), a global nas outras (follow); burst e longPause pela config', () => {
    const always = { probability: 1, spec: fixed(7 * SEC) };
    const config = cfg({
      longPause: { probability: 1, spec: fixed(50 * SEC) },
      classes: {
        page_view: { pause: fixed(SEC), longPause: always },
        list_scroll: { pause: fixed(SEC), burst: { stopChance: 1, stop: fixed(3 * SEC) }, longPause: always },
        follow: { pause: fixed(SEC) },
      },
    });
    const rng = seededRng(3);
    expect(sampleGap(config, 'page_view', rng)).toEqual({ ms: 8 * SEC, long: true, stop: false });
    expect(sampleGap(config, 'list_scroll', rng)).toEqual({ ms: 10 * SEC, long: true, stop: true });
    expect(sampleGap(config, 'follow', rng)).toEqual({ ms: 51 * SEC, long: true, stop: false });
    // stopChance 0: sempre dentro da rajada; longPause null = volta para a global.
    const off = resolveGovernorConfig({ classes: { list_scroll: { burst: { stopChance: 0 }, longPause: null } } }, config);
    expect(sampleGap(off, 'list_scroll', rng)).toEqual({ ms: 51 * SEC, long: true, stop: false });
  });

  it('o intervalo sorteado com rajada é reaproveitado num novo pedido (nada de tentar até sair curto)', async () => {
    const { gov, clock } = rig({ classes: { list_scroll: { pause: fixed(SEC), burst: { stopChance: 0.5, stop: fixed(30 * SEC) } } } }, { seed: 5 });
    granted(await gov.acquire('list_scroll'));
    const gaps: number[] = [];
    for (let i = 0; i < 12; i++) {
      const first = await gov.acquire('list_scroll', { maxWaitMs: 0 });
      if (first.ok) throw new Error('esperava PACING');
      const again = denied(await gov.acquire('list_scroll', { maxWaitMs: 0 }));
      expect(again.retryAt).toBe(first.retryAt);
      gaps.push(first.retryAt! - clock.now());
      clock.setNow(first.retryAt!);
      granted(await gov.acquire('list_scroll', { maxWaitMs: 0 }));
    }
    // Com semente: rajadas (1 s) e paradas (30 s) misturadas.
    expect(gaps.some((g) => g === SEC)).toBe(true);
    expect(gaps.some((g) => g === 30 * SEC)).toBe(true);
  });

  it('randomDelay compartilhado: extremos presos em min e max', () => {
    const spec = { medianMs: 1_000, sigma: 3, minMs: 300, maxMs: 4_000 };
    const rng = seededRng(7);
    const xs = Array.from({ length: 5_000 }, () => randomDelay(spec, rng));
    expect(Math.min(...xs)).toBe(300);
    expect(Math.max(...xs)).toBe(4_000);
  });

  it('a segunda ação espera o intervalo humano desde a última (no relógio falso)', async () => {
    const { gov, clock } = rig({ classes: { like: { pause: fixed(20 * SEC) } } });
    const t0 = clock.now();
    granted(await gov.acquire('like'));
    const p = gov.acquire('like');
    await clock.untilSleeping(1);
    await clock.advance(19 * SEC);
    expect(clock.sleeping).toBe(1);
    await clock.advance(SEC);
    const g = granted(await p);
    expect(g.at).toBe(t0 + 20 * SEC);
    expect(g.waitedMs).toBe(20 * SEC);
  });

  it('PACING quando maxWaitMs é curto demais: retryAt = última ação + intervalo, sem licença; repetir não sorteia outro intervalo', async () => {
    const { gov, clock } = rig({ classes: { page_view: { pause: { medianMs: 10 * SEC, sigma: 0.5, minMs: 5 * SEC, maxMs: 30 * SEC } } } });
    const t0 = clock.now();
    granted(await gov.acquire('page_view'));
    clock.setNow(t0 + 2 * SEC);
    const d1 = denied(await gov.acquire('page_view', { maxWaitMs: 1_000 }));
    expect(d1.code).toBe(ErrorCode.PACING);
    expect(d1.retryAt).toBeGreaterThanOrEqual(t0 + 5 * SEC);
    expect(d1.message).toContain(new Date(d1.retryAt!).toISOString());
    expect(gov.limits().classes.page_view.hour.used).toBe(1);
    const d2 = denied(await gov.acquire('page_view', { maxWaitMs: 1_000 }));
    expect(d2.retryAt).toBe(d1.retryAt);
    clock.setNow(d1.retryAt!);
    const g = granted(await gov.acquire('page_view', { maxWaitMs: 0 }));
    expect(g.at).toBe(d1.retryAt);
  });

  it('pedidos passam um de cada vez: dois simultâneos esperam o intervalo um depois do outro', async () => {
    const { gov, clock } = rig({ classes: { follow: { pause: fixed(30 * SEC) } } });
    const t0 = clock.now();
    granted(await gov.acquire('follow'));
    const p1 = gov.acquire('follow', { target: '111' });
    const p2 = gov.acquire('follow', { target: '222' });
    await clock.untilSleeping(1);
    expect(clock.sleeping).toBe(1);
    await clock.advance(30 * SEC);
    const g1 = granted(await p1);
    expect(g1).toMatchObject({ at: t0 + 30 * SEC, target: '111' });
    await clock.untilSleeping(1);
    await clock.advance(30 * SEC);
    const g2 = granted(await p2);
    expect(g2).toMatchObject({ at: t0 + 60 * SEC, target: '222' });
  });

  it('o prazo de quem pede conta a fila: atrás de outro pedido, PACING sem esperar', async () => {
    const { gov, clock } = rig({ classes: { follow: { pause: fixed(30 * SEC) } } });
    const t0 = clock.now();
    granted(await gov.acquire('follow'));
    const p1 = gov.acquire('follow');
    const p2 = gov.acquire('follow', { maxWaitMs: 45 * SEC });
    await clock.untilSleeping(1);
    await clock.advance(30 * SEC);
    granted(await p1);
    const d = denied(await p2);
    expect(d).toMatchObject({ code: ErrorCode.PACING, retryAt: t0 + 60 * SEC });
  });

  it('cancelar (signal) durante a pausa: recusa sem licença', async () => {
    const { gov, clock } = rig({ classes: { like: { pause: fixed(20 * SEC) } } });
    granted(await gov.acquire('like'));
    const ac = new AbortController();
    const p = gov.acquire('like', { signal: ac.signal });
    await clock.untilSleeping(1);
    ac.abort();
    expect(denied(await p).code).toBe(ErrorCode.TIMEOUT);
    expect(gov.limits().classes.like.hour.used).toBe(1);
  });

  it('o horário ativo acaba durante a pausa: OUTSIDE_ACTIVE_HOURS em vez de licença', async () => {
    const clock = new FakeClock(Date.UTC(2026, 5, 10, 20, 59, 50));
    const { gov } = rig({ activeHours: { window: { start: '09:00', end: '21:00' }, timeZone: 'UTC' }, classes: { like: { pause: fixed(20 * SEC) } } }, { clock });
    granted(await gov.acquire('like'));
    const p = gov.acquire('like');
    await clock.untilSleeping(1);
    await clock.advance(20 * SEC);
    expect(denied(await p).code).toBe(ErrorCode.OUTSIDE_ACTIVE_HOURS);
  });
});

describe('blocos de uso e descanso (T2)', () => {
  const usage = { usageBlocks: { block: fixed(30 * MIN), break: fixed(10 * MIN) } };

  it('bloco de uso, depois RESTING até o fim do descanso, depois um bloco novo', async () => {
    const { gov, clock } = rig(usage);
    const t0 = clock.now();
    for (let i = 0; i < 30; i++) {
      clock.setNow(t0 + i * MIN);
      granted(await gov.acquire('list_scroll'));
    }
    clock.setNow(t0 + 30 * MIN); // o bloco (30 min desde a primeira licença) acabou
    const d = denied(await gov.acquire('list_scroll'));
    expect(d.code).toBe(ErrorCode.RESTING);
    expect(d.retryAt).toBe(t0 + 40 * MIN);
    expect(d.message).toContain(new Date(t0 + 40 * MIN).toISOString());
    expect(gov.limits().rest).toEqual({ resting: true, until: t0 + 40 * MIN });
    clock.setNow(t0 + 39 * MIN);
    expect(denied(await gov.acquire('page_view')).code).toBe(ErrorCode.RESTING);
    clock.setNow(t0 + 40 * MIN);
    granted(await gov.acquire('list_scroll')); // bloco novo: até t0 + 70 min
    for (let i = 41; i < 70; i++) {
      clock.setNow(t0 + i * MIN);
      granted(await gov.acquire('page_view'));
    }
    clock.setNow(t0 + 70 * MIN);
    expect(denied(await gov.acquire('page_view'))).toMatchObject({ code: ErrorCode.RESTING, retryAt: t0 + 80 * MIN });
  });

  it('o descanso sobrevive a um reinício do daemon', async () => {
    const a = rig(usage);
    const t0 = a.clock.now();
    granted(await a.gov.acquire('page_view'));
    a.clock.setNow(t0 + 5 * MIN);
    granted(await a.gov.acquire('page_view'));
    a.clock.setNow(t0 + 30 * MIN);
    // Ficou parado 25 min (mais que o descanso mínimo): já descansou, bloco novo sem RESTING.
    granted(await a.gov.acquire('page_view'));
    for (let i = 31; i < 60; i += 5) {
      a.clock.setNow(t0 + i * MIN);
      granted(await a.gov.acquire('page_view'));
    }
    a.clock.setNow(t0 + 60 * MIN);
    expect(denied(await a.gov.acquire('page_view')).code).toBe(ErrorCode.RESTING);
    const b = rig(usage, { dir: a.dir, clock: new FakeClock(t0 + 65 * MIN) });
    expect(denied(await b.gov.acquire('page_view'))).toMatchObject({ code: ErrorCode.RESTING, retryAt: t0 + 70 * MIN });
  });
});

describe('disjuntor no governador (ganchos para a T4)', () => {
  it('disjuntor aberto: BLOCKED com o prazo, antes de qualquer outra regra', async () => {
    const breaker = fakeBreaker();
    const { gov, clock } = rig({}, { breaker });
    breaker.trip(clock.now(), 'FEEDBACK_REQUIRED', clock.now() + DAY_MS);
    const d = denied(await gov.acquire('dm_new'));
    expect(d).toMatchObject({ code: ErrorCode.BLOCKED, retryAt: clock.now() + DAY_MS });
    expect(d.message).toContain('FEEDBACK_REQUIRED');
    expect(gov.limits().breaker).toEqual({ open: true, code: 'FEEDBACK_REQUIRED', closesAt: clock.now() + DAY_MS });
  });

  it('o disjuntor abre durante a pausa: a espera é abortada e devolve BLOCKED, sem licença', async () => {
    const breaker = fakeBreaker();
    const { gov, clock } = rig({ classes: { like: { pause: fixed(60 * SEC) } } }, { breaker });
    granted(await gov.acquire('like'));
    const p = gov.acquire('like');
    await clock.untilSleeping(1);
    breaker.trip(clock.now(), 'HTTP_429', clock.now() + DAY_MS);
    expect(denied(await p).code).toBe(ErrorCode.BLOCKED);
    expect(clock.sleeping).toBe(0);
    expect(gov.limits().classes.like.hour.used).toBe(1);
  });
});

describe('complete', () => {
  it('chama o gancho do log de auditoria com a licença e o resultado', async () => {
    const calls: [string, string, number][] = [];
    const clock = new FakeClock();
    const gov = new Governor({
      dataDir: dataDir(), config: cfg(), clock, onComplete: (g, outcome, at) => calls.push([g.cls, outcome, at]),
    });
    const g = granted(await gov.acquire('page_view', { target: 'profile' }));
    clock.setNow(TEST_EPOCH + 5 * SEC);
    gov.complete(g, 'ok');
    expect(calls).toEqual([['page_view', 'ok', TEST_EPOCH + 5 * SEC]]);
  });
});

describe('orçamento compartilhado page_view + direct_call (sessão 2.6)', () => {
  // Tetos próprios folgados; o de page_view (por hora 3, por dia 5) é o da soma.
  const over = { classes: { page_view: { perHour: 3, perDay: 5 }, direct_call: { perHour: 10, perDay: 20 } } };

  it('por hora: page_view e direct_call somam contra o teto de page_view; recusa BUDGET_EXHAUSTED com retryAt da soma', async () => {
    const { gov, clock } = rig(over);
    const t0 = clock.now();
    granted(await gov.acquire('direct_call', { target: 'post_shortcode' }));
    clock.setNow(t0 + MIN);
    granted(await gov.acquire('page_view'));
    clock.setNow(t0 + 2 * MIN);
    granted(await gov.acquire('direct_call'));
    clock.setNow(t0 + 3 * MIN);
    // 3 na hora (2 chamadas diretas + 1 página): as duas classes param, cada uma com o próprio teto ainda livre.
    for (const cls of ['page_view', 'direct_call'] as const) {
      const d = denied(await gov.acquire(cls));
      expect(d.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
      expect(d.cls).toBe(cls);
      expect(d.retryAt).toBe(t0 + HOUR_MS);
      expect(d.message).toContain('por hora');
      expect(d.message).toContain('page_view + direct_call');
    }
    // Outras classes não entram na soma.
    granted(await gov.acquire('list_scroll'));
    clock.setNow(t0 + HOUR_MS);
    granted(await gov.acquire('page_view'));
  });

  it('por dia: a soma contra o teto diário de page_view; retryAt quando a janela de 24 h libera', async () => {
    const { gov, clock } = rig(over);
    const t0 = clock.now();
    const order = ['page_view', 'direct_call', 'direct_call', 'page_view', 'direct_call'] as const;
    for (let i = 0; i < order.length; i++) {
      clock.setNow(t0 + i * 2 * HOUR_MS);
      granted(await gov.acquire(order[i]!));
    }
    clock.setNow(t0 + 10 * HOUR_MS);
    const d = denied(await gov.acquire('direct_call'));
    expect(d.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(d.message).toContain('por dia');
    expect(d.retryAt).toBe(t0 + DAY_MS);
    expect(denied(await gov.acquire('page_view')).retryAt).toBe(t0 + DAY_MS);
    clock.setNow(t0 + DAY_MS);
    granted(await gov.acquire('direct_call'));
  });

  it('o teto próprio de direct_call continua valendo; recusado pelos dois, vale o retryAt mais tarde', async () => {
    const { gov, clock } = rig({ classes: { page_view: { perHour: 2, perDay: 100 }, direct_call: { perHour: 1, perDay: 1 } } });
    const t0 = clock.now();
    granted(await gov.acquire('direct_call'));
    clock.setNow(t0 + 30 * MIN);
    // O próprio teto do dia de direct_call (1) já foi; a soma ainda tem lugar para uma página.
    let d = denied(await gov.acquire('direct_call'));
    expect(d.retryAt).toBe(t0 + DAY_MS);
    expect(d.message).toContain('Orçamento por dia de direct_call');
    granted(await gov.acquire('page_view'));
    clock.setNow(t0 + 31 * MIN);
    // Agora a soma da hora também esgotou (retryAt t0 + 1 h), mas o teto do dia de direct_call só libera em t0 + 24 h.
    d = denied(await gov.acquire('direct_call'));
    expect(d.retryAt).toBe(t0 + DAY_MS);
    const pv = denied(await gov.acquire('page_view'));
    expect(pv.retryAt).toBe(t0 + HOUR_MS);
    expect(pv.message).toContain('page_view + direct_call');
  });

  it('teto 0 de page_view na config desliga também direct_call (recusa sem retryAt)', async () => {
    const { gov } = rig({ classes: { page_view: { perHour: 0, perDay: 0 } } });
    const d = denied(await gov.acquire('direct_call'));
    expect(d.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    expect(d.retryAt).toBeNull();
  });

  it('limits(): used por classe; remaining já desconta a soma do grupo', async () => {
    const { gov, clock } = rig(over);
    const t0 = clock.now();
    granted(await gov.acquire('direct_call'));
    clock.setNow(t0 + MIN);
    granted(await gov.acquire('direct_call'));
    const l = gov.limits().classes;
    expect(l.page_view.hour).toEqual({ used: 0, limit: 3, remaining: 1 });
    expect(l.page_view.day).toEqual({ used: 0, limit: 5, cap: 5, remaining: 3 });
    expect(l.direct_call.hour).toEqual({ used: 2, limit: 10, remaining: 1 });
    expect(l.direct_call.day).toMatchObject({ used: 2, cap: 20, remaining: 3 });
    expect(l.list_scroll.hour.used).toBe(0);
  });
});

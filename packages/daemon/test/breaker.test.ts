// Disjuntor com relógio falso e pasta temporária: abre, recusa, fecha no prazo, cresce a cada repetição, reset manual.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode } from '@insta/shared';
import { Breaker, DAY_MS, Governor, HOUR_MS, StateFileError, breakerStatePath, resolveGovernorConfig } from '../src/index';
import { FakeClock, seededRng, testGovernorConfig } from '../src/testing';

const CFG = { baseHours: 24, stepHours: 12, maxHours: 48, repeatWindowDays: 30 };
const dirs: string[] = [];
function dataDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-breaker-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig(opts: { dir?: string; clock?: FakeClock } = {}) {
  const clock = opts.clock ?? new FakeClock();
  const dir = opts.dir ?? dataDir();
  const logs: string[] = [];
  const breaker = new Breaker({ dataDir: dir, config: CFG, clock, log: (m) => logs.push(m) });
  return { breaker, clock, dir, logs };
}

const FEEDBACK = { code: 'FEEDBACK_REQUIRED', source: 'network' } as const;

describe('disjuntor abrindo e fechando (relógio falso)', () => {
  it('abre com um sinal, guarda a causa e fecha exatamente em closesAt (24 h)', () => {
    const { breaker, clock, logs } = rig();
    const t0 = clock.now();
    expect(breaker.status()).toEqual({ open: false });
    expect(breaker.trip(FEEDBACK)).toEqual({ opened: true, closesAt: t0 + 24 * HOUR_MS });
    expect(breaker.snapshot()).toEqual({ open: true, code: 'FEEDBACK_REQUIRED', source: 'network', openedAt: t0, closesAt: t0 + DAY_MS });
    expect(logs).toEqual(['disjuntor aberto: FEEDBACK_REQUIRED (network) até ' + new Date(t0 + DAY_MS).toISOString()]);
    clock.setNow(t0 + DAY_MS - 1);
    expect(breaker.status().open).toBe(true);
    clock.setNow(t0 + DAY_MS);
    expect(breaker.status()).toEqual({ open: false });
    expect(logs.at(-1)).toBe('disjuntor fechado pelo prazo');
  });

  it('cada repetição na janela aumenta o prazo: 24 h, 36 h, 48 h e para em 48 h', () => {
    const { breaker, clock } = rig();
    const durations: number[] = [];
    for (let i = 0; i < 4; i++) {
      const at = clock.now();
      const { closesAt } = breaker.trip(FEEDBACK);
      durations.push((closesAt - at) / HOUR_MS);
      clock.setNow(closesAt + HOUR_MS);
    }
    expect(durations).toEqual([24, 36, 48, 48]);
    expect(breaker.recentOpens()).toBe(4);
  });

  it('aberturas mais velhas que a janela (30 dias) não contam', () => {
    const { breaker, clock } = rig();
    const t0 = clock.now();
    breaker.trip(FEEDBACK);
    clock.setNow(t0 + 31 * DAY_MS);
    const { closesAt } = breaker.trip({ code: 'HTTP_429', source: 'network' });
    expect(closesAt - clock.now()).toBe(24 * HOUR_MS);
    expect(breaker.recentOpens()).toBe(1);
  });

  it('sinal com o disjuntor já aberto: conta a repetição, mantém o prazo (não estende)', () => {
    const { breaker, clock, dir, logs } = rig();
    const first = breaker.trip(FEEDBACK);
    clock.setNow(clock.now() + 5 * HOUR_MS);
    expect(breaker.trip({ code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen' })).toEqual({ opened: false, closesAt: first.closesAt });
    expect(breaker.snapshot()).toMatchObject({ code: 'FEEDBACK_REQUIRED', closesAt: first.closesAt });
    expect(JSON.parse(readFileSync(breakerStatePath(dir), 'utf8')).repeats).toBe(1);
    expect(logs.at(-1)).toBe('disjuntor já aberto: SCREEN_TRY_AGAIN_LATER (screen)');
  });

  it('o estado sobrevive a um novo Breaker na mesma pasta (arquivo 600)', () => {
    const a = rig();
    const { closesAt } = a.breaker.trip({ code: 'CHALLENGE_URL', source: 'url' });
    expect(statSync(breakerStatePath(a.dir)).mode & 0o777).toBe(0o600);
    const b = rig({ dir: a.dir, clock: new FakeClock(a.clock.now() + HOUR_MS) });
    expect(b.breaker.snapshot()).toMatchObject({ open: true, code: 'CHALLENGE_URL', source: 'url', closesAt });
    // A segunda abertura (depois do prazo) já conta a primeira: 36 h.
    b.clock.setNow(closesAt);
    expect(b.breaker.trip(FEEDBACK).closesAt - closesAt).toBe(36 * HOUR_MS);
  });

  it('reset manual fecha agora e guarda o histórico: o próximo prazo continua crescendo', () => {
    const { breaker, clock, logs } = rig();
    breaker.trip(FEEDBACK);
    clock.setNow(clock.now() + HOUR_MS);
    expect(breaker.reset()).toEqual({ wasOpen: true });
    expect(breaker.status()).toEqual({ open: false });
    expect(logs.at(-1)).toBe('disjuntor resetado pelo usuário');
    const at = clock.now();
    expect(breaker.trip(FEEDBACK).closesAt - at).toBe(36 * HOUR_MS);
    expect(breaker.reset()).toEqual({ wasOpen: true });
    expect(breaker.reset()).toEqual({ wasOpen: false });
  });

  it('arquivo de estado ilegível ou fora do formato: o daemon não sobe (nunca fecha o disjuntor em silêncio)', () => {
    const dir = dataDir();
    const path = breakerStatePath(dir);
    rig({ dir }).breaker.trip(FEEDBACK);
    writeFileSync(path, '{ quebrado');
    expect(() => rig({ dir })).toThrow(StateFileError);
    writeFileSync(path, JSON.stringify({ version: 1, open: true, cause: null, openedAt: null, closesAt: null, opens: [], lastOpenedAt: null, repeats: 0, resetAt: null }));
    expect(() => rig({ dir })).toThrow(/estado do disjuntor fora do formato/);
  });

  it('a hora do sinal vinda da extensão nunca fica no futuro', () => {
    const { breaker, clock, dir } = rig();
    breaker.trip({ ...FEEDBACK, at: clock.now() + DAY_MS });
    expect(JSON.parse(readFileSync(breakerStatePath(dir), 'utf8')).cause.at).toBe(clock.now());
  });

  it('onOpen: os ouvintes são chamados na abertura (gancho dos jobs da sessão 1.5), não na repetição; cancelar a inscrição funciona', () => {
    const { breaker } = rig();
    const calls: string[] = [];
    const off = breaker.onOpen((cause, closesAt) => calls.push(cause.code + '@' + closesAt));
    breaker.onOpen(() => {
      throw new Error('ouvinte com erro');
    });
    const { closesAt } = breaker.trip(FEEDBACK);
    breaker.trip(FEEDBACK);
    expect(calls).toEqual(['FEEDBACK_REQUIRED@' + closesAt]);
    off();
    breaker.reset();
    breaker.trip(FEEDBACK);
    expect(calls).toHaveLength(1);
  });
});

describe('disjuntor: reprises, relógio e falhas de disco', () => {
  it('reprise (replay) de antes do reset ou do fechamento é ignorada; ao vivo, mesmo com hora antiga, abre', () => {
    const { breaker, clock, logs } = rig();
    const t0 = clock.now();
    const { closesAt } = breaker.trip(FEEDBACK);
    clock.setNow(closesAt + HOUR_MS);
    expect(breaker.trip({ ...FEEDBACK, at: t0 + HOUR_MS, replay: true })).toEqual({ opened: false, closesAt: null, ignored: true });
    expect(logs.at(-1)).toBe('sinal antigo ignorado: FEEDBACK_REQUIRED (network)');
    expect(breaker.status().open).toBe(false);
    // Reprise visto depois do fechamento (menos a folga de relógio) conta.
    expect(breaker.trip({ ...FEEDBACK, at: clock.now(), replay: true }).opened).toBe(true);
    breaker.reset();
    expect(breaker.trip({ ...FEEDBACK, at: clock.now() - HOUR_MS, replay: true }).opened).toBe(false);
    expect(breaker.trip({ ...FEEDBACK, at: clock.now() - HOUR_MS }).opened).toBe(true);
  });

  it('relógio voltando 1 h: a abertura "no futuro" continua contando para o próximo prazo', () => {
    const { breaker, clock } = rig();
    const t0 = clock.now();
    breaker.trip(FEEDBACK);
    breaker.reset();
    clock.setNow(t0 - HOUR_MS);
    expect(breaker.trip(FEEDBACK).closesAt - clock.now()).toBe(36 * HOUR_MS);
  });

  it('falha ao gravar o estado: abre em memória, avisa os ouvintes, loga uma linha sem conteúdo e não lança', () => {
    const { breaker, dir, logs } = rig();
    mkdirSync(breakerStatePath(dir), { recursive: true });
    const seen: string[] = [];
    breaker.onOpen((c) => seen.push(c.code));
    expect(() => breaker.trip(FEEDBACK)).not.toThrow();
    expect(breaker.status().open).toBe(true);
    expect(seen).toEqual(['FEEDBACK_REQUIRED']);
    expect(logs).toContain('disjuntor: falha ao gravar o estado (EISDIR)');
    expect(() => breaker.reset()).not.toThrow();
  });
});

describe('disjuntor no governador', () => {
  it('aberto: toda classe recusa com BLOCKED até o prazo; depois do prazo volta a licenciar', async () => {
    const clock = new FakeClock();
    const dir = dataDir();
    const breaker = new Breaker({ dataDir: dir, config: CFG, clock });
    const gov = new Governor({ dataDir: dir, config: testGovernorConfig(), clock, breaker, rng: seededRng(3) });
    expect((await gov.acquire('like')).ok).toBe(true);
    const { closesAt } = breaker.trip(FEEDBACK);
    for (const cls of ['page_view', 'like', 'dm_new'] as const) {
      expect(await gov.acquire(cls)).toMatchObject({ ok: false, code: ErrorCode.BLOCKED, retryAt: closesAt });
    }
    clock.setNow(closesAt);
    expect((await gov.acquire('like')).ok).toBe(true);
  });

  it('a rampa recomeça do inicial depois de um disparo', () => {
    const clock = new FakeClock();
    const dir = dataDir();
    const breaker = new Breaker({ dataDir: dir, config: CFG, clock });
    const config = resolveGovernorConfig({ classes: { dm_new: { perDay: 35, perHour: 10, ramp: { initial: 10, stepPerDay: 1 } } } }, testGovernorConfig());
    const gov = new Governor({ dataDir: dir, config, clock, breaker });
    clock.setNow(clock.now() + 20 * DAY_MS);
    expect(gov.limits().classes.dm_new.day.cap).toBe(30);
    const { closesAt } = breaker.trip(FEEDBACK);
    clock.setNow(closesAt);
    expect(gov.limits().classes.dm_new).toMatchObject({ rampDay: 1, day: { cap: 11 } });
    expect(gov.limits().breaker).toEqual({ open: false });
  });
});

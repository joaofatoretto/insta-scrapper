// Config do governador: padrões, override parcial em <configDir>/config.json e validação com o caminho do campo.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ACTION_CLASSES, LOCAL_HARD_CAPS } from '@insta/shared';
import {
  GovernorConfigError, createDaemon, defaultGovernorConfig, governorConfigSchema, loadGovernorConfig, resolveGovernorConfig, systemTimeZone,
} from '../src/index';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-cfg-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function withConfig(json: unknown): string {
  const dir = tempDir();
  writeFileSync(join(dir, 'config.json'), typeof json === 'string' ? json : JSON.stringify(json));
  return dir;
}

function loadError(json: unknown): string {
  try {
    loadGovernorConfig(withConfig(json), { timeZone: 'UTC' });
  } catch (err) {
    expect(err).toBeInstanceOf(GovernorConfigError);
    return (err as Error).message;
  }
  throw new Error('esperava GovernorConfigError');
}

describe('padrões', () => {
  it('os padrões passam na validação, ficam abaixo dos tetos absolutos e usam o fuso do sistema', () => {
    const d = defaultGovernorConfig();
    expect(governorConfigSchema.safeParse(d).success).toBe(true);
    // Sem janela: o dia inteiro (decisão de 18/12/2026).
    expect(d.activeHours).toEqual({ window: null, timeZone: systemTimeZone() });
    // Teto absoluto com folga sobre o padrão: 1,5x na leitura (page_view, list_scroll), 2x no resto (sessão 1.9).
    for (const cls of ACTION_CLASSES) {
      const k = cls === 'page_view' || cls === 'list_scroll' ? 1.5 : 2;
      expect(d.classes[cls].perDay * k).toBeLessThanOrEqual(LOCAL_HARD_CAPS[cls].perDay);
      expect(d.classes[cls].perHour * k).toBeLessThanOrEqual(LOCAL_HARD_CAPS[cls].perHour);
    }
    expect(d.classes.dm_new).toMatchObject({ perDay: 35, ramp: { initial: 10, stepPerDay: 1 } });
  });

  it('leitura com rajadas e pausa longa própria (sessão 2.9); ações e chamada direta sem rajada, com a pausa longa global', () => {
    const d = defaultGovernorConfig('UTC');
    const ms = (medianMs: number, minMs: number, maxMs: number) => ({ medianMs, sigma: 0.5, minMs, maxMs });
    const readingLong = { probability: 0.01, spec: ms(20_000, 8_000, 60_000) };
    expect(d.classes.page_view).toEqual({
      perHour: 600, perDay: 6_000, pause: ms(2_200, 1_000, 8_000), burst: { stopChance: 0.2, stop: ms(5_000, 2_500, 15_000) }, longPause: readingLong,
    });
    expect(d.classes.list_scroll).toEqual({
      perHour: 1_800, perDay: 18_000, pause: ms(600, 250, 2_000), burst: { stopChance: 0.15, stop: ms(2_500, 1_200, 8_000) }, longPause: readingLong,
    });
    // Seguidores e seguindo (sessão 4.3): rajada e pausa longa próprias, mais lenta que list_scroll e com tetos bem menores.
    expect(d.classes.connections_scroll).toEqual({
      perHour: 30, perDay: 60, pause: ms(3_000, 1_500, 10_000), burst: { stopChance: 0.25, stop: ms(8_000, 4_000, 30_000) },
      longPause: { probability: 0.03, spec: ms(40_000, 15_000, 120_000) },
    });
    const { connections_scroll: calm, list_scroll: fast } = d.classes;
    for (const k of ['medianMs', 'minMs', 'maxMs'] as const) {
      expect(calm.pause[k], k).toBeGreaterThan(fast.pause[k]);
      expect(calm.burst!.stop[k], k).toBeGreaterThan(fast.burst!.stop[k]);
    }
    expect(calm.longPause!.probability).toBeGreaterThan(fast.longPause!.probability);
    expect(calm.perDay).toBeLessThan(fast.perDay);
    for (const cls of ['direct_call', 'follow', 'like', 'comment', 'dm_new', 'dm_reply'] as const) {
      expect(d.classes[cls], cls).not.toHaveProperty('burst');
      expect(d.classes[cls], cls).not.toHaveProperty('longPause');
    }
    expect(d.classes.direct_call).toMatchObject({ perHour: 0, perDay: 0 });
    expect(d.longPause).toEqual({ probability: 0.02, spec: ms(40_000, 15_000, 120_000) });
    // Objetos novos a cada chamada: mexer num não muda o outro nem as constantes.
    d.classes.page_view.burst!.stop.medianMs = 1;
    d.classes.page_view.longPause!.spec.medianMs = 1;
    expect(defaultGovernorConfig('UTC').classes.page_view.burst!.stop.medianMs).toBe(5_000);
    expect(defaultGovernorConfig('UTC').classes.page_view.longPause!.spec.medianMs).toBe(20_000);
  });
});

describe('loadGovernorConfig', () => {
  it('sem config.json = padrões', () => {
    expect(loadGovernorConfig(tempDir(), { timeZone: 'UTC' })).toEqual(defaultGovernorConfig('UTC'));
  });

  it('config.json sem a chave governor = padrões', () => {
    expect(loadGovernorConfig(withConfig({}), { timeZone: 'UTC' })).toEqual(defaultGovernorConfig('UTC'));
    // Sessão 4.5: o teto do enriquecimento e a chave customerProfile (validada só ao filtrar).
    expect(loadGovernorConfig(withConfig({ customerProfile: {}, governor: { enrichPerDay: 50 } })).enrichPerDay).toBe(50);
    expect(() => loadGovernorConfig(withConfig({ governor: { enrichPerDay: 9_001 } }))).toThrow(/enrichPerDay/);
  });

  it('connectionsPerDay: 500 por padrão, até 1000 (sessão 4.3)', () => {
    expect(defaultGovernorConfig('UTC').connectionsPerDay).toBe(500);
    const load = (connectionsPerDay: number) => loadGovernorConfig(withConfig({ governor: { connectionsPerDay } })).connectionsPerDay;
    expect([0, 1_000].map(load)).toEqual([0, 1_000]);
    for (const bad of [1_001, -1, 1.5]) expect(loadError({ governor: { connectionsPerDay: bad } })).toContain('governor.connectionsPerDay');
  });

  it('override parcial é mesclado sobre os padrões, campo a campo', () => {
    const c = loadGovernorConfig(
      withConfig({ governor: { classes: { follow: { perDay: 30 } }, activeHours: { window: { start: '08:30', end: '20:00' }, timeZone: 'America/Sao_Paulo' } } }),
      { timeZone: 'UTC' },
    );
    const d = defaultGovernorConfig('UTC');
    expect(c.classes.follow).toEqual({ ...d.classes.follow, perDay: 30 });
    expect(c.classes.like).toEqual(d.classes.like);
    expect(c.activeHours).toEqual({ window: { start: '08:30', end: '20:00' }, timeZone: 'America/Sao_Paulo' });
    expect(c.breaker).toEqual(d.breaker);
  });

  it('horário ativo: sem window ou window null = dia inteiro; window { start, end } = janela; formato antigo é recusado com o novo na mensagem', () => {
    expect(loadGovernorConfig(withConfig({ governor: { activeHours: { timeZone: 'Asia/Tokyo' } } }), { timeZone: 'UTC' }).activeHours).toEqual({ window: null, timeZone: 'Asia/Tokyo' });
    const set = loadGovernorConfig(withConfig({ governor: { activeHours: { window: { start: '22:00', end: '06:00' } } } }), { timeZone: 'UTC' });
    expect(set.activeHours).toEqual({ window: { start: '22:00', end: '06:00' }, timeZone: 'UTC' });
    // Uma janela configurada e depois apagada com null volta ao dia inteiro.
    expect(resolveGovernorConfig({ activeHours: { window: null } }, set).activeHours).toEqual({ window: null, timeZone: 'UTC' });
    const old = loadError({ governor: { activeHours: { start: '09:00', end: '21:00' } } });
    expect(old).toContain('governor.activeHours: start e end ficam em window');
    expect(old).toContain('"window": { "start": "09:00", "end": "21:00" }');
  });

  it('burst e longPause por classe: override parcial mesclado; null desliga; classe de ação pode ganhar os dois', () => {
    const c = loadGovernorConfig(
      withConfig({
        governor: {
          classes: {
            list_scroll: { burst: { stopChance: 0.3 }, longPause: { probability: 0 } },
            page_view: { burst: null, longPause: null },
            like: { burst: { stopChance: 0.5, stop: { medianMs: 60_000, sigma: 0.4, minMs: 30_000, maxMs: 120_000 } } },
          },
        },
      }),
      { timeZone: 'UTC' },
    );
    const d = defaultGovernorConfig('UTC');
    expect(c.classes.list_scroll.burst).toEqual({ ...d.classes.list_scroll.burst, stopChance: 0.3 });
    expect(c.classes.list_scroll.longPause).toEqual({ ...d.classes.list_scroll.longPause, probability: 0 });
    expect(c.classes.page_view.burst).toBeNull();
    expect(c.classes.page_view.longPause).toBeNull();
    expect(c.classes.like.burst).toEqual({ stopChance: 0.5, stop: { medianMs: 60_000, sigma: 0.4, minMs: 30_000, maxMs: 120_000 } });
  });

  it('burst e longPause inválidos são recusados com o caminho do campo', () => {
    expect(loadError({ governor: { classes: { list_scroll: { burst: { stopChance: 1.2 } } } } })).toContain('governor.classes.list_scroll.burst.stopChance');
    expect(loadError({ governor: { classes: { list_scroll: { burst: { stopChance: -0.1 } } } } })).toContain('governor.classes.list_scroll.burst.stopChance');
    expect(loadError({ governor: { classes: { page_view: { burst: { stop: { minMs: 6_000 } } } } } })).toContain('governor.classes.page_view.burst.stop.minMs');
    expect(loadError({ governor: { classes: { page_view: { burst: { chance: 0.2 } } } } })).toMatch(/governor\.classes\.page_view\.burst.*chance/);
    // Classe sem burst nos padrões: um burst parcial não basta (falta stop).
    expect(loadError({ governor: { classes: { follow: { burst: { stopChance: 0.2 } } } } })).toContain('governor.classes.follow.burst.stop');
    expect(loadError({ governor: { classes: { list_scroll: { longPause: { probability: 2 } } } } })).toContain('governor.classes.list_scroll.longPause.probability');
    expect(loadError({ governor: { classes: { list_scroll: { longPause: { spec: { minMs: 30_000 } } } } } })).toContain('governor.classes.list_scroll.longPause.spec.minMs');
    expect(loadError({ governor: { classes: { list_scroll: { longPause: { probability: 0.1, extra: 1 } } } } })).toMatch(/governor\.classes\.list_scroll\.longPause.*extra/);
  });

  it('ramp null desliga a rampa da classe', () => {
    const c = loadGovernorConfig(withConfig({ governor: { classes: { like: { ramp: null } } } }), { timeZone: 'UTC' });
    expect(c.classes.like.ramp).toBeNull();
  });

  it('valores inválidos são recusados com o caminho do campo', () => {
    expect(loadError({ governor: { classes: { like: { perHour: -1 } } } })).toContain('governor.classes.like.perHour');
    expect(loadError({ governor: { classes: { like: { perHour: 1.5 } } } })).toContain('governor.classes.like.perHour');
    expect(loadError({ governor: { classes: { follow: { perHour: 12, perDay: 10, ramp: null } } } })).toMatch(/governor\.classes\.follow\.perHour: maior que perDay/);
    expect(loadError({ governor: { classes: { follow: { ramp: { initial: 50 } } } } })).toContain('governor.classes.follow.ramp.initial');
    expect(loadError({ governor: { classes: { comment: { pause: { minMs: 999_999 } } } } })).toContain('governor.classes.comment.pause.minMs');
    expect(loadError({ governor: { classes: { like: { perHuor: 3 } } } })).toMatch(/governor\.classes\.like.*perHuor/);
    expect(loadError({ governor: { classes: { scrape: { perHour: 1 } } } })).toContain('scrape');
    expect(loadError({ governor: { activeHours: { window: { start: '9h', end: '18:00' } } } })).toContain('governor.activeHours.window.start');
    expect(loadError({ governor: { activeHours: { window: { start: '24:00', end: '18:00' } } } })).toContain('governor.activeHours.window.start');
    expect(loadError({ governor: { activeHours: { window: { start: '18:00', end: '18:00' } } } })).toContain('governor.activeHours.window.end: start e end iguais');
    expect(loadError({ governor: { activeHours: { window: { start: '08:00' } } } })).toContain('governor.activeHours.window.end');
    expect(loadError({ governor: { activeHours: { window: '09-21' } } })).toContain('governor.activeHours.window');
    expect(loadError({ governor: { activeHours: { timeZone: 'Marte/Base_Alfa' } } })).toContain('governor.activeHours.timeZone');
    expect(loadError({ governor: { longPause: { probability: 1.5 } } })).toContain('governor.longPause.probability');
    expect(loadError({ governor: { breaker: { maxHours: 12 } } })).toContain('governor.breaker.maxHours');
    expect(loadError({ governor: 'devagar' })).toContain('governor: precisa ser um objeto');
  });

  it('teto acima de LOCAL_HARD_CAPS é recusado', () => {
    const cap = LOCAL_HARD_CAPS.dm_new;
    expect(loadError({ governor: { classes: { dm_new: { perDay: cap.perDay + 1 } } } })).toContain(
      'governor.classes.dm_new.perDay: acima do teto absoluto (' + cap.perDay + ')',
    );
    expect(loadError({ governor: { classes: { like: { perHour: LOCAL_HARD_CAPS.like.perHour + 1 } } } })).toContain(
      'governor.classes.like.perHour: acima do teto absoluto',
    );
    // No teto exato, aceita.
    const c = loadGovernorConfig(withConfig({ governor: { classes: { dm_new: { perDay: cap.perDay, perHour: cap.perHour } } } }), { timeZone: 'UTC' });
    expect(c.classes.dm_new.perDay).toBe(cap.perDay);
  });

  it('JSON ilegível ou chave de primeiro nível desconhecida: erro com o caminho do arquivo', () => {
    const dir = withConfig('{ governor: ');
    expect(() => loadGovernorConfig(dir)).toThrow(join(dir, 'config.json') + ': JSON inválido');
    expect(loadError({ governer: {} })).toContain('chave desconhecida: governer');
    expect(loadError([1, 2])).toContain('precisa ser um objeto JSON');
  });

  it('o daemon não sobe com config inválida (createDaemon lança, nunca volta para os padrões)', () => {
    const dir = withConfig({ governor: { classes: { follow: { perDay: 999 } } } });
    expect(() => createDaemon({ port: 0, configDir: dir, dataDir: tempDir(), extensionId: 'a'.repeat(32) })).toThrow(GovernorConfigError);
  });
});

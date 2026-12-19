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
});

describe('loadGovernorConfig', () => {
  it('sem config.json = padrões', () => {
    expect(loadGovernorConfig(tempDir(), { timeZone: 'UTC' })).toEqual(defaultGovernorConfig('UTC'));
  });

  it('config.json sem a chave governor = padrões', () => {
    expect(loadGovernorConfig(withConfig({}), { timeZone: 'UTC' })).toEqual(defaultGovernorConfig('UTC'));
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

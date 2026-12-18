// Config do governador: padrões no código e, opcionalmente, um override PARCIAL na chave "governor" de
// <configDir>/config.json, mesclado por cima. Arquivo ausente = padrões. Arquivo ou valor inválido = erro com o caminho do
// campo (o daemon não sobe); nunca volta para os padrões em silêncio.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACTION_CLASSES, LOCAL_HARD_CAPS } from '@insta/shared';
import type { ActionClass, DelaySpec } from '@insta/shared';
import { z } from 'zod';

const MS_PER_DAY = 86_400_000;

const delaySpecSchema = z
  .object({
    medianMs: z.number().int().min(0).max(MS_PER_DAY),
    sigma: z.number().min(0).max(3),
    minMs: z.number().int().min(0).max(MS_PER_DAY),
    maxMs: z.number().int().min(0).max(MS_PER_DAY),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.minMs > s.medianMs) ctx.addIssue({ code: 'custom', path: ['minMs'], message: 'minMs maior que medianMs' });
    if (s.medianMs > s.maxMs) ctx.addIssue({ code: 'custom', path: ['maxMs'], message: 'maxMs menor que medianMs' });
  });

const rampSchema = z
  .object({
    /** Teto diário no primeiro dia sem bloqueio. */
    initial: z.number().int().min(0),
    /** Quanto o teto diário sobe a cada dia sem bloqueio. */
    stepPerDay: z.number().int().min(0),
  })
  .strict();

const classSchema = z
  .object({
    perHour: z.number().int().min(0),
    perDay: z.number().int().min(0),
    /** Rampa de aquecimento; null ou ausente = teto cheio desde o primeiro dia. */
    ramp: rampSchema.nullable().optional(),
    /** Intervalo humano mínimo antes de uma ação desta classe (desde a última ação de qualquer classe). */
    pause: delaySpecSchema,
  })
  .strict();

const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const classesShape = Object.fromEntries(ACTION_CLASSES.map((c) => [c, classSchema])) as Record<ActionClass, typeof classSchema>;

export const governorConfigSchema = z
  .object({
    classes: z.object(classesShape).strict(),
    /** Pausa longa ocasional somada ao intervalo humano, com esta probabilidade por ação. */
    longPause: z.object({ probability: z.number().min(0).max(1), spec: delaySpecSchema }).strict(),
    /** Blocos de uso: duração de um bloco e do descanso entre blocos. */
    usageBlocks: z.object({ block: delaySpecSchema, break: delaySpecSchema }).strict(),
    /**
     * Horário ativo. window null (padrão) = sem janela, o dia inteiro. window { start, end } = só dentro dela, 'HH:MM' no
     * fuso timeZone (IANA); end antes de start = janela que cruza a meia-noite. timeZone também decide o dia dos arquivos
     * de auditoria.
     */
    activeHours: z
      .object({
        window: z
          .object({ start: z.string().regex(HHMM, 'formato HH:MM'), end: z.string().regex(HHMM, 'formato HH:MM') })
          .strict()
          .refine((w) => w.start !== w.end, { message: 'start e end iguais (para o dia inteiro, use window: null)', path: ['end'] })
          .nullable(),
        timeZone: z.string().min(1).max(64).refine(validTimeZone, 'fuso horário desconhecido (use um nome IANA, ex.: America/Sao_Paulo)'),
      })
      .strict(),
    /** Disjuntor: prazo = min(maxHours, baseHours + stepHours x (aberturas na janela - 1)). */
    breaker: z
      .object({
        baseHours: z.number().positive().max(24 * 30),
        stepHours: z.number().min(0).max(24 * 30),
        maxHours: z.number().positive().max(24 * 30),
        repeatWindowDays: z.number().positive().max(365),
      })
      .strict()
      .refine((b) => b.maxHours >= b.baseHours, { message: 'maxHours menor que baseHours', path: ['maxHours'] }),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    for (const cls of ACTION_CLASSES) {
      const c = cfg.classes[cls];
      const cap = LOCAL_HARD_CAPS[cls];
      const at = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: ['classes', cls, field], message });
      if (c.perDay > cap.perDay) at('perDay', 'acima do teto absoluto (' + cap.perDay + ')');
      if (c.perHour > cap.perHour) at('perHour', 'acima do teto absoluto (' + cap.perHour + ')');
      if (c.perHour > c.perDay) at('perHour', 'maior que perDay');
      if (c.ramp && c.ramp.initial > c.perDay) ctx.addIssue({ code: 'custom', path: ['classes', cls, 'ramp', 'initial'], message: 'maior que perDay' });
    }
  });

export type GovernorConfig = z.infer<typeof governorConfigSchema>;
export type ClassConfig = GovernorConfig['classes'][ActionClass];

const spec = (medianMs: number, minMs: number, maxMs: number, sigma = 0.5): DelaySpec => ({ medianMs, sigma, minMs, maxMs });

/** Fuso do sistema (o horário ativo padrão segue o relógio local). */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/**
 * Padrões iniciais, conservadores (docs/arquitetura.md, "Ritmo e proteção"). O ajuste fino vem com o uso
 * (docs/aprendizados.md). Tetos sempre <= LOCAL_HARD_CAPS.
 */
export function defaultGovernorConfig(timeZone: string = systemTimeZone()): GovernorConfig {
  return {
    classes: {
      page_view: { perHour: 40, perDay: 300, pause: spec(8_000, 3_000, 30_000) },
      list_scroll: { perHour: 60, perDay: 400, pause: spec(4_000, 1_500, 15_000) },
      direct_call: { perHour: 20, perDay: 100, pause: spec(10_000, 4_000, 40_000) },
      follow: { perHour: 8, perDay: 40, ramp: { initial: 10, stepPerDay: 2 }, pause: spec(20_000, 8_000, 90_000) },
      like: { perHour: 15, perDay: 100, ramp: { initial: 20, stepPerDay: 5 }, pause: spec(20_000, 8_000, 90_000) },
      comment: { perHour: 4, perDay: 15, ramp: { initial: 3, stepPerDay: 1 }, pause: spec(60_000, 25_000, 240_000) },
      dm_new: { perHour: 5, perDay: 35, ramp: { initial: 10, stepPerDay: 1 }, pause: spec(90_000, 40_000, 360_000) },
      dm_reply: { perHour: 15, perDay: 80, pause: spec(90_000, 30_000, 360_000) },
    },
    longPause: { probability: 0.05, spec: spec(180_000, 60_000, 900_000) },
    usageBlocks: { block: spec(35 * 60_000, 15 * 60_000, 60 * 60_000, 0.35), break: spec(15 * 60_000, 5 * 60_000, 45 * 60_000) },
    // Sem janela (decisão do usuário em 18/12/2026): o governador não recusa por horário. Janela opcional na config.
    activeHours: { window: null, timeZone },
    breaker: { baseHours: 24, stepHours: 12, maxHours: 48, repeatWindowDays: 30 },
  };
}

/** Config inválida: a mensagem diz o arquivo e o caminho de cada campo errado. */
export class GovernorConfigError extends Error {
  override name = 'GovernorConfigError';
}

export function configPath(configDir: string): string {
  return join(configDir, 'config.json');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Mescla over em base: objetos campo a campo (recursivo); qualquer outro valor (inclusive null e listas) substitui. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = Object.hasOwn(base, k) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function describeIssues(error: z.ZodError, prefix: string): string {
  return error.issues
    .slice(0, 10)
    .map((i) => {
      const path = [prefix, ...i.path.map(String)].filter((p) => p !== '').join('.');
      const keys = i.code === 'unrecognized_keys' ? ' (' + i.keys.join(', ') + ')' : '';
      return path + ': ' + i.message + keys;
    })
    .join('; ');
}

/** Valida um override parcial do governador por cima dos padrões. Lança GovernorConfigError com o caminho do campo. */
export function resolveGovernorConfig(override: unknown, base: GovernorConfig = defaultGovernorConfig(), source = 'governor'): GovernorConfig {
  if (override === undefined) return base;
  if (!isPlainObject(override)) throw new GovernorConfigError(source + ': precisa ser um objeto');
  // Formato antigo (start/end direto em activeHours): recusa com o formato novo na mensagem, em vez de ignorar a janela.
  const ah = override.activeHours;
  if (isPlainObject(ah) && (Object.hasOwn(ah, 'start') || Object.hasOwn(ah, 'end'))) {
    throw new GovernorConfigError(
      'config inválida: ' + source + '.activeHours: start e end ficam em window (ex.: "window": { "start": "09:00", "end": "21:00" }); ' +
        'sem window ou com window null o horário ativo é o dia inteiro',
    );
  }
  const r = governorConfigSchema.safeParse(deepMerge(base, override));
  if (!r.success) throw new GovernorConfigError('config inválida: ' + describeIssues(r.error, source));
  return r.data;
}

/** Chaves de primeiro nível aceitas em config.json (sessões futuras somam as suas). */
const TOP_LEVEL_KEYS: readonly string[] = ['governor'];

/**
 * Lê <configDir>/config.json e devolve a config do governador. Sem arquivo = padrões. JSON ilegível, chave desconhecida ou
 * valor fora das regras = GovernorConfigError (com o caminho do arquivo e do campo).
 */
export function loadGovernorConfig(configDir: string, opts: { timeZone?: string } = {}): GovernorConfig {
  const path = configPath(configDir);
  const base = defaultGovernorConfig(opts.timeZone);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return base;
    throw new GovernorConfigError(path + ': não foi possível ler (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + ')');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GovernorConfigError(path + ': JSON inválido');
  }
  if (!isPlainObject(json)) throw new GovernorConfigError(path + ': precisa ser um objeto JSON');
  const unknown = Object.keys(json).filter((k) => !TOP_LEVEL_KEYS.includes(k));
  if (unknown.length > 0) throw new GovernorConfigError(path + ': chave desconhecida: ' + unknown.join(', '));
  try {
    return resolveGovernorConfig(json.governor, base);
  } catch (err) {
    throw new GovernorConfigError(path + ': ' + (err as Error).message);
  }
}

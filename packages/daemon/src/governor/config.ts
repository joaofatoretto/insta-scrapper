// Config do governador: padrões no código e, opcionalmente, um override PARCIAL na chave "governor" de
// <configDir>/config.json, mesclado por cima. Arquivo ausente = padrões. Arquivo ou valor inválido = erro com o caminho do
// campo (o daemon não sobe); nunca volta para os padrões em silêncio.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACTION_CLASSES, BREAKER_DEFAULTS, CONNECTIONS_HARD_PER_DAY, CONNECTIONS_PER_DAY, ENRICH_PER_DAY, GOVERNOR_CLASS_DEFAULTS, LOCAL_HARD_CAPS, LONG_PAUSE, USAGE_BLOCKS } from '@insta/shared';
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

/** Rajadas (sessão 2.9): com a chance stopChance o intervalo sai de stop (parada entre rajadas) em vez de pause. */
const burstSchema = z.object({ stopChance: z.number().min(0).max(1), stop: delaySpecSchema }).strict();

/** Pausa longa ocasional, somada ao intervalo humano, com esta probabilidade por ação. */
const longPauseSchema = z.object({ probability: z.number().min(0).max(1), spec: delaySpecSchema }).strict();

const classSchema = z
  .object({
    perHour: z.number().int().min(0),
    perDay: z.number().int().min(0),
    /** Rampa de aquecimento; null ou ausente = teto cheio desde o primeiro dia. */
    ramp: rampSchema.nullable().optional(),
    /** Intervalo humano mínimo antes de uma ação desta classe (desde a última ação de qualquer classe); com burst, dentro da rajada. */
    pause: delaySpecSchema,
    /** Rajadas; null ou ausente = um intervalo só (pause). */
    burst: burstSchema.nullable().optional(),
    /** Pausa longa própria da classe; null ou ausente = a global (longPause). */
    longPause: longPauseSchema.nullable().optional(),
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
    /**
     * Teto do enriquecimento de perfis nas últimas 24 h (sessão 4.5), dentro do orçamento page_view: vale o menor entre este e o
     * perDay de page_view.
     */
    enrichPerDay: z.number().int().min(0).max(LOCAL_HARD_CAPS.page_view.perDay),
    /** Teto de pessoas das listas de seguidores e seguindo nas últimas 24 h, as duas juntas (sessão 4.3), além dos tetos de connections_scroll. */
    connectionsPerDay: z.number().int().min(0).max(CONNECTIONS_HARD_PER_DAY),
    /** Pausa longa ocasional somada ao intervalo humano, com esta probabilidade por ação (classes sem longPause própria). */
    longPause: longPauseSchema,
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

/** Fuso do sistema (o horário ativo padrão segue o relógio local). */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Cópia de uma pausa (a config é um objeto novo a cada chamada: quem mexe nela não muda as constantes). */
const copy = (s: DelaySpec): DelaySpec => ({ ...s });

/**
 * Padrões do governador: os números ficam em @insta/shared/limits (o arquivo único de ritmo e proteção, sessão 1.9).
 * config.json sobrescreve por cima; tetos sempre <= LOCAL_HARD_CAPS.
 */
export function defaultGovernorConfig(timeZone: string = systemTimeZone()): GovernorConfig {
  const classes = Object.fromEntries(
    ACTION_CLASSES.map((c) => {
      const d = GOVERNOR_CLASS_DEFAULTS[c];
      return [
        c,
        {
          perHour: d.perHour,
          perDay: d.perDay,
          ...(d.ramp ? { ramp: { ...d.ramp } } : {}),
          pause: copy(d.pause),
          ...(d.burst ? { burst: { stopChance: d.burst.stopChance, stop: copy(d.burst.stop) } } : {}),
          ...(d.longPause ? { longPause: { probability: d.longPause.probability, spec: copy(d.longPause.spec) } } : {}),
        },
      ];
    }),
  ) as GovernorConfig['classes'];
  return {
    classes,
    enrichPerDay: ENRICH_PER_DAY,
    connectionsPerDay: CONNECTIONS_PER_DAY,
    longPause: { probability: LONG_PAUSE.probability, spec: copy(LONG_PAUSE.spec) },
    usageBlocks: { block: copy(USAGE_BLOCKS.block), break: copy(USAGE_BLOCKS.break) },
    // Sem janela (decisão do usuário em 18/12/2026): o governador não recusa por horário. Janela opcional na config.
    activeHours: { window: null, timeZone },
    breaker: { ...BREAKER_DEFAULTS },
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

/**
 * Chaves de primeiro nível aceitas em config.json (sessões futuras somam as suas). library: a pasta da biblioteca (sessão 3.1,
 * media/library.ts); videoScript: a pasta do video-script (sessão 3.2, video-script/config.ts); customerProfile: o perfil de cliente
 * ideal da nota de aderência (sessão 4.5, people/customer-profile.ts, lido a cada filtro); audience: os pesos da audiência engajada
 * (sessão 4.2, people/audience-weights.ts); leads: o prazo dos leads frios (sessão 5.1, leads/config.ts, lido a cada uso); outreach: o ritmo
 * da digitação (sessão 6.1, outbound/config.ts, lido a cada uso).
 */
const TOP_LEVEL_KEYS: readonly string[] = ['governor', 'library', 'videoScript', 'customerProfile', 'audience', 'leads', 'outreach'];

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

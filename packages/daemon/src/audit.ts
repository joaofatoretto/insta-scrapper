// Log de auditoria: uma linha JSON por evento do governador e do disjuntor, em <dataDir>/audit/AAAA-MM-DD.jsonl.
// O arquivo do dia é o da data LOCAL no fuso do horário ativo do governador (activeHours.timeZone), para o dia de uso
// bater com o dia do arquivo. Pasta 700, arquivos 600, só acréscimo.
// Nada de conteúdo: cada linha só tem os campos da lista branca (hora, evento, classe, alvo validado, código, origem, id da
// licença e números). Alvo fora do padrão (URL, handle, texto) vira null e nunca é gravado. Falha de escrita nunca quebra
// uma ação nem derruba o daemon: vira uma linha de log sem conteúdo e o trabalho segue.
import { appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { ACTION_CLASSES, BLOCK_CODES, BLOCK_SOURCES, DIRECT_CALL_KINDS, ErrorCode, LIKES_TARGET, PAGE_ROUTES, REPLIES_TARGET, SCROLL_TARGETS, SEARCH_BOX_TARGET } from '@insta/shared';
import type { ActionClass, BlockCode, BlockSource, ErrorCodeValue } from '@insta/shared';
import { z } from 'zod';
import { systemClock } from './governor/clock';
import type { Clock } from './governor/clock';
import type { BreakerEvent } from './governor/breaker';
import type { AcquireResult, Grant } from './governor/governor';
import { ensurePrivateDir } from './state-file';

export const AUDIT_EVENTS = [
  /** O governador licenciou uma ação. */
  'action_granted',
  /** O governador recusou (code + retryAt). */
  'action_denied',
  /** A ação licenciada terminou (result ok, ou error com o code). */
  'action_completed',
  /** O disjuntor abriu (code, source, closesAt). */
  'breaker_opened',
  /** Sinal com o disjuntor já aberto (não estende o prazo). */
  'breaker_repeat',
  /** O disjuntor fechou pelo prazo. */
  'breaker_closed',
  /** Reset manual pelo usuário (pnpm breaker reset). */
  'breaker_reset',
  // Jobs (sessão 1.5): job = uuid; code = código conhecido (pausa, espera, falha); retryAt na espera.
  'job_created',
  'job_started',
  'job_paused',
  'job_resumed',
  'job_waiting',
  'job_cancelled',
  'job_done',
  'job_failed',
  /** Uma resposta de uma lista de seguidores ou de seguindo chegou (sessão 4.3): people = quantas pessoas ela traz (o teto do dia soma isto). */
  'people_read',
] as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/**
 * Alvo aceito: id numérico do Instagram, um tipo de página (pageRouteOf), um tipo de lista rolada (SCROLL_TARGETS) ou a
 * caixa de busca (SEARCH_BOX_TARGET, sessão 2.4; nunca o texto digitado) ou o tipo de chamada direta (DIRECT_CALL_KINDS,
 * sessão 2.6; nunca o shortcode nem o id). Qualquer outra coisa vira null.
 */
export const AUDIT_TARGET_PATTERN = new RegExp(
  '^(?:[0-9]{1,32}|' + [...PAGE_ROUTES, ...SCROLL_TARGETS, REPLIES_TARGET, LIKES_TARGET, SEARCH_BOX_TARGET, ...DIRECT_CALL_KINDS].join('|') + ')$',
);

const KNOWN_CODES: ReadonlySet<string> = new Set<string>([...Object.values(ErrorCode), ...BLOCK_CODES]);

/** Uma linha do arquivo: SÓ estes campos (strict). */
export const auditRecordSchema = z
  .object({
    ts: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    event: z.enum(AUDIT_EVENTS),
    class: z.enum(ACTION_CLASSES).optional(),
    target: z.string().regex(AUDIT_TARGET_PATTERN).nullable().optional(),
    result: z.enum(['ok', 'error']).optional(),
    code: z.string().refine((c) => KNOWN_CODES.has(c)).optional(),
    source: z.enum(BLOCK_SOURCES).optional(),
    grant: z.string().uuid().optional(),
    /** Id do job (uuid) nos eventos job_*. */
    job: z.string().uuid().optional(),
    waitedMs: z.number().int().nonnegative().optional(),
    retryAt: z.number().int().nonnegative().nullable().optional(),
    closesAt: z.number().int().nonnegative().optional(),
    people: z.number().int().nonnegative().optional(),
  })
  .strict();
export type AuditRecord = z.infer<typeof auditRecordSchema>;

/** Campos que quem chama pode passar; o resto é ignorado. */
export interface AuditInput {
  event: AuditEvent;
  class?: ActionClass;
  /** Passado por sanitizeTarget: fora do padrão vira null. */
  target?: string | null;
  result?: 'ok' | 'error';
  code?: ErrorCodeValue | BlockCode | string;
  source?: BlockSource;
  grant?: string;
  job?: string;
  waitedMs?: number;
  retryAt?: number | null;
  closesAt?: number;
  people?: number;
}

/** Alvo gravável (id numérico ou tipo de página) ou null. */
export function sanitizeTarget(target: unknown): string | null {
  return typeof target === 'string' && AUDIT_TARGET_PATTERN.test(target) ? target : null;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

/** Data local AAAA-MM-DD no fuso. */
export function localDate(t: number, timeZone: string): string {
  let f = dateFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dateFormatters.set(timeZone, f);
  }
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(t))) parts[p.type] = p.value;
  return parts.year + '-' + parts.month + '-' + parts.day;
}

export function auditDir(dataDir: string): string {
  return join(dataDir, 'audit');
}

export function auditPath(dataDir: string, day: string): string {
  return join(auditDir(dataDir), day + '.jsonl');
}

export interface AuditLogOptions {
  dataDir: string;
  /** Fuso do horário ativo: decide o arquivo do dia. */
  timeZone: string;
  clock?: Clock;
  /** Log do daemon (só a falha, sem conteúdo). */
  log?: (msg: string) => void;
  /**
   * Espelho (a tabela audit do banco, sessão 1.5): recebe a MESMA linha já validada. O JSONL continua sendo a fonte; uma
   * falha do espelho nunca quebra a ação nem impede o JSONL (e vice-versa).
   */
  sink?: (rec: AuditRecord) => void;
}

export class AuditLog {
  readonly #dataDir: string;
  readonly #timeZone: string;
  readonly #clock: Clock;
  readonly #log: (msg: string) => void;
  readonly #fixed = new Set<string>();
  #failing = false;
  #sink: ((rec: AuditRecord) => void) | undefined;
  #sinkFailing = false;

  constructor(opts: AuditLogOptions) {
    this.#dataDir = opts.dataDir;
    this.#timeZone = opts.timeZone;
    this.#clock = opts.clock ?? systemClock;
    this.#log = opts.log ?? (() => {});
    this.#sink = opts.sink;
  }

  /** Liga (ou desliga, com undefined) o espelho depois de criado. */
  setSink(sink: ((rec: AuditRecord) => void) | undefined): void {
    this.#sink = sink;
  }

  /** Monta a linha só com os campos da lista branca, valida e acrescenta ao arquivo do dia. Nunca lança; false = não gravou. */
  write(input: AuditInput): boolean {
    try {
      const now = this.#clock.now();
      const rec: Record<string, unknown> = { ts: new Date(now).toISOString(), event: input.event };
      if (input.class !== undefined) rec.class = input.class;
      if (input.target !== undefined) rec.target = sanitizeTarget(input.target);
      if (input.result !== undefined) rec.result = input.result;
      if (input.code !== undefined && KNOWN_CODES.has(input.code)) rec.code = input.code;
      if (input.source !== undefined) rec.source = input.source;
      if (input.grant !== undefined) rec.grant = input.grant;
      if (input.job !== undefined) rec.job = input.job;
      if (input.waitedMs !== undefined) rec.waitedMs = input.waitedMs;
      if (input.retryAt !== undefined) rec.retryAt = input.retryAt;
      if (input.closesAt !== undefined) rec.closesAt = input.closesAt;
      if (input.people !== undefined) rec.people = input.people;
      const parsed = auditRecordSchema.safeParse(rec);
      if (!parsed.success) {
        this.#log('auditoria: linha fora do formato descartada (' + input.event + ')');
        return false;
      }
      this.#mirror(parsed.data);
      const path = auditPath(this.#dataDir, localDate(now, this.#timeZone));
      ensurePrivateDir(auditDir(this.#dataDir));
      appendFileSync(path, JSON.stringify(parsed.data) + '\n', { mode: 0o600 });
      if (!this.#fixed.has(path)) {
        chmodSync(path, 0o600);
        this.#fixed.add(path);
      }
      if (this.#failing) {
        this.#failing = false;
        this.#log('auditoria: gravando de novo');
      }
      return true;
    } catch (err) {
      // Uma linha por sequência de falhas, só com o código do erro.
      if (!this.#failing) {
        this.#failing = true;
        this.#log('auditoria: falha ao gravar (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + '); as ações seguem');
      }
      return false;
    }
  }

  #mirror(rec: AuditRecord): void {
    if (!this.#sink) return;
    try {
      this.#sink(rec);
      if (this.#sinkFailing) {
        this.#sinkFailing = false;
        this.#log('auditoria: espelho no banco gravando de novo');
      }
    } catch (err) {
      if (!this.#sinkFailing) {
        this.#sinkFailing = true;
        this.#log('auditoria: falha ao gravar no banco (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + '); o JSONL segue');
      }
    }
  }
}

// Ligações com o governador e o disjuntor ----------------------------------------------------------------------------

/** O job que pediu a ação (uuid), para ligar a linha ao job na auditoria. */
const jobOf = (r: { jobId?: string }): { job?: string } => (r.jobId !== undefined ? { job: r.jobId } : {});

/** Licença ou recusa do governador. A recusa sempre é auditada (com code e retryAt): é o que mostra o freio agindo. */
export function auditDecision(audit: AuditLog, r: AcquireResult, target: string | undefined): void {
  if (r.ok) {
    audit.write({ event: 'action_granted', class: r.cls, target: r.target ?? null, grant: r.id, waitedMs: r.waitedMs, ...jobOf(r) });
  } else {
    audit.write({ event: 'action_denied', class: r.cls, target: target ?? null, code: r.code, retryAt: r.retryAt, ...jobOf(r) });
  }
}

/** Fim de uma ação licenciada: ok, ou error com o código (códigos desconhecidos ficam sem code). */
export function auditCompletion(audit: AuditLog, g: Grant, outcome: string): void {
  audit.write({
    event: 'action_completed', class: g.cls, target: g.target ?? null, grant: g.id, ...jobOf(g),
    ...(outcome === 'ok' ? { result: 'ok' as const } : { result: 'error' as const, code: outcome }),
  });
}

export function auditBreakerEvent(audit: AuditLog, e: BreakerEvent): void {
  if (e.type === 'opened' || e.type === 'repeat') {
    audit.write({ event: e.type === 'opened' ? 'breaker_opened' : 'breaker_repeat', code: e.code, source: e.source, closesAt: e.closesAt });
  } else if (e.type === 'closed') {
    audit.write({ event: 'breaker_closed', ...(e.code ? { code: e.code } : {}), closesAt: e.closesAt });
  } else {
    audit.write({ event: 'breaker_reset' });
  }
}

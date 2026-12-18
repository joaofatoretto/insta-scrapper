// Horário ativo num fuso IANA, sem dependências: hora local por Intl e o próximo limite (início ou fim) em epoch ms.
// Padrão (decisão do usuário em 18/12/2026): SEM janela, o dia inteiro (window null). Uma janela é opcional, na config.

/** Janela diária, 'HH:MM' local; end antes de start = a janela cruza a meia-noite. */
export interface ActiveWindow {
  start: string;
  end: string;
}

export interface ActiveHours {
  /** null = sem janela: o dia inteiro é horário ativo (nunca recusa por horário). */
  window: ActiveWindow | null;
  /** Fuso da janela e do dia dos arquivos de auditoria. */
  timeZone: string;
}

export interface ActiveHoursStatus {
  /** A janela em vigor; null = dia inteiro. */
  window: ActiveWindow | null;
  inside: boolean;
  /** Próxima troca (fim, se dentro; início, se fora), em epoch ms; null sem janela (nunca troca). */
  nextChangeAt: number | null;
  timeZone: string;
}

const MIN_MS = 60_000;
const DAY_MIN = 1_440;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Minuto do dia local (fracionário, com segundos e ms) no fuso. */
export function localMinuteOfDay(t: number, timeZone: string): number {
  let h = 0;
  let m = 0;
  let s = 0;
  for (const p of formatter(timeZone).formatToParts(new Date(t))) {
    if (p.type === 'hour') h = Number(p.value) % 24;
    else if (p.type === 'minute') m = Number(p.value);
    else if (p.type === 'second') s = Number(p.value);
  }
  const ms = ((t % 1_000) + 1_000) % 1_000;
  return h * 60 + m + s / 60 + ms / MIN_MS;
}

export function parseHHMM(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** O minuto local cai na janela [start, end) (que pode cruzar a meia-noite)? */
export function insideWindow(minute: number, start: number, end: number): boolean {
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * Próximo instante (> t) em que o relógio local marca o minuto target:00. Corrige a diferença de fuso (horário de verão)
 * em até três voltas; se o horário não existe naquele dia (adiantamento do relógio), fica com o primeiro instante depois.
 */
export function nextLocalTime(t: number, target: number, timeZone: string): number {
  const now = localMinuteOfDay(t, timeZone);
  let delta = (((target - now) % DAY_MIN) + DAY_MIN) % DAY_MIN;
  if (delta === 0) delta = DAY_MIN;
  let c = t + Math.round(delta * MIN_MS);
  for (let i = 0; i < 3; i++) {
    let diff = target - localMinuteOfDay(c, timeZone);
    if (diff > DAY_MIN / 2) diff -= DAY_MIN;
    if (diff < -DAY_MIN / 2) diff += DAY_MIN;
    if (Math.abs(diff) < 1 / 60_000) break;
    const next = c + Math.round(diff * MIN_MS);
    if (next <= t) break;
    c = next;
  }
  return c;
}

export function activeHoursStatus(t: number, h: ActiveHours): ActiveHoursStatus {
  if (h.window === null) return { window: null, inside: true, nextChangeAt: null, timeZone: h.timeZone };
  const start = parseHHMM(h.window.start);
  const end = parseHHMM(h.window.end);
  const inside = insideWindow(localMinuteOfDay(t, h.timeZone), start, end);
  return { window: { ...h.window }, inside, nextChangeAt: nextLocalTime(t, inside ? end : start, h.timeZone), timeZone: h.timeZone };
}

// Números de ritmo e proteção, num lugar só (sessão 1.9). Para mudar um orçamento, uma pausa ou um teto, mude AQUI: o daemon
// (governador, jobs) e a extensão (guarda local) usam estas constantes. Sem zod nem APIs do Node: a extensão importa daqui.
// Por usuário, sem mexer no código: <configDir>/config.json, chave "governor" (override parcial, docs/arquitetura.md), nunca
// acima de LOCAL_HARD_CAPS.
//
// Pausas: log-normal (DelaySpec): a maioria perto da mediana, de vez em quando mais longa, sempre entre minMs e maxMs.
import type { ActionClass as Classes, HardCap } from './actions';
import type { DelaySpec } from './pause';

const S = 1_000;
const MIN = 60 * S;

/** Pausa log-normal: mediana, mínimo e máximo em ms (sigma 0,5 se não dito). */
export const pause = (medianMs: number, minMs: number, maxMs: number, sigma = 0.5): DelaySpec => ({ medianMs, sigma, minMs, maxMs });

export interface ClassLimits {
  perHour: number;
  perDay: number;
  /** Rampa de aquecimento: teto diário no 1º dia sem bloqueio e quanto sobe por dia. Ausente = teto cheio desde o 1º dia. */
  ramp?: { initial: number; stepPerDay: number };
  /** Intervalo humano antes de uma ação desta classe (desde a última ação de qualquer classe). */
  pause: DelaySpec;
}

/**
 * Orçamentos e pausas padrão do governador, por classe. Leitura (page_view, list_scroll) no ritmo de uma pessoa rápida (decisão
 * do usuário em 22/12/2026, depois da run /viral da sessão 3.3 bater o teto de 80 page_view/h: os tetos antigos, 80/h e 150/h
 * com pausas de 8 s e 4 s, eram mais lentos que uma pessoa real). Antes: no nível de um usuário pesado
 * (decisão do usuário em 19/12/2026: 200 posts de vários criadores por dia; 200 posts de um criador ≈ 80 rolagens, uns 6 a 8
 * min). Ações seguem conservadoras. Chamada direta (sessão 2.6): **desligada por padrão** (teto 0; decisão de 19/12/2026, revisão
 * da execução 4): o pedido refeito repete o contador __req e os campos do modelo, um rastro que nenhum navegador deixa, e ela
 * quase nunca se aplica (precisa de um modelo vivo). get_post lê pela tela. Religar só depois da sessão 2.8 e por decisão do
 * usuário (config.json), começando em poucas por hora e 20 por dia, com pausa mais longa que a de uma pessoa.
 */
export const GOVERNOR_CLASS_DEFAULTS: Readonly<Record<Classes, Readonly<ClassLimits>>> = {
  page_view: { perHour: 300, perDay: 3_000, pause: pause(3 * S, 1.2 * S, 12 * S) },
  list_scroll: { perHour: 900, perDay: 9_000, pause: pause(1.2 * S, 0.4 * S, 5 * S) },
  direct_call: { perHour: 0, perDay: 0, pause: pause(15 * S, 6 * S, 60 * S) },
  follow: { perHour: 8, perDay: 40, ramp: { initial: 10, stepPerDay: 2 }, pause: pause(20 * S, 8 * S, 90 * S) },
  like: { perHour: 15, perDay: 100, ramp: { initial: 20, stepPerDay: 5 }, pause: pause(20 * S, 8 * S, 90 * S) },
  comment: { perHour: 4, perDay: 15, ramp: { initial: 3, stepPerDay: 1 }, pause: pause(60 * S, 25 * S, 240 * S) },
  dm_new: { perHour: 5, perDay: 35, ramp: { initial: 10, stepPerDay: 1 }, pause: pause(90 * S, 40 * S, 360 * S) },
  dm_reply: { perHour: 15, perDay: 80, pause: pause(90 * S, 30 * S, 360 * S) },
};

/**
 * Classes que somam num orçamento só (sessão 2.6): o governador conta as licenças de todas as classes do grupo contra os tetos
 * (por hora e o do dia, com a rampa) da classe capsOf. page_view e direct_call juntos nunca passam do que uma pessoa faria
 * abrindo páginas.
 */
export const SHARED_BUDGETS: readonly Readonly<{ classes: readonly Classes[]; capsOf: Classes }>[] = [
  { classes: ['page_view', 'direct_call'], capsOf: 'page_view' },
];

/** Pausa longa ocasional, somada ao intervalo humano: com esta probabilidade por ação. Curta, para lotes grandes não demorarem. */
export const LONG_PAUSE: Readonly<{ probability: number; spec: DelaySpec }> = { probability: 0.02, spec: pause(40 * S, 15 * S, 2 * MIN) };

/** Blocos de uso: quanto dura um bloco de atividade e o descanso entre blocos. */
export const USAGE_BLOCKS: Readonly<{ block: DelaySpec; break: DelaySpec }> = {
  block: pause(45 * MIN, 25 * MIN, 75 * MIN, 0.35),
  break: pause(5 * MIN, 2 * MIN, 10 * MIN),
};

/** Disjuntor: prazo = min(maxHours, baseHours + stepHours x (aberturas em repeatWindowDays - 1)). */
export const BREAKER_DEFAULTS: Readonly<{ baseHours: number; stepHours: number; maxHours: number; repeatWindowDays: number }> = {
  baseHours: 24,
  stepHours: 12,
  maxHours: 48,
  repeatWindowDays: 30,
};

/**
 * Tetos absolutos por classe: a extensão os aplica por conta própria (para o caso de o daemon errar) e a config do daemon não
 * aceita teto acima deles. Leitura com folga sobre os padrões (para o config.json poder subir); ações em cerca de 2x.
 */
export const LOCAL_HARD_CAPS: Readonly<Record<Classes, Readonly<HardCap>>> = {
  page_view: { perHour: 450, perDay: 4_500 },
  list_scroll: { perHour: 1_500, perDay: 15_000 },
  direct_call: { perHour: 40, perDay: 200 },
  follow: { perHour: 16, perDay: 80 },
  like: { perHour: 30, perDay: 200 },
  comment: { perHour: 8, perDay: 30 },
  dm_new: { perHour: 10, perDay: 70 },
  dm_reply: { perHour: 30, perDay: 160 },
};

/** Teto do maxScrolls de um job 'posts' (list_posts): 200 posts com kind all precisam de umas 80 rolagens. */
export const POSTS_MAX_SCROLLS = 150;

/**
 * Teto do maxScrolls de um job 'search' (ig_search, sessão 2.4): a página de resultados traz 24 mídias por rolagem (2 passos
 * de roda); 200 reels de uma palavra pedem umas 9 rolagens, e kind posts numa palavra (quase só reels) rola mais para achar poucos.
 */
export const SEARCH_MAX_SCROLLS = 40;

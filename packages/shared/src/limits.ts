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
  /**
   * Intervalo humano antes de uma ação desta classe (desde a última ação de qualquer classe). Com burst, é o intervalo dentro
   * de uma rajada.
   */
  pause: DelaySpec;
  /**
   * Rajadas (sessão 2.9): com esta chance por ação o intervalo sai de stop (uma parada entre rajadas) em vez de pause; o
   * tamanho da rajada fica geométrico (média 1 / stopChance ações). Ausente = um intervalo só (pause).
   */
  burst?: { stopChance: number; stop: DelaySpec };
  /** Pausa longa ocasional desta classe; ausente = a global (LONG_PAUSE). */
  longPause?: { probability: number; spec: DelaySpec };
}

/**
 * Orçamentos e pausas padrão do governador, por classe. Leitura (page_view, list_scroll) no ritmo de uma pessoa rápida (decisão
 * do usuário em 22/12/2026, depois da run /viral da sessão 3.3 bater o teto de 80 page_view/h; tetos dobrados de novo no mesmo
 * dia, 600/h e 1800/h, para runs de milhares de posts: os tetos antigos, 80/h e 150/h
 * com pausas de 8 s e 4 s, eram mais lentos que uma pessoa real).
 *
 * Rajadas na leitura (decisão de 22/12/2026, sessão 2.9): a pessoa rápida rola várias vezes em seguida e de vez em quando para.
 * pause é o intervalo dentro da rajada; com a chance burst.stopChance o intervalo é uma parada (burst.stop). page_view: 2,2 s
 * (1–8 s) na rajada, parada de 5 s (2,5–15 s) com chance 0,2; list_scroll: 0,6 s (0,25–2 s) na rajada, parada de 2,5 s
 * (1,2–8 s) com chance 0,15. Pausa longa da leitura própria, 1% das ações, 8 s a 60 s (mediana 20 s): a global (2%, 15 s a
 * 2 min) custava, medida no log de auditoria, uns 0,9 s por ação de leitura, quase o intervalo inteiro de um list_scroll.
 * Intervalo médio (rajadas e paradas): uns 3,1 s no page_view e 1,0 s no list_scroll; com a pausa longa, 3,4 s e 1,2 s (no
 * commit 929a515, com medianas de 3 s e 1,2 s e a pausa longa global, eram uns 4,3 s e 2,3 s). Medianas agora: uns 2,5 s e
 * 0,7 s. Ações e chamada direta: sem rajada, com a pausa longa global. Antes: no nível de um usuário pesado
 * (decisão do usuário em 19/12/2026: 200 posts de vários criadores por dia; 200 posts de um criador ≈ 80 rolagens, uns 6 a 8
 * min). Ações seguem conservadoras. Chamada direta (sessão 2.6): **desligada por padrão** (teto 0; decisão de 19/12/2026, revisão
 * da execução 4): o pedido refeito repete o contador __req e os campos do modelo, um rastro que nenhum navegador deixa, e ela
 * quase nunca se aplica (precisa de um modelo vivo). get_post lê pela tela. Religar só depois da sessão 2.8 e por decisão do
 * usuário (config.json), começando em poucas por hora e 20 por dia, com pausa mais longa que a de uma pessoa.
 */
export const GOVERNOR_CLASS_DEFAULTS: Readonly<Record<Classes, Readonly<ClassLimits>>> = {
  page_view: {
    perHour: 600, perDay: 6_000, pause: pause(2.2 * S, 1 * S, 8 * S),
    burst: { stopChance: 0.2, stop: pause(5 * S, 2.5 * S, 15 * S) },
    longPause: { probability: 0.01, spec: pause(20 * S, 8 * S, 60 * S) },
  },
  list_scroll: {
    perHour: 1_800, perDay: 18_000, pause: pause(0.6 * S, 0.25 * S, 2 * S),
    burst: { stopChance: 0.15, stop: pause(2.5 * S, 1.2 * S, 8 * S) },
    longPause: { probability: 0.01, spec: pause(20 * S, 8 * S, 60 * S) },
  },
  // Seguidores e seguindo (sessão 4.3): 500 pessoas por dia são umas 42 páginas de 12; a folga é para abrir a lista e para rolar de novo
  // o começo dela numa retomada. Ritmo de quem lê a lista: intervalo médio de uns 5 s, contra 1 s do list_scroll.
  connections_scroll: {
    perHour: 30, perDay: 60, pause: pause(3 * S, 1.5 * S, 10 * S),
    burst: { stopChance: 0.25, stop: pause(8 * S, 4 * S, 30 * S) },
    longPause: { probability: 0.03, spec: pause(40 * S, 15 * S, 2 * MIN) },
  },
  direct_call: { perHour: 0, perDay: 0, pause: pause(15 * S, 6 * S, 60 * S) },
  follow: { perHour: 8, perDay: 40, ramp: { initial: 10, stepPerDay: 2 }, pause: pause(20 * S, 8 * S, 90 * S) },
  like: { perHour: 15, perDay: 100, ramp: { initial: 20, stepPerDay: 5 }, pause: pause(20 * S, 8 * S, 90 * S) },
  comment: { perHour: 4, perDay: 15, ramp: { initial: 3, stepPerDay: 1 }, pause: pause(60 * S, 25 * S, 240 * S) },
  dm_new: { perHour: 5, perDay: 35, ramp: { initial: 10, stepPerDay: 1 }, pause: pause(90 * S, 40 * S, 360 * S) },
  dm_reply: { perHour: 15, perDay: 80, pause: pause(90 * S, 30 * S, 360 * S) },
};

/**
 * Campanhas (sessão 6.2). CAMPAIGN_GAP: o intervalo entre um envio e o próximo, de todas as campanhas juntas, além da pausa e dos orçamentos de dm_new:
 * espalha as mensagens pelo dia. Sorteado: na maioria das vezes perto de 6 min (12 até 23/12/2026; o usuário achou demais). Quem limita quantas saem é dm_new, por hora
 * e por dia. CAMPAIGN_WARMUP_LEAD_MS: quanto tempo antes da DM vai o toque de aquecimento, no mínimo. CAMPAIGN_MAX_ATTEMPTS:
 * tentativas de uma mensagem que não saiu, com certeza, por algo da página; depois ela é pulada. CAMPAIGN_MAX_FAILS: destas seguidas, a campanha pausa.
 */
export const CAMPAIGN_GAP: DelaySpec = pause(6 * MIN, 2 * MIN, 25 * MIN);
export const CAMPAIGN_WARMUP_LEAD_MS = 30 * MIN;
export const CAMPAIGN_MAX_ATTEMPTS = 2;
export const CAMPAIGN_MAX_FAILS = 3;

/**
 * Classes que somam num orçamento só (sessão 2.6): o governador conta as licenças de todas as classes do grupo contra os tetos
 * (por hora e o do dia, com a rampa) da classe capsOf. page_view e direct_call juntos nunca passam do que uma pessoa faria
 * abrindo páginas.
 */
export const SHARED_BUDGETS: readonly Readonly<{ classes: readonly Classes[]; capsOf: Classes }>[] = [
  { classes: ['page_view', 'direct_call'], capsOf: 'page_view' },
];

/**
 * Pausa longa ocasional, somada ao intervalo humano: com esta probabilidade por ação. Curta, para lotes grandes não demorarem.
 * Vale para as classes sem longPause própria (ações e chamada direta; a leitura tem a sua, sessão 2.9).
 */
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
  page_view: { perHour: 900, perDay: 9_000 },
  list_scroll: { perHour: 3_000, perDay: 30_000 },
  connections_scroll: { perHour: 60, perDay: 120 },
  direct_call: { perHour: 40, perDay: 200 },
  follow: { perHour: 16, perDay: 80 },
  like: { perHour: 30, perDay: 200 },
  comment: { perHour: 8, perDay: 30 },
  dm_new: { perHour: 10, perDay: 70 },
  dm_reply: { perHour: 30, perDay: 160 },
};

/**
 * Teto do maxScrolls de um job 'posts' (list_posts): 200 posts com kind all precisam de umas 80 rolagens; 200 reels (kind reels)
 * numa conta cheia de carrosséis (razão 8 no profileMaxScrolls) pedem 80 da aba Reels mais 268 da grade mais 6 = 354 (sessão 3.4,
 * runs grandes; antes 150). O complemento para sozinho quando passa dos reels esperados, então o teto alto só vale onde precisa.
 */
export const POSTS_MAX_SCROLLS = 400;

/**
 * Teto do maxScrolls de um job 'search' (ig_search, sessão 2.4): a página de resultados traz 24 mídias por rolagem (2 passos
 * de roda); 200 reels de uma palavra pedem umas 9 rolagens, e kind posts numa palavra (quase só reels) rola mais para achar poucos.
 */
export const SEARCH_MAX_SCROLLS = 40;

/** Teto do maxScrolls de um job 'tagged' (get_tagged, sessão 4.4): 200 posts, 12 por página e no mínimo uma por rolagem, com folga. */
export const TAGGED_MAX_SCROLLS = 60;

/**
 * Tetos de um job 'similar' (similar_accounts, sessão 4.4): o total de contas do resultado e, na profundidade 2, os perfis de
 * 1º nível abertos (um page_view cada; cada página de perfil traz até ~80 sugeridas).
 */
export const SIMILAR_MAX_ACCOUNTS = 500;
export const SIMILAR_MAX_PROFILES = 20;

/**
 * Tetos dos jobs de comentários (sessão 4.1). get_comments: comentários de primeiro nível por post (10 por página, uma rolagem ou
 * duas cada), rolagens e comentários com as respostas abertas (um list_scroll por página de respostas, até REPLIES_MAX_PAGES do job 'comments'). engaged_audience: posts por conta (um page_view
 * cada) e comentários por post.
 */
export const COMMENTS_MAX_LIMIT = 1_000;
export const COMMENTS_MAX_SCROLLS = 250;
export const COMMENTS_MAX_THREADS = 100;
export const AUDIENCE_MAX_POSTS = 30;
export const AUDIENCE_MAX_PER_POST = 500;

/**
 * Tetos do job 'likers' (get_likers, sessão 4.2). O Instagram entrega a lista numa página só, de até 100 contas (visto ao vivo em
 * 2026-12-23): LIKERS_MAX_LIMIT tem folga para ele mudar. LIKERS_MAX_SCROLLS: rolagens por lista, até o fim dela, para ver se vem mais.
 */
export const LIKERS_MAX_LIMIT = 200;
export const LIKERS_MAX_SCROLLS = 10;

/**
 * Enriquecimento (enrich_users, sessão 4.5): perfis de pessoas de uma lista, um page_view cada. ENRICH_PER_DAY é um teto próprio nas
 * últimas 24 h, DENTRO do orçamento page_view (que continua valendo): 5% dele, porque abrir centenas de perfis de desconhecidos em
 * seguida não é o que uma pessoa faz ao ver conteúdo. Por usuário: config.json, governor.enrichPerDay (nunca acima do perDay de
 * page_view). ENRICH_MAX_PEOPLE: quantas pessoas do começo de uma lista um pedido considera.
 */
export const ENRICH_PER_DAY = 300;
export const ENRICH_MAX_PEOPLE = 1_000;

/**
 * Seguidores e seguindo (get_followers e get_following, sessão 4.3), decisão do usuário: pessoas por job e pessoas em 24 h, as duas listas
 * juntas. CONNECTIONS_PER_DAY conta as linhas que o Instagram entregou, repetidas também (rolar o começo de novo numa retomada conta), e
 * é um limite a mais: cada gesto ainda pede a licença connections_scroll. Por usuário: config.json, governor.connectionsPerDay, até
 * CONNECTIONS_HARD_PER_DAY. CONNECTIONS_PAGE: pessoas por página (12, visto). CONNECTIONS_FIRST_PAGE:
 * o que a abertura da lista pode trazer (a de um perfil limitado vem inteira numa resposta só, de 45 e 49, visto). Um gesto só sai se o
 * que ele pode trazer ainda cabe no teto.
 */
export const CONNECTIONS_MAX_LIMIT = 200;
export const CONNECTIONS_PER_DAY = 500;
export const CONNECTIONS_HARD_PER_DAY = 1_000;
export const CONNECTIONS_PAGE = 12;
export const CONNECTIONS_FIRST_PAGE = 50;

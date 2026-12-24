import { z } from 'zod';
import {
  DIRECT_CALL_KINDS, DIRECT_MEDIA_ID_PATTERN, IG_SHORTCODE_PATTERN, NET_FIELD_NAME_PATTERN, NET_HEADER_NAME_PATTERN, NET_REQUEST_NAMES_MAX, NET_TARGET_ID_PATTERN,
  NAVIGATE_MAX_TIMEOUT_MS, SCROLL_MAX_STEPS, SCROLL_MAX_TIMEOUT_MS, SCROLL_TARGETS, SEARCH_QUERY_FORBIDDEN, SEARCH_QUERY_MAX_CHARS,
  SEARCH_TYPE_MAX_TIMEOUT_MS, SEARCH_LINK_CLASSES, SEARCH_OPEN_AT, SEARCH_OPEN_DIAG_MAX, SEARCH_OPEN_HOWS, SEARCH_OPEN_MAX_TIMEOUT_MS,
  SEARCH_TARGET_NEAR_MAX_LEVELS, SEARCH_TARGET_ROLES, SEARCH_ROW_TAGS,
  CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_URL_CHARS, INSTAGRAM_URL_REGEX, NET_BATCH_MAX_BYTES, NET_DOC_ID_PATTERN, NET_FILTER_MAX_CHARS,
  NET_FRIENDLY_NAME_PATTERN, NET_METHOD_PATTERN, NET_RESPONSES_MAX_LIMIT, NET_WAIT_MAX_TIMEOUT_MS, PAGE_ID_PATTERN,
  CONNECTIONS_MAX_TIMEOUT_MS, CONNECTION_KINDS, IG_COMMENT_ID_PATTERN, LIKES_MAX_TIMEOUT_MS, REPLIES_MAX_TIMEOUT_MS,
  ACCOUNT_REASONS, IG_HANDLE_PATTERN, IG_USER_ID_PATTERN, NET_ENTRY_KINDS, PAGE_NOTICES,
} from './constants';
import { ACTION_CLASSES } from './actions';
import type { ActionClass } from './actions';
import { BLOCK_CODES, BLOCK_SOURCES } from './block';
import { navigableUrl } from './navigation';

/**
 * Nomes de todos os métodos do /rpc, num lugar só.
 * Uns o daemon resolve sozinho (ping), outros ele encaminha à extensão (ig_status, reload_extension).
 */
export const Method = {
  /** Resolvido pelo daemon: está no ar e a extensão está conectada? */
  ping: 'ping',
  /** Estado da aba do Instagram (encaminhado à extensão). */
  ig_status: 'ig_status',
  /** A extensão responde e se recarrega lendo os arquivos novos do disco (deploy:win). */
  reload_extension: 'reload_extension',
  /** Respostas capturadas na aba do Instagram depois de um cursor (encaminhado à extensão; sem tool MCP). */
  net_responses: 'net_responses',
  /** Espera a primeira resposta capturada que case com um filtro (encaminhado à extensão; sem tool MCP). */
  net_wait: 'net_wait',
  /** Leva a aba do Instagram a uma URL como pessoa: clica num link visível da SPA ou usa location (sem tool MCP). */
  navigate: 'navigate',
  /** Rola a página da aba do Instagram como pessoa (passos de roda), para a lista baixar a próxima página (sem tool MCP). */
  scroll: 'scroll',
  /**
   * Abre as respostas de um comentário do post aberto na aba (sessão 4.1): acha o comentário pelo link permanente dele, rola até o
   * botão "Ver N respostas" e clica nele, e só nele (nunca curtir, responder, seguir ou um link). Um list_scroll. Sem tool MCP.
   */
  replies_open: 'replies_open',
  /**
   * Abre a lista de quem curtiu o post aberto na aba (sessão 4.2): clica na contagem de curtidas, ou no link "outras pessoas" quando o
   * criador esconde a contagem, e só nele (nunca no coração), e confere depois que o coração não mudou. Um list_scroll. Sem tool MCP.
   */
  likes_open: 'likes_open',
  /**
   * Abre a lista de seguidores ou de seguindo do perfil aberto na aba (sessão 4.3): clica no contador dela, e só nele (nunca num botão), e
   * confere depois que o botão de seguir não mudou e que o diálogo é o da lista. Um connections_scroll. Sem tool MCP.
   */
  connections_open: 'connections_open',
  /**
   * Digita um texto na caixa de busca da aba do Instagram como pessoa (clique, foco e uma tecla por vez), sem Enter e sem
   * abrir resultado; a página busca sozinha a cada tecla (sem tool MCP; sessão 2.4).
   */
  search_type: 'search_type',
  /**
   * Da caixa (texto já digitado por search_type) à página de resultados como pessoa: clica na sugestão que leva aos resultados
   * do texto exato ou aperta Enter na caixa; inspect só conta o que a tela oferece (sem tool MCP; sessão 2.7).
   */
  search_open: 'search_open',
  /**
   * Quais pedidos a chamada direta pode refazer agora (há modelo vivo da página neste documento); não toca no Instagram nem
   * gasta licença (encaminhado; sem tool MCP; sessão 2.6).
   */
  direct_status: 'direct_status',
  /**
   * Chamada direta (sessão 2.6): a aba refaz, de dentro da página, um pedido que a página mesma fez (mesmos cabeçalhos e
   * corpo; só o alvo muda). Licença direct_call do governador e da guarda local; resposta suspeita abre o disjuntor na hora.
   * Sem tool MCP: quem usa é o job 'post'.
   */
  direct_call: 'direct_call',
  /** Estado do disjuntor (resolvido pelo daemon; usado pela CLI pnpm breaker). */
  breaker_status: 'breaker_status',
  /**
   * Reset manual do disjuntor: SÓ para a CLI do usuário (pnpm breaker reset, que exige um terminal e uma confirmação
   * digitada). Nenhuma tool MCP chama ou expõe este método.
   */
  breaker_reset: 'breaker_reset',
  /** Limpa o bloqueio local da extensão (encaminhado; só o breaker_reset do daemon chama). */
  local_guard_reset: 'local_guard_reset',
  /** Uso e o que falta de cada orçamento, horário ativo, descanso e disjuntor (resolvido pelo daemon; tool ig_limits). */
  limits: 'limits',
  // Jobs (sessão 1.5), resolvidos pelo daemon. job_start não tem tool MCP própria (get_profile começa o tipo 'profile').
  /** Cria um job na fila (tipo e params). */
  job_start: 'job_start',
  /** Um job: status, progresso, resumo, contagens e amostra; wait_s espera mudar (tool get_job). */
  job_get: 'job_get',
  /** Jobs mais novos primeiro (tool list_jobs). */
  job_list: 'job_list',
  /** Cancela um job (tool cancel_job). */
  job_cancel: 'job_cancel',
  /** Retoma um job pausado do cursor salvo; recusa com o disjuntor aberto (tool resume_job). */
  job_resume: 'job_resume',
  // Leitura (sessão 2.1), resolvidos pelo daemon só sobre o banco (não tocam no Instagram).
  /** Perfis pedidos: a última consulta de cada handle e o usuário do banco (tool get_profile). */
  profile_get: 'profile_get',
  /** Posts do resultado de um job 'posts' ou 'tagged', lidos do banco agora (tools list_posts, sessão 2.2, e get_tagged, 4.4). */
  posts_list: 'posts_list',
  /** Posts pedidos por shortcode: a última consulta de cada um e o post do banco, com comentários (tool get_post; sessão 2.3). */
  post_get: 'post_get',
  /** Uma busca gravada (a linha e os resultados em ordem), só do banco (tool ig_search; sessão 2.4). */
  search_get: 'search_get',
  /** Buscas gravadas, mais novas primeiro, por tipo, texto e kind (tool ig_search: cache e histórico; sessão 2.4). */
  search_list: 'search_list',
  // Contas parecidas (sessão 4.4), resolvido pelo daemon só sobre o banco.
  /** As contas do resultado de um job 'similar', com a origem de cada uma (tool similar_accounts). */
  similar_list: 'similar_list',
  // Comentários (sessão 4.1), resolvido pelo daemon só sobre o banco.
  /** Os comentários ou as pessoas do resultado de um job 'comments' ou 'audience' (tools get_comments e engaged_audience). */
  comments_list: 'comments_list',
  // Curtidas (sessão 4.2), resolvido pelo daemon só sobre o banco.
  /** As pessoas do resultado de um job 'likers' (tool get_likers). */
  likers_list: 'likers_list',
  // Seguidores e seguindo (sessão 4.3), resolvido pelo daemon só sobre o banco.
  /** As pessoas do resultado de um job 'followers' ou 'following' e o teto diário (tools get_followers e get_following). */
  connections_list: 'connections_list',
  // Pessoas de uma lista (sessão 4.5), resolvidos pelo daemon.
  /**
   * O que já foi lido e o que falta dos perfis de uma lista (job, handles ou lista salva) e o teto diário do enriquecimento; com start,
   * começa os jobs 'profile' dos que faltam (tool enrich_users).
   */
  people_enrich: 'people_enrich',
  /** Filtra e pontua as pessoas de uma lista, só com o banco, e salva as que passaram (tool filter_users). */
  people_filter: 'people_filter',
  /** Uma página de uma lista salva por people_filter, só do banco (tool filter_users com list_id). */
  people_list: 'people_list',
  // Leads (sessão 5.1), resolvido pelo daemon só sobre o banco e os arquivos de resultado dos jobs.
  /** Apaga os leads frios (com apply) ou só conta quantos apagaria (pnpm -s insta retention; sem tool). */
  leads_retention: 'leads_retention',
  // Tools de leads (sessão 5.2), resolvidos pelo daemon só sobre o banco (leads_export grava também o CSV).
  /** Salva as pessoas de um job, de um filtro ou de handles como leads, com a origem de cada uma, numa lista nomeada (tool save_leads). */
  leads_save: 'leads_save',
  /** Leads por status, etiqueta e lista, com contagens (tool list_leads). */
  leads_list: 'leads_list',
  /** A ficha de um lead (tool lead). */
  leads_get: 'leads_get',
  /** Etiquetas, uma nota ou o status de um lote de leads (tools tag_lead, note_lead e set_status). */
  leads_update: 'leads_update',
  /** Grava uma lista de leads em CSV, fora de qualquer repositório (tool export_leads, pnpm -s insta export-leads). */
  leads_export: 'leads_export',
  // Mensagens a enviar (sessão 6.1), resolvidos pelo daemon só sobre o banco. Aprovar é do usuário: nenhuma tool chama outbound_approve (a de campanha, 6.2, exige o que foi mostrado).
  /** Guarda uma DM ou um comentário como rascunho (tools draft_dm e engage). */
  outbound_create: 'outbound_create',
  outbound_get: 'outbound_get',
  /** Troca o texto; uma aprovação que havia deixa de valer. */
  outbound_edit: 'outbound_edit',
  /** Grava quem aprovou, quando e exatamente que texto para que pessoa (pnpm -s insta approve). */
  outbound_approve: 'outbound_approve',
  outbound_cancel: 'outbound_cancel',
  /** Desfaz uma aprovação ou uma desistência do usuário, enquanto nada saiu: volta a rascunho (página de revisão, sessão 6.4). */
  outbound_reopen: 'outbound_reopen',
  /** O usuário diz se uma mensagem uncertain foi ou não (pnpm -s insta resolve). */
  outbound_resolve: 'outbound_resolve',
  // Campanhas (sessão 6.2), resolvidos pelo daemon; só campaign_create pergunta algo à aba (a conta ativa). Quem envia é o agendador, por jobs 'outbound'.
  /** Junta os leads, o texto-base e a conta (tool create_campaign). */
  campaign_create: 'campaign_create',
  /** Guarda o texto de cada lead como rascunho (tool write_messages). */
  campaign_write: 'campaign_write',
  /** Grava a aprovação que o usuário deu ao que foi mostrado (tool approve_messages). */
  campaign_approve: 'campaign_approve',
  /** Uma campanha de follow-up: quem recebeu a primeira mensagem de outra e não respondeu (tool create_follow_up, sessão 6.5). */
  campaign_follow_up: 'campaign_follow_up',
  /** Enviados, respostas e conversões, por campanha, origem e texto-base; só contas (tool campaign_report, sessão 6.5). */
  campaign_report: 'campaign_report',
  /** O estado de uma campanha e uma página dos leads dela (tool campaign_status). */
  campaign_get: 'campaign_get',
  campaign_list: 'campaign_list',
  /** Pausa ou, com end, encerra. */
  campaign_pause: 'campaign_pause',
  campaign_resume: 'campaign_resume',
  // Inbox e respostas (sessão 6.3). O que uma conversa diz fica na memória do daemon, nunca no banco.
  /** O que um job 'inbox' leu, da memória (tool check_inbox). */
  inbox_get: 'inbox_get',
  /** As respostas destas conversas já foram mostradas ao usuário: não são mais novas. */
  inbox_shown: 'inbox_shown',
  /** Começa um job 'thread' para ler uma conversa (tool read_thread). */
  thread_start: 'thread_start',
  /** O que um job 'thread' leu, da memória (tool read_thread). */
  thread_get: 'thread_get',
  /** Os motivos de supressão de uma pessoa (pnpm -s insta suppress e unsuppress). */
  suppression_get: 'suppression_get',
  /** Põe uma pessoa na supressão e cancela o que esperava por ela (tool suppress, pnpm -s insta suppress). */
  suppression_add: 'suppression_add',
  /** Tira uma pessoa da supressão. Nenhuma tool chama: é do usuário, num terminal (pnpm -s insta unsuppress). */
  suppression_remove: 'suppression_remove',
  // Página de revisão (sessão 6.4).
  /** Quem abriu a página (pnpm review) diz, de tempo em tempo, que ela continua aberta: só assim ela ganha uma sessão. */
  review_hold: 'review_hold',
  // Escrever e agir na aba (sessão 6.1): só os jobs 'outbound' e 'engage' os chamam.
  /** Escreve a mensagem na caixa já aberta e, se for um envio, confere tudo de novo, envia e confirma. Uma licença dm_new, dm_reply ou comment. */
  outbound_write: 'outbound_write',
  /** Abre a conversa com alguém, pelo perfil aberto ou pelo diálogo Nova mensagem. Um page_view. */
  thread_open: 'thread_open',
  /** Segue ou deixa de seguir o perfil aberto. Uma licença follow. */
  follow_set: 'follow_set',
  /** Curte ou descurte o post aberto. Uma licença like. */
  like_set: 'like_set',
  // Só do daemon para a extensão: não estão no registro do /rpc, então ninguém manda digitar ou enviar por fora de outbound_write.
  box_type: 'box_type',
  box_submit: 'box_submit',
  // Download de mídia (sessão 3.1), resolvido pelo daemon só sobre o banco (o cursor do job): não toca no Instagram nem no CDN.
  /** O resultado por post de um job 'download': status, código, pasta e arquivos (tool download_media). */
  download_list: 'download_list',
  // Exportação para o video-script (sessão 3.2), resolvida pelo daemon: lê só o banco e a biblioteca, grava só na pasta do
  // video-script da config. Não toca no Instagram nem no CDN.
  /** Grava posts e contas do banco (e a mídia já baixada) na biblioteca do video-script (tool export_to_video_script, pnpm insta export). */
  video_script_export: 'video_script_export',
} as const;
export type MethodName = (typeof Method)[keyof typeof Method];

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(Method, name);
}

/** Métodos sem parâmetros: aceita ausente ou objeto vazio. */
export const noParamsSchema = z.object({}).strict();

// ping (daemon) -----------------------------------------------------------------
export const pingResultSchema = z.object({
  pong: z.literal(true),
  protocolVersion: z.string(),
  extensionConnected: z.boolean(),
});
export type PingResult = z.infer<typeof pingResultSchema>;

// ig_status ---------------------------------------------------------------------
/** URL da aba do Instagram. Só a URL (nunca conteúdo da página) e só de instagram.com. */
export const igUrlSchema = z.string().max(2_048).regex(INSTAGRAM_URL_REGEX, 'URL fora do instagram.com');

/** Sinal de bloqueio sem hora (a hora é de quem recebe). */
export const blockSignalSchema = z.object({ code: z.enum(BLOCK_CODES), source: z.enum(BLOCK_SOURCES) });

/** Estado do disjuntor, calculado pelo daemon (sem conteúdo: código, origem e horários). */
export const breakerSnapshotSchema = z.object({
  open: z.boolean(),
  code: z.enum(BLOCK_CODES).optional(),
  source: z.enum(BLOCK_SOURCES).optional(),
  /** Quando abriu (epoch ms). */
  openedAt: z.number().int().nonnegative().optional(),
  /** Quando fecha sozinho (epoch ms). */
  closesAt: z.number().int().nonnegative().optional(),
});
export type BreakerSnapshot = z.infer<typeof breakerSnapshotSchema>;

/**
 * Conta ativa na aba (sessão 1.6): id pelo cookie ds_user_id, handle pelo link Perfil da barra lateral (null se o link não
 * foi achado), conferidos com o data.viewer das respostas desta página quando houver. Dado local: só no banco e na
 * resposta da tool, nunca em log nem na auditoria.
 */
export const activeAccountSchema = z.object({
  id: z.string().regex(IG_USER_ID_PATTERN),
  handle: z.string().regex(IG_HANDLE_PATTERN).nullable(),
  /** Uma resposta desta página trouxe data.viewer com o mesmo id. */
  viewerChecked: z.boolean(),
});
export type ActiveAccount = z.infer<typeof activeAccountSchema>;

/** O que a extensão responde a ig_status. Campos desconhecidos são descartados. */
export const igTabStatusSchema = z.object({
  tabOpen: z.boolean(),
  loggedIn: z.boolean(),
  /** URL atual da aba do Instagram; null sem aba. */
  url: igUrlSchema.nullable(),
  /** A aba está visível (não minimizada nem em segundo plano: timers e desenho normais). */
  visible: z.boolean(),
  /** Sinal de bloqueio na tela ou na URL da aba, visto agora pelo content script (o daemon abre o disjuntor). */
  block: blockSignalSchema.optional(),
  /**
   * Conta ativa (sessão 1.6). null = não legível (o motivo em accountReason). Ausente = extensão anterior à 1.6 (não sabe
   * ler a conta).
   */
  account: activeAccountSchema.nullable().optional(),
  /** Por que account é null, ou por que account.handle é null. */
  accountReason: z.enum(ACCOUNT_REASONS).optional(),
  /**
   * Aviso de página visto agora (sessão 2.1): 'unavailable' = "Esta página não está disponível" (perfil inexistente; desde a
   * 2.3 também procurado em página de post ou reel). Só o
   * tipo, nunca o texto. Ausente = nenhum aviso, ou extensão anterior à 2.1. Valor desconhecido (aviso de uma extensão mais
   * nova) é descartado: um daemon mais velho nunca falha o ig_status por ele.
   */
  pageNotice: z.enum(PAGE_NOTICES).optional().catch(undefined),
});
export type IgTabStatus = z.infer<typeof igTabStatusSchema>;

/** Resultado de ig_status no /rpc: o estado da aba, se a extensão está conectada e o disjuntor (mesmo sem extensão). */
export const igStatusResultSchema = igTabStatusSchema.omit({ block: true }).extend({
  extensionConnected: z.boolean(),
  breaker: breakerSnapshotSchema,
});
export type IgStatusResult = z.infer<typeof igStatusResultSchema>;

// reload_extension --------------------------------------------------------------
export const reloadExtensionResultSchema = z.object({ reloading: z.literal(true) });
export type ReloadExtensionResult = z.infer<typeof reloadExtensionResultSchema>;

// Captura de rede: net_responses e net_wait ------------------------------------------------------------------------
// O corpo é conteúdo do Instagram (dado não confiável). Nunca vai para log; só o código que pediu o lê.

/** fetch e xhr: rede (hook do main world); embedded: JSON embutido no HTML da carga do zero (content script, sessão 1.6). */
export const netKindSchema = z.enum(NET_ENTRY_KINDS);
const pageIdSchema = z.string().regex(PAGE_ID_PATTERN);
const seqSchema = z.number().int().nonnegative();

/**
 * Só os NOMES do que a página pôs no pedido (sessão 2.6, T1): cabeçalhos (minúsculas, ordenados), campos do corpo urlencoded e
 * chaves de primeiro nível de variables (GraphQL), na ordem em que vieram. Nunca valores.
 */
export const netRequestNamesSchema = z.object({
  headers: z.array(z.string().regex(NET_HEADER_NAME_PATTERN)).max(NET_REQUEST_NAMES_MAX),
  fields: z.array(z.string().regex(NET_FIELD_NAME_PATTERN)).max(NET_REQUEST_NAMES_MAX).optional(),
  variables: z.array(z.string().regex(NET_FIELD_NAME_PATTERN)).max(NET_REQUEST_NAMES_MAX).optional(),
}).strict();
export type NetRequestNames = z.infer<typeof netRequestNamesSchema>;

/** Uma resposta capturada. seq cresce a cada entrada guardada na página (pageId); body é o texto da resposta. */
export const netEntrySchema = z.object({
  seq: z.number().int().positive(),
  kind: netKindSchema,
  method: z.string().regex(NET_METHOD_PATTERN),
  /** URL como a página pediu, resolvida contra a origem. */
  url: z.string().max(CAPTURE_MAX_URL_CHARS).regex(INSTAGRAM_URL_REGEX),
  status: z.number().int().min(0).max(999),
  docId: z.string().regex(NET_DOC_ID_PATTERN).optional(),
  friendlyName: z.string().regex(NET_FRIENDLY_NAME_PATTERN).optional(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative(),
  body: z.string().max(CAPTURE_MAX_BODY_CHARS),
  /** De qual conta é a resposta (sessão 4.4): só nas consultas de NET_TARGET_VARIABLES. Ausente = outra consulta ou extensão anterior. */
  targetId: z.string().regex(NET_TARGET_ID_PATTERN).optional(),
  /** Nomes do pedido (sessão 2.6; só rede: fetch e xhr). Ausente = entrada embutida ou extensão anterior à 2.6. */
  request: netRequestNamesSchema.optional(),
}).refine((e) => e.endedAt >= e.startedAt, 'endedAt antes de startedAt');
export type NetEntry = z.infer<typeof netEntrySchema>;

/** Contadores do buffer da aba (desde que a página abriu). */
export const netStatsSchema = z.object({
  /** Entradas no buffer agora e a soma dos seus tamanhos (bytes UTF-8 do JSON de cada entrada). */
  count: seqSchema,
  bytes: seqSchema,
  /** Descartadas por teto (as mais antigas saem para caber as novas). */
  dropped: seqSchema,
  /** Recusadas por serem maiores que o teto de uma entrada. */
  rejected: seqSchema,
  /** Puladas pelo hook (corpo grande demais, já consumido ou URL longa demais). */
  skipped: seqSchema,
  /** Mensagens do main world fora do formato (descartadas). */
  invalid: seqSchema,
});
export type NetStats = z.infer<typeof netStatsSchema>;

function compiles(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** Filtro de espera. Todos os campos presentes precisam casar; filtro vazio casa com qualquer resposta. */
export const netFilterSchema = z
  .object({
    /** Prefixo do pathname (ex.: /api/v1/users/). */
    path: z.string().min(1).max(NET_FILTER_MAX_CHARS).startsWith('/').optional(),
    /** Expressão regular testada contra o pathname. */
    pathRegex: z.string().min(1).max(NET_FILTER_MAX_CHARS).refine(compiles, 'regex inválida').optional(),
    docId: z.string().regex(NET_DOC_ID_PATTERN).optional(),
    friendlyName: z.string().regex(NET_FRIENDLY_NAME_PATTERN).optional(),
    /** Método HTTP (maiúsculas ou minúsculas). */
    method: z.string().regex(/^[A-Za-z]{1,16}$/).transform((m) => m.toUpperCase()).optional(),
    kind: netKindSchema.optional(),
  })
  .strict();
export type NetFilter = z.infer<typeof netFilterSchema>;

/** Cursor: entradas com seq > afterSeq. pageId de outra página (navegação completa) zera o cursor. */
export const netResponsesParamsSchema = z
  .object({
    afterSeq: seqSchema.optional(),
    pageId: pageIdSchema.optional(),
    limit: z.number().int().min(1).max(NET_RESPONSES_MAX_LIMIT).optional(),
    maxBytes: z.number().int().min(1).max(NET_BATCH_MAX_BYTES).optional(),
  })
  .strict();
export type NetResponsesParams = z.infer<typeof netResponsesParamsSchema>;

export const netResponsesResultSchema = z.object({
  pageId: pageIdSchema,
  entries: z.array(netEntrySchema).max(NET_RESPONSES_MAX_LIMIT),
  /** Cursor para a próxima chamada (afterSeq). */
  nextSeq: seqSchema,
  /** Ficaram entradas depois deste lote (limite de quantidade ou de bytes). */
  truncated: z.boolean(),
  /** Entradas entre o cursor e a primeira devolvida que já tinham saído do buffer. */
  missed: seqSchema,
  stats: netStatsSchema,
});
export type NetResponsesResult = z.infer<typeof netResponsesResultSchema>;

export const netWaitParamsSchema = z
  .object({
    filter: netFilterSchema,
    /** Prazo total (inclui achar a aba); padrão NET_WAIT_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(NET_WAIT_MAX_TIMEOUT_MS).optional(),
    /** Sem afterSeq: só respostas que chegarem depois do início da espera. */
    afterSeq: seqSchema.optional(),
    pageId: pageIdSchema.optional(),
  })
  .strict();
export type NetWaitParams = z.infer<typeof netWaitParamsSchema>;

export const netWaitResultSchema = z.object({
  pageId: pageIdSchema,
  entry: netEntrySchema,
});
export type NetWaitResult = z.infer<typeof netWaitResultSchema>;

// navigate ----------------------------------------------------------------------------------------------------------

/** URL de destino: só https://www.instagram.com/..., fora de NAVIGATE_BLOCKED_PATHS. */
export const navigateUrlSchema = z.string().max(2_048).refine((u) => navigableUrl(u) !== null, 'URL fora do Instagram ou bloqueada');

export const navigateParamsSchema = z
  .object({
    url: navigateUrlSchema,
    /** Prazo total; padrão NAVIGATE_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(NAVIGATE_MAX_TIMEOUT_MS).optional(),
    /**
     * true (sessão 4.1): sempre uma carga nova da página, como digitar o endereço: nunca clica num link da SPA e recarrega se a aba já
     * está lá. Um post aberto assim traz os comentários numa forma só (lista com rolagem), nunca no modal.
     */
    load: z.literal(true).optional(),
  })
  .strict();
export type NavigateParams = z.infer<typeof navigateParamsSchema>;

export const navigateMethodSchema = z.enum(['click', 'location', 'already']);

export const navigateResultSchema = z.object({
  /** click: link visível da SPA; location: location.assign (página nova); already: a aba já estava no destino. */
  method: navigateMethodSchema,
  /** Da ação (clique ou location) até chegar, sem as pausas. */
  ms: z.number().int().nonnegative(),
  /** Tudo, com a escolha da aba e as pausas. */
  totalMs: z.number().int().nonnegative(),
  /** Página onde chegou (cursor da captura: net_responses/net_wait com este pageId). */
  pageId: pageIdSchema,
});
export type NavigateResult = z.infer<typeof navigateResultSchema>;

// scroll (sessão 2.2) -----------------------------------------------------------------------------------------------

/** Lista rolada: só o tipo (auditoria do list_scroll), nunca a URL ou o handle. */
export const scrollTargetSchema = z.enum(SCROLL_TARGETS);

export const scrollParamsSchema = z
  .object({
    target: scrollTargetSchema,
    /** Passos de rolagem (700 a 1000 px cada); padrão 1. */
    steps: z.number().int().min(1).max(SCROLL_MAX_STEPS).optional(),
    /** Prazo total; padrão SCROLL_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(SCROLL_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type ScrollParams = z.infer<typeof scrollParamsSchema>;

export const scrollResultSchema = z.object({
  /** Página rolada (cursor da captura: net_responses/net_wait com este pageId). */
  pageId: pageIdSchema,
  /** Pixels efetivamente rolados (diferença de scrollY; 0 = não andou, negativo se a página voltou). */
  moved: z.number().int(),
  /** Chegou ao fim do documento (scrollY + altura da janela >= altura do documento - uma margem pequena). */
  atBottom: z.boolean(),
  /** A aba estava visível (ativa numa janela não minimizada e a página visível): aba escondida pode não carregar mais. */
  visible: z.boolean(),
  /** Passos feitos (menos que os pedidos quando chegou ao fim antes ou o prazo apertou). */
  steps: z.number().int().min(0).max(SCROLL_MAX_STEPS),
  /** Tudo, com a escolha da aba e as pausas. */
  ms: z.number().int().nonnegative(),
});
export type ScrollResult = z.infer<typeof scrollResultSchema>;

// replies_open (sessão 4.1) -----------------------------------------------------------------------------------------

export const repliesOpenParamsSchema = z
  .object({
    /** O post aberto na aba (/p/<shortcode>/): outra página = WRONG_PAGE. */
    shortcode: z.string().max(64).regex(IG_SHORTCODE_PATTERN),
    /** O comentário de primeiro nível cujas respostas abrir. */
    commentId: z.string().regex(IG_COMMENT_ID_PATTERN),
    /** Prazo total; padrão REPLIES_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(REPLIES_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type RepliesOpenParams = z.infer<typeof repliesOpenParamsSchema>;

export const repliesOpenResultSchema = z.object({
  /** Página onde clicou (cursor da captura para as respostas). */
  pageId: pageIdSchema,
  /** A aba estava visível. */
  visible: z.boolean(),
  /** Tudo, com a escolha da aba e as pausas. */
  ms: z.number().int().nonnegative(),
});
export type RepliesOpenResult = z.infer<typeof repliesOpenResultSchema>;

// likes_open (sessão 4.2) -------------------------------------------------------------------------------------------

export const likesOpenParamsSchema = z
  .object({
    /** O post aberto na aba (/p/<shortcode>/): outra página = WRONG_PAGE. */
    shortcode: z.string().max(64).regex(IG_SHORTCODE_PATTERN),
    /** Prazo total; padrão LIKES_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(LIKES_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type LikesOpenParams = z.infer<typeof likesOpenParamsSchema>;

/** Página onde clicou (cursor da captura para a lista), aba visível e o tempo todo. */
export const likesOpenResultSchema = repliesOpenResultSchema;
export type LikesOpenResult = z.infer<typeof likesOpenResultSchema>;

// connections_open (sessão 4.3) -------------------------------------------------------------------------------------

export const connectionsOpenParamsSchema = z
  .object({
    /** O perfil aberto na aba (/<handle>/), em minúsculas: outra página = WRONG_PAGE. */
    handle: z.string().regex(IG_HANDLE_PATTERN).transform((h) => h.toLowerCase()),
    list: z.enum(CONNECTION_KINDS),
    /** A contagem do perfil na resposta do Instagram: um contador que mostra o número inteiro precisa mostrar este. */
    count: z.number().int().nonnegative(),
    /** Prazo total; padrão CONNECTIONS_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(CONNECTIONS_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type ConnectionsOpenParams = z.infer<typeof connectionsOpenParamsSchema>;

/** Página onde clicou (cursor da captura para a lista), aba visível e o tempo todo. */
export const connectionsOpenResultSchema = repliesOpenResultSchema;
export type ConnectionsOpenResult = z.infer<typeof connectionsOpenResultSchema>;

// search_type (sessão 2.4) -----------------------------------------------------------------------------------------

/**
 * Texto da busca: sem os espaços das pontas, 1 a SEARCH_QUERY_MAX_CHARS caracteres, sem caracteres de controle nem quebras
 * de linha (conferidos antes de cortar as pontas: "abc" seguido de quebra de linha é recusado). Conteúdo do usuário: nunca
 * vai para log nem auditoria.
 */
export const searchQuerySchema = z
  .string()
  .max(SEARCH_QUERY_MAX_CHARS * 4)
  .refine((s) => !SEARCH_QUERY_FORBIDDEN.test(s), 'caractere de controle ou quebra de linha')
  .trim()
  .min(1)
  .max(SEARCH_QUERY_MAX_CHARS);

export const searchTypeParamsSchema = z
  .object({
    query: searchQuerySchema,
    /** Prazo total; padrão SEARCH_TYPE_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(SEARCH_TYPE_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type SearchTypeParams = z.infer<typeof searchTypeParamsSchema>;

const diagCount = z.number().int().min(0).max(1_000);

/** Diagnóstico da digitação (só contagens e sim/não, nunca texto da página), para conferir ao vivo como a caixa reagiu. */
export const searchTypeDiagSchema = z.object({
  /** Inputs que casaram com o seletor searchInput. */
  candidates: diagCount,
  /** Desses, os desenhados com o centro na janela. */
  visibleCandidates: diagCount,
  /** document.elementFromPoint achou algum elemento no centro do input. */
  pointHit: z.boolean(),
  /** O clique foi no elemento que cobre o input (não no próprio input). */
  clickedCover: z.boolean(),
  /** O elemento no ponto não tinha relação com a caixa (ou estava num link): o clique foi no próprio input. */
  pointForeign: z.boolean(),
  /** O foco chegou a um input depois do clique (sem chamar focus()). */
  focusedByClick: z.boolean(),
  /** Foi preciso chamar focus() no input. */
  focusCalled: z.boolean(),
  /** O input digitado casa com o seletor searchInput. */
  activeMatched: z.boolean(),
  /** O input digitado não é o elemento medido antes do clique (a caixa trocou de input ao abrir). */
  inputSwapped: z.boolean(),
});
export type SearchTypeDiag = z.infer<typeof searchTypeDiagSchema>;

export const searchTypeResultSchema = z.object({
  /** Página onde digitou (cursor da captura: net_responses/net_wait com este pageId). */
  pageId: pageIdSchema,
  /** Teclas digitadas (caracteres do texto). */
  typed: z.number().int().min(0).max(SEARCH_QUERY_MAX_CHARS),
  /** Hora da última tecla (epoch ms, relógio da página): a resposta da busca vem depois dela. */
  lastKeyAt: z.number().int().nonnegative(),
  /** O input tinha o foco quando a digitação terminou. */
  focused: z.boolean(),
  /** A aba estava visível. */
  visible: z.boolean(),
  /** Havia texto na caixa e ele foi apagado antes (selecionar tudo e Backspace). */
  cleared: z.boolean(),
  /** Tudo, com a escolha da aba e as pausas. */
  ms: z.number().int().nonnegative(),
  diag: searchTypeDiagSchema.optional(),
});
export type SearchTypeResult = z.infer<typeof searchTypeResultSchema>;

// search_open (sessão 2.7) -----------------------------------------------------------------------------------------

export const searchOpenHowSchema = z.enum(SEARCH_OPEN_HOWS);

export const searchOpenParamsSchema = z
  .object({
    /** O texto exato que search_type digitou (ex.: '#tag' ou 'umas palavras'): a caixa precisa estar com ele. */
    query: searchQuerySchema,
    how: searchOpenHowSchema,
    /** Prazo total; padrão SEARCH_OPEN_DEFAULT_TIMEOUT_MS. */
    timeoutMs: z.number().int().min(1).max(SEARCH_OPEN_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type SearchOpenParams = z.infer<typeof searchOpenParamsSchema>;

const openCount = z.number().int().min(0).max(SEARCH_OPEN_DIAG_MAX);
export const searchLinkClassSchema = z.enum(SEARCH_LINK_CLASSES);
export const searchTargetRoleSchema = z.enum(SEARCH_TARGET_ROLES);

/** Forma do link alvo (a 1ª sugestão visível para os resultados do texto exato, ou o item da hashtag): sem texto nem href. */
export const searchOpenTargetSchema = z.object({
  /** results = /explore/search/keyword/ do texto; tag = /explore/tags/<tag>/ da hashtag. */
  kind: z.enum(['results', 'tag']),
  /** Tag do elemento (o seletor link só acha <a>; 'other' se mudar). */
  tag: z.enum(['a', 'other']),
  /** Atributo role do link. */
  role: searchTargetRoleSchema,
  /** role do ancestral mais próximo que tem role (até SEARCH_TARGET_NEAR_MAX_LEVELS níveis), ou 'none'. */
  containerRole: searchTargetRoleSchema,
  /** Dentro de um [role=dialog]. */
  inDialog: z.boolean(),
  /** Menor nível (0..12) de um ancestral comum ao link e ao input da busca; null = mais longe que isso. */
  nearInput: z.number().int().min(0).max(SEARCH_TARGET_NEAR_MAX_LEVELS).nullable(),
});
export type SearchOpenTarget = z.infer<typeof searchOpenTargetSchema>;

/**
 * Forma da linha com o texto buscado (o 1º elemento visível com o texto exato, senão o 1º que o contém) e do clicável em
 * volta dela: sem texto nem href. Só diagnóstico (sondagens): nenhum gesto clica nela.
 */
export const searchOpenRowSchema = z.object({
  /** exact = o texto visível é o texto buscado (com '#', com ou sem ele); contains = só o contém. */
  kind: z.enum(['exact', 'contains']),
  /**
   * Há um clicável (a[href], button, [role=button|link|option] ou [tabindex]) no elemento ou até 8 níveis acima; sem ele, os
   * campos abaixo descrevem o próprio elemento do texto.
   */
  clickable: z.boolean(),
  tag: z.enum(SEARCH_ROW_TAGS),
  role: searchTargetRoleSchema,
  /** Classe do href do link que é o clicável ou o contém; 'none' sem link. */
  hrefClass: z.enum([...SEARCH_LINK_CLASSES, 'none']),
  hasTabindex: z.boolean(),
  inDialog: z.boolean(),
  /** Menor nível (0..12) de um ancestral comum com o input da busca; null = mais longe. */
  nearInput: z.number().int().min(0).max(SEARCH_TARGET_NEAR_MAX_LEVELS).nullable(),
  /** Filhos do pai do clicável (ele incluído): quantas linhas tem a lista. */
  siblingRows: openCount,
});
export type SearchOpenRow = z.infer<typeof searchOpenRowSchema>;

/** Diagnóstico de search_open: só contagens, sim/não e classes curtas; nunca texto da página, href, handle ou o texto buscado. */
export const searchOpenDiagSchema = z.object({
  /** Inputs que casaram com o seletor searchInput. */
  inputs: openCount,
  /** Desses, os desenhados com o centro na janela. */
  visibleInputs: openCount,
  /** Um input visível tem exatamente o texto (NFC). */
  valueMatches: z.boolean(),
  /** Esse input (ou, sem ele, o 1º visível) tinha o foco antes do gesto. */
  inputFocused: z.boolean(),
  /** Links visíveis (desenhados, centro na janela) e, abaixo, cada classe deles. */
  links: openCount,
  resultsExact: openCount,
  resultsOther: openCount,
  tagExact: openCount,
  tagOther: openCount,
  profile: openCount,
  post: openCount,
  location: openCount,
  other: openCount,
  /** Elementos visíveis com o texto "ver todos os resultados" (LABELS.searchSeeAll, hipótese). */
  seeAll: openCount,
  /** Desses, quantos são um link ou estão dentro de um. */
  seeAllLinks: openCount,
  /** Classe do link do 1º deles que está num link, ou 'none'. */
  seeAllLinkClass: z.enum([...SEARCH_LINK_CLASSES, 'none']),
  /** O link alvo, ou null se não há. */
  target: searchOpenTargetSchema.nullable(),
  /** Enter: o input com o texto não tinha o foco e recebeu focus() antes da tecla. */
  focusCalled: z.boolean(),
  /**
   * Elementos visíveis (o mais interno) cujo texto curto é o texto buscado (searchTextKey; com '#', com ou sem ele) e os que
   * o contêm (sem o '#'; inclui os exatos).
   */
  queryTextExact: openCount,
  queryTextContains: openCount,
  /** A linha com o texto (exato antes de contém), ou null. */
  queryRow: searchOpenRowSchema.nullable(),
  /** Clicáveis visíveis (a[href], button, [role=button|link|option]) a até 12 níveis do input: os itens da lista de sugestões. */
  nearClickables: openCount,
  /** Desses, os que não são link nem estão dentro de um. */
  nearNoHref: openCount,
  /** O input com o texto (ou o 1º visível) está num form (input.form). */
  inputInForm: z.boolean(),
  /** Esse form tem um botão de envio (button sem type ou type=submit, ou input[type=submit]). */
  formHasSubmit: z.boolean(),
  /**
   * Enter: o input com o texto está num form, então o Enter vai pedir o envio (form.requestSubmit(), se o keydown e o
   * keypress não forem cancelados pela página). Calculado antes do gesto, que roda depois desta resposta; false fora do enter.
   */
  willSubmit: z.boolean(),
});
export type SearchOpenDiag = z.infer<typeof searchOpenDiagSchema>;

export const searchOpenResultSchema = z.object({
  /** Página ao fim (cursor da captura: net_responses/net_wait com este pageId; numa troca de rota da SPA, o mesmo de antes). */
  pageId: pageIdSchema,
  /** link: clique na sugestão; enter: Enter na caixa; none: inspect (nada feito). */
  method: z.enum(['link', 'enter', 'none']),
  /** A aba chegou à página de resultados do texto (false só em inspect). */
  arrived: z.boolean(),
  /** Onde a aba está ao fim (classe, nunca a URL). */
  at: z.enum(SEARCH_OPEN_AT),
  /** Do gesto até a URL chegar (0 em inspect). */
  ms: z.number().int().nonnegative(),
  /** Tudo, com a escolha da aba e as pausas. */
  totalMs: z.number().int().nonnegative(),
  diag: searchOpenDiagSchema,
});
export type SearchOpenResult = z.infer<typeof searchOpenResultSchema>;

// Chamada direta (sessão 2.6) -----------------------------------------------------------------------------------------

export const directCallKindSchema = z.enum(DIRECT_CALL_KINDS);

/**
 * direct_status: quais pedidos têm modelo vivo agora. reasons (opcional, só códigos: ok, none, expired, nonce_varies,
 * nonce_unseen, rejected_<motivo>, no_hook, not_logged_in, blocked): por que cada um está ou não pronto, para diagnóstico.
 */
export const directStatusResultSchema = z.object({
  ready: z.object(Object.fromEntries(DIRECT_CALL_KINDS.map((k) => [k, z.boolean()])) as Record<(typeof DIRECT_CALL_KINDS)[number], z.ZodBoolean>),
  reasons: z.record(z.string().regex(/^[a-z_]{1,32}$/), z.string().regex(/^[a-z_]{1,48}$/)).optional().catch(undefined),
});
export type DirectStatusResult = z.infer<typeof directStatusResultSchema>;

/** direct_call: o pedido e o alvo (post_shortcode: shortcode; media_comments: id do post <pk>_<dono> ou pk). */
export const directCallParamsSchema = z
  .object({ kind: directCallKindSchema, target: z.string().max(80) })
  .strict()
  .refine((p) => (p.kind === 'post_shortcode' ? IG_SHORTCODE_PATTERN : DIRECT_MEDIA_ID_PATTERN).test(p.target), 'alvo inválido para o kind');
export type DirectCallParams = z.infer<typeof directCallParamsSchema>;

/**
 * direct_call, resultado da extensão: outcome ok (status 200 e o corpo JSON: conteúdo do Instagram, nunca para log), blocked
 * (o sinal; a extensão já ligou o bloqueio local e o daemon abre o disjuntor) ou failed (motivo, sem corpo). Recusas antes de
 * chamar (NO_TEMPLATE, BUSY, TIMEOUT, LOCAL_CAP, BLOCKED da guarda local) vêm como erro do protocolo.
 */
export const directCallResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('ok'), kind: directCallKindSchema, status: z.literal(200), body: z.string().max(CAPTURE_MAX_BODY_CHARS) }).strict(),
  z.object({ outcome: z.literal('blocked'), kind: directCallKindSchema, status: z.number().int().min(0).max(999), block: z.enum(BLOCK_CODES) }).strict(),
  z.object({
    outcome: z.literal('failed'), kind: directCallKindSchema, status: z.number().int().min(0).max(999), reason: z.enum(['status', 'shape', 'too_large']),
  }).strict(),
]);
export type DirectCallResult = z.infer<typeof directCallResultSchema>;

// Disjuntor e guarda local -------------------------------------------------------------------------------------------

/** Palavra que a CLI manda em breaker_reset depois de o usuário confirmar no terminal. */
export const BREAKER_RESET_CONFIRM = 'reset-confirmado-pelo-usuario';

export const breakerResetParamsSchema = z.object({ confirm: z.literal(BREAKER_RESET_CONFIRM) }).strict();

export const breakerStatusResultSchema = z.object({
  breaker: breakerSnapshotSchema,
  /** Aberturas dentro da janela de repetição (o próximo prazo cresce com elas). */
  recentOpens: z.number().int().nonnegative(),
});
export type BreakerStatusResult = z.infer<typeof breakerStatusResultSchema>;

export const breakerResetResultSchema = z.object({
  /** O disjuntor estava aberto quando o reset chegou. */
  wasOpen: z.boolean(),
  /** A extensão estava conectada e limpou o bloqueio local dela. */
  localGuardCleared: z.boolean(),
});
export type BreakerResetResult = z.infer<typeof breakerResetResultSchema>;

export const localGuardResetResultSchema = z.object({ cleared: z.literal(true), wasBlocked: z.boolean() });
export type LocalGuardResetResult = z.infer<typeof localGuardResetResultSchema>;

// limits (tool ig_limits) ---------------------------------------------------------------------------------------------
const count = z.number().int().nonnegative();
const classLimitsSchema = z.object({
  hour: z.object({ used: count, limit: count, remaining: count }),
  /** limit = perDay da config; cap = teto efetivo hoje (rampa). */
  day: z.object({ used: count, limit: count, cap: count, remaining: count }),
  /** Dias sem bloqueio contados pela rampa. */
  rampDay: count,
});
export type ClassLimitsResult = z.infer<typeof classLimitsSchema>;

/** O teto de pessoas das listas de seguidores e seguindo nas últimas 24 h (sessão 4.3). */
export const connectionsBudgetSchema = z.object({
  perDay: count,
  used: count,
  remaining: count,
  /** Sem espaço para abrir uma lista (até 50 pessoas numa resposta): quando ele volta (epoch ms); null = há espaço, ou o teto da config é menor que uma página. */
  nextAt: count.nullable(),
});
export type ConnectionsBudget = z.infer<typeof connectionsBudgetSchema>;

/** Só números, horários e códigos: nenhum alvo, nenhuma URL. */
export const limitsResultSchema = z.object({
  at: count,
  classes: z.object(Object.fromEntries(ACTION_CLASSES.map((c) => [c, classLimitsSchema])) as Record<ActionClass, typeof classLimitsSchema>),
  /** window null = sem janela (o dia inteiro; nextChangeAt null). */
  activeHours: z.object({
    window: z.object({ start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/) }).nullable(),
    inside: z.boolean(),
    nextChangeAt: count.nullable(),
    timeZone: z.string().min(1).max(64),
  }),
  rest: z.object({ resting: z.boolean(), until: count.nullable() }),
  breaker: breakerSnapshotSchema,
  connections: connectionsBudgetSchema,
});
export type LimitsResult = z.infer<typeof limitsResultSchema>;

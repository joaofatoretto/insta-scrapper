// Constantes do protocolo entre MCP, daemon e extensão.

/** Porta padrão do daemon (só 127.0.0.1). Muda com INSTA_PORT. */
export const DEFAULT_PORT = 47822;
/** O daemon só escuta no loopback. */
export const DAEMON_HOST = '127.0.0.1';
/**
 * Marcador de recarga pendente da extensão (sessão 1.7), em <dataDir>/state: o deploy:win grava quando não conseguiu pedir a
 * recarga (daemon parado ou extensão desconectada); o daemon apaga e pede a recarga quando a extensão conectar. O mesmo nome
 * está em packages/extension/src/deploy-safety.ts (RELOAD_PENDING_FILE; um teste confere).
 */
export const EXTENSION_RELOAD_PENDING_FILE = 'extension-reload-pending';
/** Caminho do WebSocket da extensão. */
export const WS_PATH = '/ext';
/** Versão do protocolo do WebSocket; a extensão manda na mensagem auth e o daemon recusa outra. */
export const PROTOCOL_VERSION = '2';

/** Prazo para a extensão mandar auth depois de abrir o WebSocket. */
export const AUTH_TIMEOUT_MS = 5_000;
/** Prazo padrão para a extensão responder um request. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** A extensão manda keepalive neste intervalo. */
export const KEEPALIVE_INTERVAL_MS = 20_000;
/** O daemon derruba a conexão autenticada sem nenhuma mensagem por este tempo (3 keepalives perdidos). */
export const IDLE_TIMEOUT_MS = 60_000;
/** Reconexão da extensão: espera inicial e teto (backoff exponencial). */
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 25_000;

/** Corpo máximo de um POST /rpc. */
export const MAX_RPC_BODY_BYTES = 64 * 1024;
/**
 * Mensagem máxima no WebSocket (respostas da extensão). Cabe um lote de net_responses (NET_BATCH_MAX_BYTES) ou uma entrada
 * de net_wait (CAPTURE_MAX_ENTRY_BYTES) com folga para o envelope.
 */
export const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;

/** Close code: auth ausente, inválida ou fora do prazo. */
export const CLOSE_AUTH_FAILED = 4001;
/** Close code: conexão antiga substituída por uma nova. */
export const CLOSE_REPLACED = 4002;
/** Close code: versão do protocolo diferente da do daemon. */
export const CLOSE_VERSION_MISMATCH = 4003;
/** Close code: mensagem inválida depois da auth. */
export const CLOSE_INVALID_MESSAGE = 1008;
/** Close code: daemon encerrando. */
export const CLOSE_GOING_AWAY = 1001;

/**
 * Id fixo da extensão, derivado da chave pública "key" do manifest (packages/extension/manifest.json;
 * o teste manifest.test.ts confere). O daemon aceita INSTA_EXTENSION_ID para sobrescrever.
 */
export const EXTENSION_ID = 'kkekjinibhggehkenfabpplmfnimogon';
/** Formato de um id de extensão do Chrome. */
export const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

/** Origem do Instagram Web (a aba que a extensão opera). */
export const INSTAGRAM_ORIGIN = 'https://www.instagram.com';
/** Padrão de URL para permissões e buscas de aba. */
export const INSTAGRAM_URL_PATTERN = 'https://www.instagram.com/*';
/** URL do instagram.com (https, com ou sem www). */
export const INSTAGRAM_URL_REGEX = /^https:\/\/(www\.)?instagram\.com(\/|$)/;

// Captura de rede (sessão 1.2) --------------------------------------------------------------------------------------
// Este arquivo não importa nada: o hook do main world (packages/extension/src/hook.ts) importa daqui sem levar o zod.

/** Corpo máximo de uma resposta capturada, em caracteres do texto. Acima disso o hook não guarda e conta como skipped. */
export const CAPTURE_MAX_BODY_CHARS = 2 * 1024 * 1024;
/** URL máxima de uma resposta capturada (caracteres). Acima disso o hook não guarda e conta como skipped. */
export const CAPTURE_MAX_URL_CHARS = 16_384;
/**
 * Tamanho máximo de uma entrada no buffer, em bytes UTF-8 do JSON da entrada (o que ela custa no fio até o daemon).
 * Entrada maior é recusada pelo buffer e contada em rejected. Sempre <= NET_BATCH_MAX_BYTES < MAX_WS_PAYLOAD_BYTES.
 */
export const CAPTURE_MAX_ENTRY_BYTES = 3 * 1024 * 1024;
/** Teto padrão do buffer de cada aba: quantidade de entradas. */
export const CAPTURE_BUFFER_MAX_ENTRIES = 200;
/** Teto padrão do buffer de cada aba: soma dos tamanhos das entradas (bytes UTF-8 do JSON de cada uma). */
export const CAPTURE_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
/** Lote de net_responses: quantidade padrão e máxima de entradas. */
export const NET_RESPONSES_DEFAULT_LIMIT = 50;
export const NET_RESPONSES_MAX_LIMIT = 200;
/** Lote de net_responses: bytes máximos (padrão e teto). Uma entrada sozinha sempre cabe (CAPTURE_MAX_ENTRY_BYTES). */
export const NET_BATCH_MAX_BYTES = 3 * 1024 * 1024;
/** net_wait: prazo padrão e teto, contando a escolha da aba. */
export const NET_WAIT_DEFAULT_TIMEOUT_MS = 15_000;
export const NET_WAIT_MAX_TIMEOUT_MS = 60_000;
/** O daemon espera net_wait por timeoutMs mais esta folga: a extensão responde TIMEOUT antes de o daemon desistir. */
export const NET_WAIT_DAEMON_MARGIN_MS = 10_000;
/** Tamanho máximo de cada campo de texto de um filtro de espera (path, pathRegex). */
export const NET_FILTER_MAX_CHARS = 256;
/** Esperas simultâneas por aba (cada uma com seu timer). */
export const NET_MAX_WAITERS = 32;
/** Método HTTP de uma entrada capturada (maiúsculas). */
export const NET_METHOD_PATTERN = /^[A-Z]{1,16}$/;
/** doc_id do GraphQL (numérico hoje; aceita letras, _ e - por folga). */
export const NET_DOC_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
/** friendly_name do GraphQL (ex.: um nome de query em CamelCase). */
export const NET_FRIENDLY_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Id de uma página (instância do content script): 128 bits aleatórios em hex. */
export const PAGE_ID_PATTERN = /^[0-9a-f]{32}$/;
/**
 * Tipos de entrada do buffer da captura: fetch e xhr vêm do hook de rede (main world); embedded (sessão 1.6) é o JSON
 * embutido no HTML numa carga do zero, lido pelo content script (nunca aceito do main world).
 */
export const NET_ENTRY_KINDS = ['fetch', 'xhr', 'embedded'] as const;
export type NetEntryKind = (typeof NET_ENTRY_KINDS)[number];

// JSON embutido no HTML (sessão 1.6) ---------------------------------------------------------------------------------
// Observado ao vivo (18/12, página de perfil): 42 blocos application/json, ~1 MB somados, o maior com ~431 KB. Só os blocos
// que passam no filtro barato (__bbox e uma chave de dados conhecida) são parseados; os tetos abaixo valem para eles.
/** Bloco <script type="application/json"> maior que isto (caracteres) nem é parseado: o mesmo teto do corpo de uma resposta. */
export const EMBEDDED_MAX_BLOCK_CHARS = CAPTURE_MAX_BODY_CHARS;
/** Caracteres somados dos blocos parseados numa carga de página (4 blocos do tamanho máximo). */
export const EMBEDDED_MAX_PAGE_CHARS = 4 * CAPTURE_MAX_BODY_CHARS;
/** Entradas embedded postas no buffer numa carga de página (o post e o feed de reels trazem uma cada). */
export const EMBEDDED_MAX_PAGE_ENTRIES = 8;
/**
 * Corpo maior que isto (caracteres) não é examinado em busca de data.viewer (conferência da conta ativa). A resposta que o
 * traz (PolarisProfilePageContentQuery) é pequena; o teto evita um JSON.parse grande a cada resposta capturada.
 */
export const VIEWER_SCAN_MAX_CHARS = 512 * 1024;

// Conta ativa (sessão 1.6) ------------------------------------------------------------------------------------------
/**
 * Id numérico de uma conta do Instagram (cookie ds_user_id, data.viewer.user.id). Junto com o handle é dado local: só
 * no banco e na resposta da tool, nunca em log, auditoria ou no repositório.
 */
export const IG_USER_ID_PATTERN = /^[0-9]{1,24}$/;
/** Handle do Instagram: 1 a 30 letras, dígitos, ponto ou sublinhado. */
export const IG_HANDLE_PATTERN = /^[A-Za-z0-9._]{1,30}$/;
/** Shortcode de post ou reel (o code da URL /p/<code>/): letras, dígitos, - e _ (diferencia maiúsculas). */
export const IG_SHORTCODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * Por que a conta ativa (ou só o handle dela) não foi lida: not_logged_in (sem sessão na aba), no_id (sem o cookie
 * ds_user_id), no_profile_link (sem o link Perfil da barra lateral: a conta vem só com o id, handle null),
 * viewer_mismatch (o data.viewer de uma resposta desta página diz outra conta que o cookie: página em transição).
 */
export const ACCOUNT_REASONS = ['not_logged_in', 'no_id', 'no_profile_link', 'viewer_mismatch'] as const;
export type AccountReason = (typeof ACCOUNT_REASONS)[number];

// Perfil (sessão 2.1) -----------------------------------------------------------------------------------------------
/**
 * Avisos de página que o content script informa no ig_status (só o tipo, nunca o texto da página): 'unavailable' = o
 * aviso de página indisponível ("Esta página não está disponível."), que o perfil inexistente mostra. Detectado ao vivo
 * em 2026-12-19 numa interface pt-BR (pageNotice "unavailable"), sem registrar qual rótulo casou nem o elemento que o leva.
 * Desde a sessão 2.3 também procurado em página de post ou reel (o mesmo aviso visto ao vivo em 2026-12-19 num shortcode inventado).
 */
export const PAGE_NOTICES = ['unavailable'] as const;
export type PageNotice = (typeof PAGE_NOTICES)[number];

/**
 * Primeiros segmentos de caminho do instagram.com que são rotas, não contas: nunca valem como handle de perfil (comparados
 * em minúsculas). Lista fechada de propósito: um nome fora dela pode ser uma conta real, então só entra aqui uma rota
 * conhecida do Instagram.
 */
export const PROFILE_RESERVED_SEGMENTS: readonly string[] = [
  'about', 'api', 'graphql', 'legal', 'developer', 'web', 'emails', 'session', 'oauth', 'privacy', 'directory', 'create', 'accounts',
  'challenge', 'explore', 'direct', 'stories', 'reels', 'reel', 'p', 'tv', 'ar', 'lite', 'your_activity', 'nametag', 'ajax', 'static',
  'download', 'logging',
];

// Navegação (sessão 1.2, T5) -----------------------------------------------------------------------------------------
/** navigate: prazo padrão e teto (escolha da aba, pausas, clique ou location, chegada e pausa depois). */
export const NAVIGATE_DEFAULT_TIMEOUT_MS = 30_000;
export const NAVIGATE_MAX_TIMEOUT_MS = 60_000;
/** O daemon espera navigate por timeoutMs mais esta folga: a extensão responde TIMEOUT antes. */
export const NAVIGATE_DAEMON_MARGIN_MS = 10_000;
/**
 * Quanto navigate espera pela pausa humana do governador (page_view) antes de responder PACING com retryAt. Cabe com o
 * prazo máximo da navegação e a folga (20 + 60 + 10 s) dentro dos 90 s que a sonda net-probe dá a cada navigate.
 */
export const NAVIGATE_MAX_PACING_MS = 20_000;
// Rolagem (sessão 2.2) ---------------------------------------------------------------------------------------------
/**
 * Listas que o método scroll rola (o alvo que o governador registra num list_scroll: o tipo de lista, nunca a URL):
 * profile_grid = a grade de publicações do perfil (/<handle>/); profile_reels = a aba Reels (/<handle>/reels/);
 * search_results = a página de resultados por palavra ou hashtag (/explore/search/keyword/?q=..., sessão 2.4);
 * profile_tagged = a aba de marcados do perfil (/<handle>/tagged/, sessão 4.4); post_comments = a lista de comentários de um post
 * aberto (/p/<shortcode>/, sessão 4.1): rola o contêiner da lista, não o documento; post_likers = o diálogo de quem curtiu o post aberto
 * (sessão 4.2, depois de likes_open); profile_followers e profile_following = o diálogo de seguidores ou de seguindo do perfil aberto
 * (sessão 4.3, depois de connections_open; classe connections_scroll: ver scrollClassOf).
 */
export const SCROLL_TARGETS = ['profile_grid', 'profile_reels', 'search_results', 'profile_tagged', 'post_comments', 'post_likers', 'profile_followers', 'profile_following'] as const;
export type ScrollTarget = (typeof SCROLL_TARGETS)[number];
/** Passos de rolagem num pedido scroll (cada um de SCROLL_STEP_MIN_PX a SCROLL_STEP_MAX_PX), padrão 1. */
export const SCROLL_MAX_STEPS = 3;
/** Tamanho de um passo de rolagem (px), sorteado entre os dois (observado: 700 a 1000 px por rolagem da roda). */
export const SCROLL_STEP_MIN_PX = 700;
export const SCROLL_STEP_MAX_PX = 1_000;
/** scroll: prazo padrão e teto (escolha da aba, passos, pausas entre eles e a pausa do fim). */
export const SCROLL_DEFAULT_TIMEOUT_MS = 15_000;
export const SCROLL_MAX_TIMEOUT_MS = 30_000;
/** O daemon espera scroll por timeoutMs mais esta folga: a extensão responde TIMEOUT antes. */
export const SCROLL_DAEMON_MARGIN_MS = 10_000;
/**
 * Quanto scroll espera pela pausa humana do governador (list_scroll) antes de responder PACING com retryAt (um job vira
 * waiting e volta sozinho).
 */
export const SCROLL_MAX_PACING_MS = 20_000;

// Respostas de um comentário (sessão 4.1) ---------------------------------------------------------------------------
/** Id de comentário do Instagram (pk): só dígitos. */
export const IG_COMMENT_ID_PATTERN = /^[0-9]{1,32}$/;
/** Alvo que a auditoria registra num replies_open (list_scroll): só o tipo de controle, nunca o post nem o comentário. */
export const REPLIES_TARGET = 'comment_replies';
/** replies_open: prazo padrão e teto (escolha da aba, rolagem até o botão, pausas e o clique). */
export const REPLIES_DEFAULT_TIMEOUT_MS = 15_000;
export const REPLIES_MAX_TIMEOUT_MS = 30_000;

// Lista de quem curtiu um post (sessão 4.2) ---------------------------------------------------------------------------
/** Alvo que a auditoria registra num likes_open (list_scroll): só o tipo de controle, nunca o post. */
export const LIKES_TARGET = 'likes_list';
/** likes_open: prazo padrão e teto (escolha da aba, rolagem até o controle, pausas, o clique e a conferência do coração). */
export const LIKES_DEFAULT_TIMEOUT_MS = 15_000;
export const LIKES_MAX_TIMEOUT_MS = 30_000;

// Seguidores e seguindo (sessão 4.3) ---------------------------------------------------------------------------------
/** As duas listas de um perfil: quem o segue (followers) e quem ele segue (following). */
export const CONNECTION_KINDS = ['followers', 'following'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
/** O alvo do scroll e da auditoria de cada lista (nunca o handle). */
export const CONNECTION_TARGETS = { followers: 'profile_followers', following: 'profile_following' } as const satisfies Record<ConnectionKind, ScrollTarget>;
/** A classe do governador e da guarda local de uma rolagem: as listas de seguidores e seguindo nunca passam por list_scroll. */
export function scrollClassOf(target: ScrollTarget): 'list_scroll' | 'connections_scroll' {
  return target === CONNECTION_TARGETS.followers || target === CONNECTION_TARGETS.following ? 'connections_scroll' : 'list_scroll';
}
/** connections_open: prazo padrão e teto (escolha da aba, pausas, o clique e a espera pelo diálogo e pelo botão de seguir). */
export const CONNECTIONS_DEFAULT_TIMEOUT_MS = 15_000;
export const CONNECTIONS_MAX_TIMEOUT_MS = 30_000;

// Escrever e agir na tela (sessão 6.1) ---------------------------------------------------------------------------------
/** Como abrir uma conversa: o botão "Enviar mensagem" do perfil aberto, ou o diálogo "Nova mensagem" do inbox. */
export const THREAD_VIAS = ['profile', 'new_message'] as const;
export type ThreadVia = (typeof THREAD_VIAS)[number];
/**
 * A conversa aberta, pela tela: ready (há onde escrever), request (é uma solicitação da pessoa que o usuário não aceitou), limited (o
 * Instagram espera a pessoa aceitar o convite), restricted (o Instagram diz que a conta não pode enviar mensagens agora: é um sinal de
 * bloqueio) ou closed (não há onde escrever, sem dizer por quê).
 */
export const THREAD_STATES = ['ready', 'request', 'limited', 'restricted', 'closed'] as const;
export type ThreadState = (typeof THREAD_STATES)[number];
/** O que muda no botão de seguir e no coração. unlike existe para desfazer. */
export const FOLLOW_ACTIONS = ['follow', 'unfollow'] as const;
export type FollowAction = (typeof FOLLOW_ACTIONS)[number];
export const LIKE_ACTIONS = ['like', 'unlike'] as const;
export type LikeAction = (typeof LIKE_ACTIONS)[number];
/** O botão de seguir de um perfil, em cada estado. */
export const FOLLOW_STATES = ['follow', 'following', 'requested', 'follow_back'] as const;
export type FollowState = (typeof FOLLOW_STATES)[number];
/** thread_open: prazo (o diálogo Nova mensagem digita o handle inteiro). */
export const THREAD_OPEN_TIMEOUT_MS = 45_000;
/** Um clique e a conferência dele (seguir, curtir, enviar). */
export const ACT_TIMEOUT_MS = 30_000;
/** Digitar um trecho: teto do pedido. Um texto longo vai em vários pedidos (BOX_CHUNK_GRAPHEMES), cada um continua o que já está na caixa. */
export const BOX_TYPE_MAX_TIMEOUT_MS = 180_000;
export const BOX_CHUNK_GRAPHEMES = 120;

// Digitação na caixa de busca (sessão 2.4) ----------------------------------------------------------------------------
/** Texto máximo de uma busca digitada (caracteres, já sem os espaços das pontas). */
export const SEARCH_QUERY_MAX_CHARS = 60;
/** Caracteres que uma busca nunca leva: controle (C0, DEL e C1), quebras de linha e os separadores de linha e parágrafo. */
export const SEARCH_QUERY_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** search_type: prazo padrão e teto (escolha da aba, clique na caixa, foco, apagar o texto anterior e as teclas). */
export const SEARCH_TYPE_DEFAULT_TIMEOUT_MS = 30_000;
export const SEARCH_TYPE_MAX_TIMEOUT_MS = 60_000;
/** O daemon espera search_type por timeoutMs mais esta folga: a extensão responde TIMEOUT antes. */
export const SEARCH_TYPE_DAEMON_MARGIN_MS = 10_000;
/** Quanto search_type espera pela pausa humana do governador (page_view) antes de responder PACING com retryAt. */
export const SEARCH_TYPE_MAX_PACING_MS = 20_000;
/** Alvo que a auditoria registra num search_type: só o tipo do controle, nunca o texto digitado. */
export const SEARCH_BOX_TARGET = 'search_box';

// Da caixa à página de resultados (sessão 2.7) -----------------------------------------------------------------------
/**
 * search_open: como a pessoa segue da caixa (com o texto já digitado) para a página de resultados. inspect = só conta o que
 * a tela oferece (nada clicado, nenhuma tecla, foco intocado); link = clica na sugestão que leva à página de resultados
 * daquele texto exato; enter = Enter na caixa (com o envio implícito do formulário, como o navegador); auto = link se houver,
 * senão enter. Na interface de 2026-12-19, o Enter não abriu a página de resultados (nada saiu da página): o job usa só o
 * link e, sem ele, a URL.
 */
export const SEARCH_OPEN_HOWS = ['inspect', 'link', 'enter', 'auto'] as const;
export type SearchOpenHow = (typeof SEARCH_OPEN_HOWS)[number];
/** search_open: prazo padrão e teto (escolha da aba, pausa, gesto, espera da URL e a pausa depois de chegar). */
export const SEARCH_OPEN_DEFAULT_TIMEOUT_MS = 20_000;
export const SEARCH_OPEN_MAX_TIMEOUT_MS = 40_000;
/** Depois do gesto, quanto a URL da aba tem para virar a página de resultados do texto; passou = SEARCH_NOT_OPENED ou WRONG_PAGE. */
export const SEARCH_OPEN_ARRIVE_MS = 8_000;
/** O daemon espera search_open por timeoutMs mais esta folga: a extensão responde TIMEOUT antes. */
export const SEARCH_OPEN_DAEMON_MARGIN_MS = 10_000;
/** Quanto search_open espera pela pausa humana do governador (page_view) antes de responder PACING com retryAt. */
export const SEARCH_OPEN_MAX_PACING_MS = 20_000;
/** Alvo que a auditoria registra num search_open (page_view): só o tipo de página, nunca o texto. */
export const SEARCH_RESULTS_TARGET = 'search_results';
/**
 * Classes de um link na tela de busca (só contagens saem da página, nunca o href): resultsExact = /explore/search/keyword/
 * com q igual ao texto; resultsOther = a mesma página com outro q; tagExact = /explore/tags/<tag>/ com '#'+tag igual ao texto
 * (só quando o texto começa com '#'); tagOther = outra tag; profile = /<handle>/; post = /p/, /reel/, /reels/<id>;
 * location = /explore/locations/...; other = o resto.
 */
export const SEARCH_LINK_CLASSES = ['resultsExact', 'resultsOther', 'tagExact', 'tagOther', 'profile', 'post', 'location', 'other'] as const;
export type SearchLinkClass = (typeof SEARCH_LINK_CLASSES)[number];
/**
 * Onde a aba está, para search_open (nunca a URL): results = a página de resultados do texto; tags = a página da hashtag do
 * texto (redireciona para results); explore = /explore/ (a caixa); other = qualquer outra.
 */
export const SEARCH_OPEN_AT = ['results', 'tags', 'explore', 'other'] as const;
export type SearchOpenAt = (typeof SEARCH_OPEN_AT)[number];
/** Papel (atributo role) do link alvo e do contêiner dele, numa lista curta: o resto é 'other'. */
export const SEARCH_TARGET_ROLES = ['none', 'link', 'button', 'option', 'menuitem', 'listbox', 'list', 'listitem', 'dialog', 'menu', 'other'] as const;
export type SearchTargetRole = (typeof SEARCH_TARGET_ROLES)[number];
/** Tag do clicável da linha com o texto buscado (diag.queryRow.tag, só diagnóstico), numa lista curta: o resto é 'other'. */
export const SEARCH_ROW_TAGS = ['a', 'button', 'div', 'span', 'li', 'other'] as const;
export type SearchRowTag = (typeof SEARCH_ROW_TAGS)[number];
/** Níveis acima do texto em que se procura o clicável da linha (diag.queryRow). */
export const SEARCH_ROW_CLICKABLE_MAX_LEVELS = 8;
/** Níveis acima do input e do link em que se procura o ancestral comum (diag.target.nearInput). */
export const SEARCH_TARGET_NEAR_MAX_LEVELS = 12;
/** Teto das contagens do diag de search_open. */
export const SEARCH_OPEN_DIAG_MAX = 1_000;

/**
 * Caminhos para onde navigate nunca vai (prefixos, comparados em minúsculas e decodificados): sair da conta, apagar a
 * conta, trocar a senha e o desafio de segurança (o disjuntor cuida dele; nunca entrar de propósito).
 */
export const NAVIGATE_BLOCKED_PATHS: readonly string[] = ['/accounts/logout', '/accounts/remove', '/accounts/password', '/challenge'];

// Nomes dos pedidos da página (sessão 2.6, T1) ------------------------------------------------------------------------
// O hook registra, em cada resposta capturada, só os NOMES dos cabeçalhos que a página pôs no pedido, dos campos do corpo
// (urlencoded) e das chaves de primeiro nível de variables (GraphQL). Nunca valores: os valores ficam só no main world.
/** Nome de cabeçalho de pedido (em minúsculas). */
export const NET_HEADER_NAME_PATTERN = /^[a-z0-9-]{1,64}$/;
/** Nome de campo do corpo ou de chave de variables. */
export const NET_FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Teto de nomes por lista (cabeçalhos, campos, variáveis) numa entrada. */
export const NET_REQUEST_NAMES_MAX = 64;

/**
 * A exceção aos nomes (sessão 4.4): consultas do perfil cuja RESPOSTA não diz de qual conta é (contas sugeridas e aba de marcados).
 * Para estas, e só estas, o hook copia o id numérico da conta (público, o mesmo de data.user.id) da variável dita aqui, em
 * NetEntry.targetId. Nenhum outro valor de pedido sai do main world.
 */
export const NET_TARGET_VARIABLES: Readonly<Record<string, string>> = {
  PolarisProfileSuggestedUsersWithPreloadableQuery: 'target_id',
  PolarisProfileTaggedTabContentQuery: 'user_id',
  PolarisProfileTaggedTabContentQuery_connection: 'user_id',
};
/** Id de conta copiado de uma variável: só dígitos. */
export const NET_TARGET_ID_PATTERN = /^[0-9]{1,32}$/;

// Chamada direta (sessão 2.6) ---------------------------------------------------------------------------------------
// A página refaz, de dentro dela, um pedido que ela mesma fez neste documento (o "modelo"): mesmos cabeçalhos (nomes e
// valores), mesmo corpo e mesma query; só o alvo muda. Sem modelo vivo = NO_TEMPLATE (nada é chamado). Um pedido por vez.
/**
 * Pedidos que a chamada direta sabe refazer (só os que a página foi vista fazendo; docs/endpoints.md, "Chamada direta"):
 * post_shortcode = a consulta GraphQL DIRECT_POST_QUERY (abrir um post da grade), alvo = o shortcode;
 * media_comments = o REST da 1ª página de comentários (GET /api/v1/media/<id>/comments/ com os mesmos parâmetros da página),
 * alvo = o id do post (<pk>_<dono>).
 */
export const DIRECT_CALL_KINDS = ['post_shortcode', 'media_comments'] as const;
export type DirectCallKind = (typeof DIRECT_CALL_KINDS)[number];
/** Friendly name da consulta que post_shortcode refaz. */
export const DIRECT_POST_QUERY = 'PolarisPostActionLoadPostQueryShortcodeQuery';
/** Caminhos GraphQL aceitos para o modelo de post_shortcode. */
export const DIRECT_GRAPHQL_PATHS: readonly string[] = ['/api/graphql', '/graphql/query'];
/** Caminho do modelo de media_comments: o grupo 1 é o segmento da mídia (pk ou pk_dono). */
export const DIRECT_COMMENTS_PATH = /^\/api\/v1\/media\/([0-9]{1,32}(?:_[0-9]{1,32})?)\/comments\/$/;
/** Nomes (exatos, em qualquer ordem) dos parâmetros da query do modelo de media_comments: a 1ª página que a página pede. */
export const DIRECT_COMMENTS_PARAMS: readonly string[] = ['can_support_threading', 'permalink_enabled'];
/** Id de post como alvo de media_comments: <pk>_<dono> (ou só o pk). */
export const DIRECT_MEDIA_ID_PATTERN = /^[0-9]{1,32}(?:_[0-9]{1,32})?$/;
/**
 * Um modelo mais velho que isto não vale: NO_TEMPLATE. Curto de propósito (revisão da sessão 2.6): alguns valores da página
 * mudam durante a sessão (ex.: X-IG-WWW-Claim) e o modelo repete os de quando foi feito.
 */
export const DIRECT_TEMPLATE_MAX_AGE_MS = 5 * 60_000;
/** Corpo máximo de um modelo GraphQL guardado (caracteres). */
export const DIRECT_TEMPLATE_MAX_BODY_CHARS = 64 * 1024;
/** Prazo da chamada na página: o hook aborta o pedido e responde TIMEOUT. */
export const DIRECT_CALL_TIMEOUT_MS = 20_000;
/** O service worker espera o content script por DIRECT_CALL_TIMEOUT_MS mais esta folga; o daemon, mais o dobro. */
export const DIRECT_CALL_MARGIN_MS = 5_000;
/**
 * Quanto direct_call espera pela pausa humana do governador antes de responder PACING com retryAt (um job vira waiting e
 * volta sozinho). Cobre a pausa máxima da classe (60 s).
 */
export const DIRECT_CALL_MAX_PACING_MS = 70_000;

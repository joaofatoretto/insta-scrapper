// Constantes do protocolo entre MCP, daemon e extensão.

/** Porta padrão do daemon (só 127.0.0.1). Muda com INSTA_PORT. */
export const DEFAULT_PORT = 47822;
/** O daemon só escuta no loopback. */
export const DAEMON_HOST = '127.0.0.1';
/** Caminho do WebSocket da extensão. */
export const WS_PATH = '/ext';
/** Versão do protocolo do WebSocket; a extensão manda na mensagem auth e o daemon recusa outra. */
export const PROTOCOL_VERSION = '1';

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
/** Mensagem máxima no WebSocket (respostas da extensão; a captura de rede da sessão 1.2 pode rever). */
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

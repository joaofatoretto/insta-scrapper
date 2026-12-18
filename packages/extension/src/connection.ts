import {
  CLOSE_AUTH_FAILED, CLOSE_REPLACED, CLOSE_VERSION_MISMATCH, ErrorCode, KEEPALIVE_INTERVAL_MS, PROTOCOL_VERSION, WS_PATH,
  parseDaemonMessage,
} from '@insta/shared';
import type { ExtensionMessage, RequestMessage, ResponseMessage } from '@insta/shared';
import { backoffDelay } from './logic';

export type ConnectionState =
  | 'idle' | 'no_token' | 'connecting' | 'authenticating' | 'connected' | 'disconnected' | 'auth_failed' | 'version_mismatch'
  | 'replaced';
export interface ConnectionStatus {
  state: ConnectionState;
  attempt: number;
}

/** Depois de ser substituída por outra instância, não reconecta sozinha por este tempo. */
export const REPLACED_COOLDOWN_MS = 5 * 60_000;
/** Prazo para abrir o socket e receber auth_ok; passou disso, derruba e tenta de novo com backoff. */
export const CONNECT_TIMEOUT_MS = 10_000;

/** O que a conexão usa de um WebSocket (o do navegador e o do pacote ws servem). */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: (() => void) | null;
}

export interface ConnectionDeps {
  getConfig(): Promise<{ token?: string; port: number }>;
  createSocket(url: string): SocketLike;
  handleRequest(req: RequestMessage): Promise<ResponseMessage>;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
  /** Persistência do instante da substituição (o service worker pode morrer e acordar). */
  loadReplacedAt?(): Promise<number | undefined>;
  saveReplacedAt?(at: number | undefined): void;
  /** Persistência de "token recusado" (para o worker acordado pelo alarme não repetir a tentativa). */
  loadAuthFailed?(): Promise<boolean>;
  saveAuthFailed?(failed: boolean): void;
  /** Chamado a cada auth_ok (ex.: mandar os sinais de bloqueio que ficaram na fila). */
  onConnected?(): void;
}

/**
 * Mantém a conexão com o daemon: auth (token e versão), keepalive e reconexão com backoff.
 * - Queda comum ou versão diferente: tenta de novo com backoff (1 s, 2 s, ... até 25 s); ensureConnected não fura a espera.
 * - Token recusado (4001): para de tentar até restart() (opções salvas), mesmo com o worker acordando pelo alarme.
 * - Substituída por outra instância (4002): quarentena de 5 min.
 */
export class Connection {
  private status: ConnectionStatus = { state: 'idle', attempt: 0 };
  private gen = 0;
  private socket: SocketLike | null = null;
  private retryTimer: unknown = null;
  private connectTimer: unknown = null;
  private keepaliveTimer: unknown = null;
  private replacedAt: number | undefined;

  constructor(private readonly deps: ConnectionDeps) {}

  getStatus(): ConnectionStatus {
    return { ...this.status };
  }

  /** Manda uma mensagem ao daemon se a conexão está autenticada. false = não mandou (sem conexão ou socket fechando). */
  send(msg: ExtensionMessage): boolean {
    if (this.status.state !== 'connected' || this.socket === null) return false;
    try {
      this.socket.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  /** (Re)inicia agora, descartando conexão, espera, quarentena e "token recusado" anteriores (token ou porta novos). */
  restart(): void {
    this.teardown();
    this.replacedAt = undefined;
    this.deps.saveReplacedAt?.(undefined);
    this.deps.saveAuthFailed?.(false);
    this.status = { state: 'connecting', attempt: 0 };
    void this.connect(this.gen);
  }

  /** Para de vez (sem reconectar) até o próximo restart ou ensureConnected. */
  stop(): void {
    this.teardown();
    this.status = { state: 'idle', attempt: 0 };
  }

  /**
   * Chamado pelo alarme, pelo HELLO do content script e na partida do worker. Não faz nada se já está conectada ou
   * conectando, se há nova tentativa agendada (o backoff segue), se o token foi recusado (espera as opções) ou se está
   * na quarentena de 5 min após substituição.
   */
  async ensureConnected(): Promise<void> {
    const s = this.status.state;
    if (s === 'connected' || s === 'connecting' || s === 'authenticating' || s === 'auth_failed') return;
    if (this.retryTimer !== null) return;
    let at = this.replacedAt;
    if (s === 'idle') {
      if (await this.deps.loadAuthFailed?.()) {
        if (this.status.state === 'idle') this.status = { state: 'auth_failed', attempt: 0 };
        return;
      }
      if (at === undefined) at = await this.deps.loadReplacedAt?.();
    }
    if (at !== undefined && this.deps.now() - at < REPLACED_COOLDOWN_MS) {
      this.replacedAt = at;
      if (this.status.state !== 'replaced') this.status = { state: 'replaced', attempt: 0 };
      return;
    }
    const now = this.status.state;
    // corrida: outra chamada já começou ou terminou enquanto esta esperava o storage
    if (now !== s || this.retryTimer !== null) return;
    this.restart();
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) this.deps.clearTimeout(this.retryTimer);
    if (this.connectTimer !== null) this.deps.clearTimeout(this.connectTimer);
    if (this.keepaliveTimer !== null) this.deps.clearInterval(this.keepaliveTimer);
    this.retryTimer = this.connectTimer = this.keepaliveTimer = null;
  }

  /** Solta o socket atual sem disparar os handlers dele. */
  private dropSocket(): void {
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close();
      } catch {
        // já fechado
      }
    }
  }

  private teardown(): void {
    this.gen++;
    this.clearTimers();
    this.dropSocket();
  }

  private async connect(gen: number): Promise<void> {
    let cfg: { token?: string; port: number };
    try {
      cfg = await this.deps.getConfig();
    } catch {
      if (gen === this.gen) this.scheduleRetry(gen, 'disconnected');
      return;
    }
    if (gen !== this.gen) return;
    if (!cfg.token) {
      this.status = { state: 'no_token', attempt: 0 };
      return;
    }
    const token = cfg.token;
    this.status = { state: 'connecting', attempt: this.status.attempt };
    let socket: SocketLike;
    try {
      socket = this.deps.createSocket('ws://127.0.0.1:' + cfg.port + WS_PATH);
    } catch {
      this.scheduleRetry(gen, 'disconnected');
      return;
    }
    this.socket = socket;
    // Socket que nunca abre (ou abre e não recebe auth_ok) não pode prender a extensão em "conectando".
    this.connectTimer = this.deps.setTimeout(() => {
      this.connectTimer = null;
      if (gen !== this.gen || this.socket !== socket) return;
      this.dropSocket();
      this.scheduleRetry(gen, 'disconnected');
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (gen !== this.gen) return;
      this.status = { ...this.status, state: 'authenticating' };
      socket.send(JSON.stringify({ type: 'auth', token, version: PROTOCOL_VERSION }));
    };
    socket.onmessage = (ev) => {
      if (gen !== this.gen) return;
      const parsed = parseDaemonMessage(typeof ev.data === 'string' ? ev.data : '');
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === 'auth_ok') {
        if (this.connectTimer !== null) this.deps.clearTimeout(this.connectTimer);
        this.connectTimer = null;
        this.status = { state: 'connected', attempt: 0 };
        if (this.keepaliveTimer !== null) this.deps.clearInterval(this.keepaliveTimer);
        // O daemon derruba após 60 s sem mensagem; o keepalive também mantém o service worker vivo.
        this.keepaliveTimer = this.deps.setInterval(() => {
          try {
            socket.send(JSON.stringify({ type: 'keepalive' }));
          } catch {
            // o close cuida
          }
        }, KEEPALIVE_INTERVAL_MS);
        try {
          this.deps.onConnected?.();
        } catch {
          // quem assina cuida dos próprios erros
        }
      } else if (this.status.state === 'connected') {
        void this.answer(gen, socket, msg);
      }
    };
    socket.onerror = () => {};
    socket.onclose = (ev) => {
      if (gen !== this.gen) return;
      if (ev.code === CLOSE_REPLACED) this.enterReplaced();
      else if (ev.code === CLOSE_AUTH_FAILED) this.enterAuthFailed();
      else if (ev.code === CLOSE_VERSION_MISMATCH) this.scheduleRetry(gen, 'version_mismatch');
      else this.scheduleRetry(gen, 'disconnected');
    };
  }

  private async answer(gen: number, socket: SocketLike, req: RequestMessage): Promise<void> {
    let res: ResponseMessage;
    try {
      res = await this.deps.handleRequest(req);
    } catch {
      res = { type: 'response', id: req.id, ok: false, error: { code: ErrorCode.INTERNAL, message: 'Erro interno da extensão.' } };
    }
    if (gen !== this.gen) return;
    try {
      socket.send(JSON.stringify(res));
    } catch {
      // socket fechado no meio: o daemon falha o pendente
    }
  }

  private enterReplaced(): void {
    this.clearTimers();
    this.socket = null;
    this.replacedAt = this.deps.now();
    this.deps.saveReplacedAt?.(this.replacedAt);
    this.status = { state: 'replaced', attempt: 0 };
  }

  /** Token recusado: não adianta insistir com o mesmo token. Espera restart() (opções salvas). */
  private enterAuthFailed(): void {
    this.clearTimers();
    this.socket = null;
    this.deps.saveAuthFailed?.(true);
    this.status = { state: 'auth_failed', attempt: 0 };
  }

  private scheduleRetry(gen: number, state: ConnectionState): void {
    this.clearTimers();
    this.socket = null;
    const delay = backoffDelay(this.status.attempt);
    this.status = { state, attempt: this.status.attempt + 1 };
    this.retryTimer = this.deps.setTimeout(() => {
      this.retryTimer = null;
      if (gen !== this.gen) return;
      this.status = { state: 'connecting', attempt: this.status.attempt };
      void this.connect(gen);
    }, delay);
  }
}

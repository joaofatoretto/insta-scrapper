import { randomUUID } from 'node:crypto';
import {
  CLOSE_AUTH_FAILED, CLOSE_GOING_AWAY, CLOSE_INVALID_MESSAGE, CLOSE_REPLACED, CLOSE_VERSION_MISMATCH, ErrorCode, PROTOCOL_VERSION,
  parseExtensionMessage, rpcErr,
} from '@insta/shared';
import type { DaemonMessage, RpcResponse, SignalMessage } from '@insta/shared';
import { WebSocket } from 'ws';
import { tokensEqual } from './security';

export interface ExtensionLinkOptions {
  token: string;
  authTimeoutMs: number;
  idleTimeoutMs: number;
  requestTimeoutMs: number;
  /** Só eventos; nunca conteúdo de mensagens, URLs ou o token. */
  log: (msg: string) => void;
  /** Sinal de bloqueio que a extensão viu (já validado: código e origem conhecidos). O daemon abre o disjuntor. */
  onSignal?: (signal: Omit<SignalMessage, 'type'>) => void;
}

/** A conexão com a extensão: uma por vez, autenticada, com requests pendentes por id. */
export interface ExtensionLink {
  readonly connected: boolean;
  /** Manda um request à extensão e espera a resposta (ou EXTENSION_NOT_CONNECTED, EXTENSION_DISCONNECTED, TIMEOUT). */
  request(method: string, params?: unknown, timeoutMs?: number): Promise<RpcResponse>;
  /** Recebe um WebSocket já aceito no upgrade (Origin e Host conferidos). */
  accept(ws: WebSocket): void;
  /** Falha os pendentes e derruba as conexões (encerramento do daemon). */
  shutdown(): void;
}

interface Pending {
  ws: WebSocket;
  timer: NodeJS.Timeout;
  settle: (r: RpcResponse) => void;
}

export function createExtensionLink(opts: ExtensionLinkOptions): ExtensionLink {
  const { log } = opts;
  let current: WebSocket | null = null;
  const sockets = new Set<WebSocket>();
  const pending = new Map<string, Pending>();

  function send(ws: WebSocket, msg: DaemonMessage): void {
    ws.send(JSON.stringify(msg));
  }

  function failPending(ws: WebSocket | null, code: string, message: string): void {
    for (const [id, p] of pending) {
      if (ws && p.ws !== ws) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      p.settle(rpcErr(code, message));
    }
  }

  function isOpen(ws: WebSocket | null): ws is WebSocket {
    return ws !== null && ws.readyState === WebSocket.OPEN;
  }

  function request(method: string, params?: unknown, timeoutMs = opts.requestTimeoutMs): Promise<RpcResponse> {
    const ws = current;
    if (!isOpen(ws)) {
      return Promise.resolve(rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.'));
    }
    return new Promise<RpcResponse>((resolve) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        log('request sem resposta: ' + method);
        resolve(rpcErr(ErrorCode.TIMEOUT, 'A extensão não respondeu a tempo.'));
      }, timeoutMs);
      pending.set(id, { ws, timer, settle: resolve });
      send(ws, { type: 'request', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  function accept(ws: WebSocket): void {
    sockets.add(ws);
    let authed = false;
    let lastSeen = Date.now();
    let idleTimer: NodeJS.Timeout | null = null;
    const authTimer = setTimeout(() => {
      if (!authed) {
        log('auth expirou');
        ws.close(CLOSE_AUTH_FAILED, 'auth timeout');
      }
    }, opts.authTimeoutMs);

    function onAuthed(): void {
      authed = true;
      clearTimeout(authTimer);
      // Socket morto (sem FIN) deixa de mandar keepalive: terminate() dispara 'close' e falha os pendentes.
      idleTimer = setInterval(() => {
        if (Date.now() - lastSeen > opts.idleTimeoutMs) {
          log('conexão ociosa derrubada');
          ws.terminate();
        }
      }, Math.max(10, Math.min(5_000, Math.floor(opts.idleTimeoutMs / 4))));
      const old = current;
      current = ws;
      if (old && old !== ws) {
        failPending(old, ErrorCode.EXTENSION_DISCONNECTED, 'Conexão da extensão substituída por outra.');
        old.close(CLOSE_REPLACED, 'replaced');
        log('conexão antiga substituída');
      }
      send(ws, { type: 'auth_ok', version: PROTOCOL_VERSION });
      log('extensão conectada');
    }

    ws.on('message', (data, isBinary) => {
      lastSeen = Date.now();
      if (isBinary) {
        ws.close(CLOSE_INVALID_MESSAGE, 'text only');
        return;
      }
      const parsed = parseExtensionMessage(data.toString());
      if (!authed) {
        if (!parsed.success || parsed.data.type !== 'auth' || !tokensEqual(parsed.data.token, opts.token)) {
          log('auth recusada');
          ws.close(CLOSE_AUTH_FAILED, 'unauthorized');
          return;
        }
        if (parsed.data.version !== PROTOCOL_VERSION) {
          log('auth recusada: versão do protocolo diferente');
          ws.close(CLOSE_VERSION_MISMATCH, 'protocol version');
          return;
        }
        onAuthed();
        return;
      }
      if (!parsed.success) {
        log('mensagem inválida da extensão');
        ws.close(CLOSE_INVALID_MESSAGE, 'invalid message');
        return;
      }
      const msg = parsed.data;
      if (msg.type === 'response') {
        const p = pending.get(msg.id);
        // Resposta tardia de um socket substituído (ou de request expirado) é ignorada.
        if (!p || p.ws !== ws) return;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.settle(msg.ok ? { ok: true, result: msg.result } : { ok: false, error: msg.error });
      } else if (msg.type === 'signal') {
        log('sinal de bloqueio da extensão: ' + msg.code + ' (' + msg.source + ')');
        try {
          opts.onSignal?.({ code: msg.code, source: msg.source, at: msg.at, ...(msg.queued ? { queued: true } : {}) });
        } catch {
          log('falha ao processar o sinal de bloqueio');
        }
      }
      // keepalive (e auth repetido): só renova lastSeen.
    });

    ws.on('close', () => {
      sockets.delete(ws);
      clearTimeout(authTimer);
      if (idleTimer) clearInterval(idleTimer);
      failPending(ws, ErrorCode.EXTENSION_DISCONNECTED, 'A extensão desconectou.');
      if (current === ws) {
        current = null;
        log('extensão desconectada');
      }
    });
    ws.on('error', () => {
      // O 'close' vem em seguida; o erro pode trazer dados do frame, então não vai para o log.
    });
  }

  return {
    get connected() {
      return isOpen(current);
    },
    request,
    accept,
    shutdown() {
      failPending(null, ErrorCode.EXTENSION_DISCONNECTED, 'Daemon encerrado.');
      for (const ws of sockets) {
        ws.close(CLOSE_GOING_AWAY, 'daemon shutdown');
        ws.terminate();
      }
      sockets.clear();
      current = null;
    },
  };
}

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
  /** Chamado a cada extensão conectada (versão certa), depois do auth_ok: ex.: a recarga pendente de um deploy. */
  onConnected?: () => void;
  /**
   * Há uma recarga pendente de um deploy? Consome o pedido (true uma vez). Uma extensão desatualizada com recarga pendente é
   * recarregada mesmo dentro do intervalo mínimo: a pasta copiada mudou.
   */
  takePendingReload?: () => boolean;
  /** Relógio do intervalo entre recargas de extensão desatualizada (testes); padrão Date.now. */
  now?: () => number;
}

/**
 * Extensão com versão de protocolo MAIS VELHA (sessão 1.7): em vez de só fechar com 4003 (ela nunca receberia a recarga e o
 * deploy:win pediria a recarga manual), o daemon a aceita num modo restrito: manda auth_ok (que destrava a extensão velha
 * para responder), um único request reload_extension e fecha com 4003 logo depois. O socket nunca vira a conexão atual: nenhum
 * outro request chega a ela. No máximo uma recarga a cada OUTDATED_RELOAD_MIN_INTERVAL_MS (a pasta copiada pode ainda ser a
 * velha, e recarregar de novo não adiantaria). Extensão mais NOVA que o daemon só é recusada (atualize e reinicie o daemon).
 */
export const OUTDATED_RELOAD_MIN_INTERVAL_MS = 10 * 60_000;
/** Quanto o socket da extensão desatualizada fica aberto depois do pedido de recarga. */
export const OUTDATED_RELOAD_CLOSE_MS = 3_000;

/** A versão da extensão é um número menor que o do daemon? (versões fora do formato numérico: não.) */
export function isOlderProtocol(version: string): boolean {
  return /^[0-9]{1,6}$/.test(version) && /^[0-9]{1,6}$/.test(PROTOCOL_VERSION) && Number(version) < Number(PROTOCOL_VERSION);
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
  const now = opts.now ?? Date.now;
  let lastOutdatedReload = Number.NEGATIVE_INFINITY;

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
    /** Extensão desatualizada no modo restrito: só a recarga foi pedida; nada mais é tratado, a não ser sinal de bloqueio. */
    let restricted = false;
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
      try {
        opts.onConnected?.();
      } catch {
        log('falha no aviso de extensão conectada');
      }
    }

    function reloadOutdated(): void {
      restricted = true;
      clearTimeout(authTimer);
      lastOutdatedReload = now();
      log('extensão desatualizada (protocolo mais velho): recarga pedida');
      send(ws, { type: 'auth_ok', version: PROTOCOL_VERSION });
      send(ws, { type: 'request', id: randomUUID(), method: 'reload_extension' });
      const t = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close(CLOSE_VERSION_MISMATCH, 'protocol version');
      }, OUTDATED_RELOAD_CLOSE_MS);
      ws.once('close', () => clearTimeout(t));
    }

    function forwardSignal(msg: SignalMessage): void {
      log('sinal de bloqueio da extensão: ' + msg.code + ' (' + msg.source + ')');
      try {
        opts.onSignal?.({ code: msg.code, source: msg.source, at: msg.at, ...(msg.queued ? { queued: true } : {}) });
      } catch {
        log('falha ao processar o sinal de bloqueio');
      }
    }

    ws.on('message', (data, isBinary) => {
      lastSeen = Date.now();
      if (isBinary) {
        ws.close(CLOSE_INVALID_MESSAGE, 'text only');
        return;
      }
      const parsed = parseExtensionMessage(data.toString());
      if (restricted) {
        // Só o sinal de bloqueio vale (segurança da conta); resposta da recarga e keepalive são ignorados.
        if (parsed.success && parsed.data.type === 'signal') forwardSignal(parsed.data);
        return;
      }
      if (!authed) {
        if (!parsed.success || parsed.data.type !== 'auth' || !tokensEqual(parsed.data.token, opts.token)) {
          log('auth recusada');
          ws.close(CLOSE_AUTH_FAILED, 'unauthorized');
          return;
        }
        if (parsed.data.version !== PROTOCOL_VERSION) {
          if (
            isOlderProtocol(parsed.data.version) &&
            (now() - lastOutdatedReload >= OUTDATED_RELOAD_MIN_INTERVAL_MS || opts.takePendingReload?.() === true)
          ) {
            reloadOutdated();
            return;
          }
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
        forwardSignal(msg);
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

// Sinais de bloqueio no service worker, sem APIs do Chrome: aceita o aviso do próprio content script numa aba do
// Instagram, liga o bloqueio local (LocalGuard) e repassa ao daemon pelo WebSocket ({ type: 'signal' }). Sem conexão, guarda
// na fila (storage, limitada) e manda depois da auth. Só código, origem e hora: nunca conteúdo nem URL.
import type { SignalMessage } from '@insta/shared';
import type { BlockCode, BlockSource } from '@insta/shared/block';
import type { GuardStorage, LocalGuard } from './local-guard';
import { parseBlockSignalMessage } from './messages';
import { isInstagramTabUrl } from './tabs';

/** Chave da fila no storage. */
export const PENDING_SIGNALS_KEY = 'pendingSignals';
/** Tamanho máximo da fila (um por código e origem já cabe com folga). */
export const MAX_PENDING_SIGNALS = 20;

/** Só aceita o sinal do content script da própria extensão numa aba do Instagram, com código e origem conhecidos. */
export function trustedSignal(
  message: unknown,
  sender: { id?: string; tab?: { url?: string } },
  extensionId: string,
): { code: BlockCode; source: BlockSource } | null {
  if (sender.id !== extensionId || !isInstagramTabUrl(sender.tab?.url)) return null;
  const m = parseBlockSignalMessage(message);
  return m ? { code: m.code, source: m.source } : null;
}

export interface SignalForwarderDeps {
  storage: GuardStorage;
  guard: LocalGuard;
  /** Manda pelo WebSocket se a conexão está autenticada; false = não mandou. */
  send(msg: SignalMessage): boolean;
  now?: () => number;
  /** Só códigos e números. */
  log?: (msg: string) => void;
}

function parseQueue(raw: unknown): SignalMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((m): m is SignalMessage => {
    const p = parseBlockSignalMessage({ ...(m as object), type: 'insta:blockSignal' });
    return p !== null && typeof (m as { at?: unknown }).at === 'number' && (m as { type?: unknown }).type === 'signal';
  });
}

export class SignalForwarder {
  readonly #deps: SignalForwarderDeps;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: SignalForwarderDeps) {
    this.#deps = deps;
  }

  /** Um sinal visto: bloqueia localmente e repassa ao daemon (ou enfileira). */
  accept(code: BlockCode, source: BlockSource): Promise<void> {
    return this.#serial(async () => {
      await this.#deps.guard.block(code, source);
      const msg: SignalMessage = { type: 'signal', code, source, at: (this.#deps.now ?? Date.now)() };
      this.#deps.log?.('sinal de bloqueio: ' + code + ' (' + source + ')');
      if (this.#deps.send(msg)) return;
      const pending = parseQueue(await this.#deps.storage.get(PENDING_SIGNALS_KEY));
      if (!pending.some((p) => p.code === code && p.source === source) && pending.length < MAX_PENDING_SIGNALS) pending.push(msg);
      await this.#deps.storage.set(PENDING_SIGNALS_KEY, pending);
    });
  }

  /** Depois da auth: manda a fila. O que não sair fica para a próxima. Devolve quantos mandou. */
  flush(): Promise<number> {
    return this.#serial(async () => {
      const pending = parseQueue(await this.#deps.storage.get(PENDING_SIGNALS_KEY));
      if (pending.length === 0) return 0;
      const left: SignalMessage[] = [];
      let sent = 0;
      for (const m of pending) {
        // queued: o daemon ignora se o sinal for de antes do último reset (o usuário já decidiu sobre aquele bloqueio).
        if (left.length === 0 && this.#deps.send({ ...m, queued: true })) sent++;
        else left.push(m);
      }
      await this.#deps.storage.set(PENDING_SIGNALS_KEY, left);
      return sent;
    });
  }

  /** Sinais na fila. */
  async pending(): Promise<SignalMessage[]> {
    return parseQueue(await this.#deps.storage.get(PENDING_SIGNALS_KEY));
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }
}

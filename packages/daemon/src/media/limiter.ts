// Limitador de concorrência dos downloads (sessão 3.1): no máximo N tarefas ao mesmo tempo (DOWNLOAD_CONCURRENCY = 2 para o
// CDN); as outras esperam em ordem de chegada. Uma tarefa na fila cujo signal aborta sai da fila sem rodar.
import { DOWNLOAD_CONCURRENCY } from '@insta/shared';

export interface Limiter {
  /** Roda fn quando houver vaga; rejeita com o motivo do abort se o signal abortar antes da vez. */
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Tarefas rodando agora. */
  readonly active: number;
  /** Tarefas esperando vaga. */
  readonly waiting: number;
}

export function createLimiter(max: number = DOWNLOAD_CONCURRENCY): Limiter {
  if (!Number.isInteger(max) || max < 1) throw new Error('limite de concorrência inválido');
  let active = 0;
  const queue: (() => void)[] = [];
  /** Fim de uma tarefa: a vaga passa direto para a primeira da fila (active fica), ou é liberada. */
  const next = (): void => {
    const go = queue.shift();
    if (go) go();
    else active--;
  };
  return {
    get active() {
      return active;
    },
    get waiting() {
      return queue.length;
    },
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      if (active >= max) {
        await new Promise<void>((resolve, reject) => {
          const go = (): void => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = (): void => {
            const i = queue.indexOf(go);
            if (i >= 0) queue.splice(i, 1);
            reject(signal!.reason);
          };
          queue.push(go);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
        // A vaga de quem saiu passou para esta tarefa (active não diminuiu).
      } else {
        active++;
      }
      try {
        return await fn();
      } finally {
        next();
      }
    },
  };
}

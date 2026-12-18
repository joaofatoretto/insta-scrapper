// Relógio injetável do governador: o real usa Date.now e setTimeout; os testes usam o FakeClock (testing.ts).

export interface Clock {
  /** Agora, em epoch ms. */
  now(): number;
  /** Espera ms. Com signal, termina antes (resolve, sem erro) quando ele aborta: quem chamou confere signal.aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      signal?.addEventListener('abort', done, { once: true });
    });
  },
};

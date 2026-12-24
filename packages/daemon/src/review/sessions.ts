// Quem pode usar a página de revisão (sessão 6.4). A página aprova mensagens em nome do usuário, então ela não fica aberta só porque o daemon está no ar:
//   - alguém com o token do daemon (pnpm review) avisa, de tempo em tempo, que a página está aberta (review_hold);
//   - só enquanto isso vale a página ganha uma sessão: um token de 32 bytes, que vai na resposta de um pedido dela mesma e fica só na memória dela;
//   - fechou, ou os avisos pararam: todas as sessões caem.
// Aqui só ficam os hashes. O token não passa por URL, cookie, armazenamento do navegador nem log.
import { createHash, randomBytes } from 'node:crypto';
import { REVIEW_HOLD_MS } from '@insta/shared';

/** Cada recarga da página pede uma sessão; as mais velhas saem. */
const MAX_SESSIONS = 20;
const digest = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export class ReviewSessions {
  readonly #now: () => number;
  readonly #holders = new Map<string, number>();
  readonly #sessions = new Set<string>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  hold(holder: string, on: boolean): void {
    if (on) this.#holders.set(holder, this.#now() + REVIEW_HOLD_MS);
    else this.#holders.delete(holder);
    void this.open;
  }

  /** A página está aberta? Se não está mais, as sessões acabam aqui. */
  get open(): boolean {
    const now = this.#now();
    for (const [holder, until] of this.#holders) if (until <= now) this.#holders.delete(holder);
    if (this.#holders.size === 0) this.#sessions.clear();
    return this.#holders.size > 0;
  }

  /** Uma sessão nova; null = a página não está aberta. */
  start(): string | null {
    if (!this.open) return null;
    const token = randomBytes(32).toString('hex');
    this.#sessions.add(digest(token));
    for (const old of this.#sessions) {
      if (this.#sessions.size <= MAX_SESSIONS) break;
      this.#sessions.delete(old);
    }
    return token;
  }

  /** Procura pelo hash: o tempo da resposta não diz nada sobre o token. */
  valid(token: string | null): boolean {
    return this.open && token !== null && this.#sessions.has(digest(token));
  }
}

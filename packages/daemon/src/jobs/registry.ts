// Registro dos tipos de job. Sessões futuras registram os seus (listas de curtidas, seguidores...).
import type { JobType } from './types';

const TYPE_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

export class JobRegistry {
  readonly #types = new Map<string, JobType<any>>();

  register<P>(t: JobType<P>): this {
    if (!TYPE_PATTERN.test(t.type)) throw new Error('nome de tipo de job inválido: ' + t.type);
    if (this.#types.has(t.type)) throw new Error('tipo de job já registrado: ' + t.type);
    this.#types.set(t.type, t as JobType<any>);
    return this;
  }

  get(type: string): JobType<unknown> | undefined {
    return this.#types.get(type);
  }

  has(type: string): boolean {
    return this.#types.has(type);
  }

  types(): string[] {
    return [...this.#types.keys()];
  }
}

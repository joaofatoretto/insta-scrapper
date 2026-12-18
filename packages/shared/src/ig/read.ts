// Leitura defensiva de JSON do Instagram: nunca lança por formato. Campo ausente ou de tipo errado vira null
// e um aviso com caminho, tipo esperado e tipo encontrado. Avisos nunca carregam valores (conteúdo do Instagram).

/** Aviso de formato: só caminho (nomes de campo e índices) e tipos, nunca valores. */
export interface ShapeWarning {
  /** Caminho no JSON, ex.: 'data.user.follower_count' ou 'data.x.edges[3].node.code'. */
  path: string;
  /** O que o parser esperava, ex.: 'string', 'integer', 'object', 'string|null'. */
  expected: string;
  /** O que veio: 'missing', 'null', 'string', 'integer', 'number', 'boolean', 'array', 'object', 'unsafe-integer' ou 'exception'. */
  got: string;
}

/** Resultado de todo parser: o valor normalizado (null se a raiz não foi reconhecida) e os avisos de formato. */
export interface ParseResult<T> {
  value: T | null;
  warnings: ShapeWarning[];
}

export type JsonKind = 'missing' | 'null' | 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';

export function kindOf(v: unknown): JsonKind {
  if (v === undefined) return 'missing';
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  switch (typeof v) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'number':
      return Number.isInteger(v) ? 'integer' : 'number';
    case 'object':
      return 'object';
    default:
      return 'object';
  }
}

/**
 * Quanto o campo é exigido nesta forma de resposta.
 * req: precisa existir e não ser null; nullable: precisa existir, null vale; opt: pode faltar, null vale.
 * Tipo errado gera aviso em qualquer caso.
 */
export type Need = 'req' | 'nullable' | 'opt';

export type Obj = Record<string, unknown>;

/** Teto de avisos por resposta (uma lista com o mesmo defeito em cada item não inunda). */
export const MAX_WARNINGS = 50;

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function join(base: string, key: string): string {
  return base === '' ? key : base + '.' + key;
}

/** Coleta avisos e lê campos com tipo conferido. */
export class Reader {
  readonly warnings: ShapeWarning[] = [];
  private readonly seen = new Set<string>();

  /** Aviso uma vez por caminho genérico (índices viram []) e por tipo; no máximo MAX_WARNINGS. */
  warn(path: string, expected: string, got: string): void {
    const key = path.replace(/\[\d+\]/g, '[]') + '|' + expected + '|' + got;
    if (this.seen.has(key) || this.warnings.length >= MAX_WARNINGS) return;
    this.seen.add(key);
    this.warnings.push({ path, expected, got });
  }

  result<T>(value: T | null): ParseResult<T> {
    return { value, warnings: this.warnings };
  }

  private field<T>(
    o: Obj | null, key: string, base: string, need: Need, expected: string, accept: (v: unknown) => T | undefined,
  ): T | null {
    if (o === null) return null;
    const v = o[key];
    const path = join(base, key);
    if (v === undefined) {
      if (need !== 'opt') this.warn(path, need === 'req' ? expected : expected + '|null', 'missing');
      return null;
    }
    if (v === null) {
      if (need === 'req') this.warn(path, expected, 'null');
      return null;
    }
    const out = accept(v);
    if (out === undefined) {
      this.warn(path, need === 'req' ? expected : expected + '|null', kindOf(v));
      return null;
    }
    return out;
  }

  str(o: Obj | null, key: string, base: string, need: Need): string | null {
    return this.field(o, key, base, need, 'string', (v) => (typeof v === 'string' ? v : undefined));
  }

  /** Número finito (integer nas respostas da rede; number no JSON embutido no HTML). */
  num(o: Obj | null, key: string, base: string, need: Need): number | null {
    return this.field(o, key, base, need, 'number', (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined));
  }

  bool(o: Obj | null, key: string, base: string, need: Need): boolean | null {
    return this.field(o, key, base, need, 'boolean', (v) => (typeof v === 'boolean' ? v : undefined));
  }

  /**
   * Id: string, ou inteiro seguro convertido em string (algumas formas trazem pk como integer). Inteiro fora da faixa
   * segura já perdeu dígitos no JSON.parse: null e aviso com got 'unsafe-integer'.
   */
  id(o: Obj | null, key: string, base: string, need: Need): string | null {
    if (o !== null && typeof o[key] === 'number' && Number.isInteger(o[key]) && !Number.isSafeInteger(o[key])) {
      this.warn(join(base, key), need === 'req' ? 'string' : 'string|null', 'unsafe-integer');
      return null;
    }
    return this.field(o, key, base, need, 'string', (v) => {
      if (typeof v === 'string') return v;
      if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
      return undefined;
    });
  }

  obj(o: Obj | null, key: string, base: string, need: Need): Obj | null {
    return this.field(o, key, base, need, 'object', (v) => (isObj(v) ? v : undefined));
  }

  arr(o: Obj | null, key: string, base: string, need: Need): unknown[] | null {
    return this.field(o, key, base, need, 'array', (v) => (Array.isArray(v) ? v : undefined));
  }

  /** Item de lista que precisa ser objeto; outro tipo gera aviso e é pulado. */
  item(v: unknown, path: string): Obj | null {
    if (isObj(v)) return v;
    this.warn(path, 'object', kindOf(v));
    return null;
  }

  /** Raiz da resposta: precisa ser objeto. */
  root(json: unknown, path = '$'): Obj | null {
    if (isObj(json)) return json;
    this.warn(path, 'object', kindOf(json));
    return null;
  }
}

/** Mapeia os itens de uma lista, pulando os que não se normalizam (o aviso já foi dado). */
export function mapItems<T>(list: unknown[] | null, base: string, fn: (v: unknown, path: string) => T | null): T[] {
  const out: T[] = [];
  if (list === null) return out;
  list.forEach((v, i) => {
    const x = fn(v, base + '[' + i + ']');
    if (x !== null) out.push(x);
  });
  return out;
}

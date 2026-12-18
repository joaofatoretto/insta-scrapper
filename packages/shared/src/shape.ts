// Forma de um JSON (tipos, chaves e tamanhos), nunca valores. Genérico: não conhece o formato de nenhuma resposta.
// Usado pela sonda net_probe para mapear o que a página baixa sem guardar conteúdo do Instagram.

/** Tamanho exato, ou faixa quando várias formas foram mescladas. */
export type SizeRange = number | { min: number; max: number };

export type Shape =
  | { type: 'null' }
  | { type: 'boolean' }
  | { type: 'integer' }
  | { type: 'number' }
  | { type: 'string'; length: SizeRange }
  | { type: 'array'; length: SizeRange; items?: Shape; sampled?: number }
  | {
      type: 'object';
      /** Nomes de campo (ordenados) e suas formas. */
      keys: Record<string, Shape>;
      /** Campos que faltam em alguma das formas mescladas. */
      optional?: string[];
      /** Chaves que parecem dado (ids, handles...), juntadas num marcador: quantas e a forma mesclada dos valores. */
      dataKeys?: { count: SizeRange; value: Shape };
      /** Campos além do teto de chaves por objeto (contados, sem forma). */
      omittedKeys?: number;
    }
  | { type: 'union'; of: Shape[] }
  | { type: 'truncated'; reason: 'depth' | 'size' };

export interface ShapeOptions {
  /** Profundidade máxima (objetos e listas aninhados). */
  maxDepth?: number;
  /** Campos com nome por objeto. */
  maxKeys?: number;
  /** Elementos de cada lista usados na forma dos itens (os primeiros). */
  arraySample?: number;
  /** Nós de forma no total (teto do tamanho da saída). */
  maxNodes?: number;
}

export const SHAPE_DEFAULTS: Required<ShapeOptions> = { maxDepth: 24, maxKeys: 200, arraySample: 20, maxNodes: 20_000 };

/** Nome de campo: identificador simples, até 64 caracteres, sem sequência longa de dígitos (essa cara é de id). */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export function isFieldName(key: string): boolean {
  return FIELD_NAME.test(key) && !/[0-9]{4,}/.test(key);
}

function rangeOf(a: SizeRange, b: SizeRange): SizeRange {
  const lo = Math.min(typeof a === 'number' ? a : a.min, typeof b === 'number' ? b : b.min);
  const hi = Math.max(typeof a === 'number' ? a : a.max, typeof b === 'number' ? b : b.max);
  return lo === hi ? lo : { min: lo, max: hi };
}

/** Mescla duas formas (para itens de listas, valores de chaves de dado e respostas repetidas). */
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (a.type === 'union' || b.type === 'union') {
    const all = [...(a.type === 'union' ? a.of : [a]), ...(b.type === 'union' ? b.of : [b])];
    const out: Shape[] = [];
    for (const s of all) {
      const i = out.findIndex((o) => kind(o) === kind(s));
      if (i < 0) out.push(s);
      else out[i] = mergeShapes(out[i]!, s);
    }
    return out.length === 1 ? out[0]! : { type: 'union', of: out.sort((x, y) => kind(x).localeCompare(kind(y))) };
  }
  if ((a.type === 'integer' && b.type === 'number') || (a.type === 'number' && b.type === 'integer')) return { type: 'number' };
  if (a.type !== b.type) return mergeShapes({ type: 'union', of: [a] }, { type: 'union', of: [b] });
  switch (a.type) {
    case 'string':
      return { type: 'string', length: rangeOf(a.length, (b as typeof a).length) };
    case 'array': {
      const bb = b as typeof a;
      const items = a.items && bb.items ? mergeShapes(a.items, bb.items) : (a.items ?? bb.items);
      return { type: 'array', length: rangeOf(a.length, bb.length), ...(items ? { items } : {}) };
    }
    case 'object': {
      const bb = b as typeof a;
      const names = [...new Set([...Object.keys(a.keys), ...Object.keys(bb.keys)])].sort();
      const keys: Record<string, Shape> = {};
      const optional = new Set([...(a.optional ?? []), ...(bb.optional ?? [])]);
      for (const k of names) {
        const x = a.keys[k];
        const y = bb.keys[k];
        keys[k] = x && y ? mergeShapes(x, y) : (x ?? y)!;
        if (!x || !y) optional.add(k);
      }
      let dataKeys = a.dataKeys ?? bb.dataKeys;
      if (a.dataKeys && bb.dataKeys) {
        dataKeys = { count: rangeOf(a.dataKeys.count, bb.dataKeys.count), value: mergeShapes(a.dataKeys.value, bb.dataKeys.value) };
      }
      const omitted = (a.omittedKeys ?? 0) + (bb.omittedKeys ?? 0);
      return {
        type: 'object',
        keys,
        ...(optional.size > 0 ? { optional: [...optional].sort() } : {}),
        ...(dataKeys ? { dataKeys } : {}),
        ...(omitted > 0 ? { omittedKeys: omitted } : {}),
      };
    }
    case 'truncated':
      return a.reason === (b as typeof a).reason ? a : { type: 'truncated', reason: 'size' };
    default:
      return a;
  }
}

function kind(s: Shape): string {
  return s.type === 'truncated' ? 'truncated:' + s.reason : s.type;
}

/**
 * A forma de um valor JSON: cada valor vira tipo e tamanho (null, boolean, integer|number, string com length, array com
 * length e a forma mesclada de uma amostra dos itens, object com os campos ordenados). Chaves que parecem dado viram um
 * marcador (dataKeys). Tetos de profundidade, de campos por objeto e de nós no total, com marcador de corte.
 */
export function shapeOf(value: unknown, options: ShapeOptions = {}): Shape {
  const o = { ...SHAPE_DEFAULTS, ...options };
  let nodes = 0;
  const walk = (v: unknown, depth: number): Shape => {
    if (++nodes > o.maxNodes) return { type: 'truncated', reason: 'size' };
    if (v === null || v === undefined) return { type: 'null' };
    if (typeof v === 'boolean') return { type: 'boolean' };
    if (typeof v === 'number') return Number.isInteger(v) ? { type: 'integer' } : { type: 'number' };
    if (typeof v === 'string') return { type: 'string', length: v.length };
    if (typeof v !== 'object') return { type: 'null' };
    if (depth >= o.maxDepth) return { type: 'truncated', reason: 'depth' };
    if (Array.isArray(v)) {
      const sample = v.slice(0, o.arraySample);
      let items: Shape | undefined;
      for (const x of sample) {
        const s = walk(x, depth + 1);
        items = items ? mergeShapes(items, s) : s;
      }
      return { type: 'array', length: v.length, ...(items ? { items } : {}), ...(v.length > sample.length ? { sampled: sample.length } : {}) };
    }
    const keys: Record<string, Shape> = {};
    let named = 0;
    let omitted = 0;
    let dataCount = 0;
    let dataValue: Shape | undefined;
    for (const k of Object.keys(v).sort()) {
      const child = (v as Record<string, unknown>)[k];
      if (!isFieldName(k)) {
        dataCount++;
        if (dataCount <= o.arraySample) {
          const s = walk(child, depth + 1);
          dataValue = dataValue ? mergeShapes(dataValue, s) : s;
        }
        continue;
      }
      if (named >= o.maxKeys) {
        omitted++;
        continue;
      }
      named++;
      keys[k] = walk(child, depth + 1);
    }
    return {
      type: 'object',
      keys,
      ...(dataCount > 0 ? { dataKeys: { count: dataCount, value: dataValue ?? { type: 'null' } } } : {}),
      ...(omitted > 0 ? { omittedKeys: omitted } : {}),
    };
  };
  return walk(value, 0);
}

/** Corpo capturado já interpretado: JSON, várias partes JSON por linha (GraphQL em partes) ou ilegível. */
export type ParsedBody =
  | { format: 'json'; prefixed: boolean; value: unknown }
  | { format: 'ndjson'; prefixed: boolean; parts: unknown[] }
  | { format: 'unparsable'; prefixed: boolean; length: number };

const ANTI_JSON_PREFIX = /^\s*for\s*\(\s*;\s*;\s*\)\s*;/;

/** Tira o prefixo for (;;); se houver, tenta JSON; senão JSON por linha; senão 'unparsable' com o tamanho. */
export function parseCapturedBody(text: string): ParsedBody {
  const prefixed = ANTI_JSON_PREFIX.test(text);
  const body = prefixed ? text.replace(ANTI_JSON_PREFIX, '') : text;
  try {
    return { format: 'json', prefixed, value: JSON.parse(body) };
  } catch {
    // tenta por linha
  }
  const lines = body.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length >= 2) {
    try {
      return { format: 'ndjson', prefixed, parts: lines.map((l) => JSON.parse(l) as unknown) };
    } catch {
      // ilegível
    }
  }
  return { format: 'unparsable', prefixed, length: text.length };
}

/** Forma de um corpo capturado (o que a sonda grava). */
export interface BodyShape {
  format: ParsedBody['format'];
  prefixed: boolean;
  /** Forma do JSON; em ndjson, a de uma lista com as partes. Ausente se ilegível. */
  shape?: Shape;
}

export function bodyShape(text: string, options?: ShapeOptions): BodyShape {
  const p = parseCapturedBody(text);
  if (p.format === 'json') return { format: 'json', prefixed: p.prefixed, shape: shapeOf(p.value, options) };
  if (p.format === 'ndjson') return { format: 'ndjson', prefixed: p.prefixed, shape: shapeOf(p.parts, options) };
  return { format: 'unparsable', prefixed: p.prefixed };
}

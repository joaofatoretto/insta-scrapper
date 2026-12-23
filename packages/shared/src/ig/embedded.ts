// JSON embutido no HTML numa carga do zero (sessão 1.6): num bloco <script type="application/json">, acha os objetos
// __bbox.result.data que têm uma chave de dados conhecida (IG_DATA_KEYS), com o nome da consulta do preloader quando houver.
// Sem zod e sem os parsers: roda no content script (subpath @insta/shared/ig/embedded). O conteúdo é do Instagram (dado não
// confiável): nada daqui vai para log.
//
// Estrutura observada (padrão Meta, sessão 1.3):
// {"require":[["ScheduledServerJS","handle",null,[{"__bbox":{"require":[["RelayPrefetchedStreamCache","next",[],
//   ["adp_<Consulta>RelayPreloader_<id>",{"__bbox":{"complete":true,"result":{"data":{...},"extensions":{...}}}}]]]}}]]]}
import { EMBEDDED_MAX_BLOCK_CHARS, NET_FRIENDLY_NAME_PATTERN } from '../constants';
import type { IgKind } from './registry';

/** Chave de data.* que identifica a resposta quando falta o friendly name (e no JSON embutido no HTML). */
export const IG_DATA_KEYS: Readonly<Record<string, IgKind>> = {
  xdt_api__v1__feed__user_timeline_graphql_connection: 'timeline',
  xdt_api__v1__media__shortcode__web_info: 'mediaInfo',
  xdt_api__v1__clips__home__connection_v2: 'clipsFeed',
  xdt_fbsearch__top_serp_graphql: 'keywordSearch',
  xdt_api__v1__fbsearch__topsearch_connection: 'topSearch',
  xig_user_by_igid_v2: 'hoverCard',
  // Aba de marcados e contas sugeridas do perfil (sessão 4.4): vistas só pela rede.
  xdt_api__v1__usertags__user_id__feed_connection: 'tagged',
  xdt_api__v1__discover__chaining: 'suggested',
  // Primeira página de comentários embutida em /p/<sc>/ (PolarisPostCommentsContainerQuery, sessão 2.3). Nome genérico: o
  // filtro barato continua exigindo "__bbox" e a chave entre aspas, e só o data de um __bbox.result conta.
  comments_media: 'commentsMedia',
};

/** Profundidade máxima da árvore percorrida (a estrutura observada fica abaixo de 15 níveis até o data). */
export const EMBEDDED_MAX_DEPTH = 48;
/** Objetos e listas visitados por bloco, no máximo (os payloads de dados não são percorridos). */
export const EMBEDDED_MAX_NODES = 100_000;
/** Entradas devolvidas por bloco, no máximo. */
export const EMBEDDED_MAX_BLOCK_ENTRIES = 8;

/** "adp_<Consulta>RelayPreloader_<id>": a string irmã do objeto __bbox no RelayPrefetchedStreamCache. */
const PRELOADER = /^adp_([A-Za-z0-9_]+?)RelayPreloader_/;

/** Um data embutido reconhecível e, se deu para ler, o nome da consulta do preloader (ex.: PolarisPostRootQuery). */
export interface EmbeddedData {
  data: Record<string, unknown>;
  queryName?: string;
}

export interface ExtractOptions {
  maxChars?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxEntries?: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** O data tem alguma chave de IG_DATA_KEYS? */
export function hasKnownDataKey(data: unknown): data is Record<string, unknown> {
  if (!isPlainObject(data)) return false;
  for (const key of Object.keys(IG_DATA_KEYS)) if (Object.hasOwn(data, key)) return true;
  return false;
}

/** Filtro barato, antes do JSON.parse: o texto tem "__bbox" e alguma chave de dados conhecida entre aspas. */
export function mightHoldEmbeddedData(text: string): boolean {
  if (!text.includes('"__bbox"')) return false;
  for (const key of Object.keys(IG_DATA_KEYS)) if (text.includes('"' + key + '"')) return true;
  return false;
}

/** Nome da consulta na lista que contém o objeto __bbox (a string "adp_<Consulta>RelayPreloader_..."), ou undefined. */
function queryNameIn(siblings: readonly unknown[] | null): string | undefined {
  if (siblings === null) return undefined;
  for (const s of siblings) {
    if (typeof s !== 'string') continue;
    const m = PRELOADER.exec(s);
    if (m && m[1] !== undefined && NET_FRIENDLY_NAME_PATTERN.test(m[1])) return m[1];
  }
  return undefined;
}

interface Item {
  value: object;
  depth: number;
  /** A lista onde o objeto está (para achar o nome do preloader), ou null se ele é valor de uma chave. */
  siblings: readonly unknown[] | null;
}

/**
 * Texto de um bloco → os data reconhecíveis, na ordem do documento. Bloco grande demais, sem __bbox ou sem chave
 * conhecida não é parseado; JSON inválido, profundidade ou nós acima do teto param a busca (devolve o que já achou).
 * Os objetos __bbox.result são carga de dados: nunca são percorridos. Nunca lança.
 */
export function extractEmbeddedData(text: unknown, opts: ExtractOptions = {}): EmbeddedData[] {
  const maxChars = opts.maxChars ?? EMBEDDED_MAX_BLOCK_CHARS;
  const maxDepth = opts.maxDepth ?? EMBEDDED_MAX_DEPTH;
  const maxNodes = opts.maxNodes ?? EMBEDDED_MAX_NODES;
  const maxEntries = opts.maxEntries ?? EMBEDDED_MAX_BLOCK_ENTRIES;
  const out: EmbeddedData[] = [];
  try {
    if (typeof text !== 'string' || text.length > maxChars || !mightHoldEmbeddedData(text)) return out;
    const root: unknown = JSON.parse(text);
    if (typeof root !== 'object' || root === null) return out;
    const stack: Item[] = [{ value: root, depth: 0, siblings: null }];
    let nodes = 0;
    while (stack.length > 0 && out.length < maxEntries) {
      const { value, depth, siblings } = stack.pop()!;
      if (++nodes > maxNodes) break;
      if (Array.isArray(value)) {
        if (depth >= maxDepth) continue;
        // De trás para a frente: a pilha devolve na ordem do documento.
        for (let i = value.length - 1; i >= 0; i--) {
          const child: unknown = value[i];
          if (typeof child === 'object' && child !== null) stack.push({ value: child, depth: depth + 1, siblings: value });
        }
        continue;
      }
      const obj = value as Record<string, unknown>;
      const bbox = Object.hasOwn(obj, '__bbox') ? obj['__bbox'] : undefined;
      if (isPlainObject(bbox) && Object.hasOwn(bbox, 'result')) {
        const result = bbox['result'];
        const data = isPlainObject(result) ? result['data'] : undefined;
        if (hasKnownDataKey(data)) {
          const queryName = queryNameIn(siblings);
          out.push(queryName !== undefined ? { data, queryName } : { data });
        }
        continue;
      }
      if (depth >= maxDepth) continue;
      const keys = Object.keys(obj);
      for (let i = keys.length - 1; i >= 0; i--) {
        const child = obj[keys[i]!];
        if (typeof child === 'object' && child !== null) stack.push({ value: child, depth: depth + 1, siblings: null });
      }
    }
  } catch {
    // JSON inválido ou qualquer surpresa: fica o que já foi achado.
  }
  return out;
}

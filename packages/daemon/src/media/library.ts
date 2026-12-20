// Biblioteca de mídia (sessão 3.1, T3): a pasta onde o job 'download' grava, uma pasta por post, e o meta.json de cada uma.
// - Pasta: INSTA_LIBRARY_DIR, senão config.json { "library": { "dir": "..." } }, senão <dataDir>/library (fora do repositório).
//   Caminho absoluto (ou ~/...); inválido = LibraryConfigError e o daemon não sobe. Pastas 700, arquivos 600.
// - Pasta do post: <library>/<shortcode>/ (sem shortcode válido: o id do post). Só [A-Za-z0-9_-]: nunca sai da biblioteca.
// - meta.json: gravado por último e de forma atômica; ids, tipo, datas e a lista de arquivos (nome, tipo, posição, bytes,
//   largura, altura, áudio). Sem URLs, legenda ou outro texto do Instagram.
// - Dedupe: arquivo listado no meta.json e presente com o mesmo tamanho = já está (nunca precisa da URL de novo).
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AUDIO_STATES, DOWNLOAD_FILE_KINDS, LIBRARY_DIR_ENV, LIBRARY_META_FILE, POST_TYPES } from '@insta/shared';
import { z } from 'zod';
import { POST_ID_PATTERN, SHORTCODE_PATTERN } from '../db/store';
import { configPath } from '../governor/config';
import { writeJsonAtomic } from '../state-file';

/** Pasta da biblioteca inválida (config.json ou INSTA_LIBRARY_DIR): o daemon não sobe. */
export class LibraryConfigError extends Error {
  override name = 'LibraryConfigError';
}

const libraryConfigSchema = z.object({ dir: z.string().min(1).max(4_096) }).strict();

/**
 * Caminho absoluto, ou ~/... (pasta do usuário). Relativo = fail(mensagem) (dependeria de onde o daemon foi aberto). Também usado
 * pela pasta do video-script (sessão 3.2).
 */
export function absoluteConfigPath(p: string, source: string, fail: (message: string) => Error): string {
  const t = p.trim();
  if (t === '~' || t.startsWith('~/')) return resolve(join(homedir(), t.slice(1)));
  if (!isAbsolute(t)) throw fail(source + ': precisa ser um caminho absoluto (ou começar com ~/)');
  return resolve(t);
}

/**
 * Valor da chave key de <configDir>/config.json; undefined sem arquivo ou sem a chave. Ilegível ou JSON inválido = fail(mensagem)
 * (com o caminho do arquivo).
 */
export function configFileKey(configDir: string, key: string, fail: (message: string) => Error): unknown {
  const path = configPath(configDir);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw fail(path + ': não foi possível ler (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + ')');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw fail(path + ': JSON inválido');
  }
  return typeof json === 'object' && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>)[key] : undefined;
}

const libraryError = (m: string) => new LibraryConfigError(m);

/** library.dir de <configDir>/config.json; null sem arquivo ou sem a chave. Ilegível ou fora do formato = LibraryConfigError. */
function libraryFromConfig(configDir: string): string | null {
  const lib = configFileKey(configDir, 'library', libraryError);
  if (lib === undefined) return null;
  const path = configPath(configDir);
  const r = libraryConfigSchema.safeParse(lib);
  if (!r.success) throw new LibraryConfigError(path + ': library precisa ser { "dir": "<caminho absoluto>" }');
  return absoluteConfigPath(r.data.dir, path + ': library.dir', libraryError);
}

/** Pasta da biblioteca: INSTA_LIBRARY_DIR, senão config.json (library.dir), senão <dataDir>/library. */
export function resolveLibraryDir(configDir: string, dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[LIBRARY_DIR_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== '') return absoluteConfigPath(fromEnv, LIBRARY_DIR_ENV, libraryError);
  return libraryFromConfig(configDir) ?? join(resolve(dataDir), 'library');
}

/** Nome da pasta de um post: o shortcode, senão o id. null = nenhum dos dois no formato (não grava). */
export function postFolder(post: { id: string; shortcode: string | null }): string | null {
  if (post.shortcode !== null && SHORTCODE_PATTERN.test(post.shortcode)) return post.shortcode;
  return POST_ID_PATTERN.test(post.id) ? post.id : null;
}

/** Caminho da pasta do post dentro da biblioteca (confere que não sai dela). */
export function postDir(library: string, folder: string): string {
  const dir = join(library, folder);
  const rel = relative(library, dir);
  if (rel === '' || rel.startsWith('..') || rel.includes(sep) || isAbsolute(rel)) throw new Error('pasta de post fora da biblioteca');
  return dir;
}

/** Nome de arquivo aceito no meta.json (os que o job grava: video.mp4, 01.jpg, thumb.webp, audio.m4a...). */
export const LIBRARY_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}\.[a-z0-9]{1,8}$/;

const count = z.number().int().nonnegative();
export const metaFileSchema = z.object({
  name: z.string().regex(LIBRARY_FILE_NAME),
  kind: z.enum(DOWNLOAD_FILE_KINDS),
  /** Posição da mídia (0 no post de vídeo ou imagem; a do filho no carrossel, 0-based; o nome usa 1-based). */
  position: count,
  bytes: count,
  width: count.nullable(),
  height: count.nullable(),
  /** Vídeo e áudio: ok, silent, missing ou unchecked; imagem: null. */
  audio: z.enum(AUDIO_STATES).nullable(),
});
export type MetaFile = z.infer<typeof metaFileSchema>;

export const libraryMetaSchema = z.object({
  postId: z.string().max(64),
  shortcode: z.string().max(64).nullable(),
  ownerId: z.string().max(32).nullable(),
  type: z.enum(POST_TYPES),
  /** taken_at (segundos Unix) ou null. */
  takenAt: z.number().int().nullable(),
  /** Última gravação desta pasta (epoch ms). */
  downloadedAt: count,
  files: z.array(metaFileSchema).max(500),
  /** ffmpeg e ffprobe na última gravação: ok ou missing. */
  ffmpeg: z.enum(['ok', 'missing']),
});
export type LibraryMeta = z.infer<typeof libraryMetaSchema>;

/** Chave de um arquivo no meta: tipo e posição (o nome pode mudar de extensão: jpg, webp...). */
export const fileKey = (f: { kind: string; position: number }): string => f.kind + ':' + f.position;

/** meta.json da pasta; null sem arquivo ou fora do formato (aí nada conta como presente). */
export function readMeta(dir: string): LibraryMeta | null {
  let text: string;
  try {
    text = readFileSync(join(dir, LIBRARY_META_FILE), 'utf8');
  } catch {
    return null;
  }
  try {
    const r = libraryMetaSchema.safeParse(JSON.parse(text));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Arquivos do meta presentes na pasta com o mesmo tamanho (o dedupe). */
export function presentFiles(dir: string, meta: LibraryMeta | null): MetaFile[] {
  if (meta === null) return [];
  return meta.files.filter((f) => {
    try {
      const st = statSync(join(dir, f.name));
      return st.isFile() && st.size === f.bytes;
    } catch {
      return false;
    }
  });
}

/** Grava o meta.json (atômico, 600), com os arquivos em ordem de posição e tipo. */
export function writeMeta(dir: string, meta: LibraryMeta): void {
  const order = (k: string) => DOWNLOAD_FILE_KINDS.indexOf(k as (typeof DOWNLOAD_FILE_KINDS)[number]);
  const files = [...meta.files].sort((a, b) => a.position - b.position || order(a.kind) - order(b.kind));
  writeJsonAtomic(join(dir, LIBRARY_META_FILE), libraryMetaSchema.parse({ ...meta, files }));
}

// A mídia na pasta do post no video-script (sessão 3.2, T2): o que a biblioteca da sessão 3.1 já baixou, nos nomes que o
// download.py e o prep.py do video-script procuram, para o download.py pular o post. Reel: video.mp4 (e thumb.jpg). Imagem:
// slide_01.jpg (e thumb.jpg). Carrossel: slide_NN.jpg de cada filho (NN = a posição do filho em media.images, 1-based) e
// slide_NN.mp4 dos filhos de vídeo (e thumb.jpg). Hard link da biblioteca (sem hard link: cópia); webp/png/heic viram jpg pelo
// ffmpeg; vídeo sem o áudio esperado fica de fora (AUDIO_MISSING). Arquivo que já está na pasta fica como está (nunca sobrescrito). Nada aqui lê o Instagram ou o CDN.
import { copyFile, link, lstat, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { MediaRow, PostRow } from '../db/store';
import { fileKey, postDir, postFolder, presentFiles, readMeta } from '../media/library';
import type { MetaFile } from '../media/library';
import type { ImageConverter } from '../media/ffmpeg';
import { rowType } from '../post-rows';
import { carouselChildren } from './meta';

/** Um arquivo que o video-script espera na pasta do post. */
export interface WantedFile {
  /** Nome na pasta do video-script. */
  name: string;
  /** De onde vem, em ordem de preferência (tipo e posição do arquivo no meta.json da biblioteca). */
  from: { kind: MetaFile['kind']; position: number }[];
  /** Conta para downloaded (thumb.jpg não conta: o download.py baixa a capa à parte e não a exige). */
  required: boolean;
}

const nn = (i: number) => String(i).padStart(2, '0');

/** Os arquivos que o video-script espera de um post, pelos nomes do download.py. */
export function wantedVideoScriptFiles(row: Pick<PostRow, 'media_type'>, media: readonly MediaRow[]): WantedFile[] {
  const kind = rowType(row);
  const thumb: WantedFile = { name: 'thumb.jpg', from: [{ kind: 'thumb', position: 0 }], required: false };
  if (kind === 'reel') return [{ name: 'video.mp4', from: [{ kind: 'video', position: 0 }], required: true }, thumb];
  if (kind === 'image') {
    // A capa do post de imagem é a própria imagem (a 3.1 grava as duas): uma serve pela outra.
    return [
      { name: 'slide_01.jpg', from: [{ kind: 'image', position: 0 }, { kind: 'thumb', position: 0 }], required: true },
      { name: 'thumb.jpg', from: [{ kind: 'thumb', position: 0 }, { kind: 'image', position: 0 }], required: false },
    ];
  }
  const out: WantedFile[] = [];
  carouselChildren(media).forEach((m, i) => {
    // O índice em media.images (os filhos em ordem de posição) dá o NN; a biblioteca nomeia pela posição: casa pela posição.
    out.push({ name: 'slide_' + nn(i + 1) + '.jpg', from: [{ kind: 'image', position: m.position }], required: true });
    if (m.media_type === 'video') out.push({ name: 'slide_' + nn(i + 1) + '.mp4', from: [{ kind: 'video', position: m.position }], required: true });
  });
  out.push(thumb);
  return out;
}

/** As operações de disco que podem falhar num sistema sem hard link (injetáveis nos testes). */
export interface MediaFs {
  link(src: string, dest: string): Promise<void>;
  copyFile(src: string, dest: string, mode?: number): Promise<void>;
}
const realFs: MediaFs = { link, copyFile };
/** copyFile sem sobrescrever (fs.constants.COPYFILE_EXCL). */
const COPYFILE_EXCL = 1;
/** Sem hard link (outro disco, sistema que não tem, permissão): vai por cópia. */
const noLink = (c: string | undefined) => c === 'EXDEV' || c === 'EPERM' || c === 'ENOTSUP' || c === 'EOPNOTSUPP' || c === 'ENOSYS';

/** Resultado da mídia de um post. */
export interface MediaOutcome {
  linked: number;
  copied: number;
  converted: number;
  /** Já estavam na pasta do video-script (mantidos). */
  present: number;
  /** Os exigidos (required) estão todos na pasta. */
  complete: boolean;
  /** Arquivos esperados que ficaram faltando (nomes), exigidos ou não. */
  missing: string[];
  /** Motivos (NOT_DOWNLOADED, AUDIO_MISSING, CONVERT_FAILED, COPY_FAILED), na ordem. */
  codes: string[];
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

const code = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

let seq = 0;
const tmpName = (dir: string, name: string) => join(dir, '.' + name + '.' + process.pid + '.' + ++seq + '.tmp');

/** tmp no nome final sem sobrescrever: hard link; sem hard link, cópia exclusiva. EEXIST = 'present'. */
async function settle(fs: MediaFs, tmp: string, dest: string): Promise<'done' | 'present'> {
  try {
    await fs.link(tmp, dest);
    return 'done';
  } catch (err) {
    if (code(err) === 'EEXIST') return 'present';
    if (!noLink(code(err))) throw err;
  }
  try {
    await fs.copyFile(tmp, dest, COPYFILE_EXCL);
    return 'done';
  } catch (err) {
    if (code(err) === 'EEXIST') return 'present';
    throw err;
  }
}

/**
 * Põe src em dest sem nunca sobrescrever: hard link; sem hard link (EXDEV, EPERM, ENOTSUP...), cópia num temporário da pasta,
 * posta no nome final por link ou, sem link, por cópia exclusiva. 'present' = dest já existia.
 */
async function place(fs: MediaFs, src: string, dest: string): Promise<'linked' | 'copied' | 'present'> {
  try {
    await fs.link(src, dest);
    return 'linked';
  } catch (err) {
    if (code(err) === 'EEXIST') return 'present';
    if (!noLink(code(err))) throw err;
  }
  const tmp = tmpName(join(dest, '..'), 'copy');
  try {
    await fs.copyFile(src, tmp);
    return (await settle(fs, tmp, dest)) === 'present' ? 'present' : 'copied';
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Converte src para jpg em dest (temporário + link ou cópia exclusiva: nunca sobrescreve). */
async function convertTo(fs: MediaFs, convert: ImageConverter, src: string, dest: string): Promise<'converted' | 'present'> {
  const tmp = tmpName(join(dest, '..'), 'jpg');
  try {
    await convert(src, tmp);
    return (await settle(fs, tmp, dest)) === 'present' ? 'present' : 'converted';
  } finally {
    await rm(tmp, { force: true });
  }
}

/** O que placeMedia precisa. */
export interface MediaEnv {
  /** Pasta da biblioteca da sessão 3.1 (absoluta). */
  library: string;
  /** jpg a partir de webp/png/heic; null = sem conversão (ficam faltando, CONVERT_FAILED). */
  convert: ImageConverter | null;
  /** link e copyFile (padrão: node:fs/promises). */
  fs?: MediaFs;
}

/**
 * Põe na pasta do post no video-script (dir, já criada) a mídia que a biblioteca tem do post. O que já está em dir conta como
 * presente e nunca é trocado. Nunca lança por um arquivo: vira código.
 */
export async function placeMedia(row: PostRow, media: readonly MediaRow[], dir: string, env: MediaEnv): Promise<MediaOutcome> {
  const out: MediaOutcome = { linked: 0, copied: 0, converted: 0, present: 0, complete: true, missing: [], codes: [] };
  const fs = env.fs ?? realFs;
  const wants = wantedVideoScriptFiles(row, media);
  // Os arquivos da biblioteca (os do meta.json que estão lá com o tamanho certo).
  let libDir: string | null = null;
  let have = new Map<string, MetaFile>();
  const folder = postFolder(row);
  if (folder !== null) {
    try {
      libDir = postDir(env.library, folder);
      have = new Map(presentFiles(libDir, readMeta(libDir)).map((f) => [fileKey(f), f]));
    } catch {
      libDir = null;
    }
  }
  const miss = (w: WantedFile, c: string) => {
    out.missing.push(w.name);
    if (w.required) {
      out.complete = false;
      out.codes.push(c);
    }
  };
  for (const w of wants) {
    const dest = join(dir, w.name);
    if (await exists(dest)) {
      out.present++;
      continue;
    }
    // Entre as fontes da biblioteca, a de mesma extensão primeiro (dispensa a conversão). Vídeo sem o áudio esperado (audio
    // 'missing' no meta da 3.1: DASH sem ffmpeg, junção que falhou) não serve: o download.py só junta o áudio no que ele mesmo
    // baixa, então o nome fica livre para ele baixar pelo video_url + audio_url (AUDIO_MISSING).
    const all = libDir !== null ? w.from.map((f) => have.get(fileKey(f))).filter((f): f is MetaFile => f !== undefined) : [];
    const found = all.filter((f) => f.audio !== 'missing');
    const src = found.find((f) => extname(f.name).toLowerCase() === extname(w.name).toLowerCase()) ?? found[0];
    if (src === undefined || libDir === null) {
      miss(w, all.length > 0 ? 'AUDIO_MISSING' : 'NOT_DOWNLOADED');
      continue;
    }
    const srcPath = join(libDir, src.name);
    const sameExt = extname(src.name).toLowerCase() === extname(w.name).toLowerCase();
    try {
      if (sameExt) {
        const r = await place(fs, srcPath, dest);
        out[r]++;
      } else if (extname(w.name) === '.jpg' && env.convert !== null) {
        try {
          const r = await convertTo(fs, env.convert, srcPath, dest);
          out[r]++;
        } catch {
          miss(w, 'CONVERT_FAILED');
        }
      } else miss(w, extname(w.name) === '.jpg' ? 'CONVERT_FAILED' : 'NOT_DOWNLOADED');
    } catch {
      miss(w, 'COPY_FAILED');
    }
  }
  return out;
}

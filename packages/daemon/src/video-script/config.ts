// Pasta do video-script (sessão 3.2): onde a exportação grava. INSTA_VIDEO_SCRIPT_DIR, senão config.json
// { "videoScript": { "dir": "..." } }, senão não configurada (não impede o daemon de subir: o método video_script_export responde
// VIDEO_SCRIPT_NOT_CONFIGURED). Caminho absoluto (ou ~/...); relativo ou chave fora do formato = VideoScriptConfigError e o daemon
// não sobe (as mesmas regras da pasta da biblioteca, media/library.ts). Nunca vem de um param do /rpc ou de uma tool: quem chama
// (talvez um texto do Instagram com prompt injection) não escolhe onde os arquivos são gravados.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { VIDEO_SCRIPT_DIR_ENV } from '@insta/shared';
import { z } from 'zod';
import { configPath } from '../governor/config';
import { absoluteConfigPath, configFileKey } from '../media/library';

/** Pasta do video-script inválida (config.json ou INSTA_VIDEO_SCRIPT_DIR): o daemon não sobe. */
export class VideoScriptConfigError extends Error {
  override name = 'VideoScriptConfigError';
}

const fail = (m: string) => new VideoScriptConfigError(m);
const videoScriptConfigSchema = z.object({ dir: z.string().min(1).max(4_096) }).strict();

/** Pasta do video-script: INSTA_VIDEO_SCRIPT_DIR, senão config.json (videoScript.dir), senão null (não configurada). */
export function resolveVideoScriptDir(configDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env[VIDEO_SCRIPT_DIR_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== '') return absoluteConfigPath(fromEnv, VIDEO_SCRIPT_DIR_ENV, fail);
  const v = configFileKey(configDir, 'videoScript', fail);
  if (v === undefined) return null;
  const path = configPath(configDir);
  const r = videoScriptConfigSchema.safeParse(v);
  if (!r.success) throw fail(path + ': videoScript precisa ser { "dir": "<caminho absoluto>" }');
  return absoluteConfigPath(r.data.dir, path + ': videoScript.dir', fail);
}

/** Os arquivos que dizem que a pasta é a raiz do video-script. */
export const VIDEO_SCRIPT_MARKERS = ['scripts/fetch.py', 'scripts/common.py'] as const;

/** A pasta parece a raiz do video-script (scripts/fetch.py e scripts/common.py existem). */
export function looksLikeVideoScript(dir: string): boolean {
  return VIDEO_SCRIPT_MARKERS.every((f) => {
    try {
      return statSync(join(dir, f)).isFile();
    } catch {
      return false;
    }
  });
}

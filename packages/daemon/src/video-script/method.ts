// Método video_script_export do /rpc (sessão 3.2): síncrono, resolvido pelo daemon. Lê só o banco e a biblioteca; grava só na
// pasta do video-script da config (nunca de um param). Não toca no Instagram nem no CDN.
import { ErrorCode, Method, VIDEO_SCRIPT_DIR_ENV, rpcErr, rpcOk, videoScriptExportParamsSchema } from '@insta/shared';
import type { ImageConverter } from '../media/ffmpeg';
import { parseParams } from '../methods';
import type { MethodHandler, MethodRegistry } from '../methods';
import { VIDEO_SCRIPT_MARKERS, looksLikeVideoScript } from './config';
import { exportToVideoScript } from './export';

/** O que o método precisa (MethodContext.videoScript). */
export interface VideoScriptContext {
  /** Raiz do video-script (resolveVideoScriptDir); null = não configurada. */
  dir: string | null;
  /** Pasta da biblioteca da sessão 3.1. */
  library: string;
  /** webp/png/heic → jpg (padrão: o ffmpeg); null = sem conversão. */
  convert: ImageConverter | null;
}

export const VIDEO_SCRIPT_NOT_CONFIGURED_MESSAGE =
  'A pasta do video-script não está configurada: defina ' + VIDEO_SCRIPT_DIR_ENV + ' ou "videoScript": { "dir": "/caminho/do/video-script" } ' +
  'no config.json do daemon (~/.config/insta/config.json) e reinicie o daemon (pnpm daemon).';

/** Uma exportação por vez (o reels.txt e os meta.json são lidos e regravados: duas ao mesmo tempo perderiam ids). */
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

const videoScriptExport: MethodHandler = async (params, ctx) => {
  const p = parseParams(videoScriptExportParamsSchema, params);
  if (!p.ok) return p.error;
  const vs = ctx.videoScript;
  if (!vs || vs.dir === null) return rpcErr(ErrorCode.VIDEO_SCRIPT_NOT_CONFIGURED, VIDEO_SCRIPT_NOT_CONFIGURED_MESSAGE);
  if (!looksLikeVideoScript(vs.dir)) {
    return rpcErr(
      ErrorCode.VIDEO_SCRIPT_NOT_FOUND,
      'A pasta configurada do video-script (' + vs.dir + ') não parece a raiz dele: faltam ' + VIDEO_SCRIPT_MARKERS.join(' e ') + '. Confira ' +
        VIDEO_SCRIPT_DIR_ENV + ' ou videoScript.dir no config.json do daemon.',
    );
  }
  const dir = vs.dir;
  const result = await serially(() => exportToVideoScript(ctx.store, { root: dir, library: vs.library, convert: vs.convert }, p.data));
  return rpcOk(result);
};

export function registerVideoScriptMethods(registry: MethodRegistry): MethodRegistry {
  return registry.register(Method.video_script_export, videoScriptExport);
}

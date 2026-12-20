// ffmpeg e ffprobe (sessão 3.1): conferir se o vídeo baixado tem áudio, juntar vídeo e áudio DASH (-c copy, sem recodificar)
// e extrair o áudio (-vn -c:a copy). Sempre por execFile (array de argumentos, nunca shell), com prazo e o signal do passo;
// caminhos absolutos, só da pasta da biblioteca. Sem as ferramentas, MediaToolError MISSING: o download segue sem elas
// (o áudio fica 'unchecked' ou 'missing'), nunca falha o job por isso. A saída vai para <destino>.tmp e é renomeada no fim.
import { execFile } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** Prazo de um ffmpeg (juntar, extrair). */
export const FFMPEG_TIMEOUT_MS = 5 * 60_000;
/** Prazo de um ffprobe e da checagem -version. */
export const FFPROBE_TIMEOUT_MS = 30_000;

/** O que o ffprobe viu no arquivo. */
export interface ProbeResult {
  hasVideo: boolean;
  hasAudio: boolean;
  /** Segundos (format.duration), ou null. */
  durationS: number | null;
  /** Do primeiro stream de vídeo, ou null. */
  width: number | null;
  height: number | null;
}

/** MISSING: o binário não existe; FAILED: saiu com erro (arquivo inválido, sem o stream pedido); TIMEOUT: passou do prazo. */
export type MediaToolErrorCode = 'MISSING' | 'FAILED' | 'TIMEOUT';

export class MediaToolError extends Error {
  override name = 'MediaToolError';
  constructor(readonly code: MediaToolErrorCode, message: string) {
    super(message);
  }
}

export interface MediaToolsStatus {
  ffmpeg: boolean;
  ffprobe: boolean;
}

/** Interface injetável (o daemon usa createMediaTools; os testes, um falso). Lançam MediaToolError ou o motivo do abort. */
export interface MediaTools {
  /** ffmpeg e ffprobe respondem a -version (o resultado fica guardado; fresh = confere de novo, como no começo de cada job). */
  check(fresh?: boolean): Promise<MediaToolsStatus>;
  probe(path: string, signal?: AbortSignal): Promise<ProbeResult>;
  /** Junta o 1º stream de vídeo de videoPath e o 1º de áudio de audioPath em out (mp4, -c copy). */
  mux(videoPath: string, audioPath: string, out: string, signal?: AbortSignal): Promise<void>;
  /** Copia o 1º stream de áudio de input para out (m4a/mp4, -vn -c:a copy). */
  extractAudio(input: string, out: string, signal?: AbortSignal): Promise<void>;
  /**
   * Volume máximo do áudio de path em dB (ffmpeg -af volumedetect; -Infinity = silêncio digital). Para conferir se uma faixa
   * de áudio presente tem som: o Instagram põe uma faixa aac muda (~-91 dB) em vídeos sem som. Sem a leitura = FAILED.
   */
  maxVolume(path: string, signal?: AbortSignal): Promise<number>;
}

export interface MediaToolsOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  timeoutMs?: number;
  probeTimeoutMs?: number;
}

function assertAbsolute(...paths: string[]): void {
  for (const p of paths) if (!isAbsolute(p)) throw new Error('ffmpeg: caminho precisa ser absoluto');
}

/** Roda a ferramenta e devolve a saída pedida (stdout, ou stderr: onde o ffmpeg escreve o volumedetect). */
function runTool(
  bin: string, args: string[], timeoutMs: number, signal: AbortSignal | undefined, maxBuffer = 1024 * 1024, output: 'stdout' | 'stderr' = 'stdout',
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin, args,
      { timeout: timeoutMs, killSignal: 'SIGKILL', signal, maxBuffer, windowsHide: true, encoding: 'utf8', shell: false },
      (err, stdout, stderr) => {
        if (!err) return resolve(output === 'stdout' ? stdout : stderr);
        if (signal?.aborted) return reject(signal.reason);
        const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        if (e.code === 'ENOENT') return reject(new MediaToolError('MISSING', bin + ': não encontrado'));
        if (e.killed) return reject(new MediaToolError('TIMEOUT', bin + ': passou do prazo'));
        reject(new MediaToolError('FAILED', bin + ': saiu com erro (' + String(e.code ?? 'sinal') + ')'));
      },
    );
  });
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};

/** Lê a saída JSON do ffprobe (-show_streams -show_format). Fora do formato = FAILED. */
export function parseProbe(json: string): ProbeResult {
  let o: unknown;
  try {
    o = JSON.parse(json);
  } catch {
    throw new MediaToolError('FAILED', 'ffprobe: saída ilegível');
  }
  const streams = (o as { streams?: unknown })?.streams;
  const list = Array.isArray(streams) ? (streams as Record<string, unknown>[]) : [];
  const video = list.find((s) => s?.['codec_type'] === 'video' && (s['disposition'] as Record<string, unknown> | undefined)?.['attached_pic'] !== 1);
  const audio = list.some((s) => s?.['codec_type'] === 'audio');
  const fmt = (o as { format?: Record<string, unknown> })?.format;
  return {
    hasVideo: video !== undefined,
    hasAudio: audio,
    durationS: num(fmt?.['duration']),
    width: video ? num(video['width']) : null,
    height: video ? num(video['height']) : null,
  };
}

/** max_volume da saída do volumedetect (dB; '-inf' = -Infinity). Sem a linha = FAILED. */
export function parseMaxVolume(stderr: string): number {
  const m = /max_volume:\s*(-?inf|-?[0-9]+(?:\.[0-9]+)?)\s*dB/.exec(stderr);
  if (!m) throw new MediaToolError('FAILED', 'ffmpeg: volumedetect sem max_volume');
  return m[1]!.endsWith('inf') ? (m[1]!.startsWith('-') ? -Infinity : Infinity) : Number(m[1]);
}

/** Converte uma imagem (webp, png, heic...) para jpg (sessão 3.2: o video-script só lê slide_NN.jpg e thumb.jpg). */
export type ImageConverter = (input: string, out: string, signal?: AbortSignal) => Promise<void>;

/**
 * ImageConverter pelo ffmpeg: o 1º quadro de input em jpg (mjpeg, qualidade 2) num temporário <out>.tmp renomeado no fim.
 * Sem ffmpeg = MediaToolError MISSING; imagem que o ffmpeg não lê (heic sem decodificador) = FAILED.
 */
export function createImageConverter(opts: { ffmpegPath?: string; timeoutMs?: number } = {}): ImageConverter {
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg';
  const timeout = opts.timeoutMs ?? FFPROBE_TIMEOUT_MS;
  return async (input, out, signal) => {
    assertAbsolute(input, out);
    const tmp = out + '.tmp';
    try {
      await runTool(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', '-q:v', '2', '-c:v', 'mjpeg', '-f', 'image2', '-update', '1', tmp], timeout, signal);
      await rename(tmp, out);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  };
}

export function createMediaTools(opts: MediaToolsOptions = {}): MediaTools {
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg';
  const ffprobe = opts.ffprobePath ?? 'ffprobe';
  const timeout = opts.timeoutMs ?? FFMPEG_TIMEOUT_MS;
  const probeTimeout = opts.probeTimeoutMs ?? FFPROBE_TIMEOUT_MS;
  let status: Promise<MediaToolsStatus> | null = null;
  const works = (bin: string): Promise<boolean> =>
    runTool(bin, ['-hide_banner', '-version'], probeTimeout, undefined).then(() => true, () => false);

  /** ffmpeg para <out>.tmp, depois chmod 600 e rename (o arquivo final nunca fica pela metade). */
  async function ffmpegTo(out: string, args: string[], signal?: AbortSignal): Promise<void> {
    const tmp = out + '.tmp';
    try {
      await runTool(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args, '-f', 'mp4', tmp], timeout, signal);
      chmodSync(tmp, 0o600);
      await rename(tmp, out);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  return {
    check(fresh = false) {
      if (fresh) status = null;
      status ??= Promise.all([works(ffmpeg), works(ffprobe)]).then(([a, b]) => ({ ffmpeg: a, ffprobe: b }));
      return status;
    },
    async probe(path, signal) {
      assertAbsolute(path);
      const out = await runTool(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path], probeTimeout, signal);
      return parseProbe(out);
    },
    async mux(videoPath, audioPath, out, signal) {
      assertAbsolute(videoPath, audioPath, out);
      await ffmpegTo(out, ['-i', videoPath, '-i', audioPath, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart'], signal);
    },
    async extractAudio(input, out, signal) {
      assertAbsolute(input, out);
      await ffmpegTo(out, ['-i', input, '-map', '0:a:0', '-vn', '-c:a', 'copy', '-movflags', '+faststart'], signal);
    },
    async maxVolume(path, signal) {
      assertAbsolute(path);
      const err = await runTool(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-i', path, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], timeout, signal, 4 * 1024 * 1024, 'stderr');
      return parseMaxVolume(err);
    },
  };
}

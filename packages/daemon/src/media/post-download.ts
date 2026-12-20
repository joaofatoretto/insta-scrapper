// Download de um post para a biblioteca (sessão 3.1, T1 e T3): os arquivos pedidos (tipos video, images, thumb, audio), 2 por
// vez pelo limitador, com a escolha da versão (plan.ts) aplicada: progressiva + ffprobe; DASH só para juntar (ffmpeg -c copy);
// áudio extraído do vídeo ou o DASH. O que já está na pasta (meta.json + tamanho) é pulado. O meta.json é gravado por último.
// Nomes: video.mp4, audio.m4a, image.jpg (post de imagem), thumb.jpg (a capa: a imagem da posição 0) e, no carrossel, NN.mp4,
// NN.jpg e NN.m4a pela posição 1-based com 2 dígitos. Imagem com Content-Type webp/png/heic leva essa extensão.
// Nada aqui toca na conta: só o CDN (downloadFile) e o ffmpeg local. Nunca loga URL nem conteúdo.
import { chmodSync } from 'node:fs';
import { copyFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { SILENT_MAX_VOLUME_DB, isCdnExpired } from '@insta/shared';
import type { AudioState, DownloadFileKind, DownloadType } from '@insta/shared';
import type { MediaRow, PostRow } from '../db/store';
import { rowChildrenMissing, rowType } from '../post-rows';
import { ensurePrivateDir } from '../state-file';
import { downloadFile } from './download';
import type { DownloadResult } from './download';
import { MediaToolError } from './ffmpeg';
import type { MediaTools, MediaToolsStatus, ProbeResult } from './ffmpeg';
import { fileKey, postDir, postFolder, presentFiles, readMeta, writeMeta } from './library';
import type { MetaFile } from './library';
import type { Limiter } from './limiter';
import { audioAfterMux, audioDecision, hasAudioOf, planAudio, planVideo } from './plan';

/** O que o download de um post precisa (o job monta). */
export interface PostDownloadEnv {
  /** Pasta da biblioteca (absoluta). */
  library: string;
  tools: MediaTools;
  /** ffmpeg e ffprobe existem (MediaTools.check). */
  status: MediaToolsStatus;
  limiter: Limiter;
  /** Signal do passo: aborta na hora (lança o motivo); os .part ficam para retomar. */
  signal: AbortSignal;
  now(): number;
  /** Lista branca das URLs (testes: 127.0.0.1). Padrão: isCdnUrl. */
  allowUrl?: ((u: URL) => boolean) | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  /** Prazo de cada arquivo (ms). */
  timeoutMs?: number | undefined;
  /**
   * Nova tentativa depois da releitura: URL DASH vencida conta como ausente na escolha da versão (uma resposta sem manifesto não
   * apaga a antiga no banco). Na 1ª passada ela é tentada e, vencida, leva à releitura.
   */
  ignoreExpiredDash?: boolean | undefined;
}

/** Resultado de um post. */
export interface PostDownloadOutcome {
  /** Pasta do post (nome dentro da biblioteca); null = post sem shortcode nem id no formato (nada gravado). */
  folder: string | null;
  /** Arquivos da pasta agora (os do meta que continuam lá e os novos). */
  files: MetaFile[];
  /** Arquivos pedidos baixados agora, pulados (já na pasta) e os que falharam (códigos, na ordem). */
  downloaded: number;
  skipped: number;
  failures: string[];
  /** Algum arquivo pedido tinha a URL vencida (oe ou 403/410): reler o criador. */
  expired: boolean;
  /** Bytes baixados agora (arquivos finais). */
  bytes: number;
  /** Vídeos baixados agora sem o áudio esperado ('missing'). */
  withoutAudio: number;
  /** Vídeos baixados agora sem som audível ('silent': has_audio false ou faixa muda). */
  silentAudio: number;
  /** Nada dos tipos pedidos se aplica ao post (ex.: video numa imagem; áudio de vídeo mudo): nada a baixar nem faltando. */
  nothing: boolean;
}

/** Um arquivo pedido do post. */
interface Want {
  kind: DownloadFileKind;
  position: number;
  /** Nome padrão (imagem: a extensão segue o Content-Type). */
  name: string;
  row: MediaRow;
}

type Res =
  | { kind: 'ok'; file: MetaFile; bytes: number }
  | { kind: 'expired' }
  | { kind: 'failed'; code: string }
  /** Nada a gravar e nada faltando (áudio de vídeo mudo: has_audio false). */
  | { kind: 'none' };

const label = (position: number) => String(position + 1).padStart(2, '0');
const IMAGE_EXT: Record<string, string> = { 'image/webp': '.webp', 'image/png': '.png', 'image/heic': '.heic', 'image/heif': '.heic' };

/** Os arquivos pedidos de um post pelos tipos. */
export function wantedFiles(post: Pick<PostRow, 'media_type'>, rows: readonly MediaRow[], types: readonly DownloadType[]): Want[] {
  const t = new Set(types);
  const out: Want[] = [];
  const type = rowType(post);
  if (type === 'carousel') {
    for (const r of rows) {
      if (r.media_type === 'carousel') continue;
      const l = label(r.position);
      if (r.media_type === 'video') {
        if (t.has('video')) out.push({ kind: 'video', position: r.position, name: l + '.mp4', row: r });
        if (t.has('audio')) out.push({ kind: 'audio', position: r.position, name: l + '.m4a', row: r });
      }
      // A imagem do filho (a capa dele, no filho de vídeo).
      if (t.has('images')) out.push({ kind: 'image', position: r.position, name: l + '.jpg', row: r });
    }
  } else {
    const r = rows.find((x) => x.position === 0);
    if (r && type === 'reel' && r.media_type === 'video') {
      if (t.has('video')) out.push({ kind: 'video', position: 0, name: 'video.mp4', row: r });
      if (t.has('audio')) out.push({ kind: 'audio', position: 0, name: 'audio.m4a', row: r });
    }
    if (r && type === 'image' && t.has('images')) out.push({ kind: 'image', position: 0, name: 'image.jpg', row: r });
  }
  // A capa: a imagem da posição 0 (no carrossel, o 1º filho).
  const first = rows.find((x) => x.position === 0);
  if (first && t.has('thumb')) out.push({ kind: 'thumb', position: 0, name: 'thumb.jpg', row: first });
  return out;
}

const posInt = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/**
 * Baixa os arquivos pedidos de um post para <library>/<pasta>/ e grava o meta.json. Nunca lança por resposta do CDN ou do
 * ffmpeg (vira código no resultado); lança no abort (o motivo do signal).
 */
export async function downloadPost(post: PostRow, media: readonly MediaRow[], types: readonly DownloadType[], env: PostDownloadEnv): Promise<PostDownloadOutcome> {
  const folder = postFolder(post);
  const out: PostDownloadOutcome = { folder, files: [], downloaded: 0, skipped: 0, failures: [], expired: false, bytes: 0, withoutAudio: 0, silentAudio: 0, nothing: false };
  if (folder === null) {
    out.failures.push('WRITE_ERROR');
    return out;
  }
  const signal = env.signal;
  signal.throwIfAborted();
  // Erro de disco (pasta, permissão) é do post (WRITE_ERROR), não do job.
  let dir: string;
  let present: Map<string, MetaFile>;
  try {
    dir = postDir(env.library, folder);
    ensurePrivateDir(env.library);
    ensurePrivateDir(dir);
    present = new Map(presentFiles(dir, readMeta(dir)).map((f) => [fileKey(f), f]));
  } catch {
    out.failures.push('WRITE_ERROR');
    return out;
  }
  const files = new Map(present);
  /** Na nova tentativa, URL DASH vencida conta como ausente (ver ignoreExpiredDash). */
  const live = (u: string | null): string | null => (u !== null && env.ignoreExpiredDash && isCdnExpired(u, env.now()) ? null : u);
  const rows = [...media]
    .sort((a, b) => a.position - b.position)
    .map((r) => ({ ...r, dash_video_url: live(r.dash_video_url), dash_audio_url: live(r.dash_audio_url) }));
  /** Linhas com o DASH de vídeo vencido descartado (sem progressiva, isso é um vencido, não falta de URL). */
  const dashDropped = new Set(media.filter((r) => r.dash_video_url !== null && live(r.dash_video_url) === null).map((r) => r.position));
  if (rows.length === 0 || rowChildrenMissing(post, rows)) out.failures.push('NO_MEDIA');
  const wants = wantedFiles(post, rows, types);
  const hasAudio = hasAudioOf(post);
  const canMux = env.status.ffmpeg;
  const canProbe = env.status.ffprobe;

  const dl = (url: string, dest: string): Promise<DownloadResult> =>
    env.limiter.run(
      () => downloadFile({
        url, dest, signal, now: env.now,
        ...(env.allowUrl ? { allowUrl: env.allowUrl } : {}),
        ...(env.fetch ? { fetch: env.fetch } : {}),
        ...(env.timeoutMs !== undefined ? { timeoutMs: env.timeoutMs } : {}),
      }),
      signal,
    );
  const notOk = (r: DownloadResult): Res => (r.status === 'expired' ? { kind: 'expired' } : { kind: 'failed', code: r.status === 'failed' ? r.code : 'NETWORK' });
  /**
   * ffprobe do arquivo: null = sem ffprobe (não dá para conferir: 'unchecked'); 'failed' = o ffprobe existe e não leu o arquivo
   * (mídia inválida ou prazo): o arquivo não é aceito às cegas.
   */
  const probe = async (path: string): Promise<ProbeResult | null | 'failed'> => {
    if (!canProbe) return null;
    try {
      return await env.tools.probe(path, signal);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      if (err instanceof MediaToolError) return err.code === 'MISSING' ? null : 'failed';
      throw err;
    }
  };
  const probed = (p: ProbeResult | null | 'failed'): ProbeResult | null => (p === 'failed' ? null : p);
  /**
   * Faixa de áudio presente ('ok') tem som? max_volume até SILENT_MAX_VOLUME_DB = 'silent' (o Instagram põe uma faixa aac muda,
   * ~-91 dB, em vídeos sem som). Sem ffmpeg ou falha do medidor: fica 'ok' (o arquivo não cai por isso).
   */
  const audible = async (path: string, state: AudioState): Promise<AudioState> => {
    if (state !== 'ok' || !canMux) return state;
    try {
      return (await env.tools.maxVolume(path, signal)) <= SILENT_MAX_VOLUME_DB ? 'silent' : 'ok';
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      if (err instanceof MediaToolError) return 'ok';
      throw err;
    }
  };
  const tmp = (name: string, tag: string) => join(dir, '.' + name + '.' + tag);

  // Imagens: a mesma URL baixada uma vez por post (a capa do post de imagem é a própria imagem: copia).
  const byUrl = new Map<string, Promise<Res>>();
  async function image(w: Want): Promise<Res> {
    const url = w.row.image_url;
    if (url === null || url === '') return { kind: 'failed', code: 'NO_URL' };
    const base = w.name.replace(/\.jpg$/, '');
    const meta = (name: string, bytes: number): MetaFile => ({
      name, kind: w.kind, position: w.position, bytes, width: posInt(w.row.width), height: posInt(w.row.height), audio: null,
    });
    const prev = byUrl.get(url);
    if (prev) {
      const p = await prev;
      if (p.kind !== 'ok') return p;
      const name = base + p.file.name.slice(p.file.name.lastIndexOf('.'));
      await copyFile(join(dir, p.file.name), join(dir, name));
      chmodSync(join(dir, name), 0o600);
      return { kind: 'ok', file: meta(name, p.file.bytes), bytes: p.file.bytes };
    }
    const job = (async (): Promise<Res> => {
      const r = await dl(url, join(dir, w.name));
      if (r.status !== 'ok') return notOk(r);
      const ext = IMAGE_EXT[(r.contentType ?? '').split(';')[0]!.trim().toLowerCase()] ?? '.jpg';
      let name = w.name;
      if (ext !== '.jpg') {
        name = base + ext;
        await rename(join(dir, w.name), join(dir, name));
      }
      return { kind: 'ok', file: meta(name, r.bytes), bytes: r.bytes };
    })();
    byUrl.set(url, job);
    return job;
  }

  /** Vídeo com áudio (T1): a progressiva e o ffprobe; sem progressiva, o DASH; juntar o áudio DASH quando falta. */
  async function video(w: Want): Promise<Res> {
    const plan = planVideo(w.row, hasAudio);
    if (plan === null) return dashDropped.has(w.position) ? { kind: 'expired' } : { kind: 'failed', code: 'NO_URL' };
    const final = join(dir, w.name);
    const vTmp = tmp(w.name, 'dash-v.mp4');
    const aTmp = tmp(w.name, 'dash-a.m4a');
    const mTmp = tmp(w.name, 'mux.mp4');
    const done = async (audio: AudioState, p: ProbeResult | null): Promise<Res> => {
      const { size } = await stat(final);
      return {
        kind: 'ok', bytes: size,
        file: {
          name: w.name, kind: 'video', position: w.position, bytes: size, audio,
          width: posInt(p?.width ?? null) ?? posInt(w.row.width), height: posInt(p?.height ?? null) ?? posInt(w.row.height),
        },
      };
    };
    /** ffprobe presente e o arquivo ilegível: não fica (o dedupe nunca o aceitaria às cegas). */
    const probeFailed = async (): Promise<Res> => {
      await rm(final, { force: true });
      return { kind: 'failed', code: 'PROBE_FAILED' };
    };
    /** Junta o vídeo em videoPath com o áudio já baixado em aTmp, para final. */
    const mux = async (videoPath: string): Promise<AudioState> => {
      try {
        await env.tools.mux(videoPath, aTmp, mTmp, signal);
        const p = await probe(mTmp);
        // O ffprobe não leu o arquivo juntado: não é aceito (o vídeo fica como estava, sem o áudio).
        if (p === 'failed') return audioAfterMux(false, null);
        await rename(mTmp, final);
        return audible(final, audioAfterMux(true, p));
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (!(err instanceof MediaToolError)) throw err;
        return audioAfterMux(false, null);
      }
    };
    try {
      if (plan.source === 'progressive') {
        const r = await dl(plan.videoUrl, final);
        if (r.status !== 'ok') return notOk(r);
        const p = await probe(final);
        if (p === 'failed') return probeFailed();
        const d = audioDecision(plan, p, canMux);
        if (d.kind === 'done') return done(await audible(final, d.audio), p);
        // Progressiva sem stream de áudio e áudio DASH conhecido: baixa e junta. Vencido = o post vai à releitura (o vídeo sem
        // áudio não fica); outra falha = o vídeo fica, sem o áudio.
        const a = await dl(d.audioUrl, aTmp);
        if (a.status === 'expired') {
          await rm(final, { force: true });
          return { kind: 'expired' };
        }
        if (a.status !== 'ok') return done('missing', p);
        const audio = await mux(final);
        return done(audio, audio === 'missing' ? p : probed(await probe(final)));
      }
      // Só DASH: o vídeo (sem áudio) e, se o post pode ter áudio, o áudio, juntos. Um dos dois vencido = vencido.
      const [v, a] = await Promise.all([dl(plan.videoUrl, vTmp), plan.prefetchAudio && plan.audioUrl !== null ? dl(plan.audioUrl, aTmp) : null]);
      if (v.status !== 'ok') return notOk(v);
      if (a?.status === 'expired') return { kind: 'expired' };
      const d = audioDecision(plan, null, canMux && a?.status === 'ok');
      if (d.kind === 'mux') {
        const audio = await mux(vTmp);
        if (audio !== 'missing') return done(audio, probed(await probe(final)));
      }
      // Sem juntar: o vídeo DASH sozinho (mudo esperado, ou o áudio não veio).
      await rename(vTmp, final);
      const p = await probe(final);
      if (p === 'failed') return probeFailed();
      return done(plan.expectAudio ? 'missing' : 'silent', p);
    } finally {
      await Promise.all([rm(vTmp, { force: true }), rm(aTmp, { force: true }), rm(mTmp, { force: true })]);
    }
  }

  /** audio.m4a: extraído do vídeo da pasta (ou baixado só para isso), ou o áudio DASH. */
  async function audio(w: Want, videoRes: Promise<Res> | null): Promise<Res> {
    const final = join(dir, w.name);
    let videoPath: string | null = null;
    const v = videoRes ? await videoRes : null;
    if (v?.kind === 'expired') return v;
    const videoFailed = v?.kind === 'failed' ? v.code : null;
    const have = v?.kind === 'ok' ? v.file : present.get(fileKey({ kind: 'video', position: w.position })) ?? null;
    if (have !== null && (have.audio === 'ok' || have.audio === 'unchecked')) videoPath = join(dir, have.name);
    const plan = planAudio(w.row, hasAudio, videoPath !== null, canMux);
    const meta = async (bytes: number): Promise<MetaFile> => ({
      name: w.name, kind: 'audio', position: w.position, bytes, width: null, height: null, audio: await audible(final, 'ok'),
    });
    if (plan.kind === 'none') return plan.audio === 'silent' ? { kind: 'none' } : { kind: 'failed', code: 'AUDIO_MISSING' };
    if (plan.kind === 'download') {
      const r = await dl(plan.url, final);
      return r.status === 'ok' ? { kind: 'ok', file: await meta(r.bytes), bytes: r.bytes } : notOk(r);
    }
    // O vídeo desta posição acabou de falhar neste passo: não baixa a mesma URL de novo só para extrair.
    if (plan.needsVideo && videoFailed !== null) return { kind: 'failed', code: videoFailed };
    const vTmp = tmp(w.name, 'src.mp4');
    try {
      if (plan.needsVideo) {
        const r = await dl(w.row.video_url!, vTmp);
        if (r.status !== 'ok') return notOk(r);
        videoPath = vTmp;
      }
      try {
        await env.tools.extractAudio(videoPath!, final, signal);
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (!(err instanceof MediaToolError)) throw err;
        return { kind: 'failed', code: 'FFMPEG_FAILED' };
      }
      const { size } = await stat(final);
      return { kind: 'ok', file: await meta(size), bytes: size };
    } finally {
      await rm(vTmp, { force: true });
    }
  }

  /** Um arquivo: erro inesperado (disco) vira WRITE_ERROR; o abort sobe. */
  const guard = (p: Promise<Res>): Promise<Res> =>
    p.catch((err: unknown): Res => {
      if (signal.aborted) throw signal.reason;
      return { kind: 'failed', code: err instanceof MediaToolError ? 'FFMPEG_FAILED' : 'WRITE_ERROR' };
    });

  const videos = new Map<number, Promise<Res>>();
  const tasks: { w: Want; p: Promise<Res> }[] = [];
  for (const w of wants) {
    if (present.has(fileKey(w))) {
      out.skipped++;
      continue;
    }
    let p: Promise<Res>;
    if (w.kind === 'video') {
      p = guard(video(w));
      videos.set(w.position, p);
    } else if (w.kind === 'audio') p = guard(audio(w, videos.get(w.position) ?? null));
    else p = guard(image(w));
    tasks.push({ w, p });
  }
  const results = await Promise.all(tasks.map((t) => t.p));
  signal.throwIfAborted();
  // Post terminado (ok ou falho): os temporários ocultos (DASH, junção, fonte da extração, com .part e sidecar) saem. No aborto
  // (acima) eles ficam para a retomada.
  try {
    for (const name of await readdir(dir)) if (name.startsWith('.')) await rm(join(dir, name), { force: true, recursive: true });
  } catch {
    // Pasta ilegível: os arquivos do post já dizem o resultado.
  }
  results.forEach((r, i) => {
    const w = tasks[i]!.w;
    if (r.kind === 'ok') {
      files.set(fileKey(w), r.file);
      out.downloaded++;
      out.bytes += r.bytes;
      if (r.file.kind === 'video' && r.file.audio === 'missing') out.withoutAudio++;
      if (r.file.kind === 'video' && r.file.audio === 'silent') out.silentAudio++;
    } else if (r.kind === 'expired') {
      out.expired = true;
      out.failures.push('EXPIRED');
    } else if (r.kind === 'failed') out.failures.push(r.code);
  });
  out.files = [...files.values()];
  // Nada dos tipos pedidos se aplica (nem baixado, nem pulado, nem faltando): não é "já estava na pasta".
  out.nothing = out.skipped === 0 && results.every((r) => r.kind === 'none') && out.failures.length === 0;
  if (out.downloaded > 0 || (out.files.length > 0 && present.size !== out.files.length)) {
    try {
      writeMeta(dir, {
        postId: post.id, shortcode: post.shortcode, ownerId: post.owner_id, type: rowType(post), takenAt: post.taken_at, downloadedAt: env.now(),
        files: out.files, ffmpeg: env.status.ffmpeg && env.status.ffprobe ? 'ok' : 'missing',
      });
    } catch {
      // Sem o meta.json os arquivos não contam no dedupe: o post fica com WRITE_ERROR (a próxima vez baixa de novo).
      out.failures.push('WRITE_ERROR');
    }
  }
  return out;
}

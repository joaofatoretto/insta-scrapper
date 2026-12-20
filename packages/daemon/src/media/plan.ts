// Escolha da versão do vídeo (sessão 3.1, T1). Puro: só as linhas do banco e o que o ffprobe viu.
// - Vídeo: a progressiva (media.video_url, a maior de video_versions), que vem com áudio (visto ao vivo em 20/12/2026). Depois
//   do download, o ffprobe confere o stream de áudio.
// - Sem progressiva e com DASH: baixa o vídeo DASH (sem áudio) e, se o post pode ter áudio, o áudio DASH junto, e junta com o
//   ffmpeg (-c copy). Progressiva sem stream de áudio, post com has_audio diferente de false e áudio DASH conhecido: baixa o
//   áudio e junta. has_audio false: vídeo mudo é o esperado ('silent').
// - O áudio de cada vídeo vai para o meta: ok, silent, missing (esperado e não obtido) ou unchecked (sem ffprobe).
import type { AudioState } from '@insta/shared';

/** O que a escolha lê de uma linha de media (MediaRow). */
export interface VideoSourceRow {
  media_type: string | null;
  video_url: string | null;
  dash_video_url: string | null;
  dash_audio_url: string | null;
}

/** has_audio do post (posts.has_audio: 0/1/null) como boolean ou null. */
export function hasAudioOf(post: { has_audio: number | null }): boolean | null {
  return post.has_audio === 1 ? true : post.has_audio === 0 ? false : null;
}

export interface VideoPlan {
  /** URL do vídeo a baixar. */
  videoUrl: string;
  /** progressive: media.video_url (com áudio, normalmente); dash: media.dash_video_url (só vídeo). */
  source: 'progressive' | 'dash';
  /** O post pode ter áudio (has_audio diferente de false). */
  expectAudio: boolean;
  /** Áudio DASH para juntar, quando o vídeo baixado não tiver áudio (null = não há ou não se espera áudio). */
  audioUrl: string | null;
  /** Baixar audioUrl junto com o vídeo (source dash: o vídeo DASH nunca traz áudio), sem esperar o ffprobe. */
  prefetchAudio: boolean;
}

/**
 * Versão do vídeo de uma linha de media de vídeo: a progressiva, senão o DASH. null = linha que não é vídeo, ou sem URL
 * de vídeo (nada a baixar: a forma lida não trouxe; reler o post resolve).
 */
export function planVideo(row: VideoSourceRow, hasAudio: boolean | null): VideoPlan | null {
  if (row.media_type !== 'video') return null;
  const expectAudio = hasAudio !== false;
  const audioUrl = expectAudio ? row.dash_audio_url : null;
  if (row.video_url !== null && row.video_url !== '') {
    return { videoUrl: row.video_url, source: 'progressive', expectAudio, audioUrl, prefetchAudio: false };
  }
  if (row.dash_video_url !== null && row.dash_video_url !== '') {
    return { videoUrl: row.dash_video_url, source: 'dash', expectAudio, audioUrl, prefetchAudio: audioUrl !== null };
  }
  return null;
}

/** As linhas de vídeo de um post com a versão escolhida (posição da linha: 0 no post de vídeo, a do filho no carrossel). */
export function planPostVideos(post: { has_audio: number | null }, rows: readonly (VideoSourceRow & { position: number })[]): { position: number; plan: VideoPlan }[] {
  const hasAudio = hasAudioOf(post);
  const out: { position: number; plan: VideoPlan }[] = [];
  for (const r of rows) {
    const plan = planVideo(r, hasAudio);
    if (plan !== null) out.push({ position: r.position, plan });
  }
  return out;
}

/** O que fazer depois de baixar o vídeo: terminar com o estado do áudio, ou juntar o áudio DASH. */
export type AudioDecision = { kind: 'done'; audio: AudioState } | { kind: 'mux'; audioUrl: string };

/**
 * Depois do download do vídeo. probe = o que o ffprobe viu no arquivo (null: sem ffprobe); canMux = o ffmpeg existe.
 * - has_audio false: silent (mudo é o esperado), mesmo com stream de áudio (a faixa que o Instagram põe é muda).
 * - Tem stream de áudio: ok (o job confere depois se tem som: faixa muda = silent).
 * - Sem áudio (ou DASH, que nunca traz) e áudio DASH conhecido e ffmpeg: juntar.
 * - Sem ffprobe: progressiva = unchecked (não dá para conferir); DASH sem juntar = missing.
 * - Senão: missing.
 */
export function audioDecision(plan: VideoPlan, probe: { hasAudio: boolean } | null, canMux: boolean): AudioDecision {
  if (!plan.expectAudio) return { kind: 'done', audio: 'silent' };
  if (probe?.hasAudio === true) return { kind: 'done', audio: 'ok' };
  const lacksAudio = probe !== null || plan.source === 'dash';
  if (lacksAudio && plan.audioUrl !== null && canMux) return { kind: 'mux', audioUrl: plan.audioUrl };
  if (probe === null && plan.source === 'progressive') return { kind: 'done', audio: 'unchecked' };
  return { kind: 'done', audio: 'missing' };
}

/**
 * Áudio depois de juntar. probe do arquivo juntado (null: sem ffprobe); ok = a junção deu certo (false: o download do
 * áudio ou o ffmpeg falharam, e o vídeo fica como estava).
 */
export function audioAfterMux(ok: boolean, probe: { hasAudio: boolean } | null): AudioState {
  if (!ok) return 'missing';
  if (probe === null) return 'unchecked';
  return probe.hasAudio ? 'ok' : 'missing';
}

/**
 * Tipo audio (audio.m4a). extract: tirar do vídeo com ffmpeg (-vn -c:a copy); needsVideo = o vídeo não está (nem vai estar)
 * na pasta e precisa ser baixado só para isso. download: o áudio DASH direto (já é m4a). none: silent (has_audio false) ou
 * missing (nenhuma fonte, ou sem ffmpeg para extrair).
 */
export type AudioPlan =
  | { kind: 'extract'; needsVideo: boolean }
  | { kind: 'download'; url: string }
  | { kind: 'none'; audio: 'silent' | 'missing' };

/**
 * Fonte do audio.m4a de uma linha de vídeo. haveVideo = o vídeo com áudio está ou vai estar na pasta (tipo video pedido ou já
 * baixado). Preferências: extrair do vídeo que já existe; senão o áudio DASH (um arquivo pequeno); senão baixar o vídeo para
 * extrair.
 */
export function planAudio(row: VideoSourceRow, hasAudio: boolean | null, haveVideo: boolean, canFfmpeg: boolean): AudioPlan {
  if (row.media_type !== 'video') return { kind: 'none', audio: 'missing' };
  if (hasAudio === false) return { kind: 'none', audio: 'silent' };
  if (haveVideo && canFfmpeg) return { kind: 'extract', needsVideo: false };
  if (row.dash_audio_url !== null && row.dash_audio_url !== '') return { kind: 'download', url: row.dash_audio_url };
  if (canFfmpeg && row.video_url !== null && row.video_url !== '') return { kind: 'extract', needsVideo: true };
  return { kind: 'none', audio: 'missing' };
}

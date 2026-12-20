// Download de mídia (sessão 3.1): constantes e regras puras que o daemon (o downloader e o job 'download') e o MCP
// compartilham. O download vai direto ao CDN do Instagram, sem a conta: nunca cookie, token ou cabeçalho da conta.
// Sem APIs do Node: roda no navegador também.
import { z } from 'zod';
import { COMPACT, JOB_ID_PATTERN, jobViewSchema } from './jobs';

/** Downloads ao mesmo tempo, no máximo (arquivos do CDN). */
export const DOWNLOAD_CONCURRENCY = 2;
/**
 * Margem da expiração da URL do CDN: URL com oe até agora + esta margem conta como vencida e não é pedida (um vídeo grande
 * pode levar alguns minutos para baixar).
 */
export const CDN_EXPIRY_MARGIN_MS = 5 * 60_000;
/** Teto de tamanho de um arquivo baixado (bytes). */
export const DOWNLOAD_MAX_BYTES = 2 * 1024 ** 3;
/** Prazo de um arquivo (todas as tentativas, ms). */
export const DOWNLOAD_FILE_TIMEOUT_MS = 10 * 60_000;
/** Novas tentativas de um arquivo em erro de rede (retomando do .part). */
export const DOWNLOAD_NETWORK_RETRIES = 1;
/** Posts por job de download. */
export const DOWNLOAD_MAX_POSTS = 200;

/**
 * O que baixar de cada post: video (o vídeo com áudio: do reel ou dos filhos de vídeo do carrossel), images (a imagem do
 * post de imagem e as dos filhos do carrossel), thumb (a capa), audio (o áudio do vídeo, audio.m4a).
 */
export const DOWNLOAD_TYPES = ['video', 'images', 'thumb', 'audio'] as const;
export type DownloadType = (typeof DOWNLOAD_TYPES)[number];
export const DOWNLOAD_DEFAULT_TYPES: readonly DownloadType[] = ['video', 'images', 'thumb'];

/**
 * Áudio de um vídeo (ou do audio.m4a) baixado (meta.json e resumo): ok (o arquivo tem stream de áudio com som, ou o medidor de
 * volume não leu), silent (sem som audível: o post diz has_audio false, ou a faixa existe e é digitalmente muda, max_volume até
 * SILENT_MAX_VOLUME_DB; o Instagram põe uma faixa aac muda em vídeos sem som), missing (áudio esperado e não obtido), unchecked
 * (sem ffprobe para conferir).
 */
/** Faixa de áudio com max_volume (volumedetect) até aqui = muda ('silent'). Visto ao vivo em 20/12/2026: a faixa muda dá ~-91 dB. */
export const SILENT_MAX_VOLUME_DB = -80;

export const AUDIO_STATES = ['ok', 'silent', 'missing', 'unchecked'] as const;
export type AudioState = (typeof AUDIO_STATES)[number];

/** Hosts do CDN de mídia do Instagram (instagram.<pop>.fna.fbcdn.net e *.cdninstagram.com): sufixos aceitos. */
export const CDN_HOST_SUFFIXES = ['.fbcdn.net', '.cdninstagram.com'] as const;

/** Host do CDN do Instagram (sufixo da lista, com algo antes: 'fbcdn.net' sozinho não vale). Minúsculas ou não. */
export function isCdnHost(host: string, suffixes: readonly string[] = CDN_HOST_SUFFIXES): boolean {
  const h = host.toLowerCase();
  return suffixes.some((s) => h.length > s.length && h.endsWith(s));
}

/** URL https de um host do CDN (sem usuário/senha nem porta fora do padrão). */
export function isCdnUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443') && isCdnHost(u.hostname);
}

/**
 * Expiração de uma URL do CDN em epoch segundos: o parâmetro oe (hexa). null sem oe, com oe fora do formato ou URL inválida.
 * Visto no banco em 19/12/2026: vídeo ~32–36 h depois da leitura, imagem ~4,4 dias.
 */
export function cdnExpiry(url: string): number | null {
  let oe: string | null;
  try {
    oe = new URL(url).searchParams.get('oe');
  } catch {
    return null;
  }
  if (oe === null || !/^[0-9a-fA-F]{1,12}$/.test(oe)) return null;
  const s = parseInt(oe, 16);
  return Number.isSafeInteger(s) && s > 0 ? s : null;
}

/** URL vencida (oe até agora + margem). Sem oe = não se sabe: false (tenta, e 403/410 diz). */
export function isCdnExpired(url: string, nowMs: number, marginMs: number = CDN_EXPIRY_MARGIN_MS): boolean {
  const oe = cdnExpiry(url);
  return oe !== null && oe * 1_000 <= nowMs + marginMs;
}

// Biblioteca e job 'download' (sessão 3.1, T3 e T4) -----------------------------------------------------------------------

/** Variável de ambiente da pasta da biblioteca: vale acima de config.json (library.dir); sem as duas, <dataDir>/library. */
export const LIBRARY_DIR_ENV = 'INSTA_LIBRARY_DIR';
/** Arquivo de metadados de cada pasta de post (sem URLs nem texto do Instagram). */
export const LIBRARY_META_FILE = 'meta.json';

/** Tipo de cada arquivo da pasta de um post (meta.json e download_list). */
export const DOWNLOAD_FILE_KINDS = ['video', 'image', 'thumb', 'audio'] as const;
export type DownloadFileKind = (typeof DOWNLOAD_FILE_KINDS)[number];

/**
 * Situação de um post no job 'download': pending (ainda não processado, ou vencido esperando a releitura do criador),
 * downloaded (tudo o que foi pedido está na pasta, algo baixado agora), skipped (tudo já estava na pasta: nada baixado),
 * partial (parte baixada ou já presente, parte falhou: code diz o primeiro motivo), failed (nada do que foi pedido ficou).
 */
export const DOWNLOAD_POST_STATUSES = ['pending', 'downloaded', 'skipped', 'partial', 'failed'] as const;
export type DownloadPostStatus = (typeof DOWNLOAD_POST_STATUSES)[number];

/**
 * Códigos por post do job 'download' (além dos do downloader: HOST_NOT_ALLOWED, HTTP_ERROR, SIZE_MISMATCH, TOO_LARGE, TIMEOUT,
 * NETWORK, WRITE_ERROR). NOT_IN_DB: o post não está no banco (ler antes com list_posts ou get_post); NO_MEDIA: sem linhas de
 * mídia (carrossel sem os filhos: get_post completa); NO_URL: o arquivo pedido não tem URL no banco; EXPIRED: a URL venceu e,
 * relido o criador, venceu de novo; EXPIRED_NOT_SEEN: venceu e o post não reapareceu na releitura; EXPIRED_NO_HANDLE: venceu
 * e o dono não tem handle no banco (não dá para reler); AUDIO_MISSING: o áudio pedido não foi obtido; FFMPEG_FAILED: o ffmpeg
 * falhou ao juntar ou extrair; PROBE_FAILED: o ffprobe existe e não leu o vídeo baixado (o arquivo não fica); NOTHING_TO_DOWNLOAD
 * (status skipped): nada dos tipos pedidos se aplica ao post (ex.: video numa imagem).
 */
export const DOWNLOAD_POST_CODES = [
  'NOT_IN_DB', 'NO_MEDIA', 'NO_URL', 'EXPIRED', 'EXPIRED_NOT_SEEN', 'EXPIRED_NO_HANDLE', 'AUDIO_MISSING', 'FFMPEG_FAILED', 'PROBE_FAILED',
  'NOTHING_TO_DOWNLOAD',
] as const;

/** download_media: quanto a tool espera pelo job antes de devolver o parcial (s). */
export const DOWNLOAD_WAIT_DEFAULT_S = 50;
export const DOWNLOAD_WAIT_MAX_S = 120;
/** download_list: posts por pedido. */
export const DOWNLOAD_LIST_MAX_LIMIT = COMPACT.maxLimit;

const count = z.number().int().nonnegative();

// download_list -------------------------------------------------------------------------------------------------------
export const downloadListParamsSchema = z
  .object({
    jobId: z.string().regex(JOB_ID_PATTERN),
    /** Quantos posts do resultado pular (na ordem dos alvos). */
    offset: z.number().int().min(0).max(100_000).optional(),
    /** Posts por pedido (padrão COMPACT.defaultLimit, teto DOWNLOAD_LIST_MAX_LIMIT). */
    limit: z.number().int().min(1).max(DOWNLOAD_LIST_MAX_LIMIT).optional(),
  })
  .strict();
export type DownloadListParams = z.infer<typeof downloadListParamsSchema>;

export const downloadFileSchema = z.object({
  /** Nome do arquivo na pasta do post (video.mp4, thumb.jpg, 01.jpg...). */
  name: z.string(),
  kind: z.enum(DOWNLOAD_FILE_KINDS),
  bytes: count,
  /** Só em vídeo e áudio: ok, silent, missing ou unchecked (AUDIO_STATES). */
  audio: z.enum(AUDIO_STATES).nullable(),
});
export type DownloadFile = z.infer<typeof downloadFileSchema>;

export const downloadPostSchema = z.object({
  /** null = alvo que não está no banco (NOT_IN_DB pedido por shortcode). */
  postId: z.string().nullable(),
  shortcode: z.string().nullable(),
  status: z.enum(DOWNLOAD_POST_STATUSES),
  /** Primeiro motivo de falha (DOWNLOAD_POST_CODES ou do downloader); pending com EXPIRED = esperando a releitura. */
  code: z.string().nullable(),
  /** Pasta do post (caminho absoluto local); null sem post. */
  dir: z.string().nullable(),
  /** Arquivos do post na pasta (os pedidos neste job e os que já estavam). */
  files: z.array(downloadFileSchema),
});
export type DownloadPost = z.infer<typeof downloadPostSchema>;

export const downloadListResultSchema = z.object({
  job: jobViewSchema,
  /** Pasta da biblioteca (caminho absoluto local); null antes do primeiro passo. */
  library: z.string().nullable(),
  /** ffmpeg e ffprobe: ok, ou missing (o download segue; o áudio fica 'unchecked' ou 'missing'). null antes do primeiro passo. */
  ffmpeg: z.enum(['ok', 'missing']).nullable(),
  /** Alvos do job (posts resolvidos e os que não estão no banco). */
  total: count,
  posts: z.array(downloadPostSchema),
});
export type DownloadListResult = z.infer<typeof downloadListResultSchema>;

// Tool download_media ---------------------------------------------------------------------------------------------------
// Tipos largos de propósito (como MCP_POSTS_TOOL_INPUT): o MCP valida e responde BAD_REQUEST com o que vale.
export const MCP_DOWNLOAD_TOOL_INPUT = {
  items: z
    .array(z.string().max(2_048))
    .max(DOWNLOAD_MAX_POSTS)
    .optional()
    .describe(
      'Posts a baixar (até ' + DOWNLOAD_MAX_POSTS + '): URL do post ou reel (https://www.instagram.com/p/<shortcode>/, /reel/, /reels/), ' +
        'shortcode ou id do post. Precisam estar no banco (lidos antes por list_posts, get_post ou ig_search).',
    ),
  handle: z.string().max(2_048).optional().describe('Em vez de items: os posts desta conta que estão no banco, do mais novo ao mais velho ("@handle", "handle" ou a URL do perfil).'),
  job_id: z.string().max(64).optional().describe('Em vez de items: os posts do resultado de um job (list_posts, ig_search, get_post), na ordem dele.'),
  limit: z.number().optional().describe('Com handle ou job_id: quantos posts (1 a ' + DOWNLOAD_MAX_POSTS + ', padrão ' + DOWNLOAD_MAX_POSTS + ').'),
  types: z
    .array(z.string().max(16))
    .max(8)
    .optional()
    .describe('O que baixar: ' + DOWNLOAD_TYPES.join(', ') + '. Padrão: ' + DOWNLOAD_DEFAULT_TYPES.join(', ') + '.'),
  wait_s: z
    .number()
    .optional()
    .describe('Quanto esperar pelo download antes de devolver o parcial e o id do job, em segundos (0 a ' + DOWNLOAD_WAIT_MAX_S + ', padrão ' + DOWNLOAD_WAIT_DEFAULT_S + ').'),
  offset: z.number().optional().describe('Pula os primeiros posts da lista da resposta (paginação; padrão 0).'),
};

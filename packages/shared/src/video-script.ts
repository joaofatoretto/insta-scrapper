// Exportação para o video-script (sessão 3.2): constantes, params e resultado do método video_script_export do /rpc, que a
// tool export_to_video_script (MCP) e o comando pnpm insta export (CLI) chamam. O daemon grava os posts e as contas que já estão
// no banco (e a mídia que a biblioteca da sessão 3.1 já baixou) na biblioteca do video-script, no formato do fetch.py dele.
// Só arquivos locais: nada lê o Instagram nem o CDN. A pasta do video-script vem só da config do daemon, nunca de um param.
// Sem APIs do Node: roda no navegador também.
import { z } from 'zod';
import { IG_SHORTCODE_PATTERN } from './constants';
import { JOB_ID_PATTERN } from './jobs';
import { postShortcodeFromInput, profileHandleFromInput } from './navigation';

/** Variável de ambiente da pasta do video-script: vale acima de config.json (videoScript.dir). Sem as duas: não configurado. */
export const VIDEO_SCRIPT_DIR_ENV = 'INSTA_VIDEO_SCRIPT_DIR';
/** Posts por exportação. */
export const VIDEO_SCRIPT_MAX_POSTS = 200;
/**
 * Modos do fetch.py que a exportação pode gravar em source.mode (o override do param mode). O score.py trata todo post com
 * source.mode terminado em "urls" como fixado (sempre selecionado): só posts pedidos um a um devem sair ig-urls.
 */
export const VIDEO_SCRIPT_MODES = ['ig-reels', 'ig-posts', 'ig-profiles', 'ig-tag', 'ig-urls'] as const;
export type VideoScriptMode = (typeof VIDEO_SCRIPT_MODES)[number];
/** Modos que a inferência pode dar (busca por palavra: ig-search, que o fetch.py não tem; nenhum script do video-script o exige). */
export const VIDEO_SCRIPT_SOURCE_MODES = [...VIDEO_SCRIPT_MODES, 'ig-search'] as const;
export type VideoScriptSourceMode = (typeof VIDEO_SCRIPT_SOURCE_MODES)[number];
/** Nome de run do video-script (a mesma regra de common.run_dir). */
export const VIDEO_SCRIPT_RUN_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const VIDEO_SCRIPT_RUN_MAX_CHARS = 100;
/** source.via de todo meta.json gravado pela exportação. */
export const VIDEO_SCRIPT_VIA = 'insta-scrapper';

/**
 * Situação de cada post: exported (meta.json gravado e a mídia completa na pasta: downloaded true), partial (meta.json gravado,
 * mídia incompleta: o download.py do video-script baixa o que falta pelas URLs do meta), failed (nada gravado).
 */
export const VIDEO_SCRIPT_EXPORT_STATUSES = ['exported', 'partial', 'failed'] as const;
export type VideoScriptExportStatus = (typeof VIDEO_SCRIPT_EXPORT_STATUSES)[number];

/**
 * Códigos por post. failed: NOT_IN_DB (o post não está no banco: ler antes), NO_SHORTCODE, NO_OWNER (sem o handle do dono no
 * banco), WRITE_ERROR (o meta.json não foi gravado). partial: NOT_DOWNLOADED (a biblioteca não tem o arquivo: download_media
 * antes), AUDIO_MISSING (o vídeo da biblioteca ficou sem o áudio esperado: não é ligado, o download.py baixa e junta),
 * CHILDREN_MISSING (carrossel sem os filhos no banco: get_post completa), CONVERT_FAILED (imagem webp/png/heic sem
 * ffmpeg para virar jpg, ou o ffmpeg falhou), COPY_FAILED (o arquivo não pôde ser ligado nem copiado).
 */
export const VIDEO_SCRIPT_EXPORT_CODES = [
  'NOT_IN_DB', 'NO_SHORTCODE', 'NO_OWNER', 'WRITE_ERROR', 'NOT_DOWNLOADED', 'AUDIO_MISSING', 'CHILDREN_MISSING', 'CONVERT_FAILED', 'COPY_FAILED',
] as const;

/** Prazo de quem chama video_script_export (MCP e CLI): é síncrona, e 200 posts com conversões de imagem levam tempo. */
export const VIDEO_SCRIPT_EXPORT_TIMEOUT_MS = 5 * 60_000;

/** Id de post ('<pk>' ou '<pk>_<dono>'): vai como está. */
const POST_ID_INPUT = /^[0-9]{1,32}(?:_[0-9]{1,32})?$/;

/** Uma entrada de posts: id ou pk do post como está; URL de post ou reel, ou shortcode, vira o shortcode. null = inválida. */
export function videoScriptPostTarget(input: string): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (POST_ID_INPUT.test(s)) return s;
  const sc = postShortcodeFromInput(s);
  return sc !== null && IG_SHORTCODE_PATTERN.test(sc) ? sc : null;
}

const postTargetSchema = z.string().max(2_048).refine((s) => videoScriptPostTarget(s) !== null, 'post inválido').transform((s) => videoScriptPostTarget(s)!);
const handleSchema = z.string().max(2_048).refine((h) => profileHandleFromInput(h) !== null, 'handle inválido').transform((h) => profileHandleFromInput(h)!);

export const videoScriptExportParamsSchema = z
  .object({
    /** Ids, pks, shortcodes ou URLs de post (procurados só no banco, como no job download). */
    posts: z.array(postTargetSchema).min(1).max(VIDEO_SCRIPT_MAX_POSTS).optional(),
    /** Os posts deste dono no banco, mais novos primeiro. */
    handle: handleSchema.optional(),
    /** Os posts do resultado deste job (qualquer tipo com posts), na ordem dele. */
    jobId: z.string().regex(JOB_ID_PATTERN).optional(),
    /** Com handle ou jobId: quantos posts (padrão VIDEO_SCRIPT_MAX_POSTS). */
    limit: z.number().int().min(1).max(VIDEO_SCRIPT_MAX_POSTS).optional(),
    /** Run do video-script: os ids exportados entram em runs/<run>/reels.txt (como common.add_run_ids). */
    run: z.string().max(VIDEO_SCRIPT_RUN_MAX_CHARS).regex(VIDEO_SCRIPT_RUN_PATTERN).optional(),
    /** source.mode de todos os posts (senão inferido por post dos jobs que o viram). */
    mode: z.enum(VIDEO_SCRIPT_MODES).optional(),
  })
  .strict()
  .refine((p) => [p.posts, p.handle, p.jobId].filter((x) => x !== undefined).length === 1, 'um alvo: posts, handle ou jobId')
  .refine((p) => p.limit === undefined || p.posts === undefined, 'limit só com handle ou jobId');
export type VideoScriptExportParams = z.infer<typeof videoScriptExportParamsSchema>;

const count = z.number().int().nonnegative();

export const videoScriptExportPostSchema = z.object({
  /** Id no video-script (ig_<shortcode>); null sem shortcode. */
  id: z.string().nullable(),
  /** Id do post no banco; null = não está no banco. */
  postId: z.string().nullable(),
  shortcode: z.string().nullable(),
  status: z.enum(VIDEO_SCRIPT_EXPORT_STATUSES),
  /** O motivo (VIDEO_SCRIPT_EXPORT_CODES) em partial e failed; null em exported. */
  code: z.string().nullable(),
  kind: z.enum(['reel', 'carousel', 'image']).nullable(),
  /** source.mode gravado no meta.json; null quando nada foi gravado. */
  mode: z.string().nullable(),
  /** A mídia que o video-script espera está toda na pasta (o download.py pula o post). */
  downloaded: z.boolean(),
  /** Pasta do post na biblioteca do video-script (caminho absoluto local); null quando nada foi gravado. */
  dir: z.string().nullable(),
  /** Arquivos de mídia esperados que ficaram faltando na pasta (nomes). */
  missing: z.array(z.string()),
  /**
   * O meta.json que já estava é de uma leitura mais nova que a do banco (fetched_at depois do nosso): ficou como estava, só runs e
   * downloaded mudaram (mode = o source.mode dele).
   */
  metaKept: z.boolean(),
});
export type VideoScriptExportPost = z.infer<typeof videoScriptExportPostSchema>;

export const videoScriptExportResultSchema = z.object({
  /** Pasta do video-script (a da config do daemon). */
  root: z.string(),
  /** Pasta da biblioteca de mídia do insta-scrapper (de onde a mídia vem). */
  library: z.string(),
  run: z.string().nullable(),
  /** Posts em runs/<run>/reels.txt depois da exportação; null sem run. */
  runPosts: count.nullable(),
  /** NOT_IN_DB: handle ou job sem nenhum post no banco. */
  code: z.string().nullable(),
  counts: z.object({
    posts: count,
    exported: count,
    partial: count,
    failed: count,
    /** Posts cujo meta.json mais novo ficou (metaKept). */
    metaKept: count,
    /** Arquivos de mídia na pasta do video-script: ligados (hard link), copiados, convertidos para jpg e os que já estavam. */
    files: z.object({ linked: count, copied: count, converted: count, present: count }),
    /**
     * library/accounts/<handle>.json dos donos com perfil lido: gravados, mantidos (o que já estava é tão ou mais novo, ou é de
     * outra plataforma) e falhos (erro de disco).
     */
    accounts: z.object({ written: count, kept: count, failed: count }),
    /** Posts por código (o primeiro motivo de cada partial e failed); RUN_WRITE_ERROR: runs/<run>/reels.txt não foi gravado. */
    codes: z.record(z.string(), count),
  }),
  posts: z.array(videoScriptExportPostSchema),
});
export type VideoScriptExportResult = z.infer<typeof videoScriptExportResultSchema>;

// Tool export_to_video_script -------------------------------------------------------------------------------------------
// Tipos largos de propósito (como MCP_DOWNLOAD_TOOL_INPUT): o MCP valida e responde BAD_REQUEST com o que vale.
export const MCP_EXPORT_TOOL_INPUT = {
  ids: z
    .array(z.string().max(2_048))
    .max(VIDEO_SCRIPT_MAX_POSTS)
    .optional()
    .describe(
      'Posts a exportar (até ' + VIDEO_SCRIPT_MAX_POSTS + '): URL do post ou reel, shortcode ou id do post. Precisam estar no banco ' +
        '(lidos antes por list_posts, get_post ou ig_search).',
    ),
  handle: z.string().max(2_048).optional().describe('Em vez de ids: os posts desta conta que estão no banco, do mais novo ao mais velho ("@handle", "handle" ou a URL do perfil).'),
  job_id: z.string().max(64).optional().describe('Em vez de ids: os posts do resultado de um job (list_posts, ig_search, get_post, download_media), na ordem dele.'),
  limit: z.number().optional().describe('Com handle ou job_id: quantos posts (1 a ' + VIDEO_SCRIPT_MAX_POSTS + ', padrão ' + VIDEO_SCRIPT_MAX_POSTS + ').'),
  run: z.string().max(200).optional().describe('Run do video-script (minúsculas, dígitos, ponto, hífen e sublinhado, ex.: 2026-12-20-teste): os ids exportados entram em runs/<run>/reels.txt.'),
  mode: z
    .string()
    .max(32)
    .optional()
    .describe('source.mode de todos os posts: ' + VIDEO_SCRIPT_MODES.join(', ') + '. Padrão: inferido dos jobs que leram cada post (list_posts = ig-reels/ig-posts, busca por hashtag = ig-tag, get_post sozinho = ig-urls).'),
};

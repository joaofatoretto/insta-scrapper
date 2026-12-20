// Tool export_to_video_script (sessão 3.2): grava posts que já estão no banco (e a mídia que download_media já baixou) na
// biblioteca do video-script, no formato do fetch.py dele, pelo método video_script_export do daemon (síncrono: não é job). Não
// toca no Instagram nem no CDN. A pasta do video-script vem só da config do daemon, nunca de um parâmetro. Resposta sem texto do
// Instagram: contagens, códigos e, por post, id, shortcode, status, código, se a mídia está completa e a pasta.
import { ErrorCode, JOB_ID_PATTERN, Method, VIDEO_SCRIPT_EXPORT_TIMEOUT_MS, VIDEO_SCRIPT_MAX_POSTS, VIDEO_SCRIPT_MODES, VIDEO_SCRIPT_RUN_MAX_CHARS, VIDEO_SCRIPT_RUN_PATTERN, profileHandleFromInput, videoScriptExportResultSchema, videoScriptPostTarget } from '@insta/shared';
import type { VideoScriptExportParams, VideoScriptExportPost, VideoScriptExportResult, VideoScriptMode } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { fitList } from './compact';
import { HINTS } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
function failure(code: string, message: string, hint: string | undefined = HINTS[code]): CallToolResult {
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);

/** Teto de caracteres da resposta (os caminhos são longos). */
export const EXPORT_MAX_CHARS = 16_000;

export interface ExportArgs {
  ids?: string[] | undefined;
  handle?: string | undefined;
  job_id?: string | undefined;
  limit?: number | undefined;
  run?: string | undefined;
  mode?: string | undefined;
}

type Checked = { ok: true; params: VideoScriptExportParams } | { ok: false; result: CallToolResult };

function check(args: ExportArgs): Checked {
  const bad = (m: string): Checked => ({ ok: false, result: badRequest(m) });
  const given = [args.ids, args.handle, args.job_id].filter((x) => x !== undefined).length;
  if (given !== 1) return bad('Diga o que exportar com um (e só um) de: ids (URLs, shortcodes ou ids de post), handle ou job_id.');
  const params: VideoScriptExportParams = {};
  if (args.ids !== undefined) {
    const list: unknown[] = Array.isArray(args.ids) ? args.ids : [];
    if (list.length === 0 || list.length > VIDEO_SCRIPT_MAX_POSTS) return bad('ids precisa ser uma lista de 1 a ' + VIDEO_SCRIPT_MAX_POSTS + ' posts.');
    const parsed = list.map((x) => (typeof x === 'string' ? videoScriptPostTarget(x) : null));
    const wrong = parsed.flatMap((s, i) => (s === null ? [i + 1] : []));
    if (wrong.length > 0) {
      const where = wrong.slice(0, 10).join(', ') + (wrong.length > 10 ? ' e mais ' + (wrong.length - 10) : '');
      return bad(
        (wrong.length === 1 ? 'Entrada inválida na posição ' : 'Entradas inválidas nas posições ') + where + ' de ids: use a URL do post ou reel ' +
          '(https://www.instagram.com/p/<shortcode>/, /reel/<shortcode>/), o shortcode ou o id do post.',
      );
    }
    params.posts = [...new Set(parsed as string[])];
  } else if (args.handle !== undefined) {
    const h = typeof args.handle === 'string' ? profileHandleFromInput(args.handle) : null;
    if (h === null) return bad('handle inválido: use "@handle", "handle" ou a URL do perfil (https://www.instagram.com/<handle>/).');
    params.handle = h;
  } else {
    if (typeof args.job_id !== 'string' || !JOB_ID_PATTERN.test(args.job_id)) return bad('job_id é o id (uuid) de um job, como list_jobs mostra.');
    params.jobId = args.job_id;
  }
  if (args.limit !== undefined) {
    if (params.posts) return bad('limit vale só com handle ou job_id (com ids, vão todos).');
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > VIDEO_SCRIPT_MAX_POSTS) {
      return bad('limit precisa ser um inteiro de 1 a ' + VIDEO_SCRIPT_MAX_POSTS + ' (padrão ' + VIDEO_SCRIPT_MAX_POSTS + ').');
    }
    params.limit = args.limit;
  }
  if (args.run !== undefined) {
    if (typeof args.run !== 'string' || args.run.length > VIDEO_SCRIPT_RUN_MAX_CHARS || !VIDEO_SCRIPT_RUN_PATTERN.test(args.run)) {
      return bad('run: minúsculas, dígitos, ponto, hífen e sublinhado, começando por letra ou dígito, até ' + VIDEO_SCRIPT_RUN_MAX_CHARS + ' caracteres (ex.: 2026-12-20-teste).');
    }
    params.run = args.run;
  }
  if (args.mode !== undefined) {
    if (!(VIDEO_SCRIPT_MODES as readonly unknown[]).includes(args.mode)) return bad('mode é um de ' + VIDEO_SCRIPT_MODES.join(', ') + ' (padrão: inferido por post).');
    params.mode = args.mode as VideoScriptMode;
  }
  return { ok: true, params };
}

/** Um post na resposta: id do video-script, shortcode, status, código, mídia completa e a pasta (sem texto do Instagram). */
function postOut(p: VideoScriptExportPost): Record<string, unknown> {
  const o: Record<string, unknown> = p.id !== null ? { id: p.id } : {};
  if (p.shortcode !== null) o.shortcode = p.shortcode;
  else if (p.postId !== null) o.postId = p.postId;
  o.status = p.status;
  if (p.code !== null) o.code = p.code;
  if (p.status !== 'failed') {
    o.downloaded = p.downloaded;
    if (p.mode !== null) o.mode = p.mode;
    if (p.dir !== null) o.dir = p.dir;
    if (p.missing.length > 0) o.missing = p.missing;
    if (p.metaKept) o.metaKept = true;
  }
  return o;
}

/** Dicas pelos códigos. */
function hintsOf(r: VideoScriptExportResult): string[] {
  const h: string[] = [];
  const codes = r.counts.codes;
  if ((codes['NOT_IN_DB'] ?? 0) > 0 || r.code === 'NOT_IN_DB') {
    h.push('NOT_IN_DB: o post (ou a conta, ou o job) não está no banco. Leia antes (list_posts do criador, get_post para avulsos) e exporte de novo. A exportação nunca lê o Instagram.');
  }
  if ((codes['NOT_DOWNLOADED'] ?? 0) > 0) {
    h.push(
      'NOT_DOWNLOADED: a mídia desses posts não está (toda) na biblioteca: download_media com os mesmos posts e exporte de novo. Sem isso, o ' +
        'download.py do video-script baixa pelas URLs do meta.json, que vencem (~1,5 dia o vídeo).',
    );
  }
  if ((codes['AUDIO_MISSING'] ?? 0) > 0) {
    h.push('AUDIO_MISSING: o vídeo da biblioteca ficou sem o áudio esperado e não foi ligado: o download.py do video-script baixa e junta o áudio pelas URLs do meta.json (se não venceram), ou download_media de novo e exporte outra vez.');
  }
  if ((codes['CHILDREN_MISSING'] ?? 0) > 0) h.push('CHILDREN_MISSING: carrossel sem os filhos no banco: get_post pelo shortcode completa; depois download_media e exporte de novo.');
  if ((codes['CONVERT_FAILED'] ?? 0) > 0) h.push('CONVERT_FAILED: imagem webp/png/heic que não virou jpg (ffmpeg ausente ou sem decodificador): instale o ffmpeg no WSL (sudo apt install ffmpeg).');
  if ((codes['NO_OWNER'] ?? 0) > 0) h.push('NO_OWNER: o banco não tem o handle do dono do post: get_post pelo shortcode completa.');
  if ((codes['WRITE_ERROR'] ?? 0) > 0 || (codes['COPY_FAILED'] ?? 0) > 0 || (codes['RUN_WRITE_ERROR'] ?? 0) > 0) {
    h.push('Erro de disco na pasta do video-script (WRITE_ERROR, COPY_FAILED ou RUN_WRITE_ERROR): confira permissões e espaço e exporte de novo.');
  }
  return h;
}

const TRUNCATED_HINT = 'A lista de posts não coube na resposta: as contagens valem para todos; a lista inteira sai de pnpm -s insta export com --json.';

function answer(r: VideoScriptExportResult): CallToolResult {
  const posts = r.posts.map(postOut);
  const counts: Record<string, unknown> = { ...r.counts };
  if (Object.keys(r.counts.codes).length === 0) delete counts.codes;
  const hints = hintsOf(r);
  const build = (n: number) => {
    const body: Record<string, unknown> = { videoScript: r.root, run: r.run, ...(r.run !== null ? { runPosts: r.runPosts } : {}) };
    if (r.code !== null) body.code = r.code;
    body.counts = counts;
    body.posts = posts.slice(0, n);
    const h = n < posts.length ? [...hints, TRUNCATED_HINT] : hints;
    if (n < posts.length) body.truncated = { posts: { shown: n, of: posts.length } };
    if (h.length > 0) body.hints = h;
    return body;
  };
  return out(fitList(posts.length, build, EXPORT_MAX_CHARS).text);
}

/** export_to_video_script: chama video_script_export e responde com o resumo e os posts. */
export async function exportToVideoScriptHandler(client: DaemonClient, args: ExportArgs): Promise<CallToolResult> {
  try {
    const c = check(args);
    if (!c.ok) return c.result;
    const r = await client.rpc(Method.video_script_export, c.params, { timeoutMs: VIDEO_SCRIPT_EXPORT_TIMEOUT_MS });
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = videoScriptExportResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    return answer(parsed.data);
  } catch (err) {
    if (err instanceof DaemonError && err.timedOut) {
      return out(
        err.code + ': o daemon não respondeu em ' + VIDEO_SCRIPT_EXPORT_TIMEOUT_MS / 60_000 + ' min. A exportação pode ainda estar rodando no daemon: ' +
          'espere um pouco e exporte de novo (é seguro: o que já foi gravado fica igual) ou confira as pastas no video-script.',
        true,
      );
    }
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

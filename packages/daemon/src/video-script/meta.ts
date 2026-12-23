// O meta.json do video-script (sessão 3.2, T1): os mesmos campos, na mesma ordem e com os mesmos formatos que o map_ig do
// fetch.py dele grava (mais o que os modos ig-* somam: runs, account_followers), a partir das linhas do banco. Puro: nada de
// disco. O texto vem do Instagram (dado não confiável): vai só para o arquivo, nunca para log ou resposta.
import type { CommentRow, MediaRow, PostRow, UserRow } from '../db/store';
import { rowChildrenMissing, rowType, rowViews } from '../post-rows';
import type { VideoScriptSourceMode } from '@insta/shared';
import { VIDEO_SCRIPT_VIA } from '@insta/shared';
import { takenAtFromPostId } from '@insta/shared/ig';

/** Um objeto JSON com a ordem das chaves de inserção (a do Python). */
export type JsonObject = Record<string, unknown>;

/** URL do post como o Apify dá (também para reels). */
export const postUrl = (shortcode: string): string => 'https://www.instagram.com/p/' + shortcode + '/';

/** json.dumps(x, indent=1, ensure_ascii=False) do Python: indentação de 1 espaço, sem \n no fim, sem escapar acentos. */
export function pyJson(value: unknown): string {
  return JSON.stringify(value, null, 1);
}

/** taken_at (segundos) no formato do Apify ("2026-11-18T14:29:43.000Z"); null sem data ou fora do intervalo. */
export function postedAt(takenAt: number | null): string | null {
  if (takenAt === null || !Number.isFinite(takenAt)) return null;
  const d = new Date(takenAt * 1_000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** epoch ms no formato do now_iso() do video-script ("2026-11-18T14:29:43Z"). */
export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const n = (v: number | null): number | null => (v === null || v < 0 ? null : v);
const b = (v: number | null): boolean | null => (v === null ? null : v !== 0);

function jsonList(s: string | null): string[] {
  if (s === null) return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** posts.music ({ title, artist, audioId, original }) → o music do map_ig ({ title, artist, original, audio_id }), ou null. */
function musicOf(s: string | null): JsonObject | null {
  if (s === null) return null;
  try {
    const v = JSON.parse(s) as Record<string, unknown> | null;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const str = (x: unknown) => (typeof x === 'string' && x !== '' ? x : null);
    return { title: str(v['title']), artist: str(v['artist']), original: v['original'] === true, audio_id: str(v['audioId']) };
  } catch {
    return null;
  }
}

/** Os primeiros 200 caracteres (code points, como o [:200] do Python). */
const cut200 = (s: string): string => Array.from(s).slice(0, 200).join('');

/** Filhos do carrossel (linhas de media que não são a do próprio carrossel), em ordem de posição. */
export function carouselChildren(media: readonly MediaRow[]): MediaRow[] {
  return media.filter((m) => m.media_type !== 'carousel').sort((a, b) => a.position - b.position);
}

/** O que buildMeta lê, além do post. */
export interface MetaInput {
  row: PostRow;
  /** O dono (precisa do username). */
  owner: Pick<UserRow, 'username' | 'full_name'>;
  media: readonly MediaRow[];
  /** Até 5 comentários de primeiro nível, mais recentes primeiro (Store.latestCommentsOf). */
  comments: readonly Pick<CommentRow, 'text' | 'user_id'>[];
  /** Id do dono (users.id), para by_creator. */
  ownerId: string | null;
  source: { mode: VideoScriptSourceMode; query: string };
  /** Run da exportação (runs: [run]); undefined = sem a chave. */
  run?: string | undefined;
  /** Seguidores do dono, quando conhecidos (account_followers; ausente = sem a chave). */
  followers?: number | null | undefined;
}

/**
 * O meta.json de um post na ordem do map_ig (id, platform, kind, url, account, account_name, posted_at, caption, hashtags,
 * mentions, first_comment, latest_comments, product_type, duration_s, metrics, music, media, paid_partnership, pinned_post,
 * source, fetched_at) e, como os modos ig-* do fetch.py, runs e account_followers. Sem downloaded (quem decide é a mídia, T2).
 * O post precisa ter shortcode (o chamador confere).
 */
export function buildMeta(input: MetaInput): JsonObject {
  const { row, owner, media } = input;
  const sc = row.shortcode!;
  const kind = rowType(row);
  const sorted = [...media].sort((a, b) => a.position - b.position);
  const first = sorted.find((m) => m.position === 0) ?? null;
  let images: JsonObject[] = [];
  if (kind === 'carousel') {
    images = carouselChildren(sorted).map((m) => ({ url: m.image_url, type: m.media_type === 'video' ? 'Video' : 'Image', video_url: m.video_url }));
  } else if (kind === 'image' && first?.image_url) {
    images = [{ url: first.image_url, type: 'Image' }];
  }
  // Reel sem taken_at (visto só na aba Reels): posted_at estimado pelo id, com posted_at_estimated logo depois. Outros tipos sem
  // taken_at ficam com null. A estimativa só vai ao arquivo, nunca ao banco.
  const estimated = row.taken_at === null && kind === 'reel' ? postedAt(takenAtFromPostId(row.id)) : null;
  const meta: JsonObject = {
    id: 'ig_' + sc,
    platform: 'instagram',
    kind,
    url: postUrl(sc),
    account: owner.username,
    account_name: owner.full_name,
    posted_at: estimated ?? postedAt(row.taken_at),
    ...(estimated !== null ? { posted_at_estimated: true } : {}),
    caption: row.caption ?? '',
    hashtags: jsonList(row.hashtags),
    mentions: jsonList(row.mentions),
    // O firstComment do Apify (o primeiro comentário, às vezes do próprio dono) não tem equivalente no banco.
    first_comment: null,
    latest_comments: input.comments
      .filter((c) => typeof c.text === 'string' && c.text !== '')
      .slice(0, 5)
      .map((c) => ({ text: cut200(c.text!), by_creator: input.ownerId !== null && c.user_id === input.ownerId })),
    product_type: row.product_type,
    duration_s: kind === 'reel' ? row.video_duration : null,
    metrics: {
      views: kind === 'reel' ? rowViews(row) : null,
      likes: n(row.like_count),
      comments: n(row.comment_count),
      shares: n(row.reshare_count),
    },
    music: musicOf(row.music),
    media: {
      // A progressiva; sem ela, o vídeo DASH (sem áudio: o download.py junta o audio_url quando o vídeo vem mudo).
      video_url: kind === 'reel' ? (first?.video_url ?? first?.dash_video_url ?? null) : null,
      audio_url: kind === 'reel' ? (first?.dash_audio_url ?? null) : null,
      thumb_url: first?.image_url ?? null,
      images,
    },
    paid_partnership: b(row.is_paid_partnership),
    pinned_post: row.is_pinned === 1,
    source: { mode: input.source.mode, query: input.source.query, via: VIDEO_SCRIPT_VIA },
    // A hora da leitura, não a da exportação: o score.py mede a idade do post por ela. No reel, a da leitura das views (a métrica
    // dele; uma releitura por get_post não as traz); senão a última gravação do post no banco.
    fetched_at: isoSeconds(kind === 'reel' && row.views_read_at !== null ? row.views_read_at : row.updated_at),
  };
  if (input.run !== undefined) meta['runs'] = [input.run];
  if (typeof input.followers === 'number' && input.followers >= 0) meta['account_followers'] = input.followers;
  return meta;
}

/** O carrossel não tem os filhos no banco (o meta sai com images vazio e o post nunca fica downloaded). */
export const childrenMissing = (row: PostRow, media: readonly MediaRow[]): boolean => rowChildrenMissing(row, media);

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Junta com o meta.json que já estava na pasta, como common.save_meta: metrics_history ganha as métricas antigas com o
 * fetched_at antigo (as 10 últimas), a não ser que o fetched_at seja o mesmo (exportar de novo não muda nada); downloaded, files
 * e runs antigos ficam (runs = a união ordenada). Também ficam o first_comment e os latest_comments antigos quando os nossos
 * vêm vazios (o banco não tem o firstComment do Apify). Muda e devolve meta.
 */
export function mergeMeta(meta: JsonObject, old: unknown): JsonObject {
  if (!isObj(old)) return meta;
  // Data real nunca cai para estimada: se a nossa é estimada e o meta antigo tem posted_at real, fica o antigo e a marca some.
  if (meta['posted_at_estimated'] === true && typeof old['posted_at'] === 'string' && old['posted_at_estimated'] !== true) {
    meta['posted_at'] = old['posted_at'];
    delete meta['posted_at_estimated'];
  }
  if (meta['first_comment'] === null && old['first_comment'] !== undefined && old['first_comment'] !== null) meta['first_comment'] = old['first_comment'];
  const latest = meta['latest_comments'];
  if (Array.isArray(latest) && latest.length === 0 && Array.isArray(old['latest_comments']) && old['latest_comments'].length > 0) {
    meta['latest_comments'] = old['latest_comments'];
  }
  const hist = Array.isArray(old['metrics_history']) ? [...old['metrics_history']] : [];
  const oldAt = old['fetched_at'] ?? null;
  if (oldAt !== meta['fetched_at']) hist.push({ at: oldAt, ...(isObj(old['metrics']) ? old['metrics'] : {}) });
  if (hist.length > 0 || Array.isArray(old['metrics_history'])) meta['metrics_history'] = hist.slice(-10);
  for (const k of ['downloaded', 'files', 'runs']) if (k in old && !(k in meta)) meta[k] = old[k];
  // runs = a união ordenada (save_meta põe runs: [] mesmo quando nenhum dos dois tinha: aqui não, para exportar de novo sem
  // run deixar o arquivo igual).
  if ('runs' in meta) {
    const runs = new Set<string>();
    for (const list of [old['runs'], meta['runs']]) if (Array.isArray(list)) for (const r of list) if (typeof r === 'string') runs.add(r);
    meta['runs'] = [...runs].sort();
  }
  return meta;
}

/** Instante de um fetched_at do video-script (ISO); NaN quando ausente ou ilegível. */
export const fetchedAtMs = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN);

/**
 * O meta.json que já estava é mais novo que o nosso (outra leitura, ex. um fetch do Apify depois da nossa): fica o conteúdo dele
 * (métricas, histórico, fetched_at, source, URLs...); só runs ganha a união ordenada com run. downloaded quem decide é a mídia.
 */
export function keepNewerMeta(old: JsonObject, run: string | undefined, takenAt: number | null = null): JsonObject {
  const meta: JsonObject = { ...old };
  // O meta que ficou tem a data estimada e o banco já tem a real: a real troca a estimada e a marca some.
  const real = postedAt(takenAt);
  if (meta['posted_at_estimated'] === true && real !== null) {
    meta['posted_at'] = real;
    delete meta['posted_at_estimated'];
  }
  if (run !== undefined || 'runs' in old) {
    const runs = new Set<string>();
    if (Array.isArray(old['runs'])) for (const r of old['runs']) if (typeof r === 'string') runs.add(r);
    if (run !== undefined) runs.add(run);
    meta['runs'] = [...runs].sort();
  }
  return meta;
}

/** O library/accounts/<handle>.json do map_profile (ig-profiles), a partir do usuário do banco (perfil lido). */
export function buildAccount(u: Pick<UserRow, 'username' | 'full_name' | 'follower_count' | 'following_count' | 'media_count' | 'is_verified' | 'category' | 'is_business' | 'is_private' | 'external_url'> & { profile_read_at: number }): JsonObject {
  return {
    handle: u.username,
    full_name: u.full_name,
    followers: n(u.follower_count),
    following: n(u.following_count),
    posts_count: n(u.media_count),
    verified: u.is_verified === 1,
    business_category: u.category,
    is_business: b(u.is_business),
    private: u.is_private === 1,
    external_url: u.external_url,
    fetched_at: isoSeconds(u.profile_read_at),
  };
}

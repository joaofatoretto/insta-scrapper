// Repositório do banco: grava os modelos normalizados do Instagram (packages/shared/src/ig/models.ts), as arestas, os jobs
// e o espelho da auditoria. Chave = id numérico do Instagram; o handle é só um campo (muda e é atualizado). Um campo que
// chega null nunca apaga um valor já conhecido (COALESCE): respostas diferentes trazem subconjuntos diferentes. Limite
// disso: um valor que o Instagram REMOVEU (bio apagada, legenda tirada, link externo removido) chega como null e o valor
// antigo fica no banco até chegar outro não nulo. Strings vazias contam como valor e substituem.
import { IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, IG_USER_ID_PATTERN } from '@insta/shared';
import type { ConnectionKind } from '@insta/shared';
import type { Comment, Location, Media, Music, Post, User } from '@insta/shared/ig';
import type { AuditRecord } from '../audit';
import type { Clock } from '../governor/clock';
import { EDGE_KINDS } from '../jobs/types';
import type { EdgeKind, JobProgress, JobRecord, JobStatus } from '../jobs/types';
import type { Db } from './database';

/** Id de usuário (string numérica). */
export const USER_ID_PATTERN = /^[0-9]{1,32}$/;
/** Id de mídia: '<pk>_<id do dono>' ou só o pk. */
export const POST_ID_PATTERN = /^[0-9]{1,32}(?:_[0-9]{1,32})?$/;
/** Shortcode da URL /p/<code>/ (o mesmo de @insta/shared). */
export const SHORTCODE_PATTERN = IG_SHORTCODE_PATTERN;
/** Id de comentário (pk, string numérica). */
export const COMMENT_ID_PATTERN = /^[0-9]{1,32}$/;

type Bind = string | number | null;

const int = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
const real = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bool = (v: boolean | null | undefined): number | null => (v === true ? 1 : v === false ? 0 : null);
const str = (v: string | null | undefined): string | null => (typeof v === 'string' ? v : null);

export interface UserRow {
  id: string;
  username: string | null;
  full_name: string | null;
  biography: string | null;
  follower_count: number | null;
  following_count: number | null;
  media_count: number | null;
  is_private: number | null;
  is_verified: number | null;
  is_business: number | null;
  category: string | null;
  external_url: string | null;
  profile_pic_url: string | null;
  first_seen_at: number;
  updated_at: number;
  /** Conta do Instagram (accounts.id) que leu a linha por último; null = desconhecida (antes da 1.6 ou extensão antiga). */
  read_by: string | null;
  /** Última leitura completa do perfil (sessão 2.1, epoch ms): a data da coleta. null = só visto em listas. */
  profile_read_at: number | null;
  /** account_type do Instagram (sessão 4.5): 1 pessoal, 2 business, 3 criador; null = desconhecido (só o perfil traz). */
  account_type: number | null;
}

/** Uma lista de pessoas salva por um filtro (sessão 4.5). origin, criteria e counts: JSON. */
export interface PeopleListRow {
  id: string;
  created_at: number;
  origin: string;
  criteria: string;
  counts: string;
}

/** Resultado da última consulta de um handle (sessão 2.1). */
export interface ProfileLookupRow {
  /** Em minúsculas. */
  handle: string;
  /** null = sem perfil (NOT_FOUND, PROFILE_UNAVAILABLE). */
  user_id: string | null;
  /** null = perfil lido; PRIVATE, NOT_FOUND ou PROFILE_UNAVAILABLE. */
  code: string | null;
  read_at: number;
  job_id: string | null;
  read_by: string | null;
}

export interface PostRow {
  id: string;
  shortcode: string | null;
  owner_id: string | null;
  media_type: string | null;
  product_type: string | null;
  caption: string | null;
  taken_at: number | null;
  like_count: number | null;
  comment_count: number | null;
  play_count: number | null;
  view_count: number | null;
  first_seen_at: number;
  updated_at: number;
  read_by: string | null;
  // Sessão 2.2 (migração 4): null = desconhecido (linha de antes, ou nenhuma resposta trouxe o campo).
  /** JSON array de strings: hashtags da legenda (sem '#'). Só muda quando a legenda vem. */
  hashtags: string | null;
  /** JSON array de strings: menções da legenda (sem '@', minúsculas). Só muda quando a legenda vem. */
  mentions: string | null;
  /** Segundos (video_duration; só a grade traz). */
  video_duration: number | null;
  /** JSON { title, artist, audioId, original } (Music). */
  music: string | null;
  /**
   * 0/1: fixado no perfil do dono, conforme a última resposta que trouxe o campo (grade: timeline_pinned_user_ids; aba de
   * reels: clips_tab_pinned_user_ids). Não é o fixado de uma lista: o resultado de um job posts usa o do cursor (resultMarks).
   */
  is_pinned: number | null;
  /** 0/1. */
  is_paid_partnership: number | null;
  combined_view_count: number | null;
  /** Compartilhamentos. */
  reshare_count: number | null;
  /** carousel_media_count (null fora de carrossel). */
  carousel_count: number | null;
  // Sessão 2.3 (migração 5).
  /** JSON { id, name } do local marcado. */
  location: string | null;
  /** JSON array dos ids dos coautores (users.id). Só muda quando a resposta traz algum coautor. */
  coauthor_ids: string | null;
  // Sessão 2.5 (migração 7).
  /** Quando uma leitura trouxe play_count ou view_count (epoch ms); null = desconhecido. Leitura sem views não apaga. */
  views_read_at: number | null;
  // Sessão 3.1 (migração 8).
  /** 0/1: has_audio do Instagram (0 = vídeo mudo é o esperado); null = desconhecido. */
  has_audio: number | null;
}

/** Resultado da última consulta de um shortcode por get_post (sessão 2.3). */
export interface PostLookupRow {
  shortcode: string;
  /** null = sem post (NOT_FOUND, POST_UNAVAILABLE). */
  post_id: string | null;
  /** null = lido; NOT_FOUND ou POST_UNAVAILABLE. */
  code: string | null;
  read_at: number;
  job_id: string | null;
  read_by: string | null;
  /** 0/1: a primeira página de comentários veio nessa consulta. */
  comments_read: number;
}

/** Um comentário (sessão 2.3), com o username do autor (users) quando conhecido. */
export interface CommentRow {
  id: string;
  post_id: string;
  user_id: string | null;
  /** null = primeiro nível. */
  parent_id: string | null;
  text: string | null;
  created_at: number | null;
  like_count: number | null;
  child_comment_count: number | null;
  first_seen_at: number;
  updated_at: number;
  read_by: string | null;
}

/** Um comentário do resultado de um job (sessão 4.1): o post dele e se quem publicou o post o escreveu. */
export interface JobCommentRow extends CommentRow {
  username: string | null;
  shortcode: string | null;
  by_creator: number;
}

/** Uma pessoa que comentou nos posts de um job (sessão 4.1). */
export interface CommenterRow {
  id: string;
  username: string | null;
  full_name: string | null;
  is_verified: number | null;
  is_private: number | null;
  follower_count: number | null;
  posts: number;
  comments: number;
  likes: number;
  last_at: number | null;
  /** Sessão 4.2: quantos posts do job curtiu e a nota da ordem; null = sem weights (o job não leu as curtidas). */
  posts_liked: number | null;
  score: number | null;
}

/** Uma pessoa que curtiu um post de um job (sessão 4.2). */
export interface LikerRow {
  id: string;
  username: string | null;
  full_name: string | null;
  is_verified: number | null;
  is_private: number | null;
  follower_count: number | null;
}

/** SQL: a pessoa (src_id) de um job_items 'liked:<pessoa>:<post>'. */
const LIKER_ID = "substr(i.ref_id, 7, instr(substr(i.ref_id, 7), ':') - 1)";

/** SQL: em 'follows:<quem segue>:<quem é seguido>', a pessoa de cada lista. */
const CONNECTION_ID: Record<ConnectionKind, string> = {
  followers: "substr(i.ref_id, 9, instr(substr(i.ref_id, 9), ':') - 1)",
  following: "substr(i.ref_id, 9 + instr(substr(i.ref_id, 9), ':'))",
};

/** SQL: o comentário c é de quem publicou o post p (o dono ou um coautor). */
const BY_CREATOR = `(c.user_id IS NOT NULL AND (c.user_id IS p.owner_id
  OR EXISTS (SELECT 1 FROM json_each(COALESCE(p.coauthor_ids, '[]')) x WHERE x.value = c.user_id)))`;

/** Uma busca (sessão 2.4). id = o id do job que a fez. */
export interface SearchRow {
  id: string;
  type: 'accounts' | 'hashtag' | 'keyword';
  /** Texto normalizado (dado do usuário: só no banco e na resposta da tool). */
  query: string;
  /** reels ou posts; null em accounts. */
  kind: 'reels' | 'posts' | null;
  /** O limit pedido. */
  result_limit: number;
  started_at: number;
  finished_at: number | null;
  code: string | null;
  stop: string | null;
  seen: number;
  result_count: number;
  /** 0/1: a hashtag existe (cabeçalho da página); null = não se sabe ou não é hashtag. */
  tag_found: number | null;
  read_by: string | null;
}

/** Um resultado de busca (sessão 2.4), em ordem de position (1 = o primeiro). */
export interface SearchResultRow {
  search_id: string;
  position: number;
  item_type: 'user' | 'hashtag' | 'post';
  user_id: string | null;
  post_id: string | null;
  hashtag: string | null;
  media_count: number | null;
  followers_approx: number | null;
}

/** O que um passo do job 'search' grava da busca (a linha e os resultados novos deste passo). */
export interface SearchWrite {
  id: string;
  type: SearchRow['type'];
  query: string;
  kind: SearchRow['kind'];
  limit: number;
  seen: number;
  resultCount: number;
  stop: string | null;
  code: string | null;
  tagFound: boolean | null;
  /** A busca terminou neste passo (grava finished_at). */
  finished: boolean;
  readBy: string | null;
  results: { position: number; itemType: SearchResultRow['item_type']; userId?: string | null; postId?: string | null; hashtag?: string | null; mediaCount?: number | null; followersApprox?: number | null }[];
}

/** Um post de um job com a posição em que apareceu pela primeira vez (seq de job_items). */
export interface JobPostRow extends PostRow {
  seq: number;
}

export interface MediaRow {
  post_id: string;
  position: number;
  id: string | null;
  media_type: string | null;
  image_url: string | null;
  video_url: string | null;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  // Sessão 3.1 (migração 8): a maior representação de vídeo (sem áudio) e a de áudio do manifesto DASH; null = não há/desconhecido.
  dash_video_url: string | null;
  dash_audio_url: string | null;
}

export interface EdgeRow {
  kind: EdgeKind;
  src_id: string;
  dst_id: string;
  first_seen_at: number;
  last_seen_at: number;
  source_job_id: string | null;
  read_by: string | null;
  /** suggested (sessão 4.4): o lugar na lista da última leitura (1 = a primeira); null nas outras. */
  position: number | null;
}

/** Uma conta do Instagram logada no Chrome do usuário (sessão 1.6). Dado local: só no banco e na resposta das tools. */
export interface AccountRow {
  /** ds_user_id. */
  id: string;
  /** Handle lido na barra lateral; null = nunca lido. */
  username: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

export interface JobItemRow {
  seq: number;
  kind: 'user' | 'post' | 'edge';
  ref_id: string;
}

interface JobDbRow {
  id: string;
  type: string;
  status: JobStatus;
  params: string;
  cursor: string | null;
  progress: string | null;
  summary: string | null;
  pause_reason: string | null;
  error_code: string | null;
  retry_at: number | null;
  result_path: string | null;
  rev: number;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  finished_at: number | null;
  account_id: string | null;
}

/** Campos de um job que a fila muda. undefined = não mexe; null = limpa. */
export interface JobPatch {
  status?: JobStatus;
  cursor?: unknown;
  progress?: JobProgress | null;
  summary?: Record<string, unknown> | null;
  pauseReason?: string | null;
  errorCode?: string | null;
  retryAt?: number | null;
  resultPath?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  /** Conta do Instagram do job (accounts.id), gravada no primeiro passo. */
  accountId?: string | null;
}

const JOB_COLUMNS: Record<keyof JobPatch, string> = {
  status: 'status',
  cursor: 'cursor',
  progress: 'progress',
  summary: 'summary',
  pauseReason: 'pause_reason',
  errorCode: 'error_code',
  retryAt: 'retry_at',
  resultPath: 'result_path',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  accountId: 'account_id',
};
const JSON_FIELDS = new Set<keyof JobPatch>(['cursor', 'progress', 'summary']);

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toJob(r: JobDbRow): JobRecord {
  return {
    id: r.id,
    type: r.type,
    status: r.status,
    params: parseJson(r.params),
    cursor: parseJson(r.cursor),
    progress: parseJson(r.progress) as JobProgress | null,
    summary: parseJson(r.summary) as Record<string, unknown> | null,
    pauseReason: r.pause_reason,
    errorCode: r.error_code,
    retryAt: r.retry_at,
    resultPath: r.result_path,
    rev: r.rev,
    createdAt: r.created_at,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
    accountId: r.account_id,
  };
}

/** Music como JSON (coluna posts.music), ou null. */
function musicJson(m: Music | null | undefined): string | null {
  if (typeof m !== 'object' || m === null) return null;
  return JSON.stringify({ title: str(m.title), artist: str(m.artist), audioId: str(m.audioId), original: m.original === true });
}

/** Local como JSON (coluna posts.location), ou null. */
function locationJson(l: Location | null | undefined): string | null {
  if (typeof l !== 'object' || l === null || (l.id === null && l.name === null)) return null;
  return JSON.stringify({ id: str(l.id), name: str(l.name) });
}

/** Lista extraída da legenda como JSON (hashtags, menções): só quando a legenda veio (sem legenda = null, não apaga). */
function captionList(caption: string | null | undefined, list: readonly string[] | null | undefined): string | null {
  if (typeof caption !== 'string' || !Array.isArray(list)) return null;
  return JSON.stringify(list.filter((s) => typeof s === 'string'));
}

/** Linhas de mídia de um post: os filhos do carrossel (posição 0..n-1) ou a própria mídia na posição 0. */
export function mediaRowsOf(post: Post): Omit<MediaRow, 'post_id'>[] {
  // Carrossel sem carousel_media nesta resposta: nenhuma linha (a posição 0 é o filho 0, que a mídia do carrossel
  // sobrescreveria). As linhas que já existiam ficam; sem nenhuma, o post fica marcado para get_post (childrenMissing).
  if (post.media.kind === 'carousel' && post.media.children.length === 0) return [];
  const list: Media[] = post.media.children.length > 0 ? post.media.children : [post.media];
  return list.map((m, position) => ({
    position,
    id: str(m.id),
    media_type: str(m.kind),
    image_url: str(m.imageUrl),
    video_url: str(m.videoUrl),
    width: int(m.width),
    height: int(m.height),
    // A duração vem no post (video_duration), só para a mídia única de vídeo.
    duration_s: post.media.children.length === 0 && m.kind === 'video' ? real(post.videoDuration) : null,
    dash_video_url: str(m.dashVideoUrl),
    dash_audio_url: str(m.dashAudioUrl),
  }));
}

export class Store {
  readonly #db: Db;
  readonly #clock: Clock;

  constructor(db: Db, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  get db(): Db {
    return this.#db;
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn);
  }

  #run(sql: string, ...params: Bind[]): { changes: number | bigint } {
    return this.#db.sql.prepare(sql).run(...params);
  }

  #get<T>(sql: string, ...params: Bind[]): T | undefined {
    return this.#db.sql.prepare(sql).get(...params) as T | undefined;
  }

  #all<T>(sql: string, ...params: Bind[]): T[] {
    return this.#db.sql.prepare(sql).all(...params) as T[];
  }

  // Instagram ----------------------------------------------------------------------------------------------------------

  /**
   * Grava ou atualiza um usuário pelo id. Sem id válido = não grava (null). Devolve o id. readBy = a conta do Instagram
   * que leu (accounts.id, já gravada); null não apaga a conta que leu antes.
   */
  upsertUser(u: User, readBy: string | null = null): string | null {
    const id = u.id;
    if (id === null || !USER_ID_PATTERN.test(id)) return null;
    const now = this.#clock.now();
    this.#run(
      `INSERT INTO users (id, username, full_name, biography, follower_count, following_count, media_count, is_private, is_verified,
         is_business, category, external_url, profile_pic_url, first_seen_at, updated_at, read_by, account_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         username = COALESCE(excluded.username, users.username),
         full_name = COALESCE(excluded.full_name, users.full_name),
         biography = COALESCE(excluded.biography, users.biography),
         follower_count = COALESCE(excluded.follower_count, users.follower_count),
         following_count = COALESCE(excluded.following_count, users.following_count),
         media_count = COALESCE(excluded.media_count, users.media_count),
         is_private = COALESCE(excluded.is_private, users.is_private),
         is_verified = COALESCE(excluded.is_verified, users.is_verified),
         is_business = COALESCE(excluded.is_business, users.is_business),
         category = COALESCE(excluded.category, users.category),
         external_url = COALESCE(excluded.external_url, users.external_url),
         profile_pic_url = COALESCE(excluded.profile_pic_url, users.profile_pic_url),
         updated_at = excluded.updated_at,
         read_by = COALESCE(excluded.read_by, users.read_by),
         account_type = COALESCE(excluded.account_type, users.account_type)`,
      id, str(u.username), str(u.fullName), str(u.biography), int(u.followerCount), int(u.followingCount), int(u.mediaCount),
      bool(u.isPrivate), bool(u.isVerified), bool(u.isBusiness), str(u.category), str(u.externalUrl), str(u.profilePicUrl), now, now,
      readBy, int(u.accountType),
    );
    if (typeof u.username === 'string') this.#bindSuppressedHandle(id, '@' + u.username.toLowerCase());
    return id;
  }

  /** Supressão dada só pelo handle (sessão 5.1): a leitura disse de quem ele é, e ela passa a valer pelo id, que não muda. */
  #bindSuppressedHandle(id: string, person: string): void {
    if (this.#get('SELECT 1 FROM suppressions WHERE person = ? LIMIT 1', person) === undefined) return;
    this.#db.transaction(() => {
      this.#run('INSERT OR IGNORE INTO suppressions (person, reason, created_at) SELECT ?, reason, created_at FROM suppressions WHERE person = ?', id, person);
      this.#run('DELETE FROM suppressions WHERE person = ?', person);
    });
  }

  /**
   * Grava ou atualiza um post e suas mídias. O dono é gravado antes (desconhecido = vira um usuário só com o que veio).
   * Sem id válido = não grava (null). Shortcode que estava em outro id passa para este (o antigo fica sem). readBy vale
   * para o post e o dono (como em upsertUser).
   */
  upsertPost(p: Post, readBy: string | null = null): string | null {
    const id = p.id;
    if (id === null || !POST_ID_PATTERN.test(id)) return null;
    return this.#db.transaction(() => {
      const now = this.#clock.now();
      const ownerId = p.owner ? this.upsertUser(p.owner, readBy) : null;
      // Coautores (colaboração) gravados como usuários; a lista só muda quando a resposta traz algum (as formas sem o campo
      // dão lista vazia e não apagam a que já se sabia).
      const coauthorIds = (Array.isArray(p.coauthors) ? p.coauthors : []).map((u) => this.upsertUser(u, readBy)).filter((x): x is string => x !== null);
      const shortcode = p.shortcode !== null && SHORTCODE_PATTERN.test(p.shortcode) ? p.shortcode : null;
      if (shortcode !== null) this.#run('UPDATE posts SET shortcode = NULL WHERE shortcode = ? AND id <> ?', shortcode, id);
      this.#run(
        `INSERT INTO posts (id, shortcode, owner_id, media_type, product_type, caption, taken_at, like_count, comment_count, play_count,
           view_count, first_seen_at, updated_at, read_by, hashtags, mentions, video_duration, music, is_pinned, is_paid_partnership,
           combined_view_count, reshare_count, carousel_count, location, coauthor_ids, views_read_at, has_audio)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           shortcode = COALESCE(excluded.shortcode, posts.shortcode),
           owner_id = COALESCE(excluded.owner_id, posts.owner_id),
           media_type = COALESCE(excluded.media_type, posts.media_type),
           product_type = COALESCE(excluded.product_type, posts.product_type),
           caption = COALESCE(excluded.caption, posts.caption),
           taken_at = COALESCE(excluded.taken_at, posts.taken_at),
           like_count = COALESCE(excluded.like_count, posts.like_count),
           comment_count = COALESCE(excluded.comment_count, posts.comment_count),
           play_count = COALESCE(excluded.play_count, posts.play_count),
           view_count = COALESCE(excluded.view_count, posts.view_count),
           updated_at = excluded.updated_at,
           read_by = COALESCE(excluded.read_by, posts.read_by),
           hashtags = COALESCE(excluded.hashtags, posts.hashtags),
           mentions = COALESCE(excluded.mentions, posts.mentions),
           video_duration = COALESCE(excluded.video_duration, posts.video_duration),
           music = COALESCE(excluded.music, posts.music),
           is_pinned = COALESCE(excluded.is_pinned, posts.is_pinned),
           is_paid_partnership = COALESCE(excluded.is_paid_partnership, posts.is_paid_partnership),
           combined_view_count = COALESCE(excluded.combined_view_count, posts.combined_view_count),
           reshare_count = COALESCE(excluded.reshare_count, posts.reshare_count),
           carousel_count = COALESCE(excluded.carousel_count, posts.carousel_count),
           location = COALESCE(excluded.location, posts.location),
           coauthor_ids = COALESCE(excluded.coauthor_ids, posts.coauthor_ids),
           views_read_at = COALESCE(excluded.views_read_at, posts.views_read_at),
           has_audio = COALESCE(excluded.has_audio, posts.has_audio)`,
        id, shortcode, ownerId, str(p.media.kind), str(p.productType), str(p.caption), int(p.takenAt), int(p.likeCount),
        int(p.commentCount), int(p.playCount), int(p.viewCount), now, now, readBy,
        // Listas da legenda só quando a legenda veio: a aba de reels (sem legenda) não apaga as que já se sabia.
        captionList(p.caption, p.hashtags), captionList(p.caption, p.mentions),
        real(p.videoDuration), musicJson(p.music), bool(p.isPinned), bool(p.isPaidPartnership), int(p.combinedViewCount),
        int(p.reshareCount), int(p.carouselCount), locationJson(p.location), coauthorIds.length > 0 ? JSON.stringify([...new Set(coauthorIds)]) : null,
        // Data das views (sessão 2.5): só quando esta leitura trouxe play_count ou view_count (combined_view_count não conta).
        (int(p.playCount) ?? -1) >= 0 || (int(p.viewCount) ?? -1) >= 0 ? now : null,
        bool(p.hasAudio),
      );
      const rows = mediaRowsOf(p);
      for (const m of rows) {
        this.#run(
          `INSERT INTO media (post_id, position, id, media_type, image_url, video_url, width, height, duration_s, dash_video_url, dash_audio_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (post_id, position) DO UPDATE SET
             id = COALESCE(excluded.id, media.id),
             media_type = COALESCE(excluded.media_type, media.media_type),
             image_url = COALESCE(excluded.image_url, media.image_url),
             video_url = COALESCE(excluded.video_url, media.video_url),
             width = COALESCE(excluded.width, media.width),
             height = COALESCE(excluded.height, media.height),
             duration_s = COALESCE(excluded.duration_s, media.duration_s),
             dash_video_url = COALESCE(excluded.dash_video_url, media.dash_video_url),
             dash_audio_url = COALESCE(excluded.dash_audio_url, media.dash_audio_url)`,
          id, m.position, m.id, m.media_type, m.image_url, m.video_url, m.width, m.height, m.duration_s, m.dash_video_url, m.dash_audio_url,
        );
      }
      // Carrossel com os filhos nesta resposta: posições acima do tamanho atual (o dono tirou itens) saem. Sem filhos na
      // resposta (forma que não traz carousel_media), as linhas que já existiam ficam.
      if (p.media.children.length > 0) this.#run('DELETE FROM media WHERE post_id = ? AND position >= ?', id, rows.length);
      return id;
    });
  }

  /**
   * Aresta (curtiu/comentou/foi marcado: usuário → post; segue/sugerida: usuário → usuário). Repetida só atualiza last_seen_at
   * (e read_by e position, quando conhecidos agora).
   */
  addEdge(kind: EdgeKind, srcId: string, dstId: string, sourceJobId: string | null = null, readBy: string | null = null, position: number | null = null): boolean {
    if (!EDGE_KINDS.includes(kind) || !USER_ID_PATTERN.test(srcId)) return false;
    if (!(kind === 'follows' || kind === 'suggested' ? USER_ID_PATTERN : POST_ID_PATTERN).test(dstId)) return false;
    const now = this.#clock.now();
    this.#run(
      `INSERT INTO edges (kind, src_id, dst_id, first_seen_at, last_seen_at, source_job_id, read_by, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, src_id, dst_id) DO UPDATE SET last_seen_at = excluded.last_seen_at,
         source_job_id = COALESCE(edges.source_job_id, excluded.source_job_id),
         read_by = COALESCE(excluded.read_by, edges.read_by),
         position = COALESCE(excluded.position, edges.position)`,
      kind, srcId, dstId, now, now, sourceJobId, readBy, int(position),
    );
    return true;
  }

  // Contas do Instagram (sessão 1.6) --------------------------------------------------------------------------------------

  /**
   * Grava ou atualiza a conta ativa vista agora (last_seen_at). Handle null não apaga o handle já conhecido. Id ou handle
   * fora do formato = não grava (null). Devolve o id.
   */
  upsertAccount(id: string, handle: string | null): string | null {
    if (!IG_USER_ID_PATTERN.test(id)) return null;
    if (handle !== null && !IG_HANDLE_PATTERN.test(handle)) return null;
    const now = this.#clock.now();
    this.#run(
      `INSERT INTO accounts (id, username, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET username = COALESCE(excluded.username, accounts.username), last_seen_at = excluded.last_seen_at`,
      id, handle, now, now,
    );
    return id;
  }

  getAccount(id: string): AccountRow | null {
    return this.#get<AccountRow>('SELECT * FROM accounts WHERE id = ?', id) ?? null;
  }

  getUser(id: string): UserRow | null {
    return this.#get<UserRow>('SELECT * FROM users WHERE id = ?', id) ?? null;
  }

  /** Usuários com este handle agora (pode haver mais de um: handle reaproveitado). Mais recente primeiro. */
  usersByUsername(username: string): UserRow[] {
    return this.#all<UserRow>('SELECT * FROM users WHERE username = ? ORDER BY updated_at DESC', username);
  }

  getPost(id: string): PostRow | null {
    return this.#get<PostRow>('SELECT * FROM posts WHERE id = ?', id) ?? null;
  }

  /** Posts destes ids, na ordem pedida; id sem linha fica de fora (repetido sai uma vez). */
  postsByIds(ids: readonly string[]): PostRow[] {
    const stmt = this.#db.sql.prepare('SELECT * FROM posts WHERE id = ?');
    const out: PostRow[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const r = stmt.get(id) as PostRow | undefined;
      if (r) out.push(r);
    }
    return out;
  }

  getMedia(postId: string): MediaRow[] {
    return this.#all<MediaRow>('SELECT * FROM media WHERE post_id = ? ORDER BY position', postId);
  }

  edges(kind: EdgeKind, dstId: string): EdgeRow[] {
    return this.#all<EdgeRow>('SELECT * FROM edges WHERE kind = ? AND dst_id = ? ORDER BY first_seen_at, src_id', kind, dstId);
  }

  /**
   * As sugestões de um job 'similar' (sessão 4.4), na ordem em que apareceram: perfil de origem e conta sugerida. Uma conta
   * sugerida por vários perfis tem uma linha por perfil.
   */
  jobSuggestions(jobId: string): { srcId: string; dstId: string }[] {
    const rows = this.#all<{ ref_id: string }>(
      `SELECT ref_id, MIN(seq) AS seq FROM job_items WHERE job_id = ? AND kind = 'edge' AND ref_id LIKE 'suggested:%'
       GROUP BY ref_id ORDER BY seq`,
      jobId,
    );
    return rows.flatMap((r) => {
      const [, srcId, dstId] = r.ref_id.split(':');
      return srcId && dstId ? [{ srcId, dstId }] : [];
    });
  }

  // Perfis (sessão 2.1) --------------------------------------------------------------------------------------------------

  /** Hora do relógio do banco (a mesma de read_at e updated_at). */
  now(): number {
    return this.#clock.now();
  }

  /**
   * Grava o resultado da consulta de um handle (substitui a anterior). Com usuário (já gravado), marca também
   * users.profile_read_at. Handle em minúsculas.
   */
  recordProfileLookup(l: { handle: string; userId: string | null; code: string | null; jobId: string | null; readBy: string | null }): void {
    const now = this.#clock.now();
    const handle = l.handle.toLowerCase();
    this.#run(
      `INSERT INTO profile_lookups (handle, user_id, code, read_at, job_id, read_by) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (handle) DO UPDATE SET user_id = excluded.user_id, code = excluded.code, read_at = excluded.read_at,
         job_id = excluded.job_id, read_by = excluded.read_by`,
      handle, l.userId, l.code, now, l.jobId, l.readBy,
    );
    if (l.userId !== null) this.#run('UPDATE users SET profile_read_at = ? WHERE id = ?', now, l.userId);
  }

  /** Últimas consultas dos handles (minúsculas), na ordem pedida; handle nunca consultado fica de fora. */
  profileLookups(handles: readonly string[]): ProfileLookupRow[] {
    const out: ProfileLookupRow[] = [];
    for (const h of handles) {
      const r = this.#get<ProfileLookupRow>('SELECT * FROM profile_lookups WHERE handle = ?', h.toLowerCase());
      if (r) out.push(r);
    }
    return out;
  }

  /** Posts mais recentes de um dono (taken_at decrescente; sem data por último), até limit. */
  latestPostsOf(ownerId: string, limit = 12): PostRow[] {
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.#all<PostRow>(
      'SELECT * FROM posts WHERE owner_id = ? ORDER BY taken_at IS NULL, taken_at DESC, id DESC LIMIT ' + n,
      ownerId,
    );
  }

  /**
   * Posts de um dono para o job 'download' (sessão 3.1): mais novos primeiro (taken_at decrescente; sem data por último, pelo
   * id decrescente), até limit (teto 1000).
   */
  postsOfOwner(ownerId: string, limit: number): PostRow[] {
    const n = Math.max(1, Math.min(1_000, Math.floor(limit)));
    return this.#all<PostRow>(
      'SELECT * FROM posts WHERE owner_id = ? ORDER BY taken_at IS NULL, taken_at DESC, id DESC LIMIT ' + n,
      ownerId,
    );
  }

  /** Post pelo pk (o id sem o '_<dono>', sessão 3.1: download_media aceita o pk); null sem post. */
  postByPk(pk: string): PostRow | null {
    if (!/^[0-9]{1,32}$/.test(pk)) return null;
    return this.#get<PostRow>('SELECT * FROM posts WHERE id = ? OR substr(id, 1, ?) = ? ORDER BY id LIMIT 1', pk, pk.length + 1, pk + '_') ?? null;
  }

  // Enriquecimento e filtros (sessão 4.5) --------------------------------------------------------------------------------

  /**
   * Quando cada page_view dos jobs 'profile' do enriquecimento (params.enrich) foi licenciado depois de since, em ordem: o uso do teto
   * próprio. Sai da auditoria no banco, então sobrevive a um reinício e conta também a página aberta de novo depois de uma pausa.
   */
  enrichViewsSince(since: number): number[] {
    return this.#all<{ ts: string }>(
      `SELECT a.ts AS ts FROM audit a JOIN jobs j ON j.id = a.job_id
       WHERE a.class = 'page_view' AND a.ts > ? AND a.event = 'action_granted' AND j.type = 'profile' AND json_extract(j.params, '$.enrich') = 1
       ORDER BY a.ts`,
      new Date(since).toISOString(),
    ).map((r) => Date.parse(r.ts));
  }

  /** Pessoas de listas de seguidores e seguindo que o Instagram entregou depois de since (epoch ms), por resposta, da mais antiga à mais nova. */
  connectionReadsSince(since: number): { at: number; people: number }[] {
    return this.#all<{ ts: string; people: number }>("SELECT ts, people FROM audit WHERE event = 'people_read' AND people IS NOT NULL AND ts > ? ORDER BY ts, id", new Date(since).toISOString())
      .map((r) => ({ at: Date.parse(r.ts), people: r.people }));
  }

  /** Salva uma lista de pessoas (já gravadas em users), na ordem. */
  savePeopleList(list: PeopleListRow, items: readonly { userId: string; score: unknown }[]): void {
    this.#db.transaction(() => {
      this.#run('INSERT INTO people_lists (id, created_at, origin, criteria, counts) VALUES (?, ?, ?, ?, ?)', list.id, list.created_at, list.origin, list.criteria, list.counts);
      const stmt = this.#db.sql.prepare('INSERT INTO people_list_items (list_id, position, user_id, score) VALUES (?, ?, ?, ?)');
      items.forEach((it, i) => stmt.run(list.id, i, it.userId, it.score === null ? null : JSON.stringify(it.score)));
    });
  }

  getPeopleList(id: string): PeopleListRow | null {
    return this.#get<PeopleListRow>('SELECT * FROM people_lists WHERE id = ?', id) ?? null;
  }

  /** As pessoas de uma lista salva, na ordem; sem limit, todas. */
  peopleListItems(id: string, opts: { offset?: number; limit?: number } = {}): { user_id: string; score: string | null }[] {
    return this.#all<{ user_id: string; score: string | null }>(
      'SELECT user_id, score FROM people_list_items WHERE list_id = ? ORDER BY position LIMIT ? OFFSET ?', id, opts.limit ?? -1, opts.offset ?? 0,
    );
  }

  // Post avulso (sessão 2.3) -------------------------------------------------------------------------------------------

  /**
   * Grava ou atualiza um comentário de um post já gravado (o autor é gravado antes, como o dono em upsertPost). Sem id
   * válido = não grava (null). Campo null não apaga o que já se sabia. Devolve o id.
   */
  upsertComment(postId: string, c: Comment, readBy: string | null = null): string | null {
    const id = c.id;
    if (id === null || !COMMENT_ID_PATTERN.test(id) || !POST_ID_PATTERN.test(postId)) return null;
    return this.#db.transaction(() => {
      const userId = c.user ? this.upsertUser(c.user, readBy) : null;
      const now = this.#clock.now();
      this.#run(
        `INSERT INTO comments (id, post_id, user_id, parent_id, text, created_at, like_count, child_comment_count, first_seen_at, updated_at, read_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           user_id = COALESCE(excluded.user_id, comments.user_id),
           parent_id = COALESCE(excluded.parent_id, comments.parent_id),
           text = COALESCE(excluded.text, comments.text),
           created_at = COALESCE(excluded.created_at, comments.created_at),
           like_count = COALESCE(excluded.like_count, comments.like_count),
           child_comment_count = COALESCE(excluded.child_comment_count, comments.child_comment_count),
           updated_at = excluded.updated_at,
           read_by = COALESCE(excluded.read_by, comments.read_by)`,
        id, postId, userId, c.parentId !== null && COMMENT_ID_PATTERN.test(c.parentId) ? c.parentId : null, str(c.text), int(c.createdAt),
        int(c.likeCount), int(c.childCommentCount), now, now, readBy,
      );
      return id;
    });
  }

  /**
   * Comentários de primeiro nível de um post, os mais curtidos primeiro (depois os mais novos), até limit (0 = nenhum), com o
   * username do autor.
   */
  commentsOf(postId: string, limit: number): (CommentRow & { username: string | null })[] {
    const n = Math.max(0, Math.min(100, Math.floor(limit)));
    if (n === 0) return [];
    return this.#all<CommentRow & { username: string | null }>(
      `SELECT c.*, u.username AS username FROM comments c LEFT JOIN users u ON u.id = c.user_id
       WHERE c.post_id = ? AND c.parent_id IS NULL
       ORDER BY c.like_count IS NULL, c.like_count DESC, c.created_at IS NULL, c.created_at DESC, c.id LIMIT ` + n,
      postId,
    );
  }

  /**
   * Os comentários de primeiro nível mais recentes de um post com texto (created_at decrescente; sem data por último), até limit
   * (teto 100): os latest_comments da exportação para o video-script (sessão 3.2).
   */
  latestCommentsOf(postId: string, limit: number): CommentRow[] {
    const n = Math.max(0, Math.min(100, Math.floor(limit)));
    if (n === 0) return [];
    return this.#all<CommentRow>(
      `SELECT * FROM comments WHERE post_id = ? AND parent_id IS NULL AND text IS NOT NULL AND text <> ''
       ORDER BY created_at IS NULL, created_at DESC, id DESC LIMIT ` + n,
      postId,
    );
  }

  /** Acrescenta comentários (já gravados) ao resultado de um job, na ordem; um repetido fica onde estava (sessão 4.1). */
  addJobComments(jobId: string, commentIds: readonly string[]): void {
    if (commentIds.length === 0) return;
    let seq = this.#get<{ m: number | null }>('SELECT MAX(seq) AS m FROM job_comments WHERE job_id = ?', jobId)?.m ?? 0;
    const stmt = this.#db.sql.prepare('INSERT INTO job_comments (job_id, comment_id, seq) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
    for (const id of commentIds) stmt.run(jobId, id, ++seq);
  }

  /** Os comentários do resultado de um job, na ordem lida, com o autor, o shortcode e se quem publicou o post os escreveu. */
  jobComments(jobId: string, opts: { offset?: number; limit: number }): JobCommentRow[] {
    const n = Math.max(1, Math.min(1_000, Math.floor(opts.limit)));
    return this.#all<JobCommentRow>(
      `SELECT c.*, u.username AS username, p.shortcode AS shortcode, ${BY_CREATOR} AS by_creator
       FROM job_comments j JOIN comments c ON c.id = j.comment_id JOIN posts p ON p.id = c.post_id LEFT JOIN users u ON u.id = c.user_id
       WHERE j.job_id = ? ORDER BY j.seq LIMIT ` + n + ' OFFSET ' + Math.max(0, Math.floor(opts.offset ?? 0)),
      jobId,
    );
  }

  /**
   * As pessoas distintas que comentaram no resultado de um job (sem quem publicou cada post, nem exclude: a conta do job
   * 'audience'), da mais engajada para a menos: mais posts, mais comentários, mais curtidas neles, a mais antiga no resultado.
   * weights (sessão 4.2, só quando o job leu as curtidas): entra também quem só curtiu, e a ordem é a da nota (weights.comment x posts em
   * que comentou + weights.like x posts que curtiu), com os desempates de sempre.
   */
  jobCommenters(jobId: string, opts: { offset?: number; limit: number; exclude?: string | null; weights?: { comment: number; like: number } | null }): CommenterRow[] {
    const page = ' LIMIT ' + Math.max(1, Math.min(1_000, Math.floor(opts.limit))) + ' OFFSET ' + Math.max(0, Math.floor(opts.offset ?? 0));
    const exclude = opts.exclude ?? null;
    const commented = `SELECT c.user_id AS id, COUNT(DISTINCT c.post_id) AS posts, COUNT(*) AS comments, SUM(MAX(COALESCE(c.like_count, 0), 0)) AS likes,
         MAX(c.created_at) AS last_at, MIN(j.seq) AS first_seq
       FROM job_comments j JOIN comments c ON c.id = j.comment_id JOIN posts p ON p.id = c.post_id
       WHERE j.job_id = ? AND c.user_id IS NOT NULL AND c.user_id IS NOT ? AND NOT ${BY_CREATOR} GROUP BY c.user_id`;
    const who = 'u.id AS id, u.username AS username, u.full_name AS full_name, u.is_verified AS is_verified, u.is_private AS is_private, u.follower_count AS follower_count';
    if (!opts.weights) {
      return this.#all<CommenterRow>(
        `SELECT ${who}, m.posts AS posts, m.comments AS comments, m.likes AS likes, m.last_at AS last_at, NULL AS posts_liked, NULL AS score
         FROM (${commented}) m JOIN users u ON u.id = m.id ORDER BY m.posts DESC, m.comments DESC, m.likes DESC, m.first_seq` + page,
        jobId, exclude,
      );
    }
    return this.#all<CommenterRow>(
      `WITH m AS (${commented}),
         k AS (SELECT ${LIKER_ID} AS id, COUNT(DISTINCT i.ref_id) AS n, MIN(i.seq) AS first_seq FROM job_items i
           WHERE i.job_id = ? AND i.kind = 'edge' AND i.ref_id LIKE 'liked:%' GROUP BY 1)
       SELECT ${who}, COALESCE(m.posts, 0) AS posts, COALESCE(m.comments, 0) AS comments, COALESCE(m.likes, 0) AS likes, m.last_at AS last_at,
         COALESCE(k.n, 0) AS posts_liked, ROUND(? * COALESCE(m.posts, 0) + ? * COALESCE(k.n, 0), 3) AS score
       FROM (SELECT id FROM m UNION SELECT id FROM k WHERE id IS NOT ?) x JOIN users u ON u.id = x.id LEFT JOIN m ON m.id = x.id LEFT JOIN k ON k.id = x.id
       ORDER BY score DESC, posts DESC, comments DESC, likes DESC, m.first_seq IS NULL, m.first_seq, k.first_seq` + page,
      jobId, exclude, jobId, opts.weights.comment, opts.weights.like, exclude,
    );
  }

  /** As pessoas que curtiram os posts de um job (arestas 'liked' do resultado, sem quem publicou), na ordem lida (sessão 4.2). */
  jobLikers(jobId: string, opts: { offset?: number; limit: number }): LikerRow[] {
    return this.#all<LikerRow>(
      `SELECT u.id AS id, u.username AS username, u.full_name AS full_name, u.is_verified AS is_verified, u.is_private AS is_private, u.follower_count AS follower_count
       FROM (SELECT ${LIKER_ID} AS id, MIN(i.seq) AS seq FROM job_items i WHERE i.job_id = ? AND i.kind = 'edge' AND i.ref_id LIKE 'liked:%' GROUP BY 1) k
       JOIN users u ON u.id = k.id ORDER BY k.seq LIMIT ` + Math.max(1, Math.min(1_000, Math.floor(opts.limit))) + ' OFFSET ' + Math.max(0, Math.floor(opts.offset ?? 0)),
      jobId,
    );
  }

  /** Pessoas distintas de jobLikers e, delas, as que não comentaram (as que jobCommenters com weights soma), sem exclude. */
  jobLikerTotals(jobId: string, exclude: string | null = null): { likers: number; onlyLiked: number } {
    const r = this.#get<{ likers: number; only_liked: number | null }>(
      `SELECT COUNT(*) AS likers, SUM(NOT EXISTS (SELECT 1 FROM job_comments j JOIN comments c ON c.id = j.comment_id JOIN posts p ON p.id = c.post_id
           WHERE j.job_id = ? AND c.user_id = k.id AND NOT ${BY_CREATOR})) AS only_liked
       FROM (SELECT DISTINCT ${LIKER_ID} AS id FROM job_items i WHERE i.job_id = ? AND i.kind = 'edge' AND i.ref_id LIKE 'liked:%') k WHERE k.id IS NOT ?`,
      jobId, jobId, exclude,
    );
    return { likers: r?.likers ?? 0, onlyLiked: r?.only_liked ?? 0 };
  }

  /**
   * As pessoas do resultado de um job 'followers' (as origens das arestas 'follows') ou 'following' (os destinos), na ordem em que
   * apareceram (sessão 4.3).
   */
  jobConnections(jobId: string, list: ConnectionKind, opts: { offset?: number; limit: number }): LikerRow[] {
    return this.#all<LikerRow>(
      `SELECT u.id AS id, u.username AS username, u.full_name AS full_name, u.is_verified AS is_verified, u.is_private AS is_private, u.follower_count AS follower_count
       FROM (SELECT ${CONNECTION_ID[list]} AS id, MIN(i.seq) AS seq FROM job_items i WHERE i.job_id = ? AND i.kind = 'edge' AND i.ref_id LIKE 'follows:%' GROUP BY 1) k
       JOIN users u ON u.id = k.id ORDER BY k.seq LIMIT ` + Math.max(1, Math.min(1_000, Math.floor(opts.limit))) + ' OFFSET ' + Math.max(0, Math.floor(opts.offset ?? 0)),
      jobId,
    );
  }

  /** Quantas pessoas jobConnections tem. */
  jobConnectionTotal(jobId: string): number {
    return this.#get<{ n: number }>("SELECT COUNT(DISTINCT ref_id) AS n FROM job_items WHERE job_id = ? AND kind = 'edge' AND ref_id LIKE 'follows:%'", jobId)?.n ?? 0;
  }

  /** Totais do resultado: primeiro nível, respostas, escritos por quem publicou, e pessoas distintas (as de jobCommenters). */
  jobCommentTotals(jobId: string, exclude: string | null = null): { comments: number; replies: number; byCreator: number; commenters: number } {
    const r = this.#get<{ comments: number | null; replies: number | null; by_creator: number | null; commenters: number }>(
      `SELECT SUM(parent_id IS NULL) AS comments, SUM(parent_id IS NOT NULL) AS replies, SUM(by_creator) AS by_creator,
         COUNT(DISTINCT CASE WHEN NOT by_creator AND user_id IS NOT ? THEN user_id END) AS commenters
       FROM (SELECT c.parent_id, c.user_id, ${BY_CREATOR} AS by_creator
         FROM job_comments j JOIN comments c ON c.id = j.comment_id JOIN posts p ON p.id = c.post_id WHERE j.job_id = ?)`,
      exclude, jobId,
    );
    return { comments: r?.comments ?? 0, replies: r?.replies ?? 0, byCreator: r?.by_creator ?? 0, commenters: r?.commenters ?? 0 };
  }

  /**
   * Os jobs que viram cada post (job_items do tipo post), mais novos primeiro: tipo e params, para a exportação inferir o modo
   * do video-script (sessão 3.2). Uma consulta só para a lista inteira; post sem job fica de fora do mapa.
   */
  jobsOfPosts(postIds: readonly string[]): Map<string, { id: string; type: string; params: unknown; createdAt: number }[]> {
    const out = new Map<string, { id: string; type: string; params: unknown; createdAt: number }[]>();
    const ids = [...new Set(postIds)];
    if (ids.length === 0) return out;
    const rows = this.#all<{ ref_id: string; id: string; type: string; params: string; created_at: number }>(
      `SELECT DISTINCT i.ref_id AS ref_id, j.id AS id, j.type AS type, j.params AS params, j.created_at AS created_at, j.rowid AS rid
       FROM job_items i JOIN jobs j ON j.id = i.job_id
       WHERE i.kind = 'post' AND i.ref_id IN (SELECT value FROM json_each(?))
       ORDER BY j.created_at DESC, rid DESC`,
      JSON.stringify(ids),
    );
    for (const r of rows) {
      const list = out.get(r.ref_id) ?? [];
      list.push({ id: r.id, type: r.type, params: parseJson(r.params), createdAt: r.created_at });
      out.set(r.ref_id, list);
    }
    return out;
  }

  /**
   * Grava o resultado da consulta de um shortcode (substitui a anterior). postId precisa estar gravado (ou null: sem post).
   */
  recordPostLookup(l: { shortcode: string; postId: string | null; code: string | null; commentsRead: boolean; jobId: string | null; readBy: string | null }): void {
    if (!SHORTCODE_PATTERN.test(l.shortcode)) return;
    this.#run(
      `INSERT INTO post_lookups (shortcode, post_id, code, read_at, job_id, read_by, comments_read) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (shortcode) DO UPDATE SET post_id = excluded.post_id, code = excluded.code, read_at = excluded.read_at,
         job_id = excluded.job_id, read_by = excluded.read_by, comments_read = excluded.comments_read`,
      l.shortcode, l.postId, l.code, this.#clock.now(), l.jobId, l.readBy, l.commentsRead ? 1 : 0,
    );
  }

  /** Últimas consultas dos shortcodes, na ordem pedida; shortcode nunca consultado fica de fora (repetido sai uma vez). */
  postLookups(shortcodes: readonly string[]): PostLookupRow[] {
    const stmt = this.#db.sql.prepare('SELECT * FROM post_lookups WHERE shortcode = ?');
    const out: PostLookupRow[] = [];
    for (const sc of new Set(shortcodes)) {
      const r = stmt.get(sc) as PostLookupRow | undefined;
      if (r) out.push(r);
    }
    return out;
  }

  /** Posts destes shortcodes (diferencia maiúsculas), na ordem pedida; shortcode sem post fica de fora. */
  postsByShortcodes(shortcodes: readonly string[]): PostRow[] {
    const stmt = this.#db.sql.prepare('SELECT * FROM posts WHERE shortcode = ?');
    const out: PostRow[] = [];
    for (const sc of new Set(shortcodes)) {
      const r = stmt.get(sc) as PostRow | undefined;
      if (r) out.push(r);
    }
    return out;
  }

  // Busca (sessão 2.4) --------------------------------------------------------------------------------------------------

  /**
   * Grava a busca de um passo: cria a linha no primeiro (started_at agora) e atualiza as contagens, a parada, o código e
   * tag_found (null não apaga) nos seguintes; finished grava finished_at. Os resultados (usuários e posts já gravados no
   * mesmo passo) entram por posição; um usuário ou post que não está no banco fica de fora. Chamado na transação do passo.
   */
  recordSearch(w: SearchWrite): void {
    const now = this.#clock.now();
    this.#run(
      `INSERT INTO searches (id, type, query, kind, result_limit, started_at, finished_at, code, stop, seen, result_count, tag_found, read_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET finished_at = COALESCE(searches.finished_at, excluded.finished_at), code = excluded.code,
         stop = excluded.stop, seen = excluded.seen, result_count = excluded.result_count,
         tag_found = COALESCE(excluded.tag_found, searches.tag_found), read_by = COALESCE(excluded.read_by, searches.read_by)`,
      w.id, w.type, w.query, w.kind, int(w.limit) ?? 0, now, w.finished ? now : null, w.code, w.stop, int(w.seen) ?? 0, int(w.resultCount) ?? 0,
      bool(w.tagFound), w.readBy,
    );
    const stmt = this.#db.sql.prepare(
      `INSERT INTO search_results (search_id, position, item_type, user_id, post_id, hashtag, media_count, followers_approx)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (search_id, position) DO UPDATE SET item_type = excluded.item_type, user_id = excluded.user_id, post_id = excluded.post_id,
         hashtag = excluded.hashtag, media_count = excluded.media_count, followers_approx = excluded.followers_approx`,
    );
    for (const x of w.results) {
      const userId = x.itemType === 'user' && typeof x.userId === 'string' && this.getUser(x.userId) !== null ? x.userId : null;
      const postId = x.itemType === 'post' && typeof x.postId === 'string' && this.getPost(x.postId) !== null ? x.postId : null;
      const hashtag = x.itemType === 'hashtag' ? str(x.hashtag) : null;
      if (!Number.isInteger(x.position) || x.position < 1) continue;
      if ((x.itemType === 'user' && userId === null) || (x.itemType === 'post' && postId === null) || (x.itemType === 'hashtag' && hashtag === null)) continue;
      stmt.run(w.id, x.position, x.itemType, userId, postId, hashtag, int(x.mediaCount), int(x.followersApprox));
    }
  }

  getSearch(id: string): SearchRow | null {
    return this.#get<SearchRow>('SELECT * FROM searches WHERE id = ?', id) ?? null;
  }

  /** Resultados de uma busca em ordem de posição, de offset até limit (até 1000). */
  searchResults(id: string, opts: { offset?: number; limit?: number } = {}): SearchResultRow[] {
    const limit = Math.max(1, Math.min(1_000, Math.floor(opts.limit ?? 100)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    return this.#all<SearchResultRow>('SELECT * FROM search_results WHERE search_id = ? ORDER BY position LIMIT ' + limit + ' OFFSET ' + offset, id);
  }

  searchResultCount(id: string): number {
    return this.#get<{ n: number }>('SELECT COUNT(*) AS n FROM search_results WHERE search_id = ?', id)?.n ?? 0;
  }

  /** Buscas mais novas primeiro; type, query e kind filtram (iguais ao gravado). limit até 1000. */
  listSearches(opts: { type?: string; query?: string; kind?: string; limit?: number } = {}): SearchRow[] {
    const limit = Math.max(1, Math.min(1_000, Math.floor(opts.limit ?? 10)));
    const where: string[] = [];
    const params: Bind[] = [];
    for (const [col, v] of [['type', opts.type], ['query', opts.query], ['kind', opts.kind]] as const) {
      if (v === undefined) continue;
      where.push(col + ' = ?');
      params.push(v);
    }
    const sql = 'SELECT * FROM searches' + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY started_at DESC, rowid DESC LIMIT ' + limit;
    return this.#all<SearchRow>(sql, ...params);
  }

  counts(): { users: number; posts: number; media: number; edges: number } {
    const c = (t: string) => (this.#get<{ n: number }>('SELECT COUNT(*) AS n FROM ' + t)?.n ?? 0);
    return { users: c('users'), posts: c('posts'), media: c('media'), edges: c('edges') };
  }

  // Auditoria (espelho do JSONL) -----------------------------------------------------------------------------------------

  /** Acrescenta uma linha já validada pela lista branca (auditRecordSchema). */
  insertAudit(rec: AuditRecord): void {
    this.#run(
      `INSERT INTO audit (ts, event, class, target, result, code, source, grant_id, job_id, waited_ms, retry_at, closes_at, people)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rec.ts, rec.event, rec.class ?? null, rec.target ?? null, rec.result ?? null, rec.code ?? null, rec.source ?? null,
      rec.grant ?? null, rec.job ?? null, rec.waitedMs ?? null, rec.retryAt ?? null, rec.closesAt ?? null, rec.people ?? null,
    );
  }

  /** Linhas da auditoria de um job (o que ele fez), em ordem. */
  auditOfJob(jobId: string): AuditRecord[] {
    const rows = this.#all<Record<string, unknown>>('SELECT * FROM audit WHERE job_id = ? ORDER BY id', jobId);
    return rows.map(auditFromRow);
  }

  // Jobs -----------------------------------------------------------------------------------------------------------------

  insertJob(id: string, type: string, params: unknown, accountId: string | null = null): JobRecord {
    const now = this.#clock.now();
    this.#run(
      'INSERT INTO jobs (id, type, status, params, account_id, rev, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      id, type, 'queued', JSON.stringify(params ?? null), accountId, now, now,
    );
    return this.getJob(id)!;
  }

  getJob(id: string): JobRecord | null {
    const r = this.#get<JobDbRow>('SELECT * FROM jobs WHERE id = ?', id);
    return r ? toJob(r) : null;
  }

  /** Jobs mais novos primeiro; status filtra. */
  listJobs(opts: { status?: JobStatus | readonly JobStatus[]; limit?: number } = {}): JobRecord[] {
    const limit = Math.max(1, Math.min(1_000, Math.floor(opts.limit ?? 100)));
    const statuses = opts.status === undefined ? [] : Array.isArray(opts.status) ? [...opts.status] : [opts.status as JobStatus];
    const where = statuses.length > 0 ? ' WHERE status IN (' + statuses.map(() => '?').join(', ') + ')' : '';
    return this.#all<JobDbRow>('SELECT * FROM jobs' + where + ' ORDER BY created_at DESC, rowid DESC LIMIT ' + limit, ...statuses).map(toJob);
  }

  /**
   * Muda um job (rev + 1, updated_at agora). expect: só muda se o status atual for um destes (senão devolve null e nada
   * muda). Devolve o job atualizado.
   */
  updateJob(id: string, patch: JobPatch, expect?: readonly JobStatus[]): JobRecord | null {
    const sets: string[] = [];
    const values: Bind[] = [];
    for (const key of Object.keys(patch) as (keyof JobPatch)[]) {
      const v = patch[key];
      if (v === undefined) continue;
      sets.push(JOB_COLUMNS[key] + ' = ?');
      values.push(JSON_FIELDS.has(key) ? (v === null ? null : JSON.stringify(v)) : (v as Bind));
    }
    sets.push('rev = rev + 1', 'updated_at = ?');
    values.push(this.#clock.now());
    let sql = 'UPDATE jobs SET ' + sets.join(', ') + ' WHERE id = ?';
    values.push(id);
    if (expect && expect.length > 0) {
      sql += ' AND status IN (' + expect.map(() => '?').join(', ') + ')';
      values.push(...expect);
    }
    const r = this.#run(sql, ...values);
    return Number(r.changes) > 0 ? this.getJob(id) : null;
  }

  /** Acrescenta itens ao resultado do job (seq continua do último). */
  addJobItems(jobId: string, items: readonly { kind: JobItemRow['kind']; refId: string }[]): void {
    if (items.length === 0) return;
    let seq = this.#get<{ m: number | null }>('SELECT MAX(seq) AS m FROM job_items WHERE job_id = ?', jobId)?.m ?? 0;
    const stmt = this.#db.sql.prepare('INSERT INTO job_items (job_id, seq, kind, ref_id) VALUES (?, ?, ?, ?)');
    for (const it of items) stmt.run(jobId, ++seq, it.kind, it.refId);
  }

  /** Contagem de itens do job por tipo (distintos por ref). */
  jobItemCounts(jobId: string): { users: number; posts: number; edges: number } {
    const rows = this.#all<{ kind: string; n: number }>(
      'SELECT kind, COUNT(DISTINCT ref_id) AS n FROM job_items WHERE job_id = ? GROUP BY kind', jobId,
    );
    const get = (k: string) => rows.find((r) => r.kind === k)?.n ?? 0;
    return { users: get('user'), posts: get('post'), edges: get('edge') };
  }

  /** Total de itens distintos do resultado (o mesmo usuário visto duas vezes conta uma): bate com jobItemCounts. */
  jobItemTotal(jobId: string): number {
    return this.#get<{ n: number }>('SELECT COUNT(*) AS n FROM (SELECT DISTINCT kind, ref_id FROM job_items WHERE job_id = ?)', jobId)?.n ?? 0;
  }

  /** Mídias (linhas de media) dos posts distintos do resultado do job. */
  jobMediaCount(jobId: string): number {
    return this.#get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM media WHERE post_id IN (SELECT DISTINCT ref_id FROM job_items WHERE job_id = ? AND kind = 'post')", jobId,
    )?.n ?? 0;
  }

  /** Amostra dos itens distintos do job, na ordem da primeira vez que apareceram (seq = a primeira). limit até 1000. */
  jobItems(jobId: string, opts: { kind?: JobItemRow['kind']; limit?: number; afterSeq?: number } = {}): JobItemRow[] {
    const limit = Math.max(1, Math.min(1_000, Math.floor(opts.limit ?? 20)));
    const params: Bind[] = [jobId];
    let sql = 'SELECT MIN(seq) AS seq, kind, ref_id FROM job_items WHERE job_id = ?';
    if (opts.kind) {
      sql += ' AND kind = ?';
      params.push(opts.kind);
    }
    params.push(opts.afterSeq ?? 0);
    return this.#all<JobItemRow>(sql + ' GROUP BY kind, ref_id HAVING MIN(seq) > ? ORDER BY seq LIMIT ' + limit, ...params);
  }

  /**
   * Posts distintos do resultado do job, na ordem em que apareceram pela primeira vez (seq = a primeira), com a linha do
   * banco. afterSeq pagina (só os que apareceram depois); limit até 1000.
   */
  jobPosts(jobId: string, opts: { limit?: number; afterSeq?: number } = {}): JobPostRow[] {
    const limit = Math.max(1, Math.min(2_000, Math.floor(opts.limit ?? 100))); // acima de POSTS_MAX_LIMIT: o resultado inteiro de um job
    return this.#all<JobPostRow>(
      `SELECT p.*, j.seq AS seq FROM (
         SELECT MIN(seq) AS seq, ref_id FROM job_items WHERE job_id = ? AND kind = 'post' GROUP BY ref_id HAVING MIN(seq) > ?
       ) j JOIN posts p ON p.id = j.ref_id ORDER BY j.seq LIMIT ` + limit,
      jobId, opts.afterSeq ?? 0,
    );
  }

  /** Próximo job a rodar: o mais antigo entre 'queued' e 'waiting' com retry_at vencido. */
  nextRunnable(now: number): JobRecord | null {
    const r = this.#get<JobDbRow>(
      `SELECT * FROM jobs WHERE status = 'queued' OR (status = 'waiting' AND (retry_at IS NULL OR retry_at <= ?))
       ORDER BY created_at, rowid LIMIT 1`,
      now,
    );
    return r ? toJob(r) : null;
  }

  /** Menor retry_at entre os 'waiting' (quando o runner precisa acordar), ou null. */
  nextRetryAt(): number | null {
    return this.#get<{ t: number | null }>("SELECT MIN(retry_at) AS t FROM jobs WHERE status = 'waiting'")?.t ?? null;
  }
}

function auditFromRow(r: Record<string, unknown>): AuditRecord {
  const out: Record<string, unknown> = { ts: r.ts, event: r.event };
  const map: [string, string][] = [
    ['class', 'class'], ['target', 'target'], ['result', 'result'], ['code', 'code'], ['source', 'source'], ['grant_id', 'grant'],
    ['job_id', 'job'], ['waited_ms', 'waitedMs'], ['retry_at', 'retryAt'], ['closes_at', 'closesAt'], ['people', 'people'],
  ];
  for (const [col, key] of map) if (r[col] !== null && r[col] !== undefined) out[key] = r[col];
  return out as AuditRecord;
}

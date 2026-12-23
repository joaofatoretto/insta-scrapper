// Modelos normalizados do Instagram. Só campos que existem em alguma resposta observada (sessão 1.3, docs/endpoints.md);
// o que a forma não traz fica null. Valores vindos do Instagram (legendas, bios, nomes, comentários) são dado não confiável.

/** Estado da relação da conta logada com o usuário (friendship_status). Cada forma traz um subconjunto. */
export interface FriendshipStatus {
  following: boolean | null;
  followedBy: boolean | null;
  blocking: boolean | null;
  incomingRequest: boolean | null;
  outgoingRequest: boolean | null;
  isRestricted: boolean | null;
}

/** Link da bio (bio_links[]). */
export interface BioLink {
  url: string | null;
  title: string | null;
}

/**
 * Usuário. O perfil (PolarisProfilePageContentQuery) traz quase tudo; listas (curtidas, seguidores, busca,
 * comentários, dono de mídia) trazem só id, username, full_name, verificado, privado e foto; o resto fica null.
 */
export interface User {
  /** id (string numérica); pk quando id falta. */
  id: string | null;
  username: string | null;
  fullName: string | null;
  isPrivate: boolean | null;
  isVerified: boolean | null;
  /** is_business. */
  isBusiness: boolean | null;
  /** account_type (inteiro do Instagram: 1 pessoal, 2 business, 3 criador; conferido com is_business e category em 100 perfis, sessão 4.5). */
  accountType: number | null;
  category: string | null;
  biography: string | null;
  externalUrl: string | null;
  bioLinks: BioLink[] | null;
  followerCount: number | null;
  followingCount: number | null;
  mediaCount: number | null;
  /** total_clips_count. */
  clipsCount: number | null;
  mutualFollowersCount: number | null;
  profilePicUrl: string | null;
  /** hd_profile_pic_url_info.url. */
  hdProfilePicUrl: string | null;
  friendship: FriendshipStatus | null;
  // Fora de propósito: address_street, city_name, zip (contato de contas comerciais, dado pessoal que os leads não pedem),
  // fbid_v2, pronouns, biography_with_entities e os sinais internos (aigm_*, transparency_*, supervision_info...).
}

export type MediaKind = 'image' | 'video' | 'carousel';

/** Uma mídia: a do post ou um filho do carrossel. */
export interface Media {
  /** id da mídia (no post, o mesmo de Post.id; no filho, carousel_media[].id). */
  id: string | null;
  /** media_type: 1 image, 2 video, 8 carousel. */
  kind: MediaKind | null;
  /** original_width / original_height. */
  width: number | null;
  height: number | null;
  /** Maior candidato de image_versions2 (a imagem de exibição; capa do vídeo ou do carrossel). */
  imageUrl: string | null;
  /** Maior de video_versions; null em imagem, carrossel (está nos filhos) e nas formas sem video_versions. */
  videoUrl: string | null;
  /**
   * Maior Representation de vídeo do manifesto DASH (video_dash_manifest, sessão 3.1): vídeo sem áudio, para juntar com
   * dashAudioUrl quando não há progressiva. null fora de vídeo e nas formas sem manifesto.
   */
  dashVideoUrl: string | null;
  /** Maior Representation de áudio do manifesto DASH; null quando não há (vídeo mudo ou forma sem manifesto). */
  dashAudioUrl: string | null;
  /** Filhos do carrossel (carousel_media); vazio fora de carrossel. */
  children: Media[];
}

/** Música ou áudio original de um reel (clips_metadata.music_info ou original_sound_info). */
export interface Music {
  title: string | null;
  /** music_asset_info.display_artist; no áudio original, o username de ig_artist. */
  artist: string | null;
  /** music_asset_info.audio_cluster_id ou original_sound_info.audio_asset_id. */
  audioId: string | null;
  /** true = áudio original (original_sound_info). */
  original: boolean;
}

export interface Location {
  id: string | null;
  name: string | null;
}

/** Post, reel ou carrossel. Campos fora da forma de uma resposta ficam null (ex.: a aba de reels não traz legenda nem data). */
export interface Post {
  /** id da mídia ('<pk>_<id do dono>'). */
  id: string | null;
  pk: string | null;
  /** code (shortcode da URL /p/<code>/). */
  shortcode: string | null;
  /** https://www.instagram.com/p/<shortcode>/ (também abre reels). */
  url: string | null;
  /** product_type: feed, carousel_container, clips, igtv... */
  productType: string | null;
  /** taken_at, segundos Unix. */
  takenAt: number | null;
  /** caption.text (null sem legenda ou fora da forma). */
  caption: string | null;
  /** #tags e @menções extraídas da legenda (sem o símbolo, na ordem, sem repetição). */
  hashtags: string[];
  mentions: string[];
  owner: User | null;
  /** coauthor_producers[]: coautores (collab), usuário mínimo; vazio fora das formas que trazem. */
  coauthors: User[];
  /** usertags.in[].user: contas marcadas, usuário mínimo (a posição na imagem fica fora). */
  taggedUsers: User[];
  likeCount: number | null;
  commentCount: number | null;
  /** view_count (quase sempre null; vem no feed de reels). */
  viewCount: number | null;
  /** play_count (aba de reels do perfil). */
  playCount: number | null;
  /** combined_view_count (grade do perfil; pode ser null). */
  combinedViewCount: number | null;
  /** reshare_count (compartilhamentos). */
  reshareCount: number | null;
  /** media_repost_count (repostagens). */
  repostCount: number | null;
  /** like_and_view_counts_disabled: o dono escondeu curtidas e visualizações. */
  countsHidden: boolean | null;
  /** has_liked: a conta logada curtiu. */
  viewerHasLiked: boolean | null;
  /** comments_disabled ou, se null, commenting_disabled_for_viewer (sempre null na sondagem; o tipo boolean é suposto). */
  commentsDisabled: boolean | null;
  /**
   * video_duration em segundos (só a grade do perfil traz); sem ele, num vídeo, a duração do manifesto DASH
   * (video_dash_manifest, mediaPresentationDuration: ver dash.ts).
   */
  videoDuration: number | null;
  hasAudio: boolean | null;
  music: Music | null;
  isPaidPartnership: boolean | null;
  /** Fixado no perfil do dono: timeline_pinned_user_ids (grade) ou clips_tab_pinned_user_ids (aba de reels) contém o dono. */
  isPinned: boolean | null;
  location: Location | null;
  /** carousel_media_count (null fora de carrossel). */
  carouselCount: number | null;
  media: Media;
  // Fora de propósito: accessibility_caption (texto gerado), video_dash_manifest (só a duração e as URLs da maior representação
  // de vídeo e de áudio são lidas: Media.dashVideoUrl e dashAudioUrl), longform_clip_metadata,
  // associated_clip_medias, media_cropping_info, sponsor_tags (sempre null na sondagem), organic_tracking_token e sinais internos.
}

/**
 * Paginação das respostas de um comentário de primeiro nível (convenção da API; só uma página foi observada):
 * hasMoreTail ↔ maxCursor (next_max_child_cursor, pedir com max_id); hasMoreHead ↔ minCursor (next_min_child_cursor, min_id).
 */
export interface ChildPaging {
  hasMoreTail: boolean | null;
  hasMoreHead: boolean | null;
  maxCursor: string | null;
  minCursor: string | null;
}

export interface Comment {
  /** pk do comentário. */
  id: string | null;
  text: string | null;
  /** created_at, segundos Unix. */
  createdAt: number | null;
  likeCount: number | null;
  /** child_comment_count (comentário de primeiro nível; null numa resposta). */
  childCommentCount: number | null;
  /** Como pedir as respostas (comentário de primeiro nível; null numa resposta). */
  childPaging: ChildPaging | null;
  /** preview_child_comments: respostas que já vêm junto (vazio numa resposta). */
  replies: Comment[];
  /** parent_comment_id (resposta; null no primeiro nível). */
  parentId: string | null;
  user: User | null;
}

/**
 * Página de uma lista. nextCursor: o que mandar para pedir a próxima (null na última ou sem cursor na forma);
 * hasMore: null quando a resposta não diz (ex.: curtidas, lista cortada sem page_info).
 */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean | null;
}

/**
 * Primeira página de comentários na forma GraphQL (PolarisPostCommentsContainerQuery: data.comments_media, embutida no HTML
 * de /p/<sc>/ numa carga do zero). mediaId = comments_media.id ('POLARIS_<pk>', visto ao vivo em 2026-12-19): de qual post são.
 */
export interface CommentsMedia extends Page<Comment> {
  mediaId: string | null;
}

/**
 * Respostas de um comentário na forma GraphQL (PolarisPostChildCommentsQuery, sessão 4.1): commentId = o comentário de primeiro
 * nível de que são. nextCursor: after da próxima página.
 */
export interface CommentReplies extends Page<Comment> {
  commentId: string | null;
}

/**
 * Quem curtiu um post (PolarisPostLikedByListDialogQuery): mediaId = o id da mídia ('<pk>_<dono>'), que diz de qual post é a lista. Uma
 * página só, sem cursor (nextCursor e hasMore null): até 100 contas (visto ao vivo em 2026-12-23).
 */
export interface Likers extends Page<User> {
  mediaId: string | null;
}

/** Respostas de /child_comments/: cursorParam diz em que parâmetro mandar nextCursor (max_id ou min_id). */
export interface ChildCommentPage extends Page<Comment> {
  cursorParam: 'max_id' | 'min_id' | null;
}

/** Seguidores ou seguindo (/api/v1/friendships/:id/followers|following/). */
export interface FriendshipPage extends Page<User> {
  /** should_limit_list_of_followers/followings: o Instagram corta a lista (perfil que você não segue). */
  limited: boolean | null;
}

/**
 * Um usuário da caixa de busca (users[]). followersApprox = a contagem aproximada de seguidores lida do texto de contexto
 * quando o tipo dele é 'typeahead_follow_count' ("12,3 mi seguidores", "381K followers": parseApproxCount); outro tipo
 * (ex.: 'typeahead_mutual_followers', que nomeia terceiros) = null. O texto de contexto nunca é guardado.
 */
export interface TopSearchUser {
  /** position (ordem na lista da caixa); null quando falta. */
  position: number | null;
  user: User;
  followersApprox: number | null;
}

/** Uma hashtag da caixa de busca (hashtags[], sessão 2.4). O id (número JSON acima do inteiro seguro) não é lido. */
export interface TopSearchHashtag {
  /** Nome sem '#'. */
  name: string;
  /** media_count. */
  mediaCount: number | null;
  position: number | null;
}

/** Busca da caixa "Pesquisar" (PolarisSearchBoxRefetchableQuery). */
export interface TopSearch {
  /** Na ordem de position (sem position, no fim, na ordem da resposta). */
  users: TopSearchUser[];
  /** Vêm quando o texto começa com '#' (sessão 2.4); na ordem de position. */
  hashtags: TopSearchHashtag[];
  /** Tamanho de hashtags[] na resposta (itens fora do formato inclusive). */
  hashtagCount: number | null;
  /**
   * places[] veio sempre vazio (sessão 1.3 e 2.4, também com texto de lugar): a forma dos itens não é conhecida. Aqui só o
   * tamanho; lista não vazia gera um aviso de formato para mapear.
   */
  placeCount: number | null;
}

/** PolarisHashtagHeaderActionButtonsQuery (página de resultados de uma hashtag): data.fetch__XDTTagInfo null = sem a tag. */
export interface HashtagHeader {
  tagFound: boolean;
}

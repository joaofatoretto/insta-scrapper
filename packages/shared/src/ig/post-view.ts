// Leituras derivadas de um Post normalizado (sem formato do Instagram: só o modelo de models.ts). Equivalem ao que o
// map_ig do video-script calcula sobre a saída do Apify (tipo, views, carrossel), para o job de posts e a exportação.
import type { Post } from './models';

/** Tipo do post como no map_ig do video-script: vídeo = reel; carrossel; o resto (imagem ou tipo desconhecido) = imagem. */
export type PostType = 'reel' | 'carousel' | 'image';

/** reel (media_type de vídeo, inclusive vídeo de feed), carousel ou image. Tipo desconhecido (null) conta como imagem. */
export function postTypeOf(post: Post): PostType {
  if (post.media.kind === 'video') return 'reel';
  if (post.media.kind === 'carousel') return 'carousel';
  return 'image';
}

/**
 * Contagem de visualizações: play_count (aba de reels; o videoPlayCount do Apify), senão view_count (feed de reels; o
 * videoViewCount), senão combined_view_count (grade do perfil). null quando nenhuma veio (cada tela traz uma: ver
 * docs/endpoints.md, "Contagem de visualizações varia por tela").
 */
export function viewsOf(post: Post): number | null {
  return post.playCount ?? post.viewCount ?? post.combinedViewCount ?? null;
}

/**
 * Carrossel sem os filhos nesta resposta, ou com menos filhos que carousel_media_count: marcar para get_post (o post avulso
 * traz o carrossel inteiro). Fora de carrossel, sempre false.
 */
export function childrenMissing(post: Post): boolean {
  if (post.media.kind !== 'carousel') return false;
  const have = post.media.children.length;
  if (have === 0) return true;
  return post.carouselCount !== null && have < post.carouselCount;
}

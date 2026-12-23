// Endpoint de uma URL capturada sem dados: caminho com segmentos redigidos e só os NOMES dos parâmetros da query.
// Seguro por padrão: um segmento só sobrevive se for uma palavra conhecida das APIs web; um handle no caminho nunca aparece.

/** Palavras de caminho das APIs web do Instagram mantidas como estão. Qualquer outra vira :seg. */
export const ENDPOINT_WORDS: readonly string[] = [
  'api', 'v1', 'graphql', 'query', 'graphql_www', 'web', 'ajax',
  'users', 'user', 'web_profile_info', 'usernameinfo', 'info', 'web_info', 'search', 'topsearch', 'fbsearch', 'top_serp',
  'feed', 'timeline', 'reels_media', 'reels_tray', 'tag', 'tags', 'sections', 'top', 'recent', 'location', 'locations',
  'media', 'comments', 'child_comments', 'comment_likers', 'likers', 'usertags', 'tagged',
  'friendships', 'followers', 'following', 'show', 'show_many', 'chaining', 'discover',
  'clips', 'reels', 'highlights', 'highlights_tray', 'stories', 'story',
  'direct_v2', 'inbox', 'pending_inbox', 'threads', 'items', 'create_group_thread',
  'accounts', 'edit', 'current_user', 'news', 'notifications', 'activity', 'saved', 'collections', 'explore',
  // Sessão 1.3 (sondagem): /api/v1/web/fxcal/ig_sso_users/ (contas do aparelho) e /api/v1/discover/topical_explore/.
  'fxcal', 'ig_sso_users', 'topical_explore',
];

const WORDS = new Set(ENDPOINT_WORDS);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Endpoint redigido: '/api/v1/users/:id/info/?a&b'. Segmento só de dígitos = :id; palavra conhecida = ela mesma;
 * qualquer outro = :seg. Query: só os nomes, ordenados e sem repetição; nome fora do formato = :param. Nunca valores.
 * URL ilegível = ':url'.
 */
export function endpointOf(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return ':url';
  }
  const path = u.pathname
    .split('/')
    .map((seg, i) => {
      if (i === 0 || seg === '') return seg;
      if (/^[0-9]+$/.test(seg)) return ':id';
      return WORDS.has(seg) ? seg : ':seg';
    })
    .join('/');
  const names = [...new Set([...new URLSearchParams(u.search).keys()].map((k) => (PARAM_NAME.test(k) ? k : ':param')))].sort();
  return path + (names.length > 0 ? '?' + names.join('&') : '');
}

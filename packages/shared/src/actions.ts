// Classes de ação do governador e os tetos absolutos (sem zod: a extensão e o service worker importam daqui).

/**
 * Classes de ação. Toda ação na conta pede licença ao governador do daemon numa destas classes:
 * - page_view: abrir uma página (navegar);
 * - list_scroll: rolar uma lista (feed, comentários, curtidas) para a página baixar mais;
 * - connections_scroll (sessão 4.3): abrir ou rolar a lista de seguidores ou de contas seguidas de um perfil. Fora de list_scroll de
 *   propósito: são as listas que o Instagram mais vigia, com ritmo mais calmo e tetos próprios e baixos (CONNECTIONS_PER_DAY);
 * - direct_call: chamada direta a um endpoint web, dentro do orçamento (leitura avulsa);
 * - follow, like, comment: ações sociais pela tela;
 * - dm_new: primeira DM para quem ainda não conversou com a conta; dm_reply: resposta numa conversa existente.
 */
export const ACTION_CLASSES = ['page_view', 'list_scroll', 'connections_scroll', 'direct_call', 'follow', 'like', 'comment', 'dm_new', 'dm_reply'] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

export function isActionClass(x: unknown): x is ActionClass {
  return typeof x === 'string' && (ACTION_CLASSES as readonly string[]).includes(x);
}

export interface HardCap {
  perHour: number;
  perDay: number;
}

/** Tetos absolutos por classe: os números ficam em limits.ts (o arquivo único de ritmo e proteção, sessão 1.9). */
export { LOCAL_HARD_CAPS } from './limits';

// Classes de ação do governador e os tetos absolutos (sem zod: a extensão e o service worker importam daqui).

/**
 * Classes de ação. Toda ação na conta pede licença ao governador do daemon numa destas classes:
 * - page_view: abrir uma página (navegar);
 * - list_scroll: rolar uma lista (feed, seguidores, comentários) para a página baixar mais;
 * - direct_call: chamada direta a um endpoint web, dentro do orçamento (leitura avulsa);
 * - follow, like, comment: ações sociais pela tela;
 * - dm_new: primeira DM para quem ainda não conversou com a conta; dm_reply: resposta numa conversa existente.
 */
export const ACTION_CLASSES = ['page_view', 'list_scroll', 'direct_call', 'follow', 'like', 'comment', 'dm_new', 'dm_reply'] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

export function isActionClass(x: unknown): x is ActionClass {
  return typeof x === 'string' && (ACTION_CLASSES as readonly string[]).includes(x);
}

export interface HardCap {
  perHour: number;
  perDay: number;
}

/**
 * Tetos absolutos por classe (cerca de 2x os padrões do governador). A extensão os aplica por conta própria, para o caso de
 * o daemon errar, e a config do daemon não aceita teto acima deles.
 */
export const LOCAL_HARD_CAPS: Readonly<Record<ActionClass, Readonly<HardCap>>> = {
  page_view: { perHour: 80, perDay: 600 },
  list_scroll: { perHour: 120, perDay: 800 },
  direct_call: { perHour: 40, perDay: 200 },
  follow: { perHour: 16, perDay: 80 },
  like: { perHour: 30, perDay: 200 },
  comment: { perHour: 8, perDay: 30 },
  dm_new: { perHour: 10, perDay: 70 },
  dm_reply: { perHour: 30, perDay: 160 },
};

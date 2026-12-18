// Seletores do Instagram Web: o único lugar da extensão que conhece o DOM da página.
// O mapa completo da tela vem na sessão 1.3 (docs/dom-map.md); aqui só o necessário para saber se há sessão aberta.

export const SELECTORS = {
  /** Campos do formulário de login: os dois juntos só existem na tela de login (a troca de senha não tem username). */
  loginUsername: 'input[name="username"]',
  loginPassword: 'input[name="password"]',
  /** Link para a caixa de DMs: só aparece na navegação de quem está logado. */
  loggedInNav: 'a[href^="/direct/inbox"]',
  /** Links candidatos da navegação humana (navigate): qualquer link com href; o destino é conferido pelo href resolvido. */
  link: 'a[href]',
} as const;

/**
 * Cookie sem HttpOnly que o Instagram define só com sessão aberta.
 * Só a existência é conferida; o valor nunca é lido para fora nem devolvido.
 */
export const LOGGED_IN_COOKIE = 'ds_user_id';

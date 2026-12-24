import { z } from 'zod';

/** Códigos de erro estáveis. O MCP e a extensão decidem pelo código, nunca pelo texto. */
export const ErrorCode = {
  // Instagram e extensão
  /** Nenhuma aba do Instagram aberta no perfil da extensão. */
  NO_IG_TAB: 'NO_IG_TAB',
  /** A aba do Instagram está na tela de login. */
  NOT_LOGGED_IN: 'NOT_LOGGED_IN',
  /** Outra operação já está rodando na aba. */
  BUSY: 'BUSY',
  /** Disjuntor aberto: ações recusadas até o prazo ou reset manual. */
  BLOCKED: 'BLOCKED',
  // Governador de ritmo (sessão 1.4): recusas com retryAt (epoch ms) e a hora em ISO na mensagem.
  /** O orçamento por hora ou por dia da classe de ação acabou. */
  BUDGET_EXHAUSTED: 'BUDGET_EXHAUSTED',
  /** Fora do horário ativo configurado. */
  OUTSIDE_ACTIVE_HOURS: 'OUTSIDE_ACTIVE_HOURS',
  /** Intervalo de descanso entre blocos de uso. */
  RESTING: 'RESTING',
  /** A pausa humana até a próxima ação é maior do que quem pediu pode esperar. */
  PACING: 'PACING',
  /** O teto absoluto da própria extensão (LOCAL_HARD_CAPS) recusou a ação: a rede de segurança para quando o daemon erra. */
  LOCAL_CAP: 'LOCAL_CAP',
  /** O content script não respondeu na aba. */
  CONTENT_SCRIPT_UNAVAILABLE: 'CONTENT_SCRIPT_UNAVAILABLE',
  /** A extensão respondeu fora do formato esperado. */
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  // Conta ativa (sessão 1.6)
  /** A conta ativa na aba não é a conta com que o job começou (troca de conta no meio): o job pausa. */
  ACCOUNT_CHANGED: 'ACCOUNT_CHANGED',
  /** Logada, mas a conta ativa não pôde ser lida (sem id ou data.viewer divergente): o job pausa. */
  ACCOUNT_UNKNOWN: 'ACCOUNT_UNKNOWN',
  // Perfil (sessão 2.1)
  /** Perfil privado que a conta ativa não segue: só os dados do perfil, sem posts. Na tool, é uma nota no perfil, não um erro. */
  PRIVATE: 'PRIVATE',
  /**
   * A página do perfil abriu sem a consulta do perfil e sem o aviso de página indisponível: restrição de idade, bloqueio
   * pelo dono ou outro motivo (não observado ao vivo).
   */
  PROFILE_UNAVAILABLE: 'PROFILE_UNAVAILABLE',
  // Posts (sessão 2.2)
  /** A aba do Instagram não está visível (outra aba na frente, janela minimizada ou coberta por outras janelas): a lista não carrega ao rolar. O job pausa. */
  TAB_HIDDEN: 'TAB_HIDDEN',
  /**
   * scroll: a aba não está na lista pedida (/<handle>/ para profile_grid, /<handle>/reels/ para profile_reels,
   * /explore/search/keyword/ para search_results, /<handle>/tagged/ para profile_tagged, /p/<shortcode>/ com comentários na tela para post_comments): nada rolado.
   */
  WRONG_PAGE: 'WRONG_PAGE',
  // Comentários (sessão 4.1)
  /** replies_open: o comentário não está na tela do post, ou não tem um botão "Ver respostas" para abrir: nada clicado. */
  NO_REPLIES: 'NO_REPLIES',
  // Curtidas (sessão 4.2)
  /** likes_open: a página do post não tem um controle reconhecido que abra a lista de quem curtiu: nada clicado. */
  NO_LIKES: 'NO_LIKES',
  /** likes_open: depois do clique o coração do post mudou de estado. Não deveria acontecer: o job para e o usuário confere o post. */
  LIKE_CHANGED: 'LIKE_CHANGED',
  // Seguidores e seguindo (sessão 4.3)
  /** connections_open: o perfil não mostra, na forma conhecida, o contador que abre a lista pedida: nada clicado. */
  NO_LIST: 'NO_LIST',
  /**
   * connections_open: depois do clique o botão de seguir do perfil mudou de estado. Não deveria acontecer: o job para, nenhuma lista
   * abre até o daemon reiniciar e o usuário confere o perfil.
   */
  FOLLOW_CHANGED: 'FOLLOW_CHANGED',
  /** connections_open: abriu um diálogo que não é a lista pedida. Nada nele é clicado, nem para fechar; mesma parada de FOLLOW_CHANGED. */
  UNEXPECTED_DIALOG: 'UNEXPECTED_DIALOG',
  /** O teto de 24 h das listas de seguidores e seguindo acabou (pessoas ou gestos): o job pausa com o cursor salvo e o retryAt. */
  CONNECTIONS_DAY_LIMIT: 'CONNECTIONS_DAY_LIMIT',
  // Mensagens e ações na tela (sessão 6.1)
  /** A pessoa não recebe mensagens desta conta: sem botão, sem onde escrever, ou o Instagram diz que não dá para alcançá-la. */
  CANNOT_MESSAGE: 'CANNOT_MESSAGE',
  /** Há uma solicitação de mensagem à espera: a da conta, que a pessoa não aceitou, ou a da pessoa, que o usuário não aceitou. */
  REQUEST_PENDING: 'REQUEST_PENDING',
  /** A pessoa está na lista de supressão: nunca recebe. */
  SUPPRESSED: 'SUPPRESSED',
  /** A mensagem não tem uma aprovação que valha para este texto e esta pessoa. */
  NOT_APPROVED: 'NOT_APPROVED',
  /** O handle ou a conversa aberta é de outra pessoa que não a da mensagem: nada digitado. */
  WRONG_PERSON: 'WRONG_PERSON',
  /** A caixa já tem outro texto (um rascunho do usuário): nada digitado nem apagado. */
  BOX_NOT_EMPTY: 'BOX_NOT_EMPTY',
  /** O texto da caixa não ficou igual ao da mensagem: nada enviado. */
  BOX_MISMATCH: 'BOX_MISMATCH',
  /** A página não mostra a caixa, o botão ou o controle na forma conhecida: nada clicado. */
  NO_CONTROL: 'NO_CONTROL',
  /** O Instagram respondeu que não enviou. */
  SEND_REFUSED: 'SEND_REFUSED',
  /** O clique saiu e não deu para saber se a mensagem foi: nunca repetir; o usuário confere na conversa. */
  SEND_UNCERTAIN: 'SEND_UNCERTAIN',
  /** Esta pessoa (ou este post) já recebeu este mesmo texto: ninguém recebe a mesma mensagem duas vezes. */
  DUPLICATE_MESSAGE: 'DUPLICATE_MESSAGE',
  /** A mensagem não está num estado em que isto vale (ex.: já enviada). */
  WRONG_STATUS: 'WRONG_STATUS',
  // Campanhas (sessão 6.2)
  /** A pessoa já recebeu uma DM, já foi contatada, ou já há conversa com ela: não recebe outra primeira mensagem. */
  ALREADY_CONTACTED: 'ALREADY_CONTACTED',
  /** A mensagem é de uma campanha que não está enviando (pausada, encerrada, vencida), ou não foi o agendador dela quem pediu o envio. */
  CAMPAIGN_STOPPED: 'CAMPAIGN_STOPPED',
  /** O lead já está numa campanha que ainda não acabou para ele. */
  IN_CAMPAIGN: 'IN_CAMPAIGN',
  /** Follow-up (sessão 6.5): ainda não passaram os dias pedidos desde a primeira mensagem. */
  TOO_EARLY: 'TOO_EARLY',
  /** Follow-up (sessão 6.5): não dá para ter certeza de que a pessoa não respondeu, então ele não sai. */
  REPLY_UNKNOWN: 'REPLY_UNKNOWN',
  /** O texto não serve como primeira mensagem (link, tamanho, campo por preencher) ou é igual ao de outra pessoa. */
  TEXT_REJECTED: 'TEXT_REJECTED',
  // Inbox e respostas (sessão 6.3)
  /** A conversa tem mensagens não lidas, ou só daria para saber abrindo, e o usuário não autorizou: nada foi aberto nem mostrado. */
  THREAD_UNREAD: 'THREAD_UNREAD',
  /** A pessoa respondeu: o que esperava para sair para ela numa campanha não sai mais. */
  REPLIED: 'REPLIED',
  /** A página de conversas abriu sem a lista, ou a conversa sem as mensagens: a página demorou, ou o formato mudou. */
  INBOX_UNAVAILABLE: 'INBOX_UNAVAILABLE',
  /** O clique em seguir ou curtir não mudou o controle no prazo. */
  NOT_CHANGED: 'NOT_CHANGED',
  // Busca (sessão 2.4)
  /** search_type: nenhuma caixa de busca visível na página; nada foi clicado nem digitado (abra /explore/ e tente de novo). */
  NO_SEARCH_BOX: 'NO_SEARCH_BOX',
  /** Busca terminada sem nenhum resultado (a caixa não sugeriu nada, a página de resultados veio vazia ou nada do kind pedido). */
  EMPTY: 'EMPTY',
  /**
   * Busca por hashtag: a página de resultados veio sem nenhuma mídia e o cabeçalho disse que a tag não existe para a conta
   * (inexistente, escondida ou bloqueada pelo Instagram: a página não diz qual).
   */
  HASHTAG_UNAVAILABLE: 'HASHTAG_UNAVAILABLE',
  /**
   * Busca: a resposta não chegou a tempo (a caixa de busca sumiu ou não respondeu ao texto completo; a página de resultados
   * abriu sem a 1ª página). Transitório: nunca vale como cache.
   */
  SEARCH_UNAVAILABLE: 'SEARCH_UNAVAILABLE',
  // Busca digitada (sessão 2.7)
  /**
   * search_open (sessão 2.7): nenhuma sugestão visível leva à página de resultados do texto exato (nem o item da hashtag);
   * nada foi clicado.
   */
  NO_RESULTS_LINK: 'NO_RESULTS_LINK',
  /**
   * search_open: o gesto (clique na sugestão ou Enter) não abriu a página de resultados no prazo e a aba ficou em /explore/
   * (ou na página da hashtag, sem redirecionar); nada mais foi feito. Quem chama decide a volta (nunca o método).
   */
  SEARCH_NOT_OPENED: 'SEARCH_NOT_OPENED',
  // Post avulso (sessão 2.3)
  /**
   * A página do post abriu sem a mídia daquele shortcode e sem o aviso de página indisponível (post só para seguidores,
   * restrição de idade, a página demorou ou outro motivo: não observado). Transitório: get_post tenta de novo no próximo pedido.
   */
  POST_UNAVAILABLE: 'POST_UNAVAILABLE',
  // Contas parecidas (sessão 4.4)
  /** similar_accounts: o Instagram não sugere nenhuma conta a partir do perfil (a lista veio vazia). */
  NO_SUGGESTIONS: 'NO_SUGGESTIONS',
  /** similar_accounts: o perfil abriu, mas a lista de sugeridas não chegou a tempo. Transitório: nunca vale como cache. */
  SUGGESTIONS_UNAVAILABLE: 'SUGGESTIONS_UNAVAILABLE',
  // Chamada direta (sessão 2.6)
  /**
   * A página não fez, neste documento e há menos de DIRECT_TEMPLATE_MAX_AGE_MS, o pedido que a chamada direta refaria (o
   * modelo): nada foi chamado e nenhuma licença foi gasta. Quem chama volta para a leitura pela tela.
   */
  NO_TEMPLATE: 'NO_TEMPLATE',
  /**
   * A chamada direta voltou inútil mas sem sinal de bloqueio (400, 404, 5xx, JSON de erro, formato inesperado, corpo grande
   * demais): nenhuma nova tentativa automática; quem chama volta para a leitura pela tela.
   */
  DIRECT_CALL_FAILED: 'DIRECT_CALL_FAILED',
  // Enriquecimento e filtros (sessão 4.5)
  /** config.json: customerProfile fora do formato (a mensagem diz o campo, nunca o valor). */
  CUSTOMER_PROFILE_INVALID: 'CUSTOMER_PROFILE_INVALID',
  // Exportação para o video-script (sessão 3.2)
  /** A pasta do video-script não está configurada (INSTA_VIDEO_SCRIPT_DIR ou config.json videoScript.dir). */
  VIDEO_SCRIPT_NOT_CONFIGURED: 'VIDEO_SCRIPT_NOT_CONFIGURED',
  /** A pasta configurada não parece a raiz do video-script (faltam scripts/fetch.py e scripts/common.py). */
  VIDEO_SCRIPT_NOT_FOUND: 'VIDEO_SCRIPT_NOT_FOUND',
  // Ponte daemon ⇄ extensão
  TIMEOUT: 'TIMEOUT',
  EXTENSION_NOT_CONNECTED: 'EXTENSION_NOT_CONNECTED',
  EXTENSION_DISCONNECTED: 'EXTENSION_DISCONNECTED',
  // HTTP do daemon
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  BAD_REQUEST: 'BAD_REQUEST',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL: 'INTERNAL',
  // Lado do MCP
  /** O daemon não está no ar (rode pnpm daemon). */
  DAEMON_DOWN: 'DAEMON_DOWN',
  /** Arquivo de token ausente (o daemon cria na primeira execução). */
  NO_TOKEN: 'NO_TOKEN',
} as const;
export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Erro no fio. O código é string (não enum) para uma extensão mais nova não quebrar um daemon mais velho;
 * os conhecidos estão em ErrorCode. A mensagem nunca traz conteúdo do Instagram.
 */
export const errorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().max(2_000),
  /** Quando tentar de novo (epoch ms), nas recusas do governador que têm prazo. */
  retryAt: z.number().int().nonnegative().optional(),
});
export type ProtocolError = z.infer<typeof errorSchema>;

export function isErrorCode(code: string): code is ErrorCodeValue {
  return Object.hasOwn(ErrorCode, code);
}

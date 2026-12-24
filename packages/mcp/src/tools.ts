import { ACTION_CLASSES, ErrorCode, Method, igStatusResultSchema, limitsResultSchema } from '@insta/shared';
import type { IgStatusResult, LimitsResult } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';

const text = (value: unknown, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

export const NOT_LOGGED_IN_HINT = 'A aba do Instagram está aberta, mas sem sessão: faça login nela (a conta é escolha sua).';

/** Como resolver cada erro conhecido. */
export const HINTS: Record<string, string> = {
  [ErrorCode.EXTENSION_NOT_CONNECTED]: 'Carregue a extensão no perfil dedicado do Chrome e cole o token de ~/.config/insta/token (e a porta) nas opções dela.',
  [ErrorCode.EXTENSION_DISCONNECTED]: 'A extensão caiu no meio do pedido; tente de novo em alguns segundos.',
  [ErrorCode.NO_IG_TAB]: 'Abra https://www.instagram.com no perfil dedicado do Chrome, numa janela própria e não minimizada.',
  [ErrorCode.CONTENT_SCRIPT_UNAVAILABLE]: 'Recarregue a aba do Instagram (F5) e tente de novo.',
  [ErrorCode.TIMEOUT]: 'A extensão não respondeu a tempo: confira se o Chrome não está travado e tente de novo.',
  [ErrorCode.UNAUTHORIZED]: 'O token de ~/.config/insta/token não bate com o do daemon: reinicie o daemon (pnpm daemon).',
  [ErrorCode.INVALID_RESPONSE]: 'A extensão e o daemon estão em versões diferentes? Rode pnpm build, reinicie o daemon e rode o deploy:win.',
  [ErrorCode.NOT_FOUND]: 'Confira o id com list_jobs.',
  [ErrorCode.CUSTOMER_PROFILE_INVALID]:
    'Corrija customerProfile em ~/.config/insta/config.json (o formato está em docs/tools.md, filter_users); não precisa reiniciar o daemon.',
  [ErrorCode.VIDEO_SCRIPT_NOT_CONFIGURED]:
    'Diga ao daemon onde fica o video-script: INSTA_VIDEO_SCRIPT_DIR=/caminho/do/video-script, ou "videoScript": { "dir": "/caminho/do/video-script" } ' +
    'em ~/.config/insta/config.json; depois reinicie o daemon (pnpm daemon). Peça o caminho ao usuário: a tool nunca o recebe por parâmetro.',
  [ErrorCode.VIDEO_SCRIPT_NOT_FOUND]:
    'A pasta configurada não é a raiz do video-script (a que tem scripts/fetch.py): corrija INSTA_VIDEO_SCRIPT_DIR ou videoScript.dir e reinicie o daemon.',
  [ErrorCode.BLOCKED]:
    'O disjuntor está aberto por um sinal de bloqueio do Instagram: pare e não faça nenhuma ação na conta até o prazo. Não tente contornar.',
  [ErrorCode.ACCOUNT_CHANGED]:
    'A conta ativa na aba do Instagram não é a conta com que o job começou. Volte à conta do job pelo menu do perfil (opção de ' +
    'trocar de conta, sem digitar senha) e retome com resume_job, ou cancele com cancel_job.',
  [ErrorCode.ACCOUNT_UNKNOWN]:
    'A aba está logada, mas a conta ativa não pôde ser lida: recarregue a aba do Instagram (F5) e confira ig_status (campo account).',
  [ErrorCode.NOT_LOGGED_IN]: NOT_LOGGED_IN_HINT,
  [ErrorCode.TAB_HIDDEN]:
    'A aba do Instagram não está visível (outra aba na frente, janela minimizada ou coberta por outras janelas) e a lista não ' +
    'carrega ao rolar: deixe a aba do Instagram visível, numa janela própria, não minimizada e não coberta.',
  [ErrorCode.WRONG_PAGE]: 'A aba do Instagram não estava na lista a rolar (um post aberto, outra aba do perfil): feche o que abriu e tente de novo.',
  [ErrorCode.PROFILE_UNAVAILABLE]:
    'O perfil abriu sem os dados e sem o aviso de página inexistente (restrição de idade, bloqueio pelo dono ou outro motivo): ' +
    'confira na aba do Instagram; o código não diz qual.',
  [ErrorCode.NO_SEARCH_BOX]: 'Nenhuma caixa de busca visível na aba: abra https://www.instagram.com/explore/ e tente de novo.',
  [ErrorCode.EMPTY]: 'A busca não trouxe resultados: confira o texto (outra grafia, menos palavras) ou o kind pedido.',
  [ErrorCode.HASHTAG_UNAVAILABLE]:
    'A página da hashtag veio sem nenhuma mídia e o Instagram não reconheceu a tag: ela não existe, está escondida ou foi bloqueada ' +
    '(a página não diz qual). Confira a grafia.',
  [ErrorCode.SEARCH_UNAVAILABLE]:
    'A busca não respondeu a tempo (a caixa de busca não respondeu ao texto completo, ou a página de resultados abriu sem a 1ª ' +
    'página): confira a aba do Instagram (visível, sem aviso na tela) e chame ig_search de novo em alguns minutos (este resultado ' +
    'nunca vale como cache).',
  [ErrorCode.NO_SUGGESTIONS]: 'O Instagram não sugere nenhuma conta a partir deste perfil: tente outro criador do nicho.',
  [ErrorCode.SUGGESTIONS_UNAVAILABLE]:
    'O perfil abriu, mas a lista de contas sugeridas não chegou a tempo: chame similar_accounts de novo (este resultado nunca vale como cache). ' +
    'Se a extensão acabou de ser atualizada, recarregue antes a aba do Instagram (F5).',
  [ErrorCode.NO_LIKES]:
    'O post não mostra um controle reconhecido que abra a lista de quem curtiu, e nada foi clicado: o criador a esconde, ou a interface do Instagram ' +
    'mudou (docs/dom-map.md, Post).',
  [ErrorCode.LIKE_CHANGED]:
    'Depois do clique que abre a lista, o coração do post mudou de estado: a conta pode ter curtido (ou descurtido) o post sem querer. Não repita: avise o ' +
    'usuário para conferir o post na aba do Instagram. Nenhuma outra lista de curtidas é aberta até ele reiniciar o daemon.',
  [ErrorCode.NO_LIST]:
    'O perfil não mostra, na forma conhecida, o contador que abre a lista, e nada foi clicado: a interface do Instagram pode ter mudado (docs/dom-map.md, Perfil).',
  [ErrorCode.FOLLOW_CHANGED]:
    'Depois do clique que abre a lista, o botão de seguir do perfil mudou de estado: a conta pode ter seguido (ou deixado de seguir) alguém sem querer. Não repita: ' +
    'avise o usuário para conferir o perfil na aba do Instagram. Nenhuma lista de seguidores ou de seguindo abre até ele reiniciar o daemon.',
  [ErrorCode.UNEXPECTED_DIALOG]:
    'O clique abriu na aba do Instagram um diálogo que não é a lista pedida, e nada nele foi clicado. Não repita: avise o usuário para ler o diálogo e fechá-lo. ' +
    'Nenhuma lista de seguidores ou de seguindo abre até ele reiniciar o daemon.',
  [ErrorCode.CONNECTIONS_DAY_LIMIT]:
    'O teto diário das listas de seguidores e seguindo (pessoas ou gestos, as duas listas juntas) acabou: são as que o Instagram mais vigia. O que já foi lido está ' +
    'guardado. Não contorne o teto; ig_limits mostra o uso.',
  [ErrorCode.CANNOT_MESSAGE]: 'A pessoa não recebe mensagens desta conta (sem o botão, sem onde escrever, ou o Instagram diz que não dá para alcançá-la). Não insista.',
  [ErrorCode.REQUEST_PENDING]:
    'Há uma solicitação de mensagem à espera: a pessoa precisa aceitar a da conta, ou é ela quem mandou uma e só o usuário decide se aceita. Nada mais sai para ela até lá.',
  [ErrorCode.SUPPRESSED]: 'A pessoa pediu para parar, recusou, bloqueou ou já é cliente: nunca recebe. Não tente por outro caminho.',
  [ErrorCode.NOT_APPROVED]: 'Só o usuário aprova, num terminal: pnpm -s insta approve <id>. Um texto editado pede outra aprovação.',
  [ErrorCode.WRONG_PERSON]: 'O handle agora é de outra pessoa: leia o perfil de novo (get_profile com refresh: true) e escreva outra mensagem para quem for o certo.',
  [ErrorCode.BOX_NOT_EMPTY]: 'A caixa já tem um texto que não é este (um rascunho do usuário?): peça a ele para enviar ou apagar, e tente de novo.',
  [ErrorCode.BOX_MISMATCH]: 'O texto da caixa não ficou igual ao pedido (alguém mexeu nela, ou o Instagram trocou algo, como ":)" por um emoji): nada foi enviado. Confira a aba.',
  [ErrorCode.NO_CONTROL]:
    'A página não mostra o controle na forma conhecida, e nada foi clicado: numa DM, a pessoa pode não receber mensagens desta conta; senão a página demorou, ou a interface do Instagram ' +
    'mudou (docs/dom-map.md). Confira na aba.',
  [ErrorCode.SEND_REFUSED]: 'O Instagram respondeu que não enviou. Não insista: veja a conversa na aba e ig_status.',
  [ErrorCode.SEND_UNCERTAIN]:
    'A mensagem pode ter ido. Nunca mande de novo, nem outra igual: peça ao usuário para olhar a conversa e rodar pnpm -s insta resolve <id>. Até lá nada mais sai para essa pessoa.',
  [ErrorCode.ALREADY_CONTACTED]: 'Esta pessoa já foi contatada, ou já conversa com a conta: não recebe outra primeira mensagem, de campanha nenhuma. Não tente por outro caminho.',
  [ErrorCode.THREAD_UNREAD]:
    'A conversa tem mensagens não lidas, ou não dá para saber sem abri-la, e abrir a marcaria como lida. Nada foi aberto. Diga ao usuário quem é e o que check_inbox mostra dela; só se ELE pedir para ler ' +
    'esta conversa, chame de novo com allow_unread: true.',
  [ErrorCode.REPLIED]: 'A pessoa já respondeu: nenhuma mensagem de campanha sai mais para ela. Quem responde é o usuário.',
  [ErrorCode.INBOX_UNAVAILABLE]: 'A página de conversas abriu sem os dados: confira a aba do Instagram e tente de novo em alguns minutos. Se repetir, o formato pode ter mudado (docs/endpoints.md, DMs).',
  [ErrorCode.REPLY_UNKNOWN]:
    'Não dá para ter certeza de que a pessoa não respondeu (a conversa está não lida, fora da primeira página do inbox, ou a primeira mensagem não aparece nela): o follow-up não sai. O usuário pode olhar a conversa.',
  [ErrorCode.TOO_EARLY]: 'Ainda não passaram os dias pedidos desde a primeira mensagem: o agendador espera sozinho.',
  [ErrorCode.CAMPAIGN_STOPPED]: 'Acompanhe com campaign_status; pause_campaign e resume_campaign param e retomam a campanha.',
  [ErrorCode.TEXT_REJECTED]: 'Escreva outro texto para esta pessoa: curto, sem link, e com algo só dela (o nome não conta).',
  [ErrorCode.DUPLICATE_MESSAGE]: 'Esta pessoa (ou este post) já recebeu este mesmo texto: ninguém recebe a mesma mensagem duas vezes.',
  [ErrorCode.WRONG_STATUS]: 'Veja o estado da mensagem antes de qualquer outra coisa: se ela já foi enviada, não escreva outra; só uma que falhou ou foi cancelada pede uma mensagem nova, se o usuário quiser.',
  [ErrorCode.NOT_CHANGED]: 'O clique não mudou o botão, ou o Instagram não o aceitou: confira na aba antes de repetir.',
  [ErrorCode.POST_UNAVAILABLE]:
    'O post abriu sem os dados e sem o aviso de página indisponível (post só para seguidores, restrição de idade, a página demorou ' +
    'ou outro motivo): tente de novo mais tarde (get_post lê outra vez) ou confira na aba do Instagram.',
};

/** Dica quando a extensão não informa a conta ativa (anterior à sessão 1.6). */
export const ACCOUNT_FIELD_MISSING_HINT =
  'A extensão é anterior à sessão 1.6 e não informa a conta ativa: atualize-a (no WSL, pnpm --filter @insta/extension deploy:win) e, se ' +
  'ela não se recarregar sozinha, recarregue-a em chrome://extensions. Até lá os jobs seguem sem registrar a conta.';
/** Por que a conta (account null) ou o handle dela (account.handle null) não foi lido. */
export const ACCOUNT_REASON_HINTS: Record<string, string> = {
  no_id: 'Logada, mas sem o id da conta ativa (cookie ds_user_id): recarregue a aba (F5). Os jobs pausam com ACCOUNT_UNKNOWN até a conta ser lida.',
  no_profile_link:
    'O id da conta ativa foi lido, mas o handle não (link Perfil da barra lateral não achado): abra a página inicial ou recarregue a aba. ' +
    'Os jobs funcionam só com o id.',
  viewer_mismatch:
    'A página está em transição de conta (o cookie e a página dizem contas diferentes): termine a troca e recarregue a aba (F5). Os ' +
    'jobs pausam com ACCOUNT_UNKNOWN até lá.',
};
const ACCOUNT_UNREADABLE_HINT = 'A conta ativa não pôde ser lida: recarregue a aba do Instagram (F5).';

/** Dica sobre a conta ativa (só com a aba aberta e logada), ou null. */
export function accountHint(s: Pick<IgStatusResult, 'account' | 'accountReason'>): string | null {
  if (s.account === undefined) return ACCOUNT_FIELD_MISSING_HINT;
  if (s.account === null) return (s.accountReason && ACCOUNT_REASON_HINTS[s.accountReason]) || ACCOUNT_UNREADABLE_HINT;
  if (s.account.handle === null) return (s.accountReason && ACCOUNT_REASON_HINTS[s.accountReason]) || ACCOUNT_REASON_HINTS.no_profile_link!;
  return null;
}

/** Dica para quando a extensão não está conectada (ig_status responde, mas sem aba). */
export const NOT_CONNECTED_HINT =
  'A extensão não está conectada ao daemon. No Windows, no perfil dedicado do Chrome: carregue a extensão sem compactação a partir de ' +
  '%USERPROFILE%\\insta-extension em chrome://extensions (rode antes pnpm --filter @insta/extension deploy:win no WSL) e cole o token ' +
  '(cat ~/.config/insta/token no WSL) e a porta na página de opções dela.';
/** Dica com o disjuntor aberto: parar até o prazo; o reset é só do usuário, num terminal. Nunca sugerir um contorno. */
export function breakerOpenHint(b: { code?: string; closesAt?: number }): string {
  const until = b.closesAt !== undefined ? new Date(b.closesAt).toISOString() : 'o prazo';
  return (
    'Disjuntor ABERTO (' + (b.code ?? 'sinal de bloqueio') + '): o Instagram sinalizou bloqueio. Pare: nenhuma ação na conta até ' + until +
    ', quando ele fecha sozinho. Não tente contornar nem insistir. Reset antes do prazo só pelo próprio usuário, num terminal.'
  );
}
export const NOT_VISIBLE_HINT =
  'A aba não está visível: deixe-a como aba ativa numa janela própria, não minimizada (em segundo plano o Chrome estica os timers e não redesenha).';

function failure(code: string, message: string): CallToolResult {
  const hint = HINTS[code];
  return text(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}

/**
 * ig_status: extensão conectada, aba do Instagram aberta, logada ou não, URL atual, se a aba está visível e a conta ativa
 * (account: id e handle; dado local, só na resposta). Sem conta legível (ou sem o campo, extensão antiga): dica em hints.
 */
export async function igStatusHandler(client: DaemonClient): Promise<CallToolResult> {
  try {
    const r = await client.rpc(Method.ig_status);
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = igStatusResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    const s: IgStatusResult = parsed.data;
    const hints: string[] = [];
    if (s.breaker.open) hints.push(breakerOpenHint(s.breaker));
    if (!s.extensionConnected) hints.push(NOT_CONNECTED_HINT);
    else {
      if (!s.loggedIn) hints.push(NOT_LOGGED_IN_HINT);
      else {
        const a = accountHint(s);
        if (a) hints.push(a);
      }
      if (!s.visible) hints.push(NOT_VISIBLE_HINT);
    }
    return text(hints.length > 0 ? { ...s, hints } : s);
  } catch (err) {
    if (err instanceof DaemonError) return text(err.code + ': ' + err.message, true);
    // Nunca devolve detalhes crus (podem trazer dados); só o tipo do erro.
    return text('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

const iso = (t: number) => new Date(t).toISOString();

/** Texto compacto de ig_limits: uma linha por estado e uma por classe de ação. Só números, horários e códigos. */
export function formatLimits(l: LimitsResult): string {
  const lines: string[] = ['Limites em ' + iso(l.at)];
  const h = l.activeHours;
  if (h.window === null || h.nextChangeAt === null) lines.push('Horário ativo: dia inteiro (sem janela; fuso ' + h.timeZone + ')');
  else {
    lines.push(
      'Horário ativo: ' + h.window.start + '–' + h.window.end + ' (' + h.timeZone + '), ' + (h.inside ? 'dentro' : 'fora') + ', ' +
        (h.inside ? 'termina' : 'começa') + ' em ' + iso(h.nextChangeAt),
    );
  }
  lines.push('Descanso entre blocos de uso: ' + (l.rest.resting && l.rest.until !== null ? 'sim, até ' + iso(l.rest.until) : 'não'));
  const b = l.breaker;
  lines.push('Disjuntor: ' + (b.open ? 'ABERTO (' + b.code + ', ' + b.source + ') até ' + iso(b.closesAt ?? 0) : 'fechado'));
  lines.push('Classe: hora usada/limite (resta) | dia usado/teto de hoje (resta)');
  for (const cls of ACTION_CLASSES) {
    const c = l.classes[cls];
    const ramp = c.day.cap < c.day.limit ? ', rampa dia ' + c.rampDay + ' (teto da config ' + c.day.limit + ')' : '';
    lines.push(
      cls + ': hora ' + c.hour.used + '/' + c.hour.limit + ' (resta ' + c.hour.remaining + ') | dia ' + c.day.used + '/' + c.day.cap +
        ' (resta ' + c.day.remaining + ')' + ramp,
    );
  }
  const p = l.connections;
  lines.push(
    'pessoas de seguidores e seguindo: dia ' + p.used + '/' + p.perDay + ' (resta ' + p.remaining + ')' + (p.nextAt !== null ? ', volta em ' + iso(p.nextAt) : ''),
  );
  if (b.open) lines.push('', breakerOpenHint(b));
  return lines.join('\n');
}

/** ig_limits: uso e o que falta de cada orçamento, horário ativo, descanso e disjuntor. */
export async function igLimitsHandler(client: DaemonClient): Promise<CallToolResult> {
  try {
    const r = await client.rpc(Method.limits);
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = limitsResultSchema.safeParse(r.result);
    if (!parsed.success) return failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
    return text(formatLimits(parsed.data));
  } catch (err) {
    if (err instanceof DaemonError) return text(err.code + ': ' + err.message, true);
    return text('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

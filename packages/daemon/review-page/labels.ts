// O que os códigos, as datas e os números viram na tela da página de revisão. Sem DOM: testado à parte.
import type { BlockCode, CampaignEntryStatus, CampaignStatus, CampaignView, LeadInteraction, ReportNumbers } from '@insta/shared';

/** Por que uma mensagem não foi, foi pulada ou não pôde ser aprovada. */
const REASONS: Record<string, string> = {
  SUPPRESSED: 'Está na lista de supressão: nunca recebe mensagem.',
  ALREADY_CONTACTED: 'Já houve outro contato com esta pessoa: esta mensagem não sai para ela.',
  REPLIED: 'Esta pessoa já respondeu: nenhuma mensagem de campanha sai para ela.',
  WRONG_STATUS: 'O lead foi descartado, ou não está mais no funil: a mensagem não sai.',
  TOO_EARLY: 'Ainda não passaram os dias pedidos desde a primeira mensagem.',
  REPLY_UNKNOWN: 'Não deu para ter certeza de que esta pessoa não respondeu: o follow-up não sai.',
  DUPLICATE_MESSAGE: 'Este mesmo texto já foi enviado para esta pessoa.',
  IN_CAMPAIGN: 'Esta pessoa já está em outra campanha.',
  CANCELLED: 'Rejeitada por você.',
  ENDED: 'A campanha foi encerrada antes do envio.',
  DEADLINE: 'O prazo da campanha acabou antes do envio.',
  CAMPAIGN_STOPPED: 'A campanha não estava enviando.',
  SEND_REFUSED: 'Não foi enviada: o Instagram recusou, ou você conferiu que ela não está na conversa.',
  SEND_UNCERTAIN: 'O envio não foi confirmado: pode ter ido.',
  CANNOT_MESSAGE: 'Esta pessoa não recebe mensagens desta conta.',
  REQUEST_PENDING: 'Já existe uma solicitação de mensagem à espera.',
  WRONG_PERSON: 'A página aberta era de outra pessoa.',
  NOT_FOUND: 'O perfil não foi encontrado.',
  BOX_NOT_EMPTY: 'A caixa de mensagem já tinha outro texto.',
  BOX_MISMATCH: 'O texto não ficou igual na caixa de mensagem.',
  NO_CONTROL: 'A tela do Instagram não mostrou o botão ou a caixa esperada.',
  TIMEOUT: 'A página do Instagram demorou demais para responder.',
  PROFILE_UNAVAILABLE: 'O perfil não abriu.',
  JOB_CANCELLED: 'O envio foi cancelado.',
  TAB_HIDDEN: 'A aba do Instagram não está visível.',
  NO_IG_TAB: 'A aba do Instagram não está aberta.',
  NOT_LOGGED_IN: 'O Instagram está sem login.',
  EXTENSION_NOT_CONNECTED: 'A extensão não está conectada.',
  EXTENSION_DISCONNECTED: 'A extensão se desconectou.',
  CONTENT_SCRIPT_UNAVAILABLE: 'A aba do Instagram não respondeu.',
  ACCOUNT_CHANGED: 'A conta ativa no Instagram não é a da campanha.',
  ACCOUNT_UNKNOWN: 'Não deu para ler qual conta está ativa no Instagram.',
  BUDGET_EXHAUSTED: 'O limite de envios acabou por agora.',
  INBOX_UNAVAILABLE: 'O inbox do Instagram não abriu.',
  CONNECTIONS_DAY_LIMIT: 'O limite diário de listas de seguidores acabou.',
  OUTSIDE_ACTIVE_HOURS: 'Fora do horário ativo.',
  RESTING: 'Descanso entre blocos de uso.',
  LOCAL_CAP: 'A extensão atingiu o teto de segurança dela.',
  BLOCKED: 'O Instagram sinalizou um bloqueio.',
  INTERNAL: 'Erro interno do daemon.',
};
export const reason = (code: string): string => REASONS[code] ?? 'Código ' + code + '.';

/** Os sinais de bloqueio que abrem o disjuntor. */
const BLOCKS: Partial<Record<string, string>> = {
  HTTP_429: 'pedidos demais',
  FEEDBACK_REQUIRED: 'ação bloqueada',
  SPAM: 'atividade vista como spam',
  CHECKPOINT_REQUIRED: 'verificação da conta pedida',
  CHALLENGE_REQUIRED: 'verificação da conta pedida',
  CHALLENGE_URL: 'verificação da conta pedida',
  SCREEN_TRY_AGAIN_LATER: 'aviso de “tente novamente mais tarde” na tela',
  SCREEN_RESTRICTED: 'aviso de atividade restrita na tela',
  LOGIN_REQUIRED: 'o Instagram pediu login de novo',
} satisfies Partial<Record<BlockCode, string>>;
export const blockReason = (code: string | undefined): string => (code === undefined ? 'sem detalhe' : (BLOCKS[code] ?? 'código ' + code));

const JOBS: Record<string, string> = {
  outbound: 'Envio de mensagem', engage: 'Toque de aquecimento', browse: 'Navegação entre envios', profile: 'Leitura de perfis', posts: 'Leitura de posts', post: 'Leitura de um post', search: 'Busca',
  comments: 'Leitura de comentários', audience: 'Leitura de audiência', likers: 'Leitura de curtidas', followers: 'Leitura de seguidores', following: 'Leitura de quem o perfil segue', similar: 'Contas parecidas',
  tagged: 'Leitura de marcações', inbox: 'Leitura do inbox', thread: 'Leitura de uma conversa', download: 'Download de mídia',
};
export const jobLabel = (type: string): string => JOBS[type] ?? 'Job ' + type;

export const STATUS_LABEL: Record<CampaignEntryStatus, string> = {
  to_write: 'Sem mensagem', draft: 'Rascunho', approved: 'Aprovada', sending: 'Enviando agora', sent: 'Enviada', uncertain: 'Envio não confirmado', failed: 'Não foi enviada', skipped: 'Pulada',
};

export const LEAD_STATUS: Record<string, string> = {
  novo: 'novo', qualificado: 'qualificado', aprovado: 'bom para contato', contatado: 'contatado', respondeu: 'respondeu', convertido: 'convertido', descartado: 'descartado',
};
export const SUPPRESSION: Record<string, string> = { opt_out: 'pediu para não receber', declined: 'já disse não', blocked: 'bloqueou a conta', customer: 'já é cliente' };

/** De onde o lead veio, em palavras. */
export function originText(o: { interaction: string; handle: string | null }): string {
  const who = o.handle === null ? null : '@' + o.handle;
  switch (o.interaction) {
    case 'commented': return 'Comentou num post' + (who ? ' de ' + who : '');
    case 'liked': return 'Curtiu um post' + (who ? ' de ' + who : '');
    case 'follower': return 'Segue ' + (who ?? 'um criador que você leu');
    case 'following': return 'É seguido por ' + (who ?? 'um criador que você leu');
    case 'suggested': return 'Sugerido pelo Instagram' + (who ? ' a partir de ' + who : '');
    default: return 'Adicionado por você';
  }
}

const compact = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
/** Sem o espaço que não quebra, que o Intl põe antes de "mil". */
export const short = (n: number): string => compact.format(n).replace(/\s/g, ' ');
export const plural = (n: number, one: string, many: string): string => n + ' ' + (n === 1 ? one : many);

// O relatório (sessão 6.5) ---------------------------------------------------------------------------------------------------------

/** REPORT_SMALL_SAMPLE e REPORT_RECENT_DAYS, só para as frases: quem decide o que é pouco é o daemon (small). Um teste confere que são iguais. */
export const SMALL_SAMPLE = 30;
export const RECENT_DAYS = 7;

const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
/** Quantas responderam, sempre com o total ao lado. A porcentagem só existe com gente bastante, e nunca sem a faixa dela. */
export function replies(n: ReportNumbers): { count: string; rate: string | null } {
  const r = n.small ? null : n.replyRate;
  return { count: n.replied + ' de ' + n.sent, rate: r === null ? null : percent.format(r.value) + ' (de ' + percent.format(r.low) + ' a ' + percent.format(r.high) + ')' };
}
export const conversions = (n: ReportNumbers): string => n.converted + ' de ' + n.sent;

export const INTERACTION: Record<LeadInteraction, string> = {
  commented: 'Comentou num post', liked: 'Curtiu um post', follower: 'Segue um criador', following: 'É seguido por um criador', suggested: 'Sugerido pelo Instagram', manual: 'Adicionado por você',
};
export const CAMPAIGN_STATUS: Record<CampaignStatus, string> = { active: 'Ativa', paused: 'Pausada', done: 'Terminada' };

const time = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short' });
const dayYear = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', year: 'numeric' });
const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);

export function date(at: number, now: number): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  if (days === 0) return 'hoje';
  if (days === 1) return 'amanhã';
  if (days === -1) return 'ontem';
  return (new Date(at).getFullYear() === new Date(now).getFullYear() ? day : dayYear).format(at);
}
/** "às 14:32", "amanhã às 09:10", "12 de dez. às 18:00". */
export function moment(at: number, now: number): string {
  const d = date(at, now);
  return (d === 'hoje' ? '' : d + ' ') + 'às ' + time.format(at);
}

/** Depois de "das": "14:32", ou "09:10 de amanhã". */
export function clock(at: number, now: number): string {
  const d = date(at, now);
  return time.format(at) + (d === 'hoje' ? '' : ' de ' + d);
}
/** Depois de "até": "as 14:32", "amanhã às 09:10". */
export const until = (at: number, now: number): string => moment(at, now).replace(/^às /, 'as ');

/** O que a campanha está fazendo agora, e por quê. connected: o Chrome do Instagram está ligado ao daemon. */
export function campaignState(c: CampaignView, now: number, connected = true): { label: string; detail: string | null; tone: 'on' | 'off' | 'stop' } {
  if (c.status === 'done') {
    const why: Record<string, string> = { COMPLETED: 'Todas as mensagens foram resolvidas.', DEADLINE: 'O prazo acabou; o que não saiu foi pulado.', ENDED: 'Encerrada por você; o que não saiu foi pulado.' };
    const doubt = c.counts.uncertain > 0 ? ' Falta você conferir ' + plural(c.counts.uncertain, 'envio', 'envios') + ' não ' + (c.counts.uncertain === 1 ? 'confirmado' : 'confirmados') + '.' : '';
    return { label: 'Terminada', detail: (doubt !== '' && c.code === 'COMPLETED' ? 'Nada mais sai dela.' : (why[c.code ?? 'COMPLETED'] ?? '')) + doubt, tone: 'off' };
  }
  if (c.status === 'paused') {
    const mine = c.code === null || c.code === 'USER';
    const why = mine ? 'Nada sai até você retomar.'
      : c.code === 'REOPENED' ? 'Tinha terminado e voltou porque você desfez uma rejeição. Nada sai até você retomar.'
      : c.code === 'SEND_UNCERTAIN' ? 'Um envio não foi confirmado. Confira a conversa antes de retomar.'
      : c.code! in BLOCKS ? 'O Instagram sinalizou um bloqueio (' + blockReason(c.code!) + '). Nada sai até você retomar.'
      : reason(c.code!) + ' Nada sai até você retomar.';
    return { label: 'Pausada', detail: why, tone: mine || c.code === 'REOPENED' ? 'off' : 'stop' };
  }
  if (!connected && c.counts.approved > 0) return { label: 'Ativa, mas parada', detail: 'O Chrome do Instagram não está conectado.', tone: 'stop' };
  return { label: 'Ativa', detail: waitingText(c.waiting, now), tone: 'on' };
}

/** O que o próximo envio espera. */
export function waitingText(w: CampaignView['waiting'], now: number): string | null {
  if (w === null) return null;
  const back = w.until === null ? '.' : '; volta ' + moment(w.until, now) + '.';
  switch (w.code) {
    case 'GAP': return w.until === null ? 'Esperando o intervalo entre envios.' : 'Próximo envio só depois das ' + clock(w.until, now) + '.';
    case 'IN_PROGRESS': return 'Um envio está em andamento.';
    case 'WARMUP': return 'Esperando o tempo entre o toque de aquecimento e a mensagem.';
    case 'TOO_EARLY': return w.until === null ? 'Esperando os dias desde a primeira mensagem de cada pessoa.' : 'O próximo follow-up pode sair ' + moment(w.until, now) + ', quando completar os dias desde a primeira mensagem.';
    case 'NOT_APPROVED': return 'Nenhuma mensagem aprovada à espera.';
    case 'BUDGET_EXHAUSTED': return 'O limite de envios acabou por agora' + back;
    case 'OUTSIDE_ACTIVE_HOURS': return 'Fora do horário ativo' + back;
    case 'RESTING': return 'Descansando entre blocos de uso' + back;
    default: return 'Esperando. ' + reason(w.code);
  }
}

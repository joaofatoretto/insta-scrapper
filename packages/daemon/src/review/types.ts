// O que as rotas da página de revisão devolvem (sessão 6.4). A página importa só os tipos: ela e o daemon saem do mesmo build.
import type { BreakerStatusResult, CampaignGetResult, CampaignReport, CampaignView, LimitsResult, MessageKind } from '@insta/shared';

/** O painel e a lista de campanhas: a página pede isto de poucos em poucos segundos. */
export interface ReviewOverview {
  /** Agora, no relógio do daemon (epoch ms). */
  at: number;
  extensionConnected: boolean;
  campaigns: CampaignView[];
  limits: LimitsResult;
  breaker: BreakerStatusResult;
  /** Antes de quando nenhuma campanha envia (o intervalo sorteado); null = já passou, ou nenhum envio ainda. */
  nextAt: number | null;
  /** As próximas aprovadas das campanhas que estão enviando, na ordem provável, e quantas são ao todo. */
  queue: ReviewQueued[];
  queued: number;
  /** Todo envio sem resposta certa, de campanha ou não: até o usuário conferir, nada mais sai para aquela pessoa. */
  uncertain: ReviewUncertain[];
  /** O que deu errado nos últimos dias, do mais novo ao mais velho. */
  errors: ReviewError[];
}

export interface ReviewQueued {
  id: string;
  campaign: string;
  handle: string | null;
  name: string | null;
  sending: boolean;
}

export interface ReviewUncertain {
  id: string;
  kind: MessageKind;
  handle: string | null;
  name: string | null;
  shortcode: string | null;
  text: string | null;
  campaignId: string | null;
  campaign: string | null;
  /** Quando o clique saiu. */
  at: number;
}

export interface ReviewError {
  at: number;
  /** O código, e o que falhou: uma mensagem ou um job deste tipo. */
  code: string;
  job: string | null;
  handle: string | null;
  campaign: string | null;
}

/** Desfazer é um caso por mensagem: a página dela de novo (com o review do texto, se voltou a rascunho), e o motivo de quem não voltou. */
export interface ReviewUndone {
  messages: CampaignGetResult[];
  failures: { id: string; code: string; message: string }[];
}

/** As operações (POST /revisao/api/<nome>), com o que cada uma recebe e devolve. */
export interface ReviewOps {
  overview: { in: Record<string, never>; out: ReviewOverview };
  messages: { in: { campaign: string; show: CampaignGetResult['entries'][number]['status']; offset: number }; out: CampaignGetResult };
  message: { in: { id: string }; out: CampaignGetResult };
  approve: { in: { campaign: string; reviews: string[]; ids: string[] }; out: import('@insta/shared').CampaignApproveResult };
  edit: { in: { id: string; text: string }; out: CampaignGetResult };
  reject: { in: { id: string }; out: CampaignGetResult };
  undo: { in: { ids: string[] }; out: ReviewUndone };
  resolve: { in: { id: string; sent: boolean }; out: Record<string, never> };
  pause: { in: { campaign: string }; out: { campaign: CampaignView } };
  resume: { in: { campaign: string }; out: { campaign: CampaignView } };
  /** O relatório (sessão 6.5); campaign null = todas. */
  report: { in: { campaign: string | null }; out: CampaignReport };
}
export type ReviewOp = keyof ReviewOps;

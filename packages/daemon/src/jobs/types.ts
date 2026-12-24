// Tipos da fila de jobs (sessão 1.5). Um job é uma tarefa longa (listas, varreduras) feita em passos curtos (step); depois
// de cada passo o progresso, o cursor e os dados vão ao banco numa transação, e o job pode parar e retomar dali.
import type { RpcResponse } from '@insta/shared';
import type { Comment, Post, User } from '@insta/shared/ig';
import type { z } from 'zod';
import type { SearchWrite, Store } from '../db/store';

import { FINAL_JOB_STATUSES, JOB_STATUSES } from '@insta/shared';
import type { JobStatusValue } from '@insta/shared';

export { JOB_STATUSES };
export type JobStatus = JobStatusValue;

/** Estados finais: nada mais acontece com o job. */
export const FINAL_STATUSES: readonly JobStatus[] = FINAL_JOB_STATUSES;

/**
 * Por que um job está pausado: 'breaker' (o disjuntor abriu), 'restart' (o daemon reiniciou com ele rodando) ou o código
 * de erro que precisa do usuário (EXTENSION_NOT_CONNECTED, NO_IG_TAB, NOT_LOGGED_IN, ACCOUNT_CHANGED, ACCOUNT_UNKNOWN...).
 * Pausado nunca retoma sozinho.
 */
export type PauseReason = 'breaker' | 'restart' | string;

export interface JobProgress {
  done: number;
  /** null = total desconhecido. */
  total: number | null;
  /** O que done conta (ex.: 'páginas', 'perfis'). */
  unit: string;
}

/** Um job como está no banco (params, cursor, progress e summary já lidos do JSON). */
export interface JobRecord {
  id: string;
  type: string;
  status: JobStatus;
  params: unknown;
  cursor: unknown;
  progress: JobProgress | null;
  summary: Record<string, unknown> | null;
  pauseReason: PauseReason | null;
  /** Código conhecido (ErrorCode ou BlockCode); nunca uma mensagem. */
  errorCode: string | null;
  /** waiting: quando o runner volta (epoch ms); paused: a partir de quando dá para retomar, se a recusa disse. */
  retryAt: number | null;
  /** <dataDir>/jobs/<id>.jsonl, uma linha por item (ids e campos normalizados). */
  resultPath: string | null;
  /** Cresce a cada mudança (status, progresso...): é o que waitForChange compara. */
  rev: number;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
  /**
   * Conta do Instagram do job (accounts.id = ds_user_id), gravada na primeira checagem de conta. null = ainda sem passo, ou
   * extensão anterior à 1.6 (não informa a conta: o job segue sem conta). Dado local: nunca em log nem na auditoria.
   */
  accountId: string | null;
}

/** Item que um passo produz: vai ao banco (users/posts/edges) e ao job_items, na mesma transação do cursor. */
export type JobItem =
  | { kind: 'user'; user: User }
  | { kind: 'post'; post: Post }
  | { kind: 'edge'; edge: { kind: EdgeKind; srcId: string; dstId: string; position?: number } };

/**
 * liked e commented: usuário → post; follows: usuário → usuário (quem segue → quem é seguido); suggested (sessão 4.4): perfil → conta que o Instagram sugere a
 * partir dele (position = o lugar na lista, a partir de 1); tagged (sessão 4.4): usuário → post em que foi marcado.
 */
export const EDGE_KINDS = ['liked', 'commented', 'follows', 'suggested', 'tagged'] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

/** O que um passo devolve. done presente = o job terminou (summary). */
export interface StepResult {
  /** Cursor para o próximo passo (JSON). Retomar = chamar step com o último cursor salvo. */
  cursor: unknown;
  progress: JobProgress;
  items?: JobItem[];
  /** Resumo final (só números e códigos: nada de conteúdo do Instagram). */
  done?: Record<string, unknown>;
  /**
   * Consultas de perfil deste passo (sessão 2.1): gravadas em profile_lookups (e users.profile_read_at) na mesma transação dos
   * itens, com read_by = a conta do job. Passo descartado (troca de conta) = nada gravado.
   */
  lookups?: ProfileLookup[];
  /**
   * Consultas de post por shortcode deste passo (sessão 2.3): gravadas em post_lookups na mesma transação dos itens, com
   * read_by = a conta do job. O post precisa vir também nos itens (é gravado antes).
   */
  postLookups?: PostLookup[];
  /**
   * Comentários lidos neste passo (sessão 2.3), de posts que vêm nos itens ou já estão no banco: gravados em comments na mesma
   * transação e, desde a sessão 4.1, também em job_comments (o resultado do job, na ordem).
   */
  comments?: PostComment[];
  /**
   * A busca deste passo (sessão 2.4, job 'search'): a linha de searches (id = o job) e os resultados novos, gravados na mesma
   * transação dos itens (usuários e posts dos resultados vêm nos itens), com read_by = a conta do job.
   */
  search?: SearchStep;
}

/** O que um passo do job 'search' grava da busca; o runner completa o id (o job) e read_by. */
export type SearchStep = Omit<SearchWrite, 'id' | 'readBy'>;

/** Resultado da consulta de um shortcode num passo (sessão 2.3). */
export interface PostLookup {
  shortcode: string;
  /** null = post não achado. */
  postId: string | null;
  /** null = lido; NOT_FOUND ou POST_UNAVAILABLE. */
  code: string | null;
  /** A primeira página de comentários veio. */
  commentsRead: boolean;
}

/** Um comentário de um post do passo. */
export interface PostComment {
  postId: string;
  comment: Comment;
}

/** Resultado da consulta de um handle num passo. userId precisa vir também nos itens (o usuário é gravado antes). */
export interface ProfileLookup {
  /** Em minúsculas. */
  handle: string;
  /** null = perfil não achado. */
  userId: string | null;
  /** null = perfil lido; PRIVATE, NOT_FOUND ou PROFILE_UNAVAILABLE. */
  code: string | null;
}

/** Métodos do /rpc que um job pode chamar. Fora daqui (breaker_reset, reload_extension...) é recusado. */
export const JOB_RPC_METHODS: readonly string[] = [
  'navigate', 'scroll', 'replies_open', 'likes_open', 'connections_open', 'search_type', 'net_wait', 'net_responses', 'ig_status', 'limits', 'ping',
  // Chamada direta (sessão 2.6): o método do daemon pergunta direct_status sozinho antes de pedir a licença.
  'direct_call',
  // Da caixa à página de resultados (sessão 2.7): o job 'search' de hashtag e palavra.
  'search_open',
  // Escrever e agir na aba (sessão 6.1): os jobs 'outbound' e 'engage'.
  'outbound_get', 'outbound_fail', 'outbound_write', 'thread_open', 'follow_set', 'like_set',
  // Inbox (sessão 6.3): os jobs 'inbox' e 'thread' entregam o que leram à memória do daemon, nunca ao resultado do job.
  'inbox_seen', 'thread_target', 'thread_seen',
  // Follow-up (sessão 6.5): as conversas que o job 'outbound' viu na lista do inbox, e a resposta que achou na conversa aberta.
  'follow_ups_seen', 'reply_seen',
];

export interface StepContext {
  /** Id do job (para quem precisa marcar a origem, ex.: arestas). */
  jobId: string;
  /** Aborta quando o job é cancelado, pausado (disjuntor) ou o daemon fecha: pare e devolva/lance o quanto antes. */
  signal: AbortSignal;
  /**
   * Um método do /rpc pelo registro do daemon (navigate passa pelo governador). Só JOB_RPC_METHODS. Com o signal abortado,
   * lança JobInterrupt sem chegar ao método.
   */
  rpc(method: string, params?: unknown): Promise<RpcResponse>;
  /** rpc que devolve o result, ou lança JobInterrupt com o código do erro (o runner decide: espera, pausa ou falha). */
  call(method: string, params?: unknown): Promise<unknown>;
  /** Só leitura do banco. Os dados de um passo vão pelo StepResult (gravados na transação do commit, nunca depois do aborto). */
  read: Readonly<
    Pick<Store, 'getUser' | 'getPost' | 'getMedia' | 'usersByUsername' | 'profileLookups' | 'edges' | 'postsByIds' | 'postsByShortcodes' | 'jobPosts' | 'postsOfOwner' | 'postByPk'>
  >;
  now(): number;
}

/** Um tipo de job: params validados por zod e o passo. */
export interface JobType<P = unknown> {
  type: string;
  paramsSchema: z.ZodType<P>;
  /** Um passo curto. cursor null = primeiro passo. Lançar JobInterrupt para esperar/pausar/falhar com um código. */
  step(ctx: StepContext, job: { id: string; params: P; cursor: unknown }): Promise<StepResult>;
  /**
   * O passo deste cursor usa a aba do Instagram (sessão 3.1)? Ausente ou true = sim: o runner confere a conta ativa (ig_status)
   * antes e depois do passo, como sempre. false = o passo não toca na conta (ex.: só baixa do CDN): o runner pula a checagem e
   * grava o resultado com read_by null. O disjuntor continua valendo para todo passo (aberto = pausa). Lançar conta como true.
   */
  usesTab?(cursor: unknown): boolean;
}

/**
 * Parada de um passo com código conhecido. O runner decide pelo código: recusa do governador com retryAt = waiting;
 * BLOCKED = paused (breaker); extensão/aba/login = paused (precisa do usuário); o resto = failed com o código.
 */
export class JobInterrupt extends Error {
  override name = 'JobInterrupt';
  constructor(
    readonly code: string,
    readonly retryAt: number | null = null,
  ) {
    super(code);
  }
}

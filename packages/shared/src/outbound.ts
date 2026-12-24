// Mensagens a enviar (sessão 6.1): a DM ou o comentário, a aprovação e o envio; e os gestos da extensão que escrevem e agem na tela. O texto é
// do usuário e vai só ao banco e à extensão: nunca a um log, à auditoria ou aos params de um job.
import { z } from 'zod';
import {
  BOX_TYPE_MAX_TIMEOUT_MS, FOLLOW_ACTIONS, FOLLOW_STATES, IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, IG_USER_ID_PATTERN, LIKE_ACTIONS, PAGE_ID_PATTERN, THREAD_STATES, THREAD_VIAS,
} from './constants';
import { JOB_ID_PATTERN } from './jobs';
import { MESSAGE_MAX_CHARS, messageText } from './text';

export const MESSAGE_KINDS = ['dm', 'comment'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/**
 * draft (nada aprovado) → approved → sending (o clique vai sair) → sent, failed (certeza de que não foi) ou uncertain (pode ter ido: nunca
 * repetida, até o usuário conferir). cancelled: o usuário desistiu antes. Só approved envia, uma vez.
 */
export const MESSAGE_STATUSES = ['draft', 'approved', 'sending', 'sent', 'failed', 'uncertain', 'cancelled'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
/** Como se soube que foi: a resposta do Instagram e a tela, só a resposta, ou o usuário conferiu. */
export const CONFIRMATIONS = ['both', 'network', 'user'] as const;
export type Confirmation = (typeof CONFIRMATIONS)[number];

const count = z.number().int().nonnegative();
const id = z.string().regex(JOB_ID_PATTERN);
const handle = z.string().regex(IG_HANDLE_PATTERN).transform((h) => h.toLowerCase());
const shortcode = z.string().regex(IG_SHORTCODE_PATTERN);
const userId = z.string().regex(IG_USER_ID_PATTERN);
export const messageTextSchema = z
  .string()
  .max(MESSAGE_MAX_CHARS * 4)
  .refine((s) => messageText(s) !== null, 'texto vazio, longo demais ou com caractere de controle')
  .transform((s) => messageText(s)!);

// Métodos do daemon -------------------------------------------------------------------------------------------------------------

/** Uma DM para quem o banco já conhece (id, ou o handle de uma pessoa só), ou um comentário num post. */
export const outboundCreateParamsSchema = z.union([
  z.object({ kind: z.literal('dm'), userId, text: messageTextSchema }).strict(),
  z.object({ kind: z.literal('dm'), handle, text: messageTextSchema }).strict(),
  z.object({ kind: z.literal('comment'), shortcode, text: messageTextSchema }).strict(),
]);
export const outboundIdParamsSchema = z.object({ id }).strict();
export const outboundEditParamsSchema = z.object({ id, text: messageTextSchema }).strict();
/**
 * text: o texto como quem aprova o viu; diferente do guardado = nada é aprovado. by: quem aprovou; via: por onde. Pelo chat só campaign_approve (sessão
 * 6.2), que exige o que foi mostrado.
 */
export const outboundApproveParamsSchema = z.object({ id, text: messageTextSchema, by: z.string().trim().min(1).max(60), via: z.enum(['terminal', 'page']) }).strict();
/** O que o usuário viu na conversa de uma mensagem uncertain. */
export const outboundResolveParamsSchema = z.object({ id, sent: z.boolean() }).strict();

/** Uma mensagem no fio. text e handle são null depois que a retenção apagou os dados da pessoa. */
export const messageViewSchema = z.object({
  id: z.string(),
  kind: z.enum(MESSAGE_KINDS),
  userId: z.string().nullable(),
  handle: z.string().nullable(),
  shortcode: z.string().nullable(),
  text: z.string().nullable(),
  status: z.enum(MESSAGE_STATUSES),
  code: z.string().nullable(),
  confirmedBy: z.enum(CONFIRMATIONS).nullable(),
  /** A aprovação que vale agora; null = nenhuma. */
  approval: z.object({ by: z.string(), at: count, via: z.enum(['chat', 'terminal', 'page']).nullable() }).nullable(),
  /** Quem recebe é um lead que está descartado no funil agora. */
  discarded: z.boolean(),
  /**
   * A mensagem de uma campanha (sessão 6.2). contactSince: só conta como contato o que é de depois disto (epoch ms; 0 = tudo). first: num follow-up (sessão 6.5), a
   * primeira mensagem, para achá-la na conversa.
   */
  campaign: z
    .object({ id: z.string(), contactSince: count, first: z.object({ at: count, remoteId: z.string().nullable(), textHash: z.string() }).nullable() })
    .nullable(),
  createdAt: count,
  updatedAt: count,
  sentAt: count.nullable(),
});
export type MessageView = z.infer<typeof messageViewSchema>;
export const outboundResultSchema = z.object({ message: messageViewSchema });

// Jobs --------------------------------------------------------------------------------------------------------------------------

export const OUTBOUND_JOB = 'outbound';
export const ENGAGE_JOB = 'engage';
/** draft: digita e deixa na caixa (até a página mudar: o Instagram não guarda o rascunho); send: digita e envia o que está aprovado. */
export const OUTBOUND_ACTIONS = ['draft', 'send'] as const;
export type OutboundAction = (typeof OUTBOUND_ACTIONS)[number];
export const outboundJobParamsSchema = z.object({ id, action: z.enum(OUTBOUND_ACTIONS) }).strict();
export type OutboundJobParams = z.infer<typeof outboundJobParamsSchema>;
export const engageJobParamsSchema = z.union([
  // person: só age se o perfil, ou quem publicou o post, for desta pessoa.
  z.object({ action: z.enum(FOLLOW_ACTIONS), handle, person: userId.optional() }).strict(),
  z.object({ action: z.enum(LIKE_ACTIONS), shortcode, person: userId.optional() }).strict(),
]);
export type EngageJobParams = z.infer<typeof engageJobParamsSchema>;

/**
 * outbound_write (só de um job, com a página da mensagem já aberta e conferida): escreve na caixa e, com send, envia. person: de quem é a página
 * aberta (a pessoa da DM, ou quem publicou o post); reply: a pessoa já escreveu nesta conversa; threadId: a conversa, numa DM.
 */
export const outboundWriteParamsSchema = z.object({ id, action: z.enum(OUTBOUND_ACTIONS), person: z.object({ id: userId, handle }).strict(), reply: z.boolean(), threadId: z.string().max(64).nullable() }).strict();
export const outboundWriteResultSchema = z.object({ status: z.enum(MESSAGE_STATUSES), typed: count });
export type OutboundWriteResult = z.infer<typeof outboundWriteResultSchema>;

// Gestos da extensão --------------------------------------------------------------------------------------------------------------

/** Ritmo da digitação (config.json, outreach.typing). speed: 2 = o dobro da velocidade. typoChance: chance, por letra, de errar e corrigir. */
export const typingSchema = z.object({ speed: z.number().min(0.5).max(3), typoChance: z.number().min(0).max(0.1) }).strict();
export type Typing = z.infer<typeof typingSchema>;
export const TYPING_DEFAULTS: Typing = { speed: 1, typoChance: 0 };
export const outreachConfigSchema = z.object({ typing: typingSchema.partial().optional() }).strict();

/** A caixa: a da conversa com esta pessoa, ou a de comentário deste post. */
export const boxSchema = z.union([z.object({ thread: handle }).strict(), z.object({ post: shortcode }).strict()]);
export type Box = z.infer<typeof boxSchema>;

const gesture = { pageId: z.string().regex(PAGE_ID_PATTERN), visible: z.boolean(), ms: count };

export const threadOpenParamsSchema = z.object({ handle, via: z.enum(THREAD_VIAS) }).strict();
export const threadOpenResultSchema = z.object({ ...gesture, state: z.enum(THREAD_STATES) });
export type ThreadOpenResult = z.infer<typeof threadOpenResultSchema>;

/** text: o que a caixa tem de ter no fim. Ela vazia, ou com o começo dele, ganha o resto; com outra coisa = BOX_NOT_EMPTY. */
export const boxTypeParamsSchema = z
  .object({ box: boxSchema, text: z.string().min(1).max(MESSAGE_MAX_CHARS), typing: typingSchema, timeoutMs: z.number().int().min(1).max(BOX_TYPE_MAX_TIMEOUT_MS) })
  .strict();
export const boxTypeResultSchema = z.object({ ...gesture, typed: count });
export type BoxTypeResult = z.infer<typeof boxTypeResultSchema>;

/**
 * Clica em enviar se a caixa tem exatamente este texto e a conta ativa é esta. cls: a classe da guarda local. refused = com certeza nada foi
 * clicado; clicked = o clique saiu (cleared: a caixa esvaziou; shown: o texto apareceu na conversa ou nos comentários). Um erro do protocolo
 * não diz se clicou.
 */
export const boxSubmitParamsSchema = z.object({ box: boxSchema, text: messageTextSchema, accountId: userId, cls: z.enum(['dm_new', 'dm_reply', 'comment']) }).strict();
export const boxSubmitResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('refused'), code: z.string().max(64), retryAt: count.optional() }),
  z.object({ outcome: z.literal('clicked'), ...gesture, cleared: z.boolean(), shown: z.boolean(), afterSeq: count }),
]);
export type BoxSubmitResult = z.infer<typeof boxSubmitResultSchema>;

export const followSetParamsSchema = z.object({ handle, action: z.enum(FOLLOW_ACTIONS) }).strict();
export const followSetResultSchema = z.object({ ...gesture, before: z.enum(FOLLOW_STATES), after: z.enum(FOLLOW_STATES) });
export type FollowSetResult = z.infer<typeof followSetResultSchema>;
export const likeSetParamsSchema = z.object({ shortcode, action: z.enum(LIKE_ACTIONS) }).strict();
/** before e after: o post está curtido. */
export const likeSetResultSchema = z.object({ ...gesture, before: z.boolean(), after: z.boolean() });
export type LikeSetResult = z.infer<typeof likeSetResultSchema>;

// Tools ---------------------------------------------------------------------------------------------------------------------------

export const OUTBOUND_WAIT_DEFAULT_S = 50;
export const OUTBOUND_WAIT_MAX_S = 120;
/** engage: os gestos, e comment, que só deixa o texto na caixa do post. */
export const ENGAGE_ACTIONS = [...FOLLOW_ACTIONS, ...LIKE_ACTIONS, 'comment'] as const;
export type EngageAction = (typeof ENGAGE_ACTIONS)[number];

const waitS = z.number().optional().describe('Quanto esperar antes de devolver o id do job, em segundos (0 a ' + OUTBOUND_WAIT_MAX_S + ', padrão ' + OUTBOUND_WAIT_DEFAULT_S + ').');
const text = z.string().max(MESSAGE_MAX_CHARS * 4).describe('O texto, até ' + MESSAGE_MAX_CHARS + ' caracteres; quebras de linha valem.');
// Tipos largos de propósito: o MCP valida e responde BAD_REQUEST com o que vale.
export const MCP_DRAFT_DM_TOOL_INPUT = {
  handle: z.string().max(2_048).describe('Para quem: "@handle", "handle" ou a URL do perfil, de alguém já lido (get_profile).'),
  text,
  wait_s: waitS,
};
export const MCP_SEND_APPROVED_TOOL_INPUT = { id: z.string().max(64).describe('O id de uma mensagem que o usuário aprovou.'), wait_s: waitS };
export const MCP_ENGAGE_TOOL_INPUT = {
  action: z.string().max(16).describe(ENGAGE_ACTIONS.join(', ') + '.'),
  handle: z.string().max(2_048).optional().describe('follow e unfollow: a conta.'),
  url: z.string().max(2_048).optional().describe('like, unlike e comment: a URL do post ou o shortcode.'),
  text: text.optional(),
  wait_s: waitS,
};

// Escrever e agir na aba (sessão 6.1): thread_open, follow_set, like_set e outbound_write. Só um job os chama: a aba é uma só, e a fila é quem
// garante que nada navega no meio de um texto. Texto e handle nunca vão para log nem auditoria (o alvo é o id da pessoa, ou o tipo de página).
//
// outbound_write com send, nesta ordem: pessoa e supressão; aprovação; a licença do governador (dm_new, dm_reply ou comment), com a pausa humana;
// digitar, em trechos, conferindo disjuntor, supressão e aprovação entre eles; conferir tudo de novo; claim (a mensagem passa a sending no
// banco); um só clique; a confirmação. Depois do claim nada repete o envio: ou o Instagram respondeu com o id, ou ele disse que não foi, ou a
// extensão garante que não clicou, ou a mensagem fica uncertain até o usuário conferir.
import {
  ACT_TIMEOUT_MS, BOX_CHUNK_GRAPHEMES, BOX_TYPE_MAX_TIMEOUT_MS, ErrorCode, Method, SCROLL_DAEMON_MARGIN_MS, THREAD_OPEN_TIMEOUT_MS, boxSubmitResultSchema,
  boxTypeResultSchema, followSetParamsSchema, followSetResultSchema, graphemes, igStatusResultSchema, isErrorCode, likeSetParamsSchema, likeSetResultSchema, netResponsesResultSchema, netWaitResultSchema,
  outboundWriteParamsSchema, rpcErr, rpcOk, threadOpenParamsSchema, threadOpenResultSchema,
} from '@insta/shared';
import type { ActionClass, Box, OutboundWriteResult, RpcResponse, ThreadOpenResult } from '@insta/shared';
import { engagementOk, parseNetEntry } from '@insta/shared/ig';
import type { SendResult } from '@insta/shared/ig';
import { suppressionOf } from '../leads/suppression';
import { denialResponse, forwardToExtension, igStatus, netResponses, netWait, outcomeOf, parseParams } from '../methods';
import type { MethodContext, MethodHandler } from '../methods';
import { campaignOf } from '../campaigns/rules';
import { OutreachConfigError } from './config';
import { Outbox } from './outbox';
import type { MessageRow, OutboxResult } from './outbox';

/** Quanto esperar pela pausa humana antes de uma ação: cobre a mediana e a cauda das classes, com a pausa longa; passou, o job espera e volta. */
const ACT_MAX_PACING_MS = 10 * 60_000;
/** Conta do prazo de cada trecho digitado (a extensão recusa se não couber). */
const CHUNK_BASE_MS = 25_000;
const CHUNK_KEY_MS = 600;
/** Depois do clique, quanto esperar pela resposta do Instagram ao envio. */
const SEND_RESPONSE_MS = 10_000;

const onlyJobs = (): RpcResponse => rpcErr(ErrorCode.FORBIDDEN, 'Só um job age na aba: use job_start (outbound ou engage).');
const NOT_CONNECTED = () => rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.');

/** Uma ação da classe cls: a licença, com a pausa humana, o gesto, e o resultado na auditoria. */
async function licensed(ctx: MethodContext, cls: ActionClass, target: string, act: () => Promise<RpcResponse> | RpcResponse): Promise<RpcResponse> {
  if (!ctx.extension.connected) return NOT_CONNECTED();
  const grant = await ctx.governor.acquire(cls, {
    target, maxWaitMs: ACT_MAX_PACING_MS, ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
  });
  if (!grant.ok) return denialResponse(grant);
  let res: RpcResponse | undefined;
  try {
    res = await act();
    return res;
  } finally {
    ctx.governor.complete(grant, res ? outcomeOf(res) : ErrorCode.INTERNAL);
  }
}

export const threadOpen: MethodHandler = async (params, ctx) => {
  const p = parseParams(threadOpenParamsSchema, params);
  if (!p.ok) return p.error;
  if (ctx.jobId === undefined) return onlyJobs();
  const res = await licensed(ctx, 'page_view', 'direct', () =>
    forwardToExtension(Method.thread_open, { resultSchema: threadOpenResultSchema, timeoutMs: THREAD_OPEN_TIMEOUT_MS + SCROLL_DAEMON_MARGIN_MS })(p.data, ctx));
  if (res.ok && (res.result as ThreadOpenResult).state === 'restricted') {
    ctx.breaker.trip({ code: 'SCREEN_RESTRICTED', source: 'screen' });
    return rpcErr(ErrorCode.BLOCKED, 'O Instagram diz que a conta não pode enviar mensagens agora: disjuntor aberto, nenhuma ação até o prazo.');
  }
  return res;
};

/**
 * O clique em seguir ou curtir pinta o botão na hora, antes de o Instagram responder: espera a resposta, para a aba não sair da página com o
 * pedido no ar e para uma recusa não passar por feita. Sem resposta reconhecida, vale o que a tela mostrou.
 */
async function engaged(ctx: MethodContext, what: 'follow' | 'like', gesture: () => Promise<RpcResponse> | RpcResponse): Promise<RpcResponse> {
  // A pausa antes do clique leva minutos: a conta pode ter mudado desde o começo do job.
  const mine = ctx.jobId === undefined ? null : (ctx.store.getJob(ctx.jobId)?.accountId ?? null);
  if (mine !== null) {
    const st = await igStatus({}, ctx);
    if (!st.ok) return st;
    const now = igStatusResultSchema.safeParse(st.result).data?.account?.id ?? null;
    if (now !== mine) return rpcErr(ErrorCode.ACCOUNT_CHANGED, 'A conta ativa não é mais a do job: nada foi clicado.');
  }
  const mark = await markOf(ctx);
  const res = await gesture();
  if (!res.ok || mark === null) return res;
  const { before, after } = res.result as { before: unknown; after: unknown };
  if (before === after) return res;
  let { afterSeq } = mark;
  const until = ctx.store.now() + SEND_RESPONSE_MS;
  while (ctx.store.now() < until) {
    const r = await netWait({ filter: {}, afterSeq, pageId: mark.pageId, timeoutMs: SEND_RESPONSE_MS }, ctx);
    const w = r.ok ? netWaitResultSchema.safeParse(r.result).data : undefined;
    if (w === undefined || w.pageId !== mark.pageId) return res;
    const ok = engagementOk(w.entry, what);
    if (ok === false) return rpcErr(ErrorCode.NOT_CHANGED, 'O Instagram respondeu que não aceitou o clique.');
    if (ok === true) return res;
    afterSeq = w.entry.seq;
  }
  return res;
}

export const followSet: MethodHandler = async (params, ctx) => {
  const p = parseParams(followSetParamsSchema, params);
  if (!p.ok) return p.error;
  if (ctx.jobId === undefined) return onlyJobs();
  const gesture = () => forwardToExtension(Method.follow_set, { resultSchema: followSetResultSchema, timeoutMs: ACT_TIMEOUT_MS + SCROLL_DAEMON_MARGIN_MS })(p.data, ctx);
  return licensed(ctx, 'follow', 'profile', () => engaged(ctx, 'follow', gesture));
};

export const likeSet: MethodHandler = async (params, ctx) => {
  const p = parseParams(likeSetParamsSchema, params);
  if (!p.ok) return p.error;
  if (ctx.jobId === undefined) return onlyJobs();
  const gesture = () => forwardToExtension(Method.like_set, { resultSchema: likeSetResultSchema, timeoutMs: ACT_TIMEOUT_MS + SCROLL_DAEMON_MARGIN_MS })(p.data, ctx);
  return licensed(ctx, 'like', 'post', () => engaged(ctx, 'like', gesture));
};

const UNCERTAIN = () =>
  rpcErr(ErrorCode.SEND_UNCERTAIN, 'O clique em enviar pode ter saído e a resposta do Instagram não chegou: a mensagem pode ter ido. Ela não é enviada de novo até o usuário conferir a conversa.');
const refused = (r: Extract<OutboxResult, { ok: false }>): RpcResponse => rpcErr(r.code, r.message);

/** Os começos do texto, de trecho em trecho: cada pedido de digitação continua o anterior. */
function prefixes(text: string): string[] {
  const keys = graphemes(text);
  const out: string[] = [];
  for (let i = BOX_CHUNK_GRAPHEMES; i < keys.length; i += BOX_CHUNK_GRAPHEMES) out.push(keys.slice(0, i).join(''));
  return [...out, text];
}

const QUERY = { dm: 'IGDirectTextSendMutation', comment: 'usePolarisCommentCreateMutation' } as const;

/** O fim da captura da página agora, para achar só a resposta deste envio. null = não deu para ler. */
async function markOf(ctx: MethodContext): Promise<{ pageId: string; afterSeq: number } | null> {
  const r = await netResponses({ afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }, ctx);
  const v = r.ok ? netResponsesResultSchema.safeParse(r.result).data : undefined;
  return v === undefined ? null : { pageId: v.pageId, afterSeq: v.nextSeq };
}

/** O que o Instagram respondeu a este envio; null = nada, ou nada que diga. */
async function answerOf(ctx: MethodContext, kind: MessageRow['kind'], mark: { pageId: string; afterSeq: number }): Promise<SendResult | null> {
  const r = await netWait({ filter: { friendlyName: QUERY[kind] }, afterSeq: mark.afterSeq, pageId: mark.pageId, timeoutMs: SEND_RESPONSE_MS }, ctx);
  const w = r.ok ? netWaitResultSchema.safeParse(r.result).data : undefined;
  if (w === undefined || w.pageId !== mark.pageId || w.entry.status !== 200) return null;
  const p = parseNetEntry(w.entry);
  return p !== null && (p.kind === 'directSend' || p.kind === 'commentCreate') ? p.result.value : null;
}

export const outboundWrite: MethodHandler = async (params, ctx) => {
  const p = parseParams(outboundWriteParamsSchema, params);
  if (!p.ok) return p.error;
  if (ctx.jobId === undefined) return onlyJobs();
  if (!ctx.extension.connected) return NOT_CONNECTED();
  const { id, action, person, reply, threadId } = p.data;
  const box = new Outbox(ctx.store);
  const m = box.get(id);
  if (m === null || m.text === null) return rpcErr(ErrorCode.NOT_FOUND, 'Mensagem não encontrada, ou com o texto já apagado pela retenção.');
  if (m.user_id !== null && m.user_id !== person.id) return rpcErr(ErrorCode.WRONG_PERSON, 'A página aberta não é a da pessoa desta mensagem: nada foi digitado.');
  // Este é o texto que vai à caixa: se a mensagem mudar no meio, o que está aprovado já não é ele.
  const { text } = m;
  const accountId = ctx.store.getJob(ctx.jobId)?.accountId ?? null;
  const sending = { text, personId: person.id, jobId: ctx.jobId, accountId };
  const where: Box = m.kind === 'dm' ? { thread: person.handle } : { post: m.shortcode! };
  const ask = <R>(method: string, body: unknown, schema: Parameters<typeof forwardToExtension<unknown, R>>[1], timeoutMs: number) =>
    forwardToExtension<unknown, R>(method, { ...schema, timeoutMs: timeoutMs + SCROLL_DAEMON_MARGIN_MS })(body, ctx);

  const send = action === 'send';
  const campaign = campaignOf(ctx.store, id);
  /** Tudo o que pode ter mudado enquanto a pessoa "digitava". null = pode seguir. */
  const stop = (): RpcResponse | null => {
    if (ctx.signal?.aborted) return rpcErr(ErrorCode.TIMEOUT, 'O job foi interrompido: nada foi enviado.');
    const b = ctx.breaker.status();
    if (b.open) return rpcErr(ErrorCode.BLOCKED, 'Disjuntor aberto (' + b.code + '): nada foi enviado.', { retryAt: b.closesAt });
    if (suppressionOf(ctx.store, { userId: person.id, handle: person.handle }).length > 0) return rpcErr(ErrorCode.SUPPRESSED, 'A pessoa está na lista de supressão: não recebe mensagens nem comentários.');
    // Um follow-up só sai do job que acabou de ler o inbox: o que ele leu ainda está na memória (sessão 6.5).
    if (send && campaign?.campaign.follow_up_of != null && ctx.inbox.inbox(ctx.jobId!) === null) return rpcErr(ErrorCode.INBOX_UNAVAILABLE, 'O inbox não foi lido agora: não dá para saber se a pessoa respondeu. Nada foi enviado.');
    const no = send ? box.refusal(id, sending) : box.conflict({ id, personId: person.id, shortcode: m.shortcode, text });
    return no === null ? null : rpcErr(no.code, no.message);
  };
  let typing;
  try {
    typing = ctx.typing();
  } catch (err) {
    if (err instanceof OutreachConfigError) return rpcErr(ErrorCode.BAD_REQUEST, err.message);
    throw err;
  }
  let typed = 0;
  const type = async (): Promise<RpcResponse | null> => {
    for (const prefix of prefixes(text)) {
      const no = stop();
      if (no !== null) return no;
      const timeoutMs = Math.min(BOX_TYPE_MAX_TIMEOUT_MS, CHUNK_BASE_MS + Math.ceil((BOX_CHUNK_GRAPHEMES * CHUNK_KEY_MS) / typing.speed));
      const r = await ask(Method.box_type, { box: where, text: prefix, typing, timeoutMs }, { resultSchema: boxTypeResultSchema }, timeoutMs);
      if (!r.ok) return r;
      typed += boxTypeResultSchema.parse(r.result).typed;
    }
    return null;
  };
  const done = (status: OutboundWriteResult['status']): RpcResponse => rpcOk({ status, typed } satisfies OutboundWriteResult);
  const first = stop();
  if (first !== null) return first;
  if (!send) return (await type()) ?? done(m.status);

  if (accountId === null) return rpcErr(ErrorCode.ACCOUNT_UNKNOWN, 'A conta ativa não pôde ser lida: nada foi enviado.');
  // A mensagem de uma campanha conta sempre como DM nova: a primeira, também para quem escreveu antes de uma correção, e o follow-up, a quem não respondeu.
  const cls = m.kind === 'comment' ? 'comment' : reply && campaign === null ? 'dm_reply' : 'dm_new';
  return licensed(ctx, cls, person.id, async () => {
    const no = await type();
    if (no !== null) return no;
    // Sem saber onde a captura está agora, a resposta do envio não seria reconhecida: melhor nem clicar.
    const mark = await markOf(ctx);
    if (mark === null) return rpcErr(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'A captura da aba não respondeu: nada foi enviado.');
    const last = stop();
    if (last !== null) return last;
    const claimed = box.claim(id, sending, cls, accountId);
    if (!claimed.ok) return refused(claimed);

    try {
      return await submit(claimed.message, { cls, accountId, mark });
    } catch {
      box.uncertain(id, ErrorCode.SEND_UNCERTAIN);
      return UNCERTAIN();
    }
  });

  /** O clique e o que se soube dele. A mensagem já está em sending. */
  async function submit(m: MessageRow, by: { cls: 'dm_new' | 'dm_reply' | 'comment'; accountId: string; mark: { pageId: string; afterSeq: number } }): Promise<RpcResponse> {
    const r = await ask(Method.box_submit, { box: where, text, accountId: by.accountId, cls: by.cls }, { resultSchema: boxSubmitResultSchema }, ACT_TIMEOUT_MS);
    // Sem conexão, o pedido nem saiu daqui.
    if (!r.ok && r.error.code === ErrorCode.EXTENSION_NOT_CONNECTED) {
      box.release(id);
      return r;
    }
    const out = r.ok ? boxSubmitResultSchema.parse(r.result) : null;
    if (out?.outcome === 'refused') {
      box.release(id);
      const code = isErrorCode(out.code) ? out.code : ErrorCode.NO_CONTROL;
      return rpcErr(code, 'O envio foi recusado antes do clique: nada foi enviado.', out.retryAt !== undefined ? { retryAt: out.retryAt } : {});
    }
    // O clique saiu, ou pode ter saído (o pedido não teve resposta): só a resposta do Instagram diz se foi.
    const answer = await answerOf(ctx, m.kind, out !== null ? { pageId: out.pageId, afterSeq: out.afterSeq } : by.mark);
    if (answer?.ok === true) {
      box.sent(id, out !== null && out.shown ? 'both' : 'network', { remoteId: answer.id, threadId });
      return done('sent');
    }
    if (answer?.ok === false) {
      box.failed(id, ErrorCode.SEND_REFUSED);
      return rpcErr(ErrorCode.SEND_REFUSED, 'O Instagram respondeu que não enviou.');
    }
    box.uncertain(id, ErrorCode.SEND_UNCERTAIN);
    return UNCERTAIN();
  }
};

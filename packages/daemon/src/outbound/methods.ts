// Métodos das mensagens no /rpc (sessão 6.1): criar, ler, editar, aprovar, desistir e conferir são só do banco; os que agem na aba ficam em act.ts.
// O texto sai só na resposta, nunca em log.
//
// outbound_approve não tem tool: quem aprova é o usuário, pela CLI (pnpm -s insta approve, num terminal), ou, numa campanha, também pelo que
// campaign_approve exige (campaigns/methods.ts). O método pede só o token, como o
// breaker_reset: o que reserva a aprovação ao usuário é o terminal e a ausência de uma tool.
import { ErrorCode, Method, outboundApproveParamsSchema, outboundCreateParamsSchema, outboundEditParamsSchema, outboundIdParamsSchema, outboundResolveParamsSchema, rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import { z } from 'zod';
import { Campaigns } from '../campaigns/campaigns';
import { campaignOf, followUpDueAt } from '../campaigns/rules';
import { Leads } from '../leads/leads';
import { suppressionOf } from '../leads/suppression';
import { parseParams } from '../methods';
import type { MethodContext, MethodHandler, MethodRegistry } from '../methods';
import { resolvePeople } from '../people/sources';
import { followSet, likeSet, outboundWrite, threadOpen } from './act';
import { Outbox } from './outbox';
import type { OutboxResult } from './outbox';

const answer = (box: Outbox, r: OutboxResult): RpcResponse => (r.ok ? rpcOk({ message: box.view(r.message) }) : rpcErr(r.code, r.message));

/** outbound_create: um rascunho. A DM é para quem o banco conhece pelo id; um handle de ninguém, ou de mais de uma pessoa, não serve. */
const create: MethodHandler = (params, ctx) => {
  const p = parseParams(outboundCreateParamsSchema, params);
  if (!p.ok) return p.error;
  const { store } = ctx;
  const box = new Outbox(store);
  if (p.data.kind === 'comment') {
    const { shortcode, text } = p.data;
    const owner = store.postsByShortcodes([shortcode])[0]?.owner_id ?? null;
    const no = box.conflict({ id: null, personId: owner, shortcode, text });
    if (no !== null) return answer(box, no);
    return rpcOk({ message: box.view(box.create({ kind: 'comment', shortcode, userId: owner, text })) });
  }
  let userId: string | null;
  if ('userId' in p.data) userId = p.data.userId;
  else {
    const r = resolvePeople(store, { handles: [p.data.handle] });
    userId = 'error' in r ? null : (r.people[0]?.id ?? null);
  }
  const handle = userId === null ? null : (store.getUser(userId)?.username?.toLowerCase() ?? null);
  if (userId === null || handle === null) return rpcErr(ErrorCode.NOT_FOUND, 'O banco não sabe de quem é este handle, ou mais de uma pessoa o tem: leia o perfil antes.');
  if (suppressionOf(store, { userId, handle }).length > 0) return rpcErr(ErrorCode.SUPPRESSED, 'A pessoa está na lista de supressão: nunca recebe DM.');
  const no = box.conflict({ id: null, personId: userId, shortcode: null, text: p.data.text });
  return no !== null ? answer(box, no) : rpcOk({ message: box.view(box.create({ kind: 'dm', userId, handle, text: p.data.text })) });
};

/** Um método sobre uma mensagem, com o resultado dela na resposta. */
function onMessage<T extends { id: string }>(schema: z.ZodType<T>, fn: (box: Outbox, p: T, ctx: MethodContext) => OutboxResult, changes = true): MethodHandler {
  return (params, ctx) => {
    const p = parseParams(schema, params);
    if (!p.ok) return p.error;
    const box = new Outbox(ctx.store);
    const r = fn(box, p.data, ctx);
    // Aprovar, editar ou desistir de uma mensagem de campanha muda o que o agendador faz agora.
    if (changes && r.ok && ctx.jobId === undefined && campaignOf(ctx.store, r.message.id) !== null) ctx.campaigns?.release();
    return answer(box, r);
  };
}

const get = onMessage(outboundIdParamsSchema, (box, { id }) => {
  const m = box.get(id);
  return m === null ? { ok: false, code: ErrorCode.NOT_FOUND, message: 'Mensagem não encontrada.' } : { ok: true, message: m };
}, false);
/** Numa campanha, o texto novo passa pelas mesmas checagens do primeiro. */
const edit = onMessage(outboundEditParamsSchema, (box, { id, text }, ctx) => (campaignOf(ctx.store, id) === null ? box.edit(id, text) : new Campaigns(ctx.store).rewrite(id, text)));
const approve = onMessage(outboundApproveParamsSchema, (box, { id, text, by, via }, ctx) => {
  const m = box.get(id);
  if (m !== null && m.user_id !== null && suppressionOf(ctx.store, { userId: m.user_id, ...(m.handle !== null ? { handle: m.handle } : {}) }).length > 0) {
    return { ok: false, code: ErrorCode.SUPPRESSED, message: 'A pessoa está na lista de supressão: nunca recebe.' };
  }
  return box.approve(id, text, by, via);
});
const cancel = onMessage(outboundIdParamsSchema, (box, { id }) => box.cancel(id));
const reopen = onMessage(outboundIdParamsSchema, (box, { id }, ctx) => (campaignOf(ctx.store, id) === null ? box.reopen(id) : new Campaigns(ctx.store).reopen(id)));
const resolve = onMessage(outboundResolveParamsSchema, (box, { id, sent }) =>
  sent ? box.sent(id, 'user') : box.get(id)?.status === 'uncertain' ? box.failed(id, ErrorCode.SEND_REFUSED) : { ok: false, code: ErrorCode.WRONG_STATUS, message: 'Só uma mensagem sem resposta certa (uncertain) se confere.' });

/** outbound_fail (só de um job): é certo que esta mensagem não pode ir, e por quê. */
const failParamsSchema = z.object({ id: outboundIdParamsSchema.shape.id, code: z.string().max(64) }).strict();
export const OUTBOUND_FAIL = 'outbound_fail';
const fail: MethodHandler = (params, ctx) => {
  if (ctx.jobId === undefined) return rpcErr(ErrorCode.FORBIDDEN, 'Só um job chama este método.');
  return onMessage(failParamsSchema, (box, { id, code }) => {
    if (box.get(id)?.status !== 'approved') return { ok: false, code: ErrorCode.WRONG_STATUS, message: 'A mensagem mudou de estado.' };
    const r = box.failed(id, code);
    // A conversa na tela já tinha mensagens: o lead fica como contatado, para nenhuma outra campanha o procurar.
    if (r.ok && code === ErrorCode.ALREADY_CONTACTED) new Leads(ctx.store).markContacted(r.message.user_id!, 'já havia uma conversa com a pessoa');
    return r;
  })(params, ctx);
};

/**
 * follow_ups_seen (só do job de um follow-up, sessão 6.5): as conversas a dois que estavam agora na lista do inbox. Tira da fila todo follow-up desta conta que já podia
 * sair e de que não dá para saber se a pessoa respondeu: a conversa está não lida, que nunca é aberta, ou não está na lista (a página só traz as mais novas) e o
 * usuário não deixou abrir.
 */
const seenParamsSchema = z.object({ listed: z.array(z.object({ userId: z.string(), unread: z.boolean() }).strict()) }).strict();
export const FOLLOW_UPS_SEEN = 'follow_ups_seen';
const followUpsSeen: MethodHandler = (params, ctx) => {
  if (ctx.jobId === undefined) return rpcErr(ErrorCode.FORBIDDEN, 'Só um job chama este método.');
  const p = parseParams(seenParamsSchema, params);
  if (!p.ok) return p.error;
  const { store } = ctx;
  const unread = new Map(p.data.listed.map((t) => [t.userId, t.unread]));
  const box = new Outbox(store);
  const waiting = store.db.sql.prepare(
    `SELECT m.id AS id FROM campaign_entries e JOIN campaigns c ON c.id = e.campaign_id JOIN messages m ON m.id = e.message_id
     WHERE c.follow_up_of IS NOT NULL AND c.status = 'active' AND c.account_id = ? AND m.status = 'approved'`,
  ).all(store.getJob(ctx.jobId)?.accountId ?? null) as { id: string }[];
  store.transaction(() => {
    for (const { id } of waiting) {
      const { campaign, entry } = campaignOf(store, id)!;
      if ((followUpDueAt(store, campaign, entry.user_id) ?? 0) > store.now()) continue;
      if (unread.get(entry.user_id) ?? campaign.follow_up_open === 0) box.failed(id, ErrorCode.REPLY_UNKNOWN);
    }
  });
  return rpcOk({});
};

export function registerOutboundMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.outbound_create, create)
    .register(Method.outbound_get, get)
    .register(Method.outbound_edit, edit)
    .register(Method.outbound_approve, approve)
    .register(Method.outbound_cancel, cancel)
    .register(Method.outbound_reopen, reopen)
    .register(Method.outbound_resolve, resolve)
    .register(OUTBOUND_FAIL, fail)
    .register(FOLLOW_UPS_SEEN, followUpsSeen)
    .register(Method.outbound_write, outboundWrite)
    .register(Method.thread_open, threadOpen)
    .register(Method.follow_set, followSet)
    .register(Method.like_set, likeSet);
}

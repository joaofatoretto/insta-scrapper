// Jobs 'outbound' e 'engage' (sessão 6.1): levar a aba à pessoa ou ao post, conferir quem é, e agir.
//
// outbound { id, action }: draft digita a mensagem e a deixa na caixa; send envia uma aprovada. Os params só
// têm o id: o texto fica na tabela messages. Tudo num passo só, sempre do começo: retomar carrega a página de novo e confere a pessoa de novo;
// o que não se repete (o envio) é o banco que garante (outbox.ts).
//   DM: carrega o perfil e confere que o id dele é o da mensagem; abre a conversa pelo botão do perfil, ou, sem ele, pelo Nova mensagem do inbox;
//   confere pela resposta do Instagram que a conversa é só com essa pessoa, que dá para escrever a ela e que este texto não está lá.
//   Comentário: carrega o post e confere quem publicou.
// engage { action, handle | shortcode }: seguir, deixar de seguir, curtir, descurtir. Já como pedido = nada é clicado.
// Resumos só com códigos e números.
import {
  ENGAGE_JOB, ErrorCode, OUTBOUND_JOB, engageJobParamsSchema, followSetResultSchema, igStatusResultSchema, likeSetResultSchema, outboundJobParamsSchema, outboundResultSchema, outboundWriteResultSchema,
  threadOpenResultSchema,
} from '@insta/shared';
import type { EngageJobParams, MessageView, NetEntry, OutboundJobParams, ThreadVia } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { DirectThread, User } from '@insta/shared/ig';
import { USER_ID_PATTERN } from '../db/store';
import { textHash } from '../outbound/outbox';
import { findInPage, loadPost, missingCode, navigateTo, profileOf, sameHandle } from './capture';
import type { CaptureAt } from './capture';
import { PROFILE_QUERY_WAIT_MS } from './profile';
import { JobInterrupt } from './types';
import type { JobItem, JobType, ProfileLookup, StepContext, StepResult } from './types';

/** Espera pela consulta da conversa, depois de ela abrir. */
export const THREAD_WAIT_MS = 10_000;
/** Espera pela 1ª página de comentários, que vem embutida com o post. */
const COMMENTS_WAIT_MS = 3_000;
/**
 * Certeza de que a mensagem não pode ir para esta pessoa: ela fica failed com o código. O resto (aba, rede, ritmo, um controle que não apareceu) deixa
 * a aprovação valendo. CANNOT_MESSAGE só chega aqui quando é o Instagram quem diz que não dá.
 */
const FINAL_CODES: readonly string[] = [
  ErrorCode.WRONG_PERSON, ErrorCode.NOT_FOUND, ErrorCode.CANNOT_MESSAGE, ErrorCode.REQUEST_PENDING, ErrorCode.SUPPRESSED, ErrorCode.DUPLICATE_MESSAGE,
  ErrorCode.ALREADY_CONTACTED, ErrorCode.REPLIED,
];

interface Visit {
  /** Onde a captura desta carga começa. */
  at: CaptureAt;
  person: { id: string; handle: string };
  items: JobItem[];
  lookups?: ProfileLookup[];
}

/** Carrega o perfil do zero (nenhuma janela de conversa de antes fica aberta) e diz de quem é. */
async function openProfile(ctx: StepContext, handle: string): Promise<Visit> {
  const at = await navigateTo(ctx, 'https://www.instagram.com/' + handle + '/', { load: true });
  const user = await findInPage(ctx, at, (e): User | null => {
    if (e.friendlyName !== 'PolarisProfilePageContentQuery') return null;
    const u = profileOf(e).user;
    return sameHandle(u, handle) ? u : null;
  }, PROFILE_QUERY_WAIT_MS);
  if (user === null || user.id === null || !USER_ID_PATTERN.test(user.id)) throw new JobInterrupt(await missingCode(ctx));
  return { at, person: { id: user.id, handle }, items: [{ kind: 'user', user }], lookups: [{ handle, userId: user.id, code: null }] };
}

/** Carrega o post do zero e diz de quem é. */
async function openPost(ctx: StepContext, shortcode: string): Promise<Visit> {
  const r = await loadPost(ctx, shortcode, null);
  if ('code' in r) throw new JobInterrupt(r.code);
  const { owner } = r.opened.post;
  if (owner === null || owner.id === null || owner.username === null || !USER_ID_PATTERN.test(owner.id)) throw new JobInterrupt(ErrorCode.POST_UNAVAILABLE);
  return { at: r.at, person: { id: owner.id, handle: owner.username.toLowerCase() }, items: r.opened.items };
}

const withPerson = (t: DirectThread, id: string): boolean => !t.isGroup && t.users.length === 1 && t.users[0]!.id === id;

/** A conversa com esta pessoa, numa resposta. */
function threadIn(e: NetEntry, personId: string, kind: 'directThread' | 'createdThread'): DirectThread | null {
  const p = parseNetEntry(e);
  return p !== null && p.kind === kind && p.result.value !== null && withPerson(p.result.value, personId) ? p.result.value : null;
}

/** Abre a conversa por um caminho; null = este caminho não a mostra. */
async function openVia(ctx: StepContext, handle: string, via: ThreadVia): Promise<string | null> {
  try {
    const r = threadOpenResultSchema.safeParse(await ctx.call('thread_open', { handle, via }));
    if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (!r.data.visible) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
    return r.data.state;
  } catch (err) {
    if (err instanceof JobInterrupt && err.code === ErrorCode.NO_CONTROL) return null;
    throw err;
  }
}

/** Deixa a conversa com a pessoa aberta, pronta para escrever. reply: ela já escreveu ali. */
async function openThread(ctx: StepContext, visit: Visit, m: MessageView): Promise<{ reply: boolean; threadId: string | null }> {
  const { person } = visit;
  // Desde a carga da página: uma conversa que ela já tinha baixado não é pedida de novo ao abrir.
  let { at } = visit;
  let state = await openVia(ctx, person.handle, 'profile');
  if (state === null) {
    at = await navigateTo(ctx, 'https://www.instagram.com/direct/inbox/', { load: true });
    state = await openVia(ctx, person.handle, 'new_message');
  }
  if (state === null) throw new JobInterrupt(ErrorCode.NO_CONTROL);
  if (state === 'request' || state === 'limited') throw new JobInterrupt(ErrorCode.REQUEST_PENDING);
  const thread = await findInPage(ctx, at, (e) => threadIn(e, person.id, 'directThread'), THREAD_WAIT_MS);
  // O botão do perfil também diz se a conta já gastou o convite, ou se a conversa está nas solicitações.
  const created = await findInPage(ctx, at, (e) => threadIn(e, person.id, 'createdThread'), 0);
  if (thread?.pending || created?.pending || created?.requestLimit) throw new JobInterrupt(ErrorCode.REQUEST_PENDING);
  if (thread?.reachable === false) throw new JobInterrupt(ErrorCode.CANNOT_MESSAGE);
  // Sem onde escrever e sem ele dizer por quê, ou sem a resposta dele para saber com quem é a conversa: não escreve.
  if (state !== 'ready' || thread === null) throw new JobInterrupt(ErrorCode.NO_CONTROL);
  // A primeira mensagem de uma campanha é só para quem nunca conversou com a conta, também por fora deste banco. Sem ver a conversa, não dá para saber.
  if (m.campaign !== null) {
    const { contactSince } = m.campaign;
    if (thread.messages === null) throw new JobInterrupt(ErrorCode.NO_CONTROL);
    if (thread.messages.some((x) => x.senderId !== null && (x.at === null || x.at >= contactSince))) throw new JobInterrupt(ErrorCode.ALREADY_CONTACTED);
  }
  const messages = thread.messages ?? [];
  // O mesmo texto já está na conversa, mandado por esta conta: por outra máquina, por um banco antigo ou por um envio sem resposta.
  const hash = m.text === null ? null : textHash(m.text);
  if (messages.some((x) => x.senderId !== null && x.senderId === thread.viewerId && x.text !== null && textHash(x.text) === hash)) throw new JobInterrupt(ErrorCode.DUPLICATE_MESSAGE);
  return { reply: messages.some((x) => x.senderId === person.id), threadId: thread.id };
}

/** Este texto já está nos comentários do post, escrito por esta conta (o usuário pode ter publicado o rascunho ele mesmo)? */
async function alreadyCommented(ctx: StepContext, at: CaptureAt, text: string | null): Promise<boolean> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  const me = st.success ? (st.data.account?.id ?? null) : null;
  if (me === null) throw new JobInterrupt(ErrorCode.ACCOUNT_UNKNOWN);
  const hash = text === null ? null : textHash(text);
  // A 1ª página vem com o post; sem comentários (ou com eles desligados), não há o que achar.
  const found = await findInPage(ctx, at, (e) => {
    const p = parseNetEntry(e);
    if (p === null || p.kind !== 'commentsMedia' || p.result.value === null) return null;
    return p.result.value.items.some((c) => c.user?.id === me && c.text !== null && textHash(c.text) === hash);
  }, COMMENTS_WAIT_MS);
  return found === true;
}

async function runOutbound(ctx: StepContext, p: OutboundJobParams): Promise<StepResult> {
  const got = outboundResultSchema.safeParse(await ctx.call('outbound_get', { id: p.id }));
  if (!got.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  const m = got.data.message;
  if (p.action === 'send' && m.status !== 'approved') {
    throw new JobInterrupt(m.status === 'draft' ? ErrorCode.NOT_APPROVED : m.status === 'uncertain' || m.status === 'sending' ? ErrorCode.SEND_UNCERTAIN : ErrorCode.WRONG_STATUS);
  }
  if (p.action === 'draft' && m.status !== 'draft' && m.status !== 'approved') throw new JobInterrupt(ErrorCode.WRONG_STATUS);
  // O handle de agora: a pessoa pode ter trocado desde que a mensagem foi escrita. Quem decide é o id, conferido no perfil aberto.
  const handle = m.userId === null ? null : (ctx.read.getUser(m.userId)?.username?.toLowerCase() ?? m.handle);
  if (m.kind === 'dm' && handle === null) throw new JobInterrupt(ErrorCode.NOT_FOUND);
  const visit = m.kind === 'dm' ? await openProfile(ctx, handle!) : await openPost(ctx, m.shortcode!);
  if (m.userId !== null && visit.person.id !== m.userId) throw new JobInterrupt(ErrorCode.WRONG_PERSON);
  if (m.kind === 'comment' && (await alreadyCommented(ctx, visit.at, m.text))) throw new JobInterrupt(ErrorCode.DUPLICATE_MESSAGE);
  const thread = m.kind === 'dm' ? await openThread(ctx, visit, m) : { reply: false, threadId: null };
  const w = outboundWriteResultSchema.safeParse(await ctx.call('outbound_write', { id: p.id, action: p.action, person: visit.person, ...thread }));
  if (!w.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return {
    cursor: null, progress: { done: 1, total: 1, unit: 'mensagens' }, items: visit.items, ...(visit.lookups ? { lookups: visit.lookups } : {}),
    done: { kind: m.kind, action: p.action, status: w.data.status, typed: w.data.typed },
  };
}

export const outboundJob: JobType<OutboundJobParams> = {
  type: OUTBOUND_JOB,
  paramsSchema: outboundJobParamsSchema,
  async step(ctx, job) {
    try {
      return await runOutbound(ctx, job.params);
    } catch (err) {
      if (job.params.action === 'send' && err instanceof JobInterrupt && FINAL_CODES.includes(err.code)) await ctx.rpc('outbound_fail', { id: job.params.id, code: err.code });
      throw err;
    }
  },
};

export const engageJob: JobType<EngageJobParams> = {
  type: ENGAGE_JOB,
  paramsSchema: engageJobParamsSchema,
  async step(ctx, job): Promise<StepResult> {
    const p = job.params;
    const visit = 'handle' in p ? await openProfile(ctx, p.handle) : await openPost(ctx, p.shortcode);
    if (p.person !== undefined && visit.person.id !== p.person) throw new JobInterrupt(ErrorCode.WRONG_PERSON);
    const { action } = p;
    const raw = 'handle' in p ? await ctx.call('follow_set', { action, handle: p.handle }) : await ctx.call('like_set', { action, shortcode: p.shortcode });
    const r = ('handle' in p ? followSetResultSchema : likeSetResultSchema).safeParse(raw);
    if (!r.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    const { before, after } = r.data;
    return {
      cursor: null, progress: { done: 1, total: 1, unit: 'ações' }, items: visit.items, ...(visit.lookups ? { lookups: visit.lookups } : {}),
      done: { action: p.action, before, after, changed: before !== after },
    };
  },
};

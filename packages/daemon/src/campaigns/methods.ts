// Métodos das campanhas no /rpc (sessão 6.2). Só o banco; campaign_create pergunta à aba qual é a conta ativa. Nenhum envia: o agendador faz isso.
// campaign_approve grava uma aprovação que o usuário deu, nunca uma decisão de quem chama: exige o review de cada página mostrada, e aprova só aquilo.
import {
  ErrorCode, Method, campaignApproveParamsSchema, campaignCreateParamsSchema, campaignFollowUpParamsSchema, campaignGetParamsSchema, campaignPauseParamsSchema, campaignReportParamsSchema, campaignResumeParamsSchema, campaignWriteParamsSchema,
  igStatusResultSchema, noParamsSchema, rpcErr, rpcOk,
} from '@insta/shared';
import type { LeadTarget, RpcResponse } from '@insta/shared';
import type { Store } from '../db/store';
import { searchLeads } from '../leads/search';
import { igStatus, parseParams } from '../methods';
import type { MethodContext, MethodHandler, MethodRegistry } from '../methods';
import { resolvePeople } from '../people/sources';
import { Campaigns } from './campaigns';
import type { CampaignError } from './campaigns';
import { campaignReport } from './report';
import type { CampaignRow } from './rules';

const NOT_FOUND = () => rpcErr(ErrorCode.NOT_FOUND, 'Campanha não encontrada.');
const refused = (r: CampaignError): RpcResponse => rpcErr(r.code, r.message);
const viewOf = (ctx: MethodContext, box: Campaigns, id: string) => box.view(box.find(id)!, ctx.campaigns?.waitingOf(id) ?? null);

/** A conta de que a campanha sai: a pedida, se já rodou um job aqui, ou a ativa na aba. */
async function accountOf(ctx: MethodContext, handle: string | undefined): Promise<{ id: string } | RpcResponse> {
  if (handle !== undefined) {
    const rows = ctx.store.db.sql.prepare('SELECT id FROM accounts WHERE lower(username) = ?').all(handle) as { id: string }[];
    return rows.length === 1 ? rows[0]! : rpcErr(ErrorCode.NOT_FOUND, 'Nenhuma conta do usuário com este handle rodou um job aqui ainda.');
  }
  const r = await igStatus({}, ctx);
  if (!r.ok) return r;
  const s = igStatusResultSchema.safeParse(r.result).data;
  if (s?.extensionConnected !== true) return rpcErr(ErrorCode.EXTENSION_NOT_CONNECTED, 'Sem a extensão não dá para saber a conta ativa: conecte-a, ou diga a conta.');
  if (!s.account) return rpcErr(ErrorCode.ACCOUNT_UNKNOWN, 'Não deu para ler a conta ativa na aba: diga de que conta a campanha sai.');
  const id = ctx.store.upsertAccount(s.account.id, s.account.handle);
  return id === null ? rpcErr(ErrorCode.ACCOUNT_UNKNOWN, 'A conta ativa veio fora do formato.') : { id };
}

/** Os leads pedidos, sem repetir. null = a lista do filtro não existe; um texto = o que está errado. */
function leadsOf(store: Store, target: LeadTarget): string[] | null | string {
  if ('ids' in target) return target.ids;
  if ('filter' in target) return searchLeads(store, target.filter);
  const r = resolvePeople(store, { handles: target.handles });
  if ('error' in r) return [];
  const ids = r.people.flatMap((p) => (p.id === null ? [] : [p.id]));
  return ids.length < r.people.length ? 'Algum destes handles não é de alguém do banco, ou é de mais de uma pessoa: use os ids de list_leads.' : [...new Set(ids)];
}

const create: MethodHandler = async (params, ctx) => {
  const p = parseParams(campaignCreateParamsSchema, params);
  if (!p.ok) return p.error;
  const leads = leadsOf(ctx.store, p.data.target);
  if (leads === null) return rpcErr(ErrorCode.NOT_FOUND, 'Lista de leads não encontrada.');
  if (typeof leads === 'string') return rpcErr(ErrorCode.NOT_FOUND, leads);
  const account = await accountOf(ctx, p.data.account);
  if (!('id' in account)) return account;
  const box = new Campaigns(ctx.store);
  const r = box.create({ name: p.data.name, baseText: p.data.baseText, leads, warmup: p.data.warmup, days: p.data.days, accountId: account.id });
  if (!r.ok) return refused(r);
  ctx.campaigns?.kick();
  return rpcOk({ campaign: viewOf(ctx, box, r.campaign.id), leftOut: r.leftOut, failures: r.failures });
};

/** Um método sobre uma campanha que existe. */
function onCampaign<T extends { campaign: string }>(parse: (params: unknown) => { ok: true; data: T } | { ok: false; error: RpcResponse }, fn: (box: Campaigns, c: CampaignRow, p: T, ctx: MethodContext) => RpcResponse): MethodHandler {
  return (params, ctx) => {
    const p = parse(params);
    if (!p.ok) return p.error;
    const box = new Campaigns(ctx.store);
    const c = box.find(p.data.campaign);
    return c === null ? NOT_FOUND() : fn(box, c, p.data, ctx);
  };
}

/** Os follow-ups de uma campanha: da mesma conta, sem perguntar nada à aba. */
const followUp = onCampaign((x) => parseParams(campaignFollowUpParamsSchema, x), (box, c, p, ctx) => {
  const r = box.followUp(c, p);
  if (!r.ok) return refused(r);
  ctx.campaigns?.kick();
  return rpcOk({ campaign: viewOf(ctx, box, r.campaign.id), leftOut: r.leftOut, failures: r.failures });
});

const write = onCampaign((x) => parseParams(campaignWriteParamsSchema, x), (box, c, p, ctx) => {
  const r = box.writeAll(c, p.messages);
  // Um texto trocado derruba a aprovação: o job que ia enviá-lo para.
  ctx.campaigns?.release();
  return rpcOk({ campaign: viewOf(ctx, box, c.id), ...r });
});

const approve = onCampaign((x) => parseParams(campaignApproveParamsSchema, x), (box, c, p, ctx) => {
  const r = box.approve(c, p);
  if (!r.ok) return refused(r);
  ctx.campaigns?.kick();
  const { approved, already, failed, failures } = r;
  return rpcOk({ campaign: viewOf(ctx, box, c.id), approved, already, failed, failures });
});

const get = onCampaign((x) => parseParams(campaignGetParamsSchema, x), (box, c, p, ctx) =>
  rpcOk({ campaign: viewOf(ctx, box, c.id), ...(p.show === undefined ? { entries: [], total: 0, review: null } : box.page(c, p.show, p.offset, p.limit)) }));

const list: MethodHandler = (params, ctx) => {
  const p = parseParams(noParamsSchema, params);
  if (!p.ok) return p.error;
  const box = new Campaigns(ctx.store);
  return rpcOk({ campaigns: box.list().map((c) => box.view(c, ctx.campaigns?.waitingOf(c.id) ?? null)) });
};

const report: MethodHandler = (params, ctx) => {
  const p = parseParams(campaignReportParamsSchema, params);
  if (!p.ok) return p.error;
  const c = p.data.campaign === undefined ? null : new Campaigns(ctx.store).find(p.data.campaign);
  return p.data.campaign !== undefined && c === null ? NOT_FOUND() : rpcOk(campaignReport(ctx.store, c, p.data.rows));
};

const pause = onCampaign((x) => parseParams(campaignPauseParamsSchema, x), (box, c, p, ctx) => {
  if (c.status === 'done') return rpcErr(ErrorCode.WRONG_STATUS, 'A campanha já acabou.');
  if (p.end === true) box.end(c.id, 'ENDED');
  else box.pause(c.id, 'USER');
  ctx.campaigns?.release();
  return rpcOk({ campaign: viewOf(ctx, box, c.id) });
});

const resume = onCampaign((x) => parseParams(campaignResumeParamsSchema, x), (box, c, _p, ctx) => {
  if (c.status === 'done' || ctx.store.now() >= c.deadline) return rpcErr(ErrorCode.WRONG_STATUS, 'A campanha já acabou: crie outra para quem ficou de fora.');
  const b = ctx.breaker.status();
  if (b.open) return rpcErr(ErrorCode.BLOCKED, 'Disjuntor aberto (' + b.code + '): nenhuma campanha volta até o prazo.', { retryAt: b.closesAt });
  box.resume(c.id);
  ctx.campaigns?.kick();
  return rpcOk({ campaign: viewOf(ctx, box, c.id) });
});

export function registerCampaignMethods(registry: MethodRegistry): MethodRegistry {
  return registry
    .register(Method.campaign_create, create)
    .register(Method.campaign_follow_up, followUp)
    .register(Method.campaign_write, write)
    .register(Method.campaign_approve, approve)
    .register(Method.campaign_get, get)
    .register(Method.campaign_list, list)
    .register(Method.campaign_report, report)
    .register(Method.campaign_pause, pause)
    .register(Method.campaign_resume, resume);
}

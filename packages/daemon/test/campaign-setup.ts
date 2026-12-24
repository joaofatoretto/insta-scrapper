// O daemon de verdade, a aba simulada e o relógio falso, com leads inventados: o que os testes das campanhas (sessão 6.2) e dos follow-ups (sessão 6.5) usam.
import { Method } from '@insta/shared';
import type { CampaignEntryStatus, CampaignGetResult, CampaignView } from '@insta/shared';
import { Leads } from '../src/index';
import type { GovernorConfig, JobType } from '../src/index';
import { FakeClock, connectFakeExtension, rpcCall, seededRng, startTestDaemon, testGovernorConfig } from '../src/testing';
import { tempDir, teardown } from './comments-setup';
import { FakeOutboundTab } from './fake-outbound-tab';
import { user } from './ig-builders';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const BASE = 'Oi {nome}! Vi seu trabalho e queria te mostrar uma ideia.';
const closers: (() => Promise<void>)[] = [];
/** No fim de cada teste. */
export async function closeAll(): Promise<void> {
  for (const c of closers.splice(0).reverse()) await c();
  await teardown();
}

const NAMES = ['ana', 'bia', 'caio', 'davi', 'eva', 'fabio', 'gil', 'hugo'];
export const lead = (i: number) => ({ id: String(2_000_000_010 + i), username: NAMES[i]! + '_exemplo', fullName: NAMES[i]![0]!.toUpperCase() + NAMES[i]!.slice(1) + ' Exemplo' });
const TOPICS = ['cerâmica', 'violão', 'bordado', 'marcenaria', 'jardinagem', 'aquarela', 'panificação', 'fotografia'];
export const textOf = (i: number) => 'Oi, ' + lead(i).fullName.split(' ')[0] + '! Adorei seus vídeos de ' + TOPICS[i] + '. Posso te mostrar uma ideia?';

export interface Opts { config?: (c: GovernorConfig) => void; clock?: FakeClock; dirs?: { configDir: string; dataDir: string }; people?: number; jobTypes?: JobType<any>[]; seed?: number }

export async function setup(tab = new FakeOutboundTab(), opts: Opts = {}) {
  const clock = opts.clock ?? new FakeClock();
  const dirs = opts.dirs ?? { configDir: tempDir(), dataDir: tempDir() };
  const governorConfig = testGovernorConfig();
  opts.config?.(governorConfig);
  const td = await startTestDaemon({ ...dirs, governorConfig, clock, rng: seededRng(opts.seed ?? 7), ...(opts.jobTypes ? { jobTypes: opts.jobTypes } : {}) });
  const { store } = td.daemon;
  const leads = new Leads(store);
  for (let i = 0; i < (opts.people ?? 3); i++) {
    const p = lead(i);
    tab.handles[p.username] = p.id;
    if (store.getUser(p.id) !== null) continue;
    store.upsertUser(user(p.id, p.username, { fullName: p.fullName }));
    leads.save(p.id, { interaction: 'manual' });
    leads.addToList(p.id, leads.list('Lista')!);
  }
  const close = async () => {
    const i = closers.indexOf(close);
    if (i < 0) return;
    closers.splice(i, 1);
    await td.close();
  };
  closers.push(close);
  await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  return { td, tab, clock, dirs, store, leads, close };
}
export type S = Awaited<ReturnType<typeof setup>>;

export const rpc = async (s: S, method: string, params: unknown = {}): Promise<any> => (await rpcCall(s.td.port, s.td.token, method, params)).json;
export async function ok(s: S, method: string, params: unknown = {}): Promise<any> {
  const r = await rpc(s, method, params);
  if (!r.ok) throw new Error(method + ': ' + r.error.code + ' ' + r.error.message);
  return r.result;
}
export const code = async (s: S, method: string, params: unknown = {}): Promise<string> => (await rpc(s, method, params)).error?.code ?? 'ok';
export const create = (s: S, more: Record<string, unknown> = {}) => ok(s, Method.campaign_create, { name: 'Teste', baseText: BASE, target: { filter: { list: 'Lista' } }, ...more });
export const write = (s: S, who: number[], campaign = 'Teste', text = textOf) => ok(s, Method.campaign_write, { campaign, messages: who.map((i) => ({ lead: lead(i).id, text: text(i) })) });
export const page = (s: S, show: CampaignEntryStatus = 'draft', more: Record<string, unknown> = {}): Promise<CampaignGetResult> => ok(s, Method.campaign_get, { campaign: 'Teste', show, ...more });
export const view = async (s: S, campaign = 'Teste'): Promise<CampaignView> => (await ok(s, Method.campaign_get, { campaign })).campaign;
/** O que o usuário faz: vê os rascunhos e diz que sim. */
export async function approveAll(s: S, campaign = 'Teste') {
  const { review } = await page(s, 'draft', { campaign, limit: 30 });
  return ok(s, Method.campaign_approve, { campaign, reviews: [review], select: { all: true }, by: 'usuário de teste', via: 'chat' });
}
export async function ready(s: S, who: number[], more: Record<string, unknown> = {}) {
  await create(s, more);
  await write(s, who);
  await approveAll(s);
}

/** Espera (tempo real) a fila parar: nada rodando nem à espera da vez. */
export async function settle(s: S): Promise<void> {
  let quiet = 0;
  for (let i = 0; i < 4_000 && quiet < 3; i++) {
    await new Promise((r) => setTimeout(r, 1));
    quiet = s.td.daemon.jobs.runningId === null && s.td.daemon.jobs.list({ status: 'queued', limit: 1 }).length === 0 ? quiet + 1 : 0;
  }
}
/** Anda o relógio, minuto a minuto, até a condição valer ou o tempo acabar; true = valeu. */
export async function pass(s: S, ms: number, cond: () => boolean = () => false, step = MIN): Promise<boolean> {
  for (const end = s.clock.now() + ms; s.clock.now() < end; ) {
    await settle(s);
    if (cond()) return true;
    await s.clock.advance(Math.min(step, end - s.clock.now()));
  }
  await settle(s);
  return cond();
}
export const sentTo = (s: S) => s.tab.to.map((h) => h.split('_')[0]);
export const sentAt = (s: S) => (s.td.daemon.db.sql.prepare("SELECT sent_at AS at FROM messages WHERE status = 'sent' ORDER BY sent_at").all() as { at: number }[]).map((r) => r.at);
export const jobsOf = (s: S, type: string) => s.td.daemon.jobs.list({ limit: 1_000 }).filter((j) => j.type === type);

// Inbox e respostas (sessão 6.3) com o daemon de verdade e a aba simulada: a lista, as respostas ligadas aos leads e às campanhas, as conversas não lidas, a
// supressão, a privacidade do que se leu e a retenção. Pessoas, ids e textos inventados.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, Method } from '@insta/shared';
import type { InboxGetResult, ThreadGetResult } from '@insta/shared';
import { Leads, Outbox, runRetention, suppress, suppressionOf } from '../src/index';
import type { GovernorConfig, JobRecord } from '../src/index';
import { FakeClock, TEST_ACCOUNT, TEST_ACCOUNT_B, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import { tempDir, teardown, until } from './comments-setup';
import { FakeInbox } from './fake-inbox';
import type { FakeMessage, FakeThread } from './fake-inbox';
import { FakeOutboundTab, OTHER, PERSON } from './fake-outbound-tab';
import { user } from './ig-builders';

vi.setConfig({ testTimeout: 30_000 });
const MIN = 60_000;
const DAY = 86_400_000;
const STRANGER = { id: '2000000003', username: 'pessoa_estranha' };
const SECRET = 'segredo inventado de outra pessoa';
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await teardown();
});

async function setup(config: (c: GovernorConfig) => void = () => {}) {
  const governorConfig = testGovernorConfig();
  config(governorConfig);
  const clock = new FakeClock();
  const dirs = { configDir: tempDir(), dataDir: tempDir() };
  const logs: string[] = [];
  const tab = new FakeOutboundTab();
  const inbox = new FakeInbox(tab);
  const td = await startTestDaemon({ ...dirs, governorConfig, clock, logger: (m: string) => void logs.push(m) });
  closers.push(() => td.close());
  const { store } = td.daemon;
  const leads = new Leads(store);
  for (const p of [PERSON, OTHER]) {
    store.upsertUser(user(p.id, p.username));
    leads.save(p.id, { interaction: 'manual' });
  }
  await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  return { td, tab, inbox, clock, dirs, store, leads, logs };
}
type S = Awaited<ReturnType<typeof setup>>;

const rpc = async (s: S, method: string, params: unknown = {}): Promise<any> => (await rpcCall(s.td.port, s.td.token, method, params)).json;
async function ok(s: S, method: string, params: unknown = {}): Promise<any> {
  const r = await rpc(s, method, params);
  if (!r.ok) throw new Error(method + ': ' + r.error.code + ' ' + r.error.message);
  return r.result;
}
async function finish(s: S, id: string): Promise<JobRecord> {
  const get = () => s.td.daemon.jobs.get(id)!;
  await until(() => ['done', 'failed', 'paused'].includes(get().status), () => 'fim (está ' + get().status + ')');
  return get();
}
async function check(s: S, requests = false): Promise<InboxGetResult & { job: JobRecord }> {
  const r = s.td.daemon.jobs.start('inbox', { requests });
  if (!r.ok) throw new Error(r.code);
  const job = await finish(s, r.job.id);
  if (job.status !== 'done') throw new Error('job: ' + job.errorCode);
  return { ...(await ok(s, Method.inbox_get, { job: job.id })), job };
}
/** Lê uma conversa; o código, se o job falhou. */
async function read(s: S, target: unknown, allowUnread = false, limit = 20): Promise<ThreadGetResult | string> {
  const { job } = await ok(s, Method.thread_start, { target, allowUnread, limit });
  const end = await finish(s, job.id);
  return end.status === 'done' ? ok(s, Method.thread_get, { job: job.id }) : end.errorCode!;
}
const me = (at: number, text = 'Oi! Posso te mostrar uma ideia?'): FakeMessage => ({ from: TEST_ACCOUNT.id, text, at });
const them = (p: { id: string }, at: number, text = 'Oi, pode sim'): FakeMessage => ({ from: p.id, text, at });
const thread = (p: typeof PERSON, messages: FakeMessage[], more: Partial<FakeThread> = {}): FakeThread => ({ id: '8' + p.id, user: p, messages, readUntil: messages.at(-1)!.at, ...more });
/** Uma DM que saiu daqui. */
function sent(s: S, p: typeof PERSON, at = s.clock.now()): string {
  const m = new Outbox(s.store).create({ kind: 'dm', userId: p.id, handle: p.username, text: 'Enviada para ' + p.username });
  s.td.daemon.db.sql.prepare("UPDATE messages SET status = 'sent', sent_at = ?, account_id = ?, thread_id = ? WHERE id = ?").run(at, TEST_ACCOUNT.id, '8' + p.id, m.id);
  s.leads.markContacted(p.id, 'DM enviada');
  return m.id;
}
const rows = (s: S) => s.td.daemon.db.sql.prepare('SELECT user_id, account_id, thread_id, first_at, last_at FROM dm_replies ORDER BY user_id').all();
const of = (r: InboxGetResult, p: { id: string }) => r.conversations.find((c) => c.people[0]?.id === p.id);

describe('check_inbox', () => {
  it('lista as conversas e as solicitações sem abrir nenhuma: quem, a última mensagem cortada, a hora e se está não lida', async () => {
    const s = await setup();
    const t = s.clock.now();
    s.inbox.threads = [
      thread(PERSON, [me(t - 3 * MIN)]), thread(STRANGER, [them(STRANGER, t - MIN, 'x'.repeat(500))], { readUntil: 0 }),
      thread(OTHER, [them(OTHER, t - 2 * MIN, null as never)], { box: 'hidden', readUntil: 0 }),
    ];
    s.inbox.threads[2]!.messages[0] = { from: OTHER.id, text: '', at: t - 2 * MIN, type: 'MESSAGE_INLINE_SHARE', content: 'SlideMessageXMAContent' };
    const r = await check(s, true);
    expect(r.conversations.map((c) => [c.people[0]!.handle, c.box, c.unread, c.last!.from])).toEqual([
      [STRANGER.username, 'inbox', true, 'them'], [OTHER.username, 'hidden', true, 'them'], [PERSON.username, 'inbox', false, 'me'],
    ]);
    expect(r.conversations[0]!.last).toMatchObject({ cut: true, at: t - MIN });
    expect(r.conversations[0]!.last!.text!.length).toBeLessThanOrEqual(120);
    expect(r.conversations[0]).toMatchObject({ lead: null, messaged: false, reply: null });
    expect(r.conversations[1]!.last).toMatchObject({ kind: 'media', text: null, contentType: 'MESSAGE_INLINE_SHARE' });
    expect(r.conversations[2]!.lead).toMatchObject({ id: PERSON.id, status: 'novo' });
    expect(r.boxes.map((b) => [b.box, b.conversations, b.unread])).toEqual([['inbox', 2, 1], ['requests', 0, 0], ['hidden', 1, 1]]);
    expect(s.tab.of('navigate').map((p) => new URL(p.url).pathname)).toEqual(['/direct/inbox/', '/direct/requests/']);
    expect(s.inbox.opened).toEqual([]);
    expect(r.job.summary).toMatchObject({ conversations: 3, unread: 2, replies: 0, warnings: 0 });
  });

  it('a aba foi parar numa conversa, ou a lista não veio: nada é lido', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [me(1)])];
    s.tab.before = (m) => void (m === 'ig_status' ? 0 : m === 'net_responses' && s.tab.url.endsWith('/inbox/') && (s.tab.url = 'https://www.instagram.com/direct/t/8000000000000001/'));
    await expect(check(s)).rejects.toThrow('WRONG_PAGE');
    s.tab.before = null;
    s.tab.pages = () => [];
    await expect(check(s)).rejects.toThrow('INBOX_UNAVAILABLE');
  });

  it('as conversas de outra conta não valem: nada é gravado', async () => {
    const s = await setup();
    sent(s, PERSON, 1_000);
    s.inbox.threads = [thread(PERSON, [them(PERSON, 2_000)])];
    s.inbox.viewerId = TEST_ACCOUNT_B.id;
    await expect(check(s)).rejects.toThrow('ACCOUNT_CHANGED');
    expect([rows(s), s.leads.status(PERSON.id)]).toEqual([[], 'contatado']);
  });
});

describe('respostas', () => {
  it('a resposta de um lead o move para respondeu, uma vez, com a conversa ainda não lida', async () => {
    const s = await setup();
    const t = s.clock.now();
    sent(s, PERSON, t);
    s.inbox.threads = [thread(PERSON, [me(t + 1), them(PERSON, t + MIN)], { readUntil: t + 1 })];
    const first = of(await check(s), PERSON)!;
    expect(first).toMatchObject({ unread: true, lead: { status: 'respondeu' }, reply: { at: t + MIN, isNew: true, cancelled: 0 } });
    expect(s.leads.get(PERSON.id)!.history.at(-1)).toMatchObject({ from_status: 'contatado', to_status: 'respondeu' });
    expect(rows(s)).toEqual([{ user_id: PERSON.id, account_id: TEST_ACCOUNT.id, thread_id: '8' + PERSON.id, first_at: t + MIN, last_at: t + MIN }]);
    // Continua nova até uma tool a mostrar.
    expect(of(await check(s), PERSON)!.reply).toMatchObject({ isNew: true });
    await ok(s, Method.inbox_shown, { shown: [{ conversation: first.conversation, replyAt: first.reply!.at }] });
    expect(of(await check(s), PERSON)!.reply).toMatchObject({ isNew: false });
    expect(s.leads.get(PERSON.id)!.history.filter((h) => h.to_status === 'respondeu')).toHaveLength(1);
    s.inbox.threads[0]!.messages.push(them(PERSON, t + 2 * MIN));
    expect(of(await check(s), PERSON)!.reply).toMatchObject({ isNew: true, at: t + 2 * MIN });
    expect(rows(s)).toMatchObject([{ first_at: t + MIN, last_at: t + 2 * MIN }]);
    expect(s.inbox.opened).toEqual([]);
  });

  it('uma resposta que ninguém viu aparece mesmo depois de a conversa sair da lista', async () => {
    const s = await setup();
    sent(s, PERSON, 1_000);
    s.inbox.threads = [thread(PERSON, [them(PERSON, 2_000)])];
    expect((await check(s)).missed).toEqual([]);
    s.inbox.threads = [];
    const { missed } = await check(s);
    expect(missed).toMatchObject([{ id: PERSON.id, handle: PERSON.username, lead: 'respondeu', at: 2_000 }]);
    await ok(s, Method.inbox_shown, { shown: [{ conversation: missed[0]!.conversation, replyAt: 2_000 }] });
    expect((await check(s)).missed).toEqual([]);
  });

  it('com o relógio daqui adiantado, uma resposta rápida ainda conta', async () => {
    const s = await setup();
    const t = s.clock.now();
    sent(s, PERSON, t);
    s.inbox.threads = [thread(PERSON, [them(PERSON, t - DAY), me(t - 30_000), them(PERSON, t - 20_000)])];
    expect(of(await check(s), PERSON)!.reply).toMatchObject({ at: t - 20_000 });
    expect(rows(s)).toMatchObject([{ first_at: t - 20_000 }]);
  });

  it('vale também para a mensagem que o usuário mandou por fora, vista só nas mensagens que vêm com a lista', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [me(1_000), them(PERSON, 2_000), me(3_000)])];
    expect(of(await check(s), PERSON)).toMatchObject({ lead: { status: 'respondeu' }, reply: { at: 2_000 } });
  });

  it('não é resposta: quem escreveu primeiro, um aviso do Instagram, o que é de antes da DM, e quem não é lead', async () => {
    const s = await setup();
    const t = s.clock.now();
    sent(s, OTHER, t);
    s.inbox.threads = [
      thread(PERSON, [them(PERSON, t)]),
      thread(OTHER, [them(OTHER, t - DAY), me(t + 1), { from: OTHER.id, text: null, at: t + 2, content: 'SlideMessageAdminText' }]),
      thread(STRANGER, [me(t), them(STRANGER, t + 1)]),
    ];
    // Uma conversa antiga, com resposta, de antes da DM que saiu daqui.
    s.inbox.threads[1]!.messages.unshift(me(t - 2 * DAY));
    // A conversa de OTHER já existia: a primeira mensagem da conta é a que conta.
    const r = await check(s);
    expect(r.conversations.map((c) => c.reply)).toEqual([null, null, null]);
    expect([s.leads.status(PERSON.id), s.leads.status(OTHER.id), rows(s)]).toEqual(['novo', 'contatado', []]);
  });

  it('quem não é lead mas recebeu uma DM daqui também conta; virar lead depois o põe em respondeu', async () => {
    const s = await setup();
    s.store.upsertUser(user(STRANGER.id, STRANGER.username));
    sent(s, STRANGER, 1_000);
    s.inbox.threads = [thread(STRANGER, [them(STRANGER, 2_000)])];
    expect(of(await check(s), STRANGER)).toMatchObject({ lead: null, messaged: true, reply: { isNew: true } });
    s.leads.save(STRANGER.id, { interaction: 'manual' });
    expect(of(await check(s), STRANGER)).toMatchObject({ lead: { status: 'respondeu' }, reply: { at: 2_000 } });
  });

  it('um descartado continua descartado, com a resposta no histórico; quem converteu não volta', async () => {
    const s = await setup();
    for (const p of [PERSON, OTHER]) sent(s, p, 1_000);
    s.leads.setStatus(PERSON.id, 'descartado', 'não serve');
    s.leads.setStatus(OTHER.id, 'convertido', 'comprou');
    s.inbox.threads = [PERSON, OTHER].map((p) => thread(p, [them(p, 2_000)]));
    await check(s);
    expect([s.leads.status(PERSON.id), s.leads.contactReached(PERSON.id), s.leads.status(OTHER.id)]).toEqual(['descartado', 'respondeu', 'convertido']);
  });

  it('uma correção do usuário vale: a resposta de antes dela não volta a contar, a de depois sim', async () => {
    const s = await setup();
    const t = s.clock.now();
    sent(s, PERSON, t);
    s.inbox.threads = [thread(PERSON, [them(PERSON, t + 1)])];
    await check(s);
    await s.clock.advance(MIN);
    s.leads.setStatus(PERSON.id, 'contatado', 'era engano', { correction: true });
    expect(of(await check(s), PERSON)!.reply).toBeNull();
    expect(s.leads.status(PERSON.id)).toBe('contatado');
    s.inbox.threads[0]!.messages.push(them(PERSON, s.clock.now() + 1));
    await check(s);
    expect(s.leads.status(PERSON.id)).toBe('respondeu');
  });

  it('cancela o que esperava por ela em qualquer campanha, e nada mais sai: nem um follow-up', async () => {
    const s = await setup();
    const t = s.clock.now();
    await ok(s, Method.campaign_create, { name: 'Um', baseText: 'Oi! Queria te mostrar uma ideia.', target: { ids: [PERSON.id, OTHER.id] } });
    await ok(s, Method.campaign_write, { campaign: 'Um', messages: [{ lead: PERSON.id, text: 'Oi! Adorei sua cerâmica, posso te mostrar uma ideia?' }] });
    const db = s.td.daemon.db.sql;
    const first = (db.prepare('SELECT message_id AS id FROM campaign_entries WHERE user_id = ?').get(PERSON.id) as { id: string }).id;
    await ok(s, Method.campaign_pause, { campaign: 'Um' });
    // A primeira já tinha saído, e um follow-up (como a 6.5 vai criar) está aprovado.
    db.prepare("UPDATE messages SET status = 'sent', sent_at = ?, account_id = ? WHERE id = ?").run(t, TEST_ACCOUNT.id, first);
    s.leads.markContacted(PERSON.id, 'DM enviada');
    const box = new Outbox(s.store);
    const next = box.create({ kind: 'dm', userId: PERSON.id, handle: PERSON.username, text: 'Oi de novo! Viu minha mensagem?', fresh: true });
    const c = db.prepare('SELECT id FROM campaigns').get() as { id: string };
    db.prepare("INSERT INTO campaign_entries (campaign_id, user_id, kind, message_id, created_at) VALUES (?, ?, 'follow_up', ?, ?)").run(c.id, PERSON.id, next.id, t);
    db.prepare("UPDATE messages SET status = 'approved' WHERE id = ?").run(next.id);
    const loose = box.create({ kind: 'dm', userId: PERSON.id, handle: PERSON.username, text: 'Resposta que o usuário está escrevendo' });
    // OTHER ainda não tem texto, e o usuário já tinha falado com ela por fora.
    s.inbox.threads = [thread(PERSON, [me(t), them(PERSON, t + 1)]), thread(OTHER, [me(t), them(OTHER, t + 1)])];
    const r = await check(s);
    expect([of(r, PERSON)!.reply!.cancelled, of(r, OTHER)!.reply!.cancelled]).toEqual([1, 1]);
    expect([box.get(first)!.status, box.get(next.id)!.status, box.get(next.id)!.code, box.get(loose.id)!.status]).toEqual(['sent', 'cancelled', ErrorCode.REPLIED, 'draft']);
    const view = (await ok(s, Method.campaign_get, { campaign: 'Um' })).campaign;
    expect(view.codes).toEqual({ REPLIED: 2 });
    // Mesmo que algo ainda estivesse aprovado, a conferência de antes do clique recusa.
    db.prepare("UPDATE messages SET status = 'approved' WHERE id = ?").run(next.id);
    db.prepare("INSERT INTO message_approvals (message_id, user_id, text, approved_by, approved_at) VALUES (?, ?, ?, 'teste', ?)").run(next.id, PERSON.id, next.text, t);
    db.prepare("UPDATE campaigns SET status = 'active'").run();
    expect(box.refusal(next.id, { text: next.text!, personId: PERSON.id })?.code).toBe(ErrorCode.REPLIED);
  });
});

describe('com a fila andando', () => {
  it('a resposta vista tira da fila o envio que esperava a vez: nada sai, e a leitura termina', async () => {
    const s = await setup();
    const t = s.clock.now();
    await ok(s, Method.campaign_create, { name: 'Um', baseText: 'Oi! Queria te mostrar uma ideia.', target: { ids: [PERSON.id] } });
    await ok(s, Method.campaign_write, { campaign: 'Um', messages: [{ lead: PERSON.id, text: 'Oi! Adorei sua cerâmica, posso te mostrar uma ideia?' }] });
    s.inbox.threads = [thread(PERSON, [me(t - DAY), them(PERSON, t - MIN)])];
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    s.tab.before = (m) => (m === 'navigate' ? held : undefined);
    const started = s.td.daemon.jobs.start('inbox', { requests: false });
    if (!started.ok) throw new Error(started.code);
    const { review } = await ok(s, Method.campaign_get, { campaign: 'Um', show: 'draft' });
    await ok(s, Method.campaign_approve, { campaign: 'Um', reviews: [review], select: { all: true }, by: 'usuário de teste', via: 'chat' });
    const queued = () => s.td.daemon.jobs.list({ limit: 10 }).find((j) => j.type === 'outbound');
    await until(() => queued()?.status === 'queued', () => 'envio na fila');
    release();
    expect((await finish(s, started.job.id)).status).toBe('done');
    await until(() => queued()!.status === 'cancelled', () => 'envio cancelado (está ' + queued()!.status + ')');
    expect(s.tab.delivered).toEqual([]);
    expect((await ok(s, Method.campaign_get, { campaign: 'Um' })).campaign.codes).toEqual({ REPLIED: 1 });
  });

  it('sem orçamento para as solicitações, o job espera e termina com elas, sem reabrir o inbox; o que saiu da memória é dito', async () => {
    const s = await setup((c) => Object.assign(c.classes.page_view, { perHour: 1 }));
    s.inbox.threads = [thread(PERSON, [me(1_000)])];
    const r = s.td.daemon.jobs.start('inbox', { requests: true });
    if (!r.ok) throw new Error(r.code);
    await until(() => s.td.daemon.jobs.get(r.job.id)!.status === 'waiting', () => 'waiting');
    await s.clock.advance(61 * MIN);
    expect(await finish(s, r.job.id)).toMatchObject({ status: 'done', summary: { conversations: 1, partial: true } });
    expect((await ok(s, Method.inbox_get, { job: r.job.id })).boxes.map((b: { box: string }) => b.box)).toEqual(['requests', 'hidden']);
    expect(s.tab.of('navigate').map((p) => new URL(p.url).pathname)).toEqual(['/direct/inbox/', '/direct/requests/']);
  });
});

describe('read_thread', () => {
  it('uma conversa lida: as últimas mensagens, sem abrir', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [me(1_000), them(PERSON, 2_000), me(3_000, 'y'.repeat(1_500))])];
    const c = of(await check(s), PERSON)!.conversation;
    const r = (await read(s, { conversation: c })) as ThreadGetResult;
    expect(r.messages.map((m) => [m.from, m.at, m.cut])).toEqual([['me', 1_000, false], ['them', 2_000, false], ['me', 3_000, true]]);
    expect(r).toMatchObject({ opened: false, hasOlder: false, conversation: { conversation: c, unread: false, lead: { status: 'respondeu' } } });
    const last = (await read(s, { handle: PERSON.username }, false, 1)) as ThreadGetResult;
    expect([last.messages.length, last.hasOlder]).toEqual([1, true]);
    expect(s.inbox.opened).toEqual([]);
  });

  it('não lida: THREAD_UNREAD, sem abrir nem mostrar nada; com a autorização, o texto vem com a lista e ela continua não lida', async () => {
    const s = await setup();
    s.inbox.threads = [thread(STRANGER, [them(STRANGER, 1_000, SECRET)], { readUntil: 0 })];
    const target = { conversation: of(await check(s), STRANGER)!.conversation };
    expect(await read(s, target)).toBe(ErrorCode.THREAD_UNREAD);
    expect(s.inbox.opened).toEqual([]);
    expect(await read(s, target, true)).toMatchObject({ opened: false, messages: [{ text: SECRET }], conversation: { unread: true } });
    expect([s.inbox.opened, s.inbox.threads[0]!.readUntil]).toEqual([[], 0]);
  });

  it('sem as mensagens na lista: só abre com a autorização, também a que está lida, e a aba volta ao inbox', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [me(1_000), them(PERSON, 2_000)], { far: true })];
    expect(await read(s, { userId: PERSON.id })).toBe(ErrorCode.THREAD_UNREAD);
    expect(s.inbox.opened).toEqual([]);
    expect(await read(s, { userId: PERSON.id }, true)).toMatchObject({ opened: true, conversation: { unread: false } });
    s.inbox.threads[0]!.messages.push(them(PERSON, 3_000));
    expect(await read(s, { userId: PERSON.id }, true)).toMatchObject({ opened: true, conversation: { unread: true } });
    expect(s.inbox.opened).toHaveLength(2);
    expect(new URL(s.tab.url).pathname).toBe('/direct/inbox/');
  });

  it('sem orçamento para voltar à lista, o job espera e volta sozinho; a leitura já vale', async () => {
    const s = await setup((c) => Object.assign(c.classes.page_view, { perHour: 2 }));
    s.inbox.threads = [thread(PERSON, [me(1_000)], { far: true })];
    const { job } = await ok(s, Method.thread_start, { target: { userId: PERSON.id }, allowUnread: true, limit: 5 });
    await until(() => s.td.daemon.jobs.get(job.id)!.status === 'waiting', () => 'waiting');
    expect(await ok(s, Method.thread_get, { job: job.id })).toMatchObject({ opened: true, messages: [{ from: 'me' }] });
    expect(new URL(s.tab.url).pathname).toMatch(/^\/direct\/t\//);
    expect(s.td.daemon.jobs.get(job.id)!.cursor).toEqual({ back: true, messages: 1, unread: false, code: null });
    await s.clock.advance(61 * MIN);
    await finish(s, job.id);
    expect(new URL(s.tab.url).pathname).toBe('/direct/inbox/');
  });

  it('aberta e sem dar certo: a aba volta à lista, e só então o job falha', async () => {
    const s = await setup((c) => Object.assign(c.classes.page_view, { perHour: 2 }));
    sent(s, PERSON, 1_000);
    s.inbox.threads = [thread(PERSON, [me(1_000)], { far: true })];
    const pages = s.tab.pages!;
    s.tab.pages = (url) => (url.includes('/direct/t/') ? [] : pages(url));
    const { job } = await ok(s, Method.thread_start, { target: { userId: PERSON.id }, allowUnread: true, limit: 5 });
    await until(() => s.td.daemon.jobs.get(job.id)!.status === 'waiting', () => 'waiting');
    await s.clock.advance(61 * MIN);
    expect((await finish(s, job.id)).errorCode).toBe(ErrorCode.INBOX_UNAVAILABLE);
    expect(new URL(s.tab.url).pathname).toBe('/direct/inbox/');
  });

  it('pelo handle, vale a conversa da conta ativa, nunca a que se viu noutra conta', async () => {
    const s = await setup();
    s.tab.account = TEST_ACCOUNT_B;
    s.inbox.viewerId = TEST_ACCOUNT_B.id;
    s.inbox.threads = [thread(PERSON, [them(PERSON, 1_000, 'na conta B')], { id: '8000000099' })];
    await check(s);
    s.tab.account = TEST_ACCOUNT;
    s.inbox.viewerId = TEST_ACCOUNT.id;
    s.inbox.threads = [thread(PERSON, [them(PERSON, 2_000, 'na conta A')])];
    expect(await read(s, { userId: PERSON.id })).toMatchObject({ messages: [{ text: 'na conta A' }] });
  });

  it('pelo handle, a conversa que se viu nas solicitações é procurada lá', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [them(PERSON, 1_000)], { box: 'requests' })];
    const c = of(await check(s, true), PERSON)!.conversation;
    for (const target of [{ handle: PERSON.username }, { conversation: c }]) expect((await read(s, target, true) as ThreadGetResult).conversation).toMatchObject({ box: 'requests', conversation: c });
  });

  it('fora da lista não dá para saber se está lida: conta como não lida', async () => {
    const s = await setup();
    sent(s, PERSON, 1_000);
    s.inbox.threads = [thread(PERSON, [me(1_000)], { unlisted: true })];
    expect(await read(s, { handle: PERSON.username })).toBe(ErrorCode.THREAD_UNREAD);
    expect(s.inbox.opened).toEqual([]);
    expect(await read(s, { handle: PERSON.username }, true)).toMatchObject({ opened: true });
    // De um lead sem conversa nenhuma não há o que abrir.
    expect(await read(s, { userId: OTHER.id }, true)).toBe(ErrorCode.NOT_FOUND);
  });

  it('uma mensagem que chega entre a lista e a conversa também impede', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [me(1_000)])];
    const pages = s.tab.pages!;
    s.tab.pages = (url) => {
      const [list] = pages(url);
      s.inbox.threads[0]!.messages.push(them(PERSON, 2_000));
      return [list!, ...pages(url).slice(1)];
    };
    expect(await read(s, { userId: PERSON.id })).toBe(ErrorCode.THREAD_UNREAD);
  });

  it('pelo handle, só quem é lead ou recebeu uma DM daqui; a mesma pergunta acompanha o mesmo job', async () => {
    const s = await setup();
    s.store.upsertUser(user(STRANGER.id, STRANGER.username));
    for (const target of [{ handle: STRANGER.username }, { userId: STRANGER.id }, { conversation: 'c_000000000000' }]) {
      expect((await rpc(s, Method.thread_start, { target, allowUnread: true, limit: 5 })).error.code).toBe(ErrorCode.NOT_FOUND);
    }
    s.inbox.threads = [thread(PERSON, [me(1_000)])];
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    s.tab.before = (m) => (m === 'navigate' ? held : undefined);
    const start = (allowUnread: boolean) => ok(s, Method.thread_start, { target: { userId: PERSON.id }, allowUnread, limit: 5 });
    const [a, b, c] = [await start(false), await start(false), await start(true)];
    expect(b.job.id).toBe(a.job.id);
    expect(c.job.id).not.toBe(a.job.id);
    release();
    await finish(s, c.job.id);
  });
});

describe('privacidade', () => {
  it('de quem não é lead, nada fica no banco, nos arquivos, na auditoria nem no log; dos leads, nunca o texto', async () => {
    const s = await setup();
    sent(s, PERSON, 1_000);
    s.inbox.threads = [thread(STRANGER, [them(STRANGER, 1_000, SECRET)], { readUntil: 0 }), thread(PERSON, [them(PERSON, 2_000, 'frase privada do lead')])];
    const r = await check(s, true);
    await read(s, { conversation: of(r, STRANGER)!.conversation }, true);
    await read(s, { userId: PERSON.id });
    s.td.daemon.db.sql.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const files = (readdirSync(s.dirs.dataDir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
    expect(files.length).toBeGreaterThan(2);
    const all = [...files.map((f) => readFileSync(f).toString('latin1')), s.logs.join('\n')].join('\n');
    for (const x of [SECRET, STRANGER.id, STRANGER.username, 'frase privada do lead']) expect(all.includes(x), x).toBe(false);
    expect(s.td.daemon.jobs.list({ limit: 10 }).every((j) => s.td.daemon.jobs.items(j.id).length === 0)).toBe(true);
  });

  it('o que se leu some da memória depois de um tempo; só um job entrega leituras', async () => {
    const s = await setup();
    s.inbox.threads = [thread(PERSON, [me(1_000)])];
    const r = await check(s);
    await s.clock.advance(16 * MIN);
    expect((await rpc(s, Method.inbox_get, { job: r.job.id })).error.code).toBe(ErrorCode.NOT_FOUND);
    for (const m of ['inbox_seen', 'thread_seen', 'thread_target']) expect((await rpc(s, m, { fresh: true, pages: [], more: {} })).error.code).toBe(ErrorCode.FORBIDDEN);
  });

  it('a retenção apaga a hora da resposta junto com o lead, e ele volta como quem já respondeu', async () => {
    const s = await setup();
    sent(s, PERSON, 1_000);
    s.inbox.threads = [thread(PERSON, [them(PERSON, 2_000)])];
    await check(s);
    s.leads.setStatus(PERSON.id, 'descartado', 'disse não');
    await s.clock.advance(100 * DAY);
    runRetention(s.store, 90, true);
    expect([rows(s), s.leads.status(PERSON.id)]).toEqual([[], null]);
    s.store.upsertUser(user(PERSON.id, PERSON.username));
    s.leads.save(PERSON.id, { interaction: 'manual' });
    expect(s.leads.contactReached(PERSON.id)).toBe('respondeu');
  });
});

describe('supressão', () => {
  it('pôr alguém cancela tudo o que esperava por ela, também o avulso; tirar é por motivo', async () => {
    const s = await setup();
    await ok(s, Method.campaign_create, { name: 'Um', baseText: 'Oi! Queria te mostrar uma ideia.', target: { ids: [PERSON.id, OTHER.id] } });
    const box = new Outbox(s.store);
    const loose = box.create({ kind: 'dm', userId: PERSON.id, handle: PERSON.username, text: 'Avulsa' });
    box.approve(loose.id, 'Avulsa', 'teste', 'terminal');
    const r = await ok(s, Method.suppression_add, { target: { handle: PERSON.username }, reason: 'opt_out' });
    expect(r).toEqual({ userId: PERSON.id, handle: PERSON.username, lead: 'novo', reasons: ['opt_out'], cancelled: 2 });
    expect([box.get(loose.id)!.status, box.get(loose.id)!.code]).toEqual(['cancelled', ErrorCode.SUPPRESSED]);
    expect((await ok(s, Method.campaign_get, { campaign: 'Um' })).campaign).toMatchObject({ counts: { skipped: 1, to_write: 1 }, codes: { SUPPRESSED: 1 } });
    expect(await ok(s, Method.suppression_add, { target: { userId: PERSON.id }, reason: 'customer' })).toMatchObject({ reasons: ['customer', 'opt_out'], cancelled: 0 });
    expect(await ok(s, Method.suppression_remove, { target: { userId: PERSON.id }, reason: 'customer' })).toMatchObject({ reasons: ['opt_out'] });
    expect(await ok(s, Method.suppression_get, { target: { userId: OTHER.id } })).toMatchObject({ reasons: [] });
    expect(await ok(s, Method.suppression_remove, { target: { handle: PERSON.username } })).toMatchObject({ reasons: [] });
  });

  it('pela conversa, de quem não está no banco, fica só o id; um handle desconhecido vale por ele', async () => {
    const s = await setup();
    s.inbox.threads = [thread(STRANGER, [them(STRANGER, 1_000)])];
    const c = of(await check(s), STRANGER)!.conversation;
    expect(await ok(s, Method.suppression_add, { target: { conversation: c }, reason: 'opt_out' })).toMatchObject({ userId: STRANGER.id, handle: null, lead: null, reasons: ['opt_out'] });
    expect(suppressionOf(s.store, { userId: STRANGER.id })).toEqual(['opt_out']);
    expect(await ok(s, Method.suppression_add, { target: { handle: 'ninguem_conhece' }, reason: 'declined' })).toMatchObject({ userId: null, handle: 'ninguem_conhece', reasons: ['declined'] });
    expect(await ok(s, Method.suppression_remove, { target: { handle: 'ninguem_conhece' } })).toMatchObject({ reasons: [] });
  });

  it('dada pelo handle, vale também para quem o tem hoje, se o do banco está velho; tirar um handle de duas pessoas pede o id', async () => {
    const s = await setup();
    await ok(s, Method.suppression_add, { target: { handle: PERSON.username }, reason: 'opt_out' });
    // A leitura seguinte diz que o handle é hoje de outra pessoa.
    s.store.upsertUser(user(STRANGER.id, PERSON.username));
    expect(suppressionOf(s.store, { userId: STRANGER.id, handle: PERSON.username })).toEqual(['opt_out']);
    s.store.upsertUser(user(PERSON.id, 'pessoa_de_nome_novo'));
    expect([suppressionOf(s.store, { userId: STRANGER.id }), suppressionOf(s.store, { userId: PERSON.id })]).toEqual([['opt_out'], ['opt_out']]);
    s.store.upsertUser(user(OTHER.id, PERSON.username));
    for (const m of [Method.suppression_get, Method.suppression_remove]) expect((await rpc(s, m, { target: { handle: PERSON.username } })).error.code).toBe(ErrorCode.BAD_REQUEST);
  });

  it('tirar uma pessoa não libera outra que o banco conhece com o mesmo handle', async () => {
    const s = await setup();
    s.store.upsertUser(user(STRANGER.id, PERSON.username));
    suppress(s.store, { handle: PERSON.username }, 'opt_out');
    await ok(s, Method.suppression_remove, { target: { userId: PERSON.id } });
    expect(suppressionOf(s.store, { userId: STRANGER.id })).toEqual(['opt_out']);
  });
});

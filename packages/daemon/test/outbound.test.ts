// Mensagens a enviar (sessão 6.1): a aprovação, o envio que sai no máximo uma vez, a supressão, os orçamentos, a retenção, e os jobs 'outbound' e
// 'engage', com o daemon de verdade e a aba simulada (fake-outbound-tab.ts). Pessoas, ids e textos inventados.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, Method } from '@insta/shared';
import type { MessageView, OutboundAction } from '@insta/shared';
import { Leads, Outbox, runRetention, suppress } from '../src/index';
import type { GovernorConfig, JobRecord, JobStatus } from '../src/index';
import { FakeClock, FakeExtensionError, TEST_ACCOUNT, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import { tempDir, teardown, until } from './comments-setup';
import { AUTHOR, FakeOutboundTab, OTHER, PERSON, SC } from './fake-outbound-tab';
import { user } from './ig-builders';

vi.setConfig({ testTimeout: 30_000 });
const DAY = 86_400_000;
const TEXT = 'Oi! Vi seu trabalho e gostei.\nPosso te mandar uma ideia?';
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await teardown();
});

async function setup(tab = new FakeOutboundTab(), opts: { config?: (c: GovernorConfig) => void; clock?: FakeClock; dirs?: { configDir: string; dataDir: string }; requestTimeoutMs?: number } = {}) {
  const clock = opts.clock ?? new FakeClock();
  const dirs = opts.dirs ?? { configDir: tempDir(), dataDir: tempDir() };
  const governorConfig = testGovernorConfig();
  opts.config?.(governorConfig);
  const td = await startTestDaemon({ ...dirs, governorConfig, clock });
  const { store } = td.daemon;
  store.upsertUser(user(PERSON.id, PERSON.username));
  store.upsertUser(user(OTHER.id, OTHER.username));
  const close = async () => {
    const i = closers.indexOf(close);
    if (i < 0) return;
    closers.splice(i, 1);
    await td.close();
  };
  closers.push(close);
  await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  return { td, tab, clock, dirs, store, close };
}
type S = Awaited<ReturnType<typeof setup>>;

const rpc = async (s: S, method: string, params: unknown): Promise<any> => (await rpcCall(s.td.port, s.td.token, method, params)).json;
async function msg(s: S, method: string, params: unknown): Promise<MessageView> {
  const r = await rpc(s, method, params);
  if (!r.ok) throw new Error(method + ': ' + r.error.code);
  return r.result.message;
}
const draft = (s: S, text = TEXT, handle = PERSON.username) => msg(s, Method.outbound_create, { kind: 'dm', handle, text });
async function approved(s: S, text = TEXT, handle = PERSON.username): Promise<MessageView> {
  const m = await draft(s, text, handle);
  return msg(s, Method.outbound_approve, { id: m.id, text: m.text, by: 'usuário de teste', via: 'terminal' });
}
const now = (s: S, id: string) => new Outbox(s.store).get(id)!;
function start(s: S, type: string, params: unknown): string {
  const r = s.td.daemon.jobs.start(type, params);
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job.id;
}
async function reaches(s: S, id: string, status: JobStatus): Promise<JobRecord> {
  const get = () => s.td.daemon.jobs.get(id)!;
  await until(() => get().status === status, () => status + ' (está ' + get().status + ', ' + get().errorCode + ')');
  return get();
}
const act = (s: S, id: string, action: OutboundAction, status: JobStatus = 'done') => reaches(s, start(s, 'outbound', { id, action }), status);
const used = (s: S) => Object.fromEntries(Object.entries(s.td.daemon.governor.limits().classes).filter(([, c]) => c.day.used > 0).map(([k, c]) => [k, c.day.used]));

describe('aprovação', () => {
  it('guarda quem, quando e exatamente que texto para que pessoa; editar a derruba', async () => {
    const s = await setup();
    const m = await draft(s, '  Oi!\r\nTudo bem?  ');
    expect(m).toMatchObject({ kind: 'dm', userId: PERSON.id, handle: PERSON.username, text: 'Oi!\nTudo bem?', status: 'draft', approval: null });
    // O texto mostrado não é o guardado: nada é aprovado.
    expect((await rpc(s, Method.outbound_approve, { id: m.id, text: 'Oi! Tudo bem?', by: 'eu', via: 'terminal' })).error.code).toBe(ErrorCode.NOT_APPROVED);
    const ok = await msg(s, Method.outbound_approve, { id: m.id, text: m.text, by: 'eu', via: 'terminal' });
    expect(ok).toMatchObject({ status: 'approved', approval: { by: 'eu', at: s.clock.now(), via: 'terminal' } });
    expect(s.td.daemon.db.sql.prepare('SELECT user_id, text, approved_by, revoked_at FROM message_approvals').all()).toEqual([{ user_id: PERSON.id, text: 'Oi!\nTudo bem?', approved_by: 'eu', revoked_at: null }]);
    const edited = await msg(s, Method.outbound_edit, { id: m.id, text: 'Outro texto' });
    expect(edited).toMatchObject({ status: 'draft', approval: null, text: 'Outro texto' });
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.NOT_APPROVED);
    expect(s.tab.delivered).toEqual([]);
  });

  it('uma aprovação cujo texto ou pessoa não é mais o da mensagem não vale, mesmo com o status approved', async () => {
    const s = await setup();
    const m = await approved(s);
    s.td.daemon.db.sql.prepare('UPDATE messages SET text = ? WHERE id = ?').run('Texto trocado por fora', m.id);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.NOT_APPROVED);
    s.td.daemon.db.sql.prepare('UPDATE messages SET text = ?, user_id = ? WHERE id = ?').run(TEXT, OTHER.id, m.id);
    expect(new Outbox(s.store).refusal(m.id, { text: TEXT, personId: OTHER.id })?.code).toBe(ErrorCode.NOT_APPROVED);
    expect(s.tab.count('box_submit')).toBe(0);
  });

  it('mudar o status do lead para aprovado não aprova mensagem nenhuma', async () => {
    const s = await setup();
    const leads = new Leads(s.store);
    leads.save(PERSON.id, { interaction: 'manual' });
    const m = await draft(s);
    leads.setStatus(PERSON.id, 'aprovado', 'bom lead');
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.NOT_APPROVED);
    expect(s.tab.count('navigate')).toBe(0);
  });

  it('desistir, e um handle que o banco não conhece', async () => {
    const s = await setup();
    const m = await approved(s);
    expect((await msg(s, Method.outbound_cancel, { id: m.id })).status).toBe('cancelled');
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.WRONG_STATUS);
    expect((await rpc(s, Method.outbound_create, { kind: 'dm', handle: 'ninguem_conhece', text: 'Oi' })).error.code).toBe(ErrorCode.NOT_FOUND);
    // Um texto que parece outro na hora de aprovar, ou que passa por diferente sendo igual.
    for (const text of ['', '   ', 'a'.repeat(1_001), 'com controle \x07', 'invisível\u{200b}', 'ao contrário \u{202e}abc', 'junto\u{2060}']) expect((await rpc(s, Method.outbound_create, { kind: 'dm', handle: PERSON.username, text })).error.code, JSON.stringify(text)).toBe(ErrorCode.BAD_REQUEST);
  });
});

describe('rascunho', () => {
  it('draft deixa o texto na caixa, sem enviar nem gastar licença de DM', async () => {
    const s = await setup();
    const m = await draft(s);
    const j = await act(s, m.id, 'draft');
    expect(j.summary).toMatchObject({ kind: 'dm', action: 'draft', status: 'draft', typed: TEXT.length });
    expect(s.tab.box).toBe(TEXT);
    expect(s.tab.delivered).toEqual([]);
    expect(s.tab.count('box_submit')).toBe(0);
    expect(now(s, m.id)).toMatchObject({ status: 'draft', sent_at: null, sending_at: null });
    expect(used(s)).toEqual({ page_view: 2 });
    // Os params e o resumo do job não têm o texto.
    expect(JSON.stringify(j)).not.toContain('Vi seu trabalho');
  });

  it('a caixa com um texto do usuário: nada é digitado nem apagado', async () => {
    const s = await setup();
    const m = await draft(s);
    s.tab.before = (method) => void (method === 'box_type' && (s.tab.box = 'rascunho do usuário'));
    expect((await act(s, m.id, 'draft', 'failed')).errorCode).toBe(ErrorCode.BOX_NOT_EMPTY);
    expect(s.tab.box).toBe('rascunho do usuário');
  });

  it('um texto longo vai em trechos, cada um continuando o anterior, sem partir um emoji', async () => {
    const s = await setup();
    const text = ('👩‍👩‍👧 ação. '.repeat(40)).trim();
    const m = await draft(s, text);
    await act(s, m.id, 'draft');
    const sent = s.tab.of('box_type').map((p) => p.text);
    expect(sent.length).toBeGreaterThan(2);
    for (let i = 1; i < sent.length; i++) expect(sent[i].startsWith(sent[i - 1])).toBe(true);
    for (const t of sent) expect(t).not.toMatch(/\u{200d}$/u);
    expect(s.tab.box).toBe(text);
  });
});

describe('envio', () => {
  it('aprovada: confere a pessoa, digita, envia uma vez e confirma pela resposta e pela tela', async () => {
    const s = await setup();
    const leads = new Leads(s.store);
    leads.save(PERSON.id, { interaction: 'manual' });
    const m = await approved(s);
    const j = await act(s, m.id, 'send');
    expect(j.summary).toMatchObject({ kind: 'dm', action: 'send', status: 'sent', typed: TEXT.length });
    expect(s.tab.delivered).toEqual([TEXT]);
    expect(s.tab.of('navigate')).toEqual([{ url: 'https://www.instagram.com/' + PERSON.username + '/', load: true }]);
    expect(s.tab.of('box_submit')).toEqual([{ box: { thread: PERSON.username }, text: TEXT, accountId: TEST_ACCOUNT.id, cls: 'dm_new' }]);
    expect(now(s, m.id)).toMatchObject({ status: 'sent', confirmed_by: 'both', class: 'dm_new', account_id: TEST_ACCOUNT.id, remote_id: 'mid.$enviada', thread_id: '8000000000000001', code: null });
    expect(used(s)).toEqual({ page_view: 2, dm_new: 1 });
    expect(leads.status(PERSON.id)).toBe('contatado');
    // O texto nunca vai ao log nem à auditoria.
    const audit = readdirSync(join(s.dirs.dataDir, 'audit')).map((f) => readFileSync(join(s.dirs.dataDir, 'audit', f), 'utf8')).join('');
    expect(audit).toContain('"class":"dm_new","target":"' + PERSON.id + '"');
    for (const where of [audit, s.td.logs.join('\n')]) for (const secret of ['Vi seu trabalho', PERSON.username]) expect(where).not.toContain(secret);
  });

  it('a pessoa já escreveu na conversa: a licença é dm_reply', async () => {
    const tab = new FakeOutboundTab();
    tab.history = [{ from: PERSON.id, text: 'Oi, quem é?' }];
    const s = await setup(tab);
    await act(s, (await approved(s)).id, 'send');
    expect(used(s)).toEqual({ page_view: 2, dm_reply: 1 });
  });

  it('sem o botão no perfil, abre pelo Nova mensagem do inbox', async () => {
    const tab = new FakeOutboundTab();
    tab.noButton = true;
    const s = await setup(tab);
    const m = await approved(s);
    await act(s, m.id, 'send');
    expect(tab.of('thread_open').map((p) => p.via)).toEqual(['profile', 'new_message']);
    expect(now(s, m.id).status).toBe('sent');
  });

  it('só a resposta do Instagram, sem a mensagem na tela: enviada, confirmada pela rede', async () => {
    const tab = new FakeOutboundTab();
    tab.shown = false;
    const s = await setup(tab);
    const m = await approved(s);
    await act(s, m.id, 'send');
    expect(now(s, m.id)).toMatchObject({ status: 'sent', confirmed_by: 'network' });
  });

  it('o Instagram diz que não enviou: failed, com o motivo', async () => {
    const tab = new FakeOutboundTab();
    tab.send = 'refused';
    const s = await setup(tab);
    const m = await approved(s);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.SEND_REFUSED);
    expect(now(s, m.id)).toMatchObject({ status: 'failed', code: ErrorCode.SEND_REFUSED });
  });

  it('a conversa ou o perfil é de outra pessoa: nada é digitado', async () => {
    const tab = new FakeOutboundTab();
    tab.handles[PERSON.username] = OTHER.id;
    const s = await setup(tab);
    const m = await approved(s);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.WRONG_PERSON);
    expect(now(s, m.id)).toMatchObject({ status: 'failed', code: ErrorCode.WRONG_PERSON });
    expect(tab.count('thread_open')).toBe(0);
    tab.handles[PERSON.username] = PERSON.id;
    tab.partner = OTHER;
    const m2 = await approved(s, 'Outro texto');
    expect((await act(s, m2.id, 'send', 'failed')).errorCode).toBe(ErrorCode.NO_CONTROL);
    expect(now(s, m2.id).status).toBe('approved');
    expect([tab.count('box_type'), tab.count('box_submit')]).toEqual([0, 0]);
  });

  it('solicitação pendente, limite do convite e quem não recebe mensagens', async () => {
    const cases: [string, (t: FakeOutboundTab) => void, string][] = [
      ['a pessoa mandou um pedido que o usuário não aceitou', (t) => (t.state = 'request'), ErrorCode.REQUEST_PENDING],
      ['convite à espera, pela tela', (t) => (t.state = 'limited'), ErrorCode.REQUEST_PENDING],
      ['convite à espera, pela resposta', (t) => (t.created = { has_reached_message_request_limit: true }), ErrorCode.REQUEST_PENDING],
      ['conversa na pasta de pedidos', (t) => (t.thread = { system_folder: 'PENDING' }), ErrorCode.REQUEST_PENDING],
      ['o Instagram diz que não alcança', (t) => Object.assign(t, { state: 'closed', thread: { reachability_status: 'UNREACHABLE_EXEMPLO' } }), ErrorCode.CANNOT_MESSAGE],
    ];
    for (const [what, change, code] of cases) {
      const tab = new FakeOutboundTab();
      change(tab);
      const s = await setup(tab);
      const m = await approved(s);
      expect((await act(s, m.id, 'send', 'failed')).errorCode, what).toBe(code);
      expect(now(s, m.id), what).toMatchObject({ status: 'failed', code });
      expect([tab.count('box_type'), tab.delivered.length], what).toEqual([0, 0]);
      await s.close();
    }
  });

  it('a página não mostra onde escrever, sem o Instagram dizer por quê: nada sai, e a aprovação continua', async () => {
    for (const change of [(t: FakeOutboundTab) => (t.state = 'closed'), (t: FakeOutboundTab) => (t.before = (m) => { if (m === 'thread_open') throw new FakeExtensionError('NO_CONTROL'); })]) {
      const tab = new FakeOutboundTab();
      change(tab);
      const s = await setup(tab);
      const m = await approved(s);
      expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.NO_CONTROL);
      expect(now(s, m.id).status).toBe('approved');
      expect(tab.delivered).toEqual([]);
      await s.close();
    }
  });

  it('o Instagram diz que a conta não pode enviar mensagens: o disjuntor abre e nada mais sai', async () => {
    const tab = new FakeOutboundTab();
    tab.state = 'restricted';
    const s = await setup(tab);
    const m = await approved(s);
    const j = await act(s, m.id, 'send', 'paused');
    expect(j).toMatchObject({ pauseReason: 'breaker', errorCode: 'SCREEN_RESTRICTED' });
    expect(now(s, m.id).status).toBe('approved');
    expect((await rpc(s, Method.job_start, { type: 'outbound', params: { id: m.id, action: 'send' } })).error.code).toBe(ErrorCode.BLOCKED);
  });
});

describe('ninguém recebe a mesma mensagem duas vezes', () => {
  it('uma mensagem enviada nunca sai de novo: outro pedido, o mesmo job repetido, dois jobs ao mesmo tempo', async () => {
    const s = await setup();
    const m = await approved(s);
    const ids = [start(s, 'outbound', { id: m.id, action: 'send' }), start(s, 'outbound', { id: m.id, action: 'send' })];
    await reaches(s, ids[0]!, 'done');
    expect((await reaches(s, ids[1]!, 'failed')).errorCode).toBe(ErrorCode.WRONG_STATUS);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.WRONG_STATUS);
    expect(s.tab.delivered).toEqual([TEXT]);
    // Nem editar, aprovar ou desistir a traz de volta.
    for (const [method, more] of [[Method.outbound_edit, { text: 'x' }], [Method.outbound_approve, { text: TEXT, by: 'eu', via: 'terminal' }], [Method.outbound_cancel, {}], [Method.outbound_resolve, { sent: false }]] as const) {
      expect((await rpc(s, method, { id: m.id, ...more })).error.code, method).toBe(ErrorCode.WRONG_STATUS);
    }
  });

  it('o mesmo texto para a mesma pessoa, numa mensagem nova: recusado na aprovação e no envio; para outra pessoa vale', async () => {
    const s = await setup();
    const first = await approved(s);
    const again = await approved(s, TEXT.toUpperCase().replace('\n', '  '));
    await act(s, first.id, 'send');
    const j = await act(s, again.id, 'send', 'failed');
    expect(j.errorCode).toBe(ErrorCode.DUPLICATE_MESSAGE);
    expect(now(s, again.id)).toMatchObject({ status: 'failed', code: ErrorCode.DUPLICATE_MESSAGE });
    // Nem vira rascunho: o texto na caixa estaria a um clique do usuário.
    await expect(draft(s)).rejects.toThrow(ErrorCode.DUPLICATE_MESSAGE);
    expect(s.tab.delivered).toHaveLength(1);
    await act(s, (await approved(s, TEXT, OTHER.username)).id, 'send');
    expect(s.tab.to).toEqual([PERSON.username, OTHER.username]);
  });

  it('o texto já está na conversa, mandado por fora deste banco: não envia', async () => {
    const tab = new FakeOutboundTab();
    tab.history = [{ from: TEST_ACCOUNT.id, text: TEXT }];
    const s = await setup(tab);
    const m = await approved(s);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.DUPLICATE_MESSAGE);
    expect(tab.delivered).toEqual([]);
    // O mesmo texto escrito pela outra pessoa não conta.
    tab.history = [{ from: PERSON.id, text: 'Oi' }];
    await act(s, (await approved(s, 'Oi')).id, 'send');
    expect(tab.delivered).toEqual(['Oi']);
  });

  it('sem resposta certa (o Instagram não respondeu, a extensão sumiu): uncertain, e nenhum envio para a pessoa até conferir', async () => {
    for (const send of ['silent', 'lost'] as const) {
      const tab = new FakeOutboundTab();
      tab.send = send;
      const s = await setup(tab);
      const before = await draft(s, 'Um rascunho de antes');
      const m = await approved(s);
      const j = await act(s, m.id, 'send', 'failed');
      expect(j.errorCode, send).toBe(ErrorCode.SEND_UNCERTAIN);
      expect(now(s, m.id), send).toMatchObject({ status: 'uncertain', code: ErrorCode.SEND_UNCERTAIN });
      tab.send = 'ok';
      expect((await act(s, m.id, 'send', 'failed')).errorCode, send).toBe(ErrorCode.SEND_UNCERTAIN);
      // Outro texto para a mesma pessoa também espera.
      await expect(draft(s, 'Outra mensagem'), send).rejects.toThrow(ErrorCode.SEND_UNCERTAIN);
      // Nem o rascunho que já existia volta à caixa, nem é aprovado.
      const typed = tab.count('box_type');
      expect((await act(s, before.id, 'draft', 'failed')).errorCode, send).toBe(ErrorCode.SEND_UNCERTAIN);
      expect((await rpc(s, Method.outbound_approve, { id: before.id, text: before.text, by: 'eu', via: 'terminal' })).error.code, send).toBe(ErrorCode.SEND_UNCERTAIN);
      expect(tab.count('box_type'), send).toBe(typed);
      expect(tab.count('box_submit'), send).toBe(1);
      expect(tab.delivered.length, send).toBe(send === 'silent' ? 1 : 0);
      await s.close();
    }
  });

  it('a extensão não respondeu, mas a resposta do Instagram chegou à captura: enviada, sem dúvida', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    const m = await approved(s);
    const handlers = tab.handlers();
    tab.before = (method) => {
      if (method === 'box_submit') tab.send = 'ok';
    };
    // O clique sai, a resposta do Instagram chega, e o pedido volta com erro.
    const submit = handlers.box_submit!;
    await connectFakeExtension(s.td.port, { token: s.td.token, handlers: { ...handlers, box_submit: async (p) => { await submit(p); throw new Error('caiu depois do clique'); } } });
    await act(s, m.id, 'send');
    expect(now(s, m.id)).toMatchObject({ status: 'sent', confirmed_by: 'network' });
    expect(tab.delivered).toEqual([TEXT]);
  });

  it('vale para a pessoa, não para o tipo: um comentário sem resposta certa segura a DM a quem publicou, e o mesmo texto não vai a outro post dela', async () => {
    const tab = new FakeOutboundTab();
    tab.handles[AUTHOR.username] = AUTHOR.id;
    tab.send = 'silent';
    const s = await setup(tab);
    s.store.upsertUser(user(AUTHOR.id, AUTHOR.username));
    const comment = async (text: string) => {
      const m = await msg(s, Method.outbound_create, { kind: 'comment', shortcode: SC, text });
      return msg(s, Method.outbound_approve, { id: m.id, text, by: 'eu', via: 'terminal' });
    };
    const c = await comment('Ficou ótimo!');
    // O banco não sabia de quem era o post quando a DM foi aprovada.
    const dm = await approved(s, 'Oi! Vi seu post.', AUTHOR.username);
    const same = await approved(s, 'Ficou ótimo!', AUTHOR.username);
    expect(now(s, c.id).user_id).toBeNull();
    await act(s, c.id, 'send', 'failed');
    expect(now(s, c.id)).toMatchObject({ status: 'uncertain', user_id: AUTHOR.id });
    expect((await act(s, dm.id, 'send', 'failed')).errorCode).toBe(ErrorCode.SEND_UNCERTAIN);
    tab.send = 'ok';
    await msg(s, Method.outbound_resolve, { id: c.id, sent: true });
    expect((await act(s, same.id, 'send', 'failed')).errorCode).toBe(ErrorCode.DUPLICATE_MESSAGE);
    await act(s, dm.id, 'send');
    expect(tab.delivered).toEqual(['Ficou ótimo!', 'Oi! Vi seu post.']);
  });

  it('o usuário confere: "foi" marca o lead como contatado, como um envio confirmado', async () => {
    const tab = new FakeOutboundTab();
    tab.send = 'silent';
    const s = await setup(tab);
    const leads = new Leads(s.store);
    leads.save(PERSON.id, { interaction: 'manual' });
    leads.setStatus(PERSON.id, 'descartado', 'sem perfil');
    await s.clock.advance(1_000);
    const m = await approved(s);
    await act(s, m.id, 'send', 'failed');
    expect(leads.contactReached(PERSON.id)).toBeNull();
    await msg(s, Method.outbound_resolve, { id: m.id, sent: true });
    expect([leads.contactReached(PERSON.id), leads.status(PERSON.id)]).toEqual(['contatado', 'descartado']);
  });

  it('uma DM avulsa a um lead descartado: o descarte depois da aprovação a derruba, também no meio da digitação; aprovar depois dele vale', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    const leads = new Leads(s.store);
    leads.save(PERSON.id, { interaction: 'manual' });
    const discard = () => leads.setStatus(PERSON.id, 'descartado', 'não é o perfil');
    const before = await approved(s, 'Aprovada antes do descarte');
    await s.clock.advance(1_000);
    discard();
    expect((await act(s, before.id, 'send', 'failed')).errorCode).toBe(ErrorCode.WRONG_STATUS);
    expect([now(s, before.id).status, now(s, before.id).code, tab.count('box_type')]).toEqual(['failed', ErrorCode.WRONG_STATUS, 0]);
    // Reaberto, aprovado, e descartado de novo com o texto já na caixa.
    leads.setStatus(PERSON.id, 'novo', 'vou escrever');
    const during = await approved(s, 'Descartada durante a digitação');
    let hit = false;
    tab.before = (m) => {
      if (m !== 'box_type' || hit) return;
      hit = true;
      discard();
    };
    expect((await act(s, during.id, 'send', 'failed')).errorCode).toBe(ErrorCode.WRONG_STATUS);
    expect([hit, tab.count('box_submit'), now(s, during.id).status]).toEqual([true, 0, 'failed']);
    // O usuário aprova sabendo do descarte: é a decisão mais nova, e o lead continua descartado.
    tab.before = null;
    tab.box = '';
    await s.clock.advance(1_000);
    expect((await draft(s, 'Aprovada depois do descarte')).discarded).toBe(true);
    const after = await approved(s, 'Aprovada depois do descarte');
    await act(s, after.id, 'send');
    expect([tab.delivered, leads.status(PERSON.id)]).toEqual([['Aprovada depois do descarte'], 'descartado']);
  });

  it('o usuário confere: "foi" fecha como enviada e o texto continua proibido; "não foi" libera uma mensagem nova', async () => {
    const tab = new FakeOutboundTab();
    tab.send = 'silent';
    const s = await setup(tab);
    const m = await approved(s);
    await act(s, m.id, 'send', 'failed');
    expect(await msg(s, Method.outbound_resolve, { id: m.id, sent: true })).toMatchObject({ status: 'sent', confirmedBy: 'user' });
    await expect(draft(s)).rejects.toThrow(ErrorCode.DUPLICATE_MESSAGE);

    const m2 = await approved(s, 'Segundo texto');
    tab.send = 'lost';
    await act(s, m2.id, 'send', 'failed');
    expect(await msg(s, Method.outbound_resolve, { id: m2.id, sent: false })).toMatchObject({ status: 'failed', approval: null });
    expect((await act(s, m2.id, 'send', 'failed')).errorCode).toBe(ErrorCode.WRONG_STATUS);
    tab.send = 'ok';
    await act(s, (await approved(s, 'Segundo texto')).id, 'send');
    expect(tab.delivered).toEqual([TEXT, 'Segundo texto']);
  });

  it('o daemon cai com o clique no ar: ao subir a mensagem está uncertain, e nem o job retomado a repete', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    const m = await approved(s);
    let clicked: () => void = () => {};
    const onClick = new Promise<void>((r) => (clicked = r));
    // A extensão clica e a resposta nunca volta.
    tab.send = 'silent';
    const handlers = tab.handlers();
    const submit = handlers.box_submit!;
    await connectFakeExtension(s.td.port, { token: s.td.token, handlers: { ...handlers, box_submit: async (p) => { await submit(p); clicked(); return new Promise(() => {}); } } });
    const id = start(s, 'outbound', { id: m.id, action: 'send' });
    await onClick;
    expect(now(s, m.id).status).toBe('sending');
    await s.close();

    tab.send = 'ok';
    const s2 = await setup(tab, { dirs: s.dirs, clock: s.clock });
    expect(now(s2, m.id)).toMatchObject({ status: 'uncertain', code: ErrorCode.SEND_UNCERTAIN });
    expect(s2.td.daemon.jobs.get(id)!.status).toBe('paused');
    s2.td.daemon.jobs.resume(id);
    expect((await reaches(s2, id, 'failed')).errorCode).toBe(ErrorCode.SEND_UNCERTAIN);
    expect(tab.delivered).toEqual([TEXT]);
  });

  it('claim: só uma vez, só com a aprovação valendo, e nunca com outra mensagem no caminho', async () => {
    const s = await setup();
    const box = new Outbox(s.store);
    const claim = (id: string, over: { text?: string; personId?: string } = {}) => {
      const m = box.get(id)!;
      const r = box.claim(id, { text: m.text!, personId: m.user_id!, ...over }, 'dm_new', TEST_ACCOUNT.id);
      return r.ok ? 'ok' : r.code;
    };
    const [a, b, other] = [await approved(s), await approved(s, 'Outro texto'), await approved(s, TEXT, OTHER.username)];
    expect(claim((await draft(s, 'Sem aprovação')).id)).toBe(ErrorCode.NOT_APPROVED);
    expect(claim(a.id, { text: 'O que está na caixa' })).toBe(ErrorCode.NOT_APPROVED);
    expect(claim(a.id, { personId: OTHER.id })).toBe(ErrorCode.WRONG_PERSON);
    expect(claim(a.id)).toBe('ok');
    expect(claim(a.id)).toBe(ErrorCode.SEND_UNCERTAIN);
    expect(claim(b.id)).toBe(ErrorCode.SEND_UNCERTAIN);
    expect(claim(other.id)).toBe('ok');
    box.sent(a.id, 'both');
    expect(claim(a.id)).toBe(ErrorCode.WRONG_STATUS);
    expect(claim(b.id)).toBe('ok');
    // Só o usuário tira uma mensagem de uncertain.
    box.uncertain(b.id, ErrorCode.SEND_UNCERTAIN);
    expect([box.release(b.id).ok, box.sent(b.id, 'both').ok, box.edit(b.id, 'x').ok, box.approve(b.id, 'Outro texto', 'eu', 'terminal').ok, box.cancel(b.id).ok]).toEqual([false, false, false, false, false]);
    expect(box.sent(b.id, 'user').ok).toBe(true);
  });

  it('recusa certa antes do clique: a aprovação continua valendo e o envio pode ser pedido de novo', async () => {
    const tab = new FakeOutboundTab();
    tab.send = 'no_click';
    const s = await setup(tab);
    const m = await approved(s);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.BOX_MISMATCH);
    expect(now(s, m.id)).toMatchObject({ status: 'approved', sending_at: null });
    tab.send = 'ok';
    await act(s, m.id, 'send');
    expect(tab.delivered).toEqual([TEXT]);
  });
});

describe('o que mudou enquanto digitava', () => {
  const during = async (change: (s: S, m: MessageView) => void, status: JobStatus) => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    const m = await approved(s);
    tab.before = (method) => void (method === 'box_type' && change(s, m));
    const j = await act(s, m.id, 'send', status);
    expect(tab.count('box_submit')).toBe(0);
    expect(tab.delivered).toEqual([]);
    return { s, j, row: now(s, m.id) };
  };

  it('supressão, pelo id ou pelo handle aberto', async () => {
    const a = await during((s) => suppress(s.store, { userId: PERSON.id }, 'opt_out'), 'failed');
    expect(a.j.errorCode).toBe(ErrorCode.SUPPRESSED);
    expect(a.row).toMatchObject({ status: 'failed', code: ErrorCode.SUPPRESSED });
    expect((await rpc(a.s, Method.outbound_create, { kind: 'dm', handle: PERSON.username, text: 'Oi' })).error.code).toBe(ErrorCode.SUPPRESSED);
  });

  it('o texto foi trocado e aprovado de novo: o que está na caixa já não é o aprovado, e não vai', async () => {
    let n = 0;
    const { j, row } = await during((s, m) => {
      if (n++ > 0) return;
      const box = new Outbox(s.store);
      box.edit(m.id, 'Texto novo');
      box.approve(m.id, 'Texto novo', 'eu', 'terminal');
    }, 'failed');
    expect(j.errorCode).toBe(ErrorCode.NOT_APPROVED);
    expect(row).toMatchObject({ status: 'approved', text: 'Texto novo' });
  });

  it('a aprovação foi desfeita', async () => {
    const { j, row } = await during((s, m) => void new Outbox(s.store).cancel(m.id), 'failed');
    expect(j.errorCode).toBe(ErrorCode.WRONG_STATUS);
    expect(row.status).toBe('cancelled');
  });

  it('o disjuntor abriu', async () => {
    const { row } = await during((s) => void s.td.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' }), 'paused');
    expect(row.status).toBe('approved');
  });

  it('o job foi cancelado', async () => {
    const { row } = await during((s) => void s.td.daemon.jobs.cancel(s.td.daemon.jobs.runningId!), 'cancelled');
    expect(row.status).toBe('approved');
  });
});

describe('ritmo', () => {
  it('sem orçamento de dm_new: o job espera, sem digitar, e a aprovação continua', async () => {
    const s = await setup(new FakeOutboundTab(), { config: (c) => Object.assign(c.classes.dm_new, { perHour: 1, perDay: 1 }) });
    await act(s, (await approved(s)).id, 'send');
    const m = await approved(s, 'Outro texto');
    const j = await act(s, m.id, 'send', 'waiting');
    expect(j).toMatchObject({ errorCode: ErrorCode.BUDGET_EXHAUSTED });
    expect(j.retryAt).toBeGreaterThan(s.clock.now());
    expect(now(s, m.id).status).toBe('approved');
    expect(s.tab.delivered).toEqual([TEXT]);
  });

  it('só um job age: pelo /rpc direto nada chega à extensão, e box_* não existe lá', async () => {
    const s = await setup();
    const m = await approved(s);
    const person = { id: PERSON.id, handle: PERSON.username };
    for (const [method, params, code] of [
      [Method.outbound_write, { id: m.id, action: 'send', person, reply: false, threadId: null }, ErrorCode.FORBIDDEN],
      [Method.thread_open, { handle: PERSON.username, via: 'profile' }, ErrorCode.FORBIDDEN],
      [Method.follow_set, { handle: PERSON.username, action: 'follow' }, ErrorCode.FORBIDDEN],
      [Method.like_set, { shortcode: SC, action: 'like' }, ErrorCode.FORBIDDEN],
      ['outbound_fail', { id: m.id, code: 'X' }, ErrorCode.FORBIDDEN],
      [Method.box_type, {}, ErrorCode.UNKNOWN_METHOD],
      [Method.box_submit, {}, ErrorCode.UNKNOWN_METHOD],
    ] as const) expect((await rpc(s, method, params)).error.code, method).toBe(code);
    expect(s.tab.calls).toEqual([]);
  });

  it('config.json: o ritmo da digitação vai à extensão; fora do formato, nada é digitado', async () => {
    const s = await setup();
    const m = await draft(s);
    writeFileSync(join(s.dirs.configDir, 'config.json'), JSON.stringify({ outreach: { typing: { speed: 1.5, typoChance: 0.02 } } }));
    await act(s, m.id, 'draft');
    expect(s.tab.of('box_type')[0].typing).toEqual({ speed: 1.5, typoChance: 0.02 });
    writeFileSync(join(s.dirs.configDir, 'config.json'), JSON.stringify({ outreach: { typing: { speed: 50 } } }));
    expect((await act(s, m.id, 'draft', 'failed')).errorCode).toBe(ErrorCode.BAD_REQUEST);
    expect(s.tab.count('box_type')).toBe(1);
  });
});

describe('comentário', () => {
  it('draft só deixa na caixa; aprovado, publica uma vez; quem publicou o post e está suprimido não recebe', async () => {
    const s = await setup();
    const m = await msg(s, Method.outbound_create, { kind: 'comment', shortcode: SC, text: 'Ficou ótimo!' });
    await act(s, m.id, 'draft');
    expect([s.tab.box, s.tab.count('box_submit')]).toEqual(['Ficou ótimo!', 0]);
    expect((await act(s, m.id, 'send', 'failed')).errorCode).toBe(ErrorCode.NOT_APPROVED);
    await msg(s, Method.outbound_approve, { id: m.id, text: 'Ficou ótimo!', by: 'eu', via: 'terminal' });
    await act(s, m.id, 'send');
    expect(now(s, m.id)).toMatchObject({ status: 'sent', remote_id: '7000000900', class: 'comment' });
    expect(s.tab.of('box_submit')[0]).toMatchObject({ box: { post: SC }, cls: 'comment' });
    expect(used(s)).toMatchObject({ comment: 1 });
    expect((await rpc(s, Method.outbound_create, { kind: 'comment', shortcode: SC, text: 'ficou  ótimo!' })).error.code).toBe(ErrorCode.DUPLICATE_MESSAGE);
    suppress(s.store, { userId: AUTHOR.id }, 'blocked');
    const m2 = await msg(s, Method.outbound_create, { kind: 'comment', shortcode: SC, text: 'Outro' });
    expect((await act(s, m2.id, 'draft', 'failed')).errorCode).toBe(ErrorCode.SUPPRESSED);
  });
});

describe('comentário que o usuário já publicou', () => {
  it('o rascunho que ele mesmo publicou não sai de novo; o mesmo texto de outra pessoa não conta', async () => {
    const tab = new FakeOutboundTab();
    tab.comments = [{ from: OTHER.id, text: 'Parabéns!' }, { from: TEST_ACCOUNT.id, text: 'Ficou ótimo!' }];
    const s = await setup(tab);
    const comment = async (text: string) => {
      const m = await msg(s, Method.outbound_create, { kind: 'comment', shortcode: SC, text });
      return msg(s, Method.outbound_approve, { id: m.id, text, by: 'eu', via: 'terminal' });
    };
    const mine = await comment('Ficou ótimo!');
    expect((await act(s, mine.id, 'send', 'failed')).errorCode).toBe(ErrorCode.DUPLICATE_MESSAGE);
    expect(now(s, mine.id).status).toBe('failed');
    await act(s, (await comment('Parabéns!')).id, 'send');
    expect(tab.delivered).toEqual(['Parabéns!']);
  });
});

describe('engage', () => {
  it('seguir, deixar de seguir, curtir e descurtir, cada um na sua classe', async () => {
    const s = await setup();
    const go = (params: unknown) => start(s, 'engage', params);
    const a = await reaches(s, go({ action: 'follow', handle: PERSON.username }), 'done');
    expect(a.summary).toMatchObject({ action: 'follow', before: 'follow', after: 'following', changed: true });
    const b = await reaches(s, go({ action: 'follow', handle: PERSON.username }), 'done');
    expect(b.summary).toMatchObject({ changed: false });
    await reaches(s, go({ action: 'unfollow', handle: PERSON.username }), 'done');
    expect(s.tab.follow).toBe('follow_back');
    await reaches(s, go({ action: 'like', shortcode: SC }), 'done');
    expect(s.tab.liked).toBe(true);
    await reaches(s, go({ action: 'unlike', shortcode: SC }), 'done');
    expect(s.tab.liked).toBe(false);
    expect(used(s)).toEqual({ page_view: 5, follow: 3, like: 2 });
  });

  it('o botão muda na hora, mas quem diz se valeu é o Instagram: recusado = NOT_CHANGED; sem resposta, vale a tela', async () => {
    const tab = new FakeOutboundTab();
    tab.engage = 'refused';
    const s = await setup(tab);
    expect((await reaches(s, start(s, 'engage', { action: 'follow', handle: PERSON.username }), 'failed')).errorCode).toBe(ErrorCode.NOT_CHANGED);
    Object.assign(tab, { engage: 'silent', follow: 'follow' });
    expect((await reaches(s, start(s, 'engage', { action: 'follow', handle: PERSON.username }), 'done')).summary).toMatchObject({ changed: true });
  });
});

describe('retenção', () => {
  it('uma mensagem aprovada ou sem resposta certa segura o lead; depois, saem o texto e o handle, e o mesmo texto continua proibido', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    const { store, clock } = s;
    const leads = new Leads(store);
    for (const p of [PERSON, OTHER]) leads.save(p.id, { interaction: 'manual' });
    const sent = await approved(s);
    await act(s, sent.id, 'send');
    const waiting = await approved(s, 'Ainda na fila', OTHER.username);
    const rascunho = await draft(s, 'Rascunho que ficou');
    clock.setNow(clock.now() + 100 * DAY);
    const r = runRetention(store, 90, true);
    expect(r).toMatchObject({ leads: 1, messages: 2, remaining: 1 });
    expect(leads.status(OTHER.id)).toBe('novo');
    expect(now(s, waiting.id)).toMatchObject({ status: 'approved', text: 'Ainda na fila' });
    expect(new Outbox(store).get(rascunho.id)).toBeNull();
    expect(now(s, sent.id)).toMatchObject({ status: 'sent', user_id: PERSON.id, text: null, handle: null });
    expect(store.getUser(PERSON.id)).toBeNull();
    expect(s.td.daemon.db.sql.prepare('SELECT text FROM message_approvals WHERE message_id = ?').all(sent.id)).toEqual([{ text: null }]);
    store.upsertUser(user(PERSON.id, PERSON.username));
    await expect(draft(s)).rejects.toThrow(ErrorCode.DUPLICATE_MESSAGE);
    // A mensagem que segurava foi cancelada: o lead esfria.
    await msg(s, Method.outbound_cancel, { id: waiting.id });
    expect(runRetention(store, 90, true)).toMatchObject({ leads: 1 });
  });

  it('seguir ou curtir um lead não o torna criador: ele esfria, e o handle sai também dos jobs; mensagens velhas a quem não é lead também saem', async () => {
    const tab = new FakeOutboundTab();
    tab.handles[AUTHOR.username] = AUTHOR.id;
    const s = await setup(tab);
    const leads = new Leads(s.store);
    leads.save(PERSON.id, { interaction: 'manual' });
    await reaches(s, start(s, 'engage', { action: 'follow', handle: PERSON.username }), 'done');
    await reaches(s, start(s, 'engage', { action: 'like', shortcode: SC }), 'done');
    leads.save(AUTHOR.id, { interaction: 'manual' });
    const outra = await approved(s, TEXT, OTHER.username);
    await act(s, outra.id, 'send');
    const solto = await draft(s, 'Rascunho velho', OTHER.username);
    s.clock.setNow(s.clock.now() + 100 * DAY);
    expect(runRetention(s.store, 90, true)).toMatchObject({ leads: 2, profiles: { deleted: 2, kept: 0 }, messages: 2 });
    const params = s.td.daemon.db.sql.prepare("SELECT params FROM jobs WHERE type = 'engage'").all() as { params: string }[];
    expect(params.map((p) => p.params).join()).not.toContain(PERSON.username);
    expect(new Outbox(s.store).get(solto.id)).toBeNull();
    expect(now(s, outra.id)).toMatchObject({ status: 'sent', text: null, handle: null });
  });
});

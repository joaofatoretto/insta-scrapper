// draft_dm, send_approved e engage (sessão 6.1) com o daemon real, a aba simulada e um cliente MCP de verdade. Pessoas, ids e textos inventados.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, Method } from '@insta/shared';
import { suppress } from '@insta/daemon';
import { connectFakeExtension, rpcCall, startTestDaemon } from '@insta/daemon/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonClient } from '../src/client';
import { createMcpServer } from '../src/server';
import { FakeOutboundTab, PERSON, SC } from '../../daemon/test/fake-outbound-tab';
import { user } from '../../daemon/test/ig-builders';

const TEXT = 'Oi! Vi seu trabalho.\nPosso te mandar uma ideia?';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(tab = new FakeOutboundTab()) {
  const td = await startTestDaemon();
  cleanups.push(() => td.close());
  td.daemon.store.upsertUser(user(PERSON.id, PERSON.username));
  await connectFakeExtension(td.port, { token: td.token, handlers: tab.handlers() });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(new DaemonClient({ port: td.port, configDir: td.configDir }));
  await server.connect(serverSide);
  const mcp = new Client({ name: 'outreach', version: '0.0.0' });
  await mcp.connect(clientSide);
  cleanups.push(async () => {
    await mcp.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; body: any }> => {
    const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]?.text ?? '';
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {}
    return { isError: r.isError === true, text, body };
  };
  /** O que o usuário faz no terminal. */
  const approve = async (id: string, text = TEXT) => (await rpcCall(td.port, td.token, Method.outbound_approve, { id, text, by: 'usuário de teste', via: 'terminal' })).json;
  return { td, tab, call, approve };
}

describe('draft_dm e send_approved', () => {
  it('rascunho na caixa, aprovação do usuário, um envio só; a resposta não repete o texto', async () => {
    const { tab, call, approve } = await setup();
    const d = await call('draft_dm', { handle: '@' + PERSON.username, text: TEXT });
    expect(d.isError).toBe(false);
    expect(d.body).toMatchObject({ kind: 'dm', to: PERSON.username, status: 'draft', inBox: true, job: { status: 'done' } });
    expect(d.text).toContain('pnpm -s insta approve ' + d.body.id);
    expect(d.text).not.toContain('Vi seu trabalho');
    expect([tab.box, tab.delivered.length]).toEqual([TEXT, 0]);
    expect((await call('draft_dm', { handle: PERSON.username, text: TEXT })).body.id).toBe(d.body.id);

    const early = await call('send_approved', { id: d.body.id });
    expect(early).toMatchObject({ isError: true, text: expect.stringContaining('NOT_APPROVED') });
    await approve(d.body.id);
    const sent = await call('send_approved', { id: d.body.id });
    expect(sent.body).toMatchObject({ id: d.body.id, status: 'sent', confirmedBy: 'both', sentAt: expect.any(String), job: { status: 'done' } });
    // Perguntar de novo como ficou não é um erro, e não manda ninguém escrever outra.
    const again = await call('send_approved', { id: d.body.id });
    expect(again).toMatchObject({ isError: false, body: { status: 'sent', confirmedBy: 'both' } });
    expect(again.text).not.toMatch(/escreva outra\b(?! igual)|WRONG_STATUS|UNCERTAIN/);
    expect(tab.delivered).toEqual([TEXT]);
  });

  it('sem resposta certa: diz para nunca repetir, e a segunda chamada nem toca na aba', async () => {
    const tab = new FakeOutboundTab();
    tab.send = 'silent';
    const { call, approve } = await setup(tab);
    const { id } = (await call('draft_dm', { handle: PERSON.username, text: TEXT })).body;
    await approve(id);
    const r = await call('send_approved', { id });
    expect(r).toMatchObject({ isError: true, body: { status: 'uncertain', job: { status: 'failed', errorCode: ErrorCode.SEND_UNCERTAIN } } });
    expect(r.text).toContain('Nunca mande de novo');
    const calls = tab.calls.length;
    expect((await call('send_approved', { id })).text).toContain('SEND_UNCERTAIN');
    expect(tab.calls.length).toBe(calls);
  });

  it('chamada de novo com o envio em andamento: acompanha o mesmo job, sem dizer que é incerto', async () => {
    const tab = new FakeOutboundTab();
    const { call, approve } = await setup(tab);
    const { id } = (await call('draft_dm', { handle: PERSON.username, text: TEXT })).body;
    await approve(id);
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    tab.before = (m) => (m === 'box_submit' ? held : undefined);
    const first = await call('send_approved', { id, wait_s: 1 });
    expect(first.body).toMatchObject({ status: 'sending', job: { status: 'running' } });
    const second = call('send_approved', { id, wait_s: 20 });
    release();
    expect((await second).body).toMatchObject({ status: 'sent', job: { id: first.body.job.id, status: 'done' } });
    expect(tab.delivered).toEqual([TEXT]);
  });

  it('um rascunho que falhou não pede aprovação', async () => {
    const tab = new FakeOutboundTab();
    tab.state = 'request';
    const { call } = await setup(tab);
    const r = await call('draft_dm', { handle: PERSON.username, text: TEXT });
    expect(r).toMatchObject({ isError: true, body: { inBox: false, job: { errorCode: ErrorCode.REQUEST_PENDING } } });
    expect(r.text).not.toContain('insta approve');
  });

  it('recusas: supressão, quem o banco não conhece, texto e id inválidos', async () => {
    const { td, call, tab } = await setup();
    expect((await call('draft_dm', { handle: 'ninguem_conhece', text: TEXT })).text).toMatch(/NOT_FOUND.*get_profile/);
    for (const args of [{ handle: 'https://exemplo.invalid/x', text: TEXT }, { handle: PERSON.username, text: '  ' }, { handle: PERSON.username, text: TEXT, wait_s: 999 }]) {
      expect((await call('draft_dm', args)).text, JSON.stringify(args)).toContain('BAD_REQUEST');
    }
    expect((await call('send_approved', { id: 'x' })).text).toContain('BAD_REQUEST');
    suppress(td.daemon.store, { userId: PERSON.id }, 'opt_out');
    expect((await call('draft_dm', { handle: PERSON.username, text: TEXT })).text).toContain('SUPPRESSED');
    expect(tab.calls.filter((c) => c.method !== 'ig_status')).toEqual([]);
  });

  it('nenhuma tool aprova: não há nome nem parâmetro para isso', async () => {
    const { call } = await setup();
    const { id } = (await call('draft_dm', { handle: PERSON.username, text: TEXT })).body;
    for (const name of ['approve', 'outbound_approve', 'approve_message']) expect((await call(name, { id }).catch(() => ({ isError: true }))).isError, name).toBe(true);
    expect((await call('set_status', { handles: [PERSON.username], status: 'aprovado', reason: 'x' })).isError).toBe(false);
    expect((await call('send_approved', { id })).text).toContain('NOT_APPROVED');
  });
});

describe('engage', () => {
  it('segue, diz quando já estava assim, curte; comment só deixa na caixa', async () => {
    const { tab, call } = await setup();
    expect((await call('engage', { action: 'follow', handle: PERSON.username })).body).toMatchObject({ action: 'follow', handle: PERSON.username, before: 'follow', after: 'following', changed: true });
    expect((await call('engage', { action: 'follow', handle: PERSON.username })).body).toMatchObject({ changed: false, hints: [expect.stringContaining('nada foi clicado')] });
    expect((await call('engage', { action: 'like', url: 'https://www.instagram.com/p/' + SC + '/' })).body).toMatchObject({ before: false, after: true });
    const c = await call('engage', { action: 'comment', url: SC, text: 'Ficou ótimo!' });
    expect(c.body).toMatchObject({ kind: 'comment', post: 'https://www.instagram.com/p/' + SC + '/', status: 'draft', inBox: true });
    expect([tab.box, tab.count('box_submit')]).toEqual(['Ficou ótimo!', 0]);
  });

  it('parâmetros que não combinam: BAD_REQUEST, sem tocar na aba', async () => {
    const { tab, call } = await setup();
    for (const args of [
      { action: 'block', handle: PERSON.username }, { action: 'follow' }, { action: 'follow', handle: PERSON.username, url: SC }, { action: 'like', handle: PERSON.username }, { action: 'like', url: SC, text: 'x' },
      { action: 'comment', url: SC }, { action: 'like', url: 'https://www.instagram.com/' + PERSON.username + '/' },
    ]) expect((await call('engage', args)).text, JSON.stringify(args)).toContain('BAD_REQUEST');
    expect(tab.calls).toEqual([]);
  });
});

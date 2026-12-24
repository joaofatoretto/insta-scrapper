// Campanhas (sessão 6.2) com o daemon de verdade, a aba simulada e o relógio falso: quem entra, as checagens do texto, a aprovação do que foi mostrado, e o
// agendador (intervalos, orçamentos, rampa, horário ativo, virada de dia, supressão, disjuntor, conta, pausa e reinício), sem nunca repetir ninguém.
// Pessoas, ids e textos inventados.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAMPAIGN_GAP, CAMPAIGN_WARMUP_LEAD_MS, ErrorCode, Method, coldMessageProblem, hasLink, messageKey } from '@insta/shared';
import { Outbox, runRetention, suppress } from '../src/index';
import type { JobType } from '../src/index';
import { FakeClock, TEST_ACCOUNT, TEST_ACCOUNT_B } from '../src/testing';
import { BASE, DAY, HOUR, MIN, approveAll, closeAll, code, create, jobsOf, lead, ok, page, pass, ready, rpc, sentAt, sentTo, settle, setup, textOf, view, write } from './campaign-setup';
import { until } from './comments-setup';
import { AUTHOR, FakeOutboundTab } from './fake-outbound-tab';
import { media, post, user } from './ig-builders';

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeAll);

describe('o texto da primeira mensagem', () => {
  it('sem link, dentro do tamanho, sem campo por preencher', () => {
    for (const t of ['veja https://exemplo.com', 'www.exemplo.net', 'meu site: exemplo.com.br', 'fala comigo em wa.me/55', 'bit.ly/abc', 'exemplo．com', 'mailto:x@exemplo.org', 'abc@exemplo.org', 'linktr.ee/ana', 'forms.gle/abc', 'hotm.art/x', 'minhaloja.vip', 'EXEMPLO.COM', '(exemplo.app)', 'algo.qualquer/caminho', 'meusite.com.Vi seu post', 'exemplo.com.br.Abs', 'meusite.com.obrigado', '@bit.ly/abc', '@wa.me/5511']) expect(hasLink(t), t).toBe(true);
    for (const t of ['Oi, Ana! Tudo bem?', 'Gostei muito...e queria saber mais.', 'Nota 9.5 pra você', 'às 10.30h', 'Olá.Tudo certo?', 'Adorei.Me conta mais', 'vi a @studio.co', 'a @loja.br, a @fulana.me e a @ana.com', 'custa 1.500 reais e/ou 2.000']) expect(hasLink(t), t).toBe(false);
    expect(coldMessageProblem('a'.repeat(501))).toMatch(/500/);
    for (const t of ['Oi {nome}', 'Oi [nome], tudo bem?']) expect(coldMessageProblem(t)).toMatch(/preencher/);
    expect(coldMessageProblem('Oi, Ana! Vi seu vídeo.')).toBeNull();
  });

  it('o mesmo texto com outro nome, outra caixa, acentos, pontuação ou emoji é o mesmo', () => {
    const a = messageKey('Oi, Ana! Vi seu trabalho.', { handle: 'ana_exemplo', fullName: 'Ana Exemplo' });
    expect(messageKey('oi BIA 🎉 vi séu trabalho', { handle: 'bia_exemplo', fullName: 'Bia Exemplo' })).toBe(a);
    expect(messageKey('Oi @caio.exemplo, vi seu trabalho', { handle: 'caio.exemplo', fullName: null })).toBe(a);
    expect(messageKey('Oi, Ana! Vi seu vídeo.', { handle: 'ana_exemplo', fullName: 'Ana Exemplo' })).not.toBe(a);
    // Um handle curto não arranca pedaços de outras palavras.
    expect(messageKey('Banana na feira', { handle: 'ana', fullName: null })).toBe('banana na feira');
  });
});

describe('quem entra', () => {
  it('só quem nunca foi contatado; os outros ficam de fora com o motivo; a conta fica fixa', async () => {
    const s = await setup(undefined, { people: 6 });
    suppress(s.store, { userId: lead(1).id }, 'opt_out');
    s.leads.setStatus(lead(2).id, 'respondeu', 'respondeu por fora');
    s.leads.setStatus(lead(3).id, 'descartado', 'não é o perfil');
    // Uma DM avulsa que pode ter ido também conta como contato.
    const box = new Outbox(s.store);
    const m = box.create({ kind: 'dm', userId: lead(4).id, handle: lead(4).username, text: 'Avulsa' });
    s.td.daemon.db.sql.prepare("UPDATE messages SET status = 'uncertain' WHERE id = ?").run(m.id);
    const r = await create(s);
    expect(r.leftOut).toEqual({ SUPPRESSED: 1, ALREADY_CONTACTED: 2, WRONG_STATUS: 1 });
    expect(r.failures).toHaveLength(4);
    expect(r.campaign).toMatchObject({ name: 'Teste', status: 'active', account: { id: TEST_ACCOUNT.id }, warmup: 'none', counts: { to_write: 2, draft: 0 } });
    expect(await code(s, Method.campaign_create, { name: 'TESTE', baseText: BASE, target: { ids: [lead(0).id] } })).toBe(ErrorCode.BAD_REQUEST);
    expect(await code(s, Method.campaign_create, { name: 'Link', baseText: 'Veja exemplo.com', target: { ids: [lead(0).id] } })).toBe(ErrorCode.TEXT_REJECTED);
    expect(await code(s, Method.campaign_create, { name: 'Outra conta', baseText: BASE, target: { ids: [lead(0).id] }, account: 'ninguem' })).toBe(ErrorCode.NOT_FOUND);
  });

  it('quem converteu nunca é alvo de campanha, nem com a mensagem já aprovada, mas ainda pode receber uma DM avulsa aprovada', async () => {
    const s = await setup();
    s.leads.setStatus(lead(0).id, 'convertido', 'comprou');
    expect((await create(s)).leftOut).toEqual({ ALREADY_CONTACTED: 1 });
    s.tab.visible = false;
    await write(s, [1, 2]);
    await approveAll(s);
    s.leads.setStatus(lead(1).id, 'convertido', 'comprou por fora');
    s.tab.visible = true;
    expect(await pass(s, 3 * HOUR, () => sentTo(s).length === 1)).toBe(true);
    expect(sentTo(s)).toEqual(['caio']);
    expect((await view(s)).counts).toMatchObject({ sent: 1, skipped: 1 });
    const { message } = await ok(s, Method.outbound_create, { kind: 'dm', userId: lead(0).id, text: 'Oi, Ana! Seu pedido saiu hoje.' });
    await ok(s, Method.outbound_approve, { id: message.id, text: message.text, by: 'usuário de teste', via: 'terminal' });
    expect(s.td.daemon.jobs.start('outbound', { id: message.id, action: 'send' }).ok).toBe(true);
    expect(await pass(s, HOUR, () => sentTo(s).length === 2)).toBe(true);
    expect(sentTo(s)).toEqual(['caio', 'ana']);
    expect(s.leads.get(lead(0).id)!.status).toBe('convertido');
  });

  it('quem está em duas listas ou em duas campanhas entra numa só; encerrada a primeira, fica livre', async () => {
    const s = await setup();
    s.leads.addToList(lead(0).id, s.leads.list('Outra lista')!);
    await create(s);
    const other = { name: 'Dois', baseText: BASE, target: { filter: { list: 'Outra lista' } } };
    expect((await rpc(s, Method.campaign_create, other)).error).toMatchObject({ code: ErrorCode.NOT_FOUND, message: expect.stringContaining('IN_CAMPAIGN: 1') });
    await ok(s, Method.campaign_pause, { campaign: 'teste', end: true });
    expect((await view(s)).counts.skipped).toBe(3);
    expect((await ok(s, Method.campaign_create, other)).campaign.counts.to_write).toBe(1);
  });
});

describe('a mensagem de cada lead', () => {
  it('trocar só o nome não personaliza, nem quando o nome tem palavras comuns', async () => {
    const s = await setup();
    const names = ['Maria da Silva', 'Bruno Inventado', 'Carla | Loja de Roupas'];
    names.forEach((fullName, i) => s.store.upsertUser(user(lead(i).id, lead(i).username, { fullName })));
    await create(s);
    const text = (i: number) => 'Oi, ' + names[i]!.split(' ')[0] + '! Gostei da sua loja de peças da coleção nova. Posso te mostrar uma ideia?';
    expect(await write(s, [0, 1, 2], 'Teste', text)).toMatchObject({ saved: 1, failed: 2 });
  });

  it('cada texto passa pelas checagens; um recusado não desfaz os outros', async () => {
    const s = await setup(undefined, { people: 5 });
    await create(s);
    const same = (i: number) => 'Oi, ' + lead(i).fullName.split(' ')[0] + '! Gostei do seu perfil.';
    const r = await ok(s, Method.campaign_write, {
      campaign: 'Teste',
      messages: [
        { lead: lead(0).id, text: same(0) }, { lead: lead(1).id, text: same(1).toUpperCase() }, { lead: lead(2).id, text: 'Olha exemplo.com, Caio' },
        { lead: lead(3).id, text: 'Oi Davi! Vi seu trabalho e queria te mostrar uma ideia.' }, { lead: lead(4).id, text: '👋 Eva' }, { lead: '99', text: 'Oi' },
      ],
    });
    expect(r).toMatchObject({ saved: 1, failed: 5 });
    expect(r.failures.map((f: any) => f.code)).toEqual([...Array(4).fill(ErrorCode.TEXT_REJECTED), ErrorCode.NOT_FOUND]);
    expect(r.campaign.counts).toMatchObject({ to_write: 4, draft: 1 });
    // Reescrever o mesmo lead troca o texto, e o de antes fica livre.
    await write(s, [0]);
    expect(await ok(s, Method.campaign_write, { campaign: 'Teste', messages: [{ lead: lead(1).id, text: same(1) }] })).toMatchObject({ saved: 1 });
    // O mesmo rascunho, editado pelo método das mensagens avulsas, passa pelas mesmas checagens.
    const { messageId } = (await page(s)).entries[0]!;
    expect(await code(s, Method.outbound_edit, { id: messageId, text: 'Veja www.exemplo.com' })).toBe(ErrorCode.TEXT_REJECTED);
  });
});

describe('aprovação', () => {
  it('só o que foi mostrado: uma mensagem escrita ou mudada depois impede o lote inteiro', async () => {
    const s = await setup();
    // Com a aba escondida nada sai no meio do teste.
    s.tab.visible = false;
    await create(s);
    await write(s, [0, 1]);
    const { review, entries } = await page(s);
    expect(entries.map((e) => e.text)).toEqual([textOf(0), textOf(1)]);
    const approve = (reviews: (string | null)[], select: unknown) => rpc(s, Method.campaign_approve, { campaign: 'Teste', reviews, select, by: 'eu', via: 'chat' });
    expect((await approve(['0'.repeat(16)], { all: true })).error.code).toBe(ErrorCode.NOT_APPROVED);
    // Entrou mais uma.
    await write(s, [2]);
    expect((await approve([review], { all: true })).error.code).toBe(ErrorCode.NOT_APPROVED);
    // Uma das mostradas mudou.
    await ok(s, Method.campaign_write, { campaign: 'Teste', messages: [{ lead: lead(1).id, text: 'Bia, esse texto é outro.' }] });
    expect((await approve([review], { ids: entries.map((e) => e.messageId) })).error.code).toBe(ErrorCode.NOT_APPROVED);
    expect((await view(s)).counts).toMatchObject({ draft: 3, approved: 0 });
    // A que não mudou vale com o que foi visto.
    const one = await approve([review], { ids: [entries[0]!.messageId] });
    expect(one.result).toMatchObject({ approved: 1, failed: 0 });
    expect((await page(s, 'approved')).entries[0]!.approval).toMatchObject({ by: 'eu', via: 'chat', at: s.clock.now() });
    // As páginas de antes, junto com a de agora, não atrapalham, em qualquer ordem.
    const fresh = (await page(s)).review;
    for (const list of [[review, fresh], [fresh, review]]) expect((await approve(list, { ids: [entries[0]!.messageId] })).result, 'ordem').toMatchObject({ already: 1 });
    await ok(s, Method.campaign_write, { campaign: 'Teste', messages: [{ lead: lead(1).id, text: 'Bia, mais uma versão do texto.' }] });
    const last = (await page(s)).review;
    const bia = entries[1]!.messageId;
    expect((await approve([fresh, last, review], { ids: [bia] })).result).toMatchObject({ approved: 1 });
    await ok(s, Method.campaign_write, { campaign: 'Teste', messages: [{ lead: lead(1).id, text: 'Bia, esse texto é outro.' }] });
    // Vista de novo, a campanha inteira.
    expect(await approveAll(s)).toMatchObject({ approved: 2, campaign: { counts: { approved: 3 } } });
    // Editar depois derruba a aprovação daquela.
    await ok(s, Method.campaign_write, { campaign: 'Teste', messages: [{ lead: lead(0).id, text: 'Ana, mudei de ideia sobre o texto.' }] });
    expect((await view(s)).counts).toMatchObject({ draft: 1, approved: 2 });
  });

  it('em páginas, todas precisam ter sido vistas; por filtro de leads; e nunca pelo status do lead', async () => {
    const s = await setup();
    await create(s);
    await write(s, [0, 1, 2]);
    const a = await page(s, 'draft', { limit: 2 });
    const b = await page(s, 'draft', { offset: 2, limit: 2 });
    expect([a.entries.length, b.entries.length, a.total]).toEqual([2, 1, 3]);
    s.leads.setStatus(lead(0).id, 'aprovado', 'bom lead');
    s.leads.addTag(lead(1).id, 'vip');
    expect((await view(s)).counts.approved).toBe(0);
    const go = (reviews: unknown[], select: unknown) => rpc(s, Method.campaign_approve, { campaign: 'Teste', reviews, select, by: 'eu', via: 'chat' });
    expect((await go([a.review], { all: true })).error.code).toBe(ErrorCode.NOT_APPROVED);
    expect((await go([a.review], { filter: { tags: ['vip'] } })).result).toMatchObject({ approved: 1 });
    expect((await go([a.review, b.review], { all: true })).result).toMatchObject({ approved: 2 });
    // Fora do chat, uma a uma: o mesmo método do terminal.
    expect(await code(s, Method.outbound_approve, { id: a.entries[0]!.messageId, text: a.entries[0]!.text, by: 'eu', via: 'chat' })).toBe(ErrorCode.BAD_REQUEST);
  });
});

describe('agendador', () => {
  it('três leads: um por vez, com intervalos sorteados, navegação no meio, e o estado de cada um', async () => {
    const s = await setup();
    s.store.upsertUser(user(AUTHOR.id, AUTHOR.username));
    s.tab.handles[AUTHOR.username] = AUTHOR.id;
    for (let i = 0; i < 3; i++) s.leads.save(lead(i).id, { interaction: 'follower', creatorId: AUTHOR.id });
    await create(s);
    await write(s, [0, 1, 2]);
    // Sem aprovação nada sai, por mais que o tempo passe.
    await pass(s, 3 * HOUR, undefined, 10 * MIN);
    expect(s.tab.calls).toEqual([]);
    expect((await view(s)).waiting).toEqual({ code: ErrorCode.NOT_APPROVED, until: null });
    await approveAll(s);
    await pass(s, MIN);
    expect(sentTo(s)).toEqual(['ana']);
    const v = await view(s);
    expect(v).toMatchObject({ status: 'active', counts: { sent: 1, approved: 2 }, waiting: { code: 'GAP' } });
    expect(v.waiting!.until! - v.lastSentAt!).toBeGreaterThanOrEqual(CAMPAIGN_GAP.minMs);
    expect(await pass(s, 3 * HOUR, () => s.tab.to.length === 3)).toBe(true);
    await pass(s, MIN);
    expect(sentTo(s)).toEqual(['ana', 'bia', 'caio']);
    expect(s.tab.delivered).toEqual([textOf(0), textOf(1), textOf(2)]);
    const at = sentAt(s);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(CAMPAIGN_GAP.minMs);
    for (const g of gaps) expect(g).toBeLessThanOrEqual(CAMPAIGN_GAP.maxMs + MIN);
    expect(new Set(gaps).size).toBe(2);
    expect(await view(s)).toMatchObject({ status: 'done', code: 'COMPLETED', counts: { sent: 3, approved: 0 } });
    for (let i = 0; i < 3; i++) expect(s.leads.status(lead(i).id)).toBe('contatado');
    // Entre os envios, páginas comuns, que não são conversas nem perfis de leads; nada delas é guardado.
    const browse = jobsOf(s, 'browse');
    expect(browse).toHaveLength(2);
    for (const j of browse) expect(j).toMatchObject({ status: 'done', resultPath: null, summary: { items: { users: 0, posts: 0, edges: 0 } } });
    const urls = s.tab.of('navigate').map((p) => p.url as string);
    expect(urls.filter((u) => u === 'https://www.instagram.com/')).toHaveLength(2);
    expect(urls.filter((u) => u.includes('_exemplo') && !u.includes(AUTHOR.username))).toHaveLength(3);
    expect(urls.some((u) => u.includes('/direct/'))).toBe(false);
    // Uma licença dm_new por envio, e nenhum texto nem handle no log, na auditoria ou nos params dos jobs.
    expect(s.td.daemon.governor.limits().classes.dm_new.day.used).toBe(3);
    const audit = readdirSync(join(s.dirs.dataDir, 'audit')).map((f) => readFileSync(join(s.dirs.dataDir, 'audit', f), 'utf8')).join('');
    const params = JSON.stringify(s.td.daemon.jobs.list({ limit: 1_000 }).map((j) => [j.params, j.summary]));
    for (const where of [audit, s.td.logs.join('\n'), params]) for (const secret of ['Adorei', 'ana_exemplo', 'Teste']) expect(where).not.toContain(secret);
  });

  it('orçamento por hora e por dia: espera a vaga, passa pela virada do dia e a rampa abre mais', async () => {
    const s = await setup(undefined, { people: 6, config: (c) => Object.assign(c.classes.dm_new, { perHour: 2, perDay: 5, ramp: { initial: 2, stepPerDay: 1 } }) });
    const t0 = s.clock.now();
    await ready(s, [0, 1, 2, 3, 4, 5]);
    await pass(s, 5 * HOUR, undefined, 5 * MIN);
    // Dia 0 da rampa: 2.
    expect(s.tab.to).toHaveLength(2);
    expect((await view(s)).waiting).toMatchObject({ code: ErrorCode.BUDGET_EXHAUSTED, until: expect.any(Number) });
    // O dia do calendário vira às 12 h daqui; a janela é móvel, e nada sai por isso.
    await pass(s, t0 + 20 * HOUR - s.clock.now(), undefined, 5 * MIN);
    expect(s.tab.to).toHaveLength(2);
    await pass(s, t0 + 3 * DAY - s.clock.now(), () => s.tab.to.length === 6, 5 * MIN);
    expect(s.tab.to).toHaveLength(6);
    expect(new Set(s.tab.to).size).toBe(6);
    // Em nenhuma janela de 24 h saíram mais que o teto da rampa daquele dia, nem mais de 2 numa hora.
    const at = sentAt(s);
    for (const t of at) {
      const cap = Math.min(5, 2 + Math.floor((t - t0) / DAY));
      expect(at.filter((x) => x <= t && x > t - DAY).length).toBeLessThanOrEqual(cap);
      expect(at.filter((x) => x <= t && x > t - HOUR).length).toBeLessThanOrEqual(2);
    }
    expect(at.filter((t) => t >= t0 + DAY && t < t0 + 2 * DAY).length).toBeGreaterThan(0);
  });

  it('fora do horário ativo nada sai, e volta sozinho quando ele abre', async () => {
    const s = await setup(undefined, { config: (c) => (c.activeHours.window = { start: '09:00', end: '12:08' }) });
    await ready(s, [0, 1, 2]);
    await pass(s, 90 * MIN);
    const today = s.tab.to.length;
    expect(today).toBeLessThan(3);
    expect((await view(s)).waiting).toMatchObject({ code: ErrorCode.OUTSIDE_ACTIVE_HOURS });
    // Até o começo da manhã seguinte, nada.
    await pass(s, 18 * HOUR, undefined, 5 * MIN);
    expect(s.tab.to).toHaveLength(today);
    expect(await pass(s, 26 * HOUR, () => s.tab.to.length === 3, 5 * MIN)).toBe(true);
    for (const t of sentAt(s)) {
      const h = new Date(t).getUTCHours() * 60 + new Date(t).getUTCMinutes();
      expect(h >= 9 * 60 && h < 12 * 60 + 8, new Date(t).toISOString()).toBe(true);
    }
  });

  it('quem entra na supressão depois de aprovado é pulado, sem abrir o perfil dele', async () => {
    const s = await setup();
    await ready(s, [0, 1, 2]);
    suppress(s.store, { handle: lead(1).username }, 'opt_out');
    expect(await pass(s, 4 * HOUR, () => s.tab.to.length === 2)).toBe(true);
    await pass(s, MIN);
    expect(sentTo(s)).toEqual(['ana', 'caio']);
    expect(s.tab.of('navigate').some((p) => p.url.includes(lead(1).username))).toBe(false);
    expect(await view(s)).toMatchObject({ status: 'done', counts: { sent: 2, skipped: 1 }, codes: { SUPPRESSED: 1 } });
  });

  it('o disjuntor no meio da fila: tudo pausa, nada volta sozinho quando ele fecha, e retomar não repete ninguém', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    await ready(s, [0, 1, 2]);
    await pass(s, MIN);
    expect(sentTo(s)).toEqual(['ana']);
    // Abre com a segunda sendo digitada.
    tab.before = (m) => void (m === 'box_type' && s.td.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' }));
    expect(await pass(s, 2 * HOUR, () => s.td.daemon.breaker.status().open)).toBe(true);
    tab.before = null;
    expect(await view(s)).toMatchObject({ status: 'paused', code: 'FEEDBACK_REQUIRED', counts: { sent: 1, approved: 2 } });
    expect(await code(s, Method.campaign_resume, { campaign: 'Teste' })).toBe(ErrorCode.BLOCKED);
    await pass(s, 26 * HOUR, undefined, 30 * MIN);
    expect(s.td.daemon.breaker.status().open).toBe(false);
    expect(s.tab.to).toHaveLength(1);
    await ok(s, Method.campaign_resume, { campaign: 'Teste' });
    expect(await pass(s, 4 * HOUR, () => s.tab.to.length === 3)).toBe(true);
    await pass(s, 3 * HOUR, undefined, 10 * MIN);
    expect(sentTo(s)).toEqual(['ana', 'bia', 'caio']);
  });

  it('a conta ativa é outra: espera, e volta quando ela volta; trocada no meio, nada sai da conta errada', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    await ready(s, [0, 1]);
    tab.account = TEST_ACCOUNT_B;
    s.td.daemon.campaigns.kick();
    await pass(s, 2 * HOUR, undefined, 5 * MIN);
    // A primeira pode ter saído antes da troca; nenhuma sai da outra conta.
    const before = s.tab.to.length;
    expect((await view(s)).waiting).toEqual({ code: ErrorCode.ACCOUNT_CHANGED, until: null });
    tab.account = TEST_ACCOUNT;
    // Trocada durante a digitação.
    let n = 0;
    tab.before = (m) => void (m === 'box_type' && n++ === 0 && (tab.account = TEST_ACCOUNT_B));
    await pass(s, 2 * HOUR, () => n > 0);
    await pass(s, 5 * MIN);
    tab.account = TEST_ACCOUNT;
    expect(await pass(s, 4 * HOUR, () => s.tab.to.length === 2)).toBe(true);
    expect(before).toBeLessThan(2);
    for (const p of tab.of('box_submit')) expect(p.accountId).toBe(TEST_ACCOUNT.id);
    expect(new Set(s.tab.to).size).toBe(2);
  });

  it('a aba escondida ou fechada: espera, diz o quê, e segue quando ela volta', async () => {
    const tab = new FakeOutboundTab();
    tab.visible = false;
    const s = await setup(tab);
    await ready(s, [0]);
    await pass(s, HOUR, undefined, 5 * MIN);
    expect(tab.calls).toEqual([]);
    expect((await view(s)).waiting).toEqual({ code: ErrorCode.TAB_HIDDEN, until: null });
    tab.visible = true;
    expect(await pass(s, 5 * MIN, () => s.tab.to.length === 1)).toBe(true);
  });

  it('o prazo vence: o que não saiu é pulado, também numa campanha pausada', async () => {
    const s = await setup();
    await ready(s, [0, 1], { days: 1 });
    await pass(s, MIN);
    await ok(s, Method.campaign_pause, { campaign: 'Teste' });
    await pass(s, DAY + HOUR, undefined, 30 * MIN);
    expect(await view(s)).toMatchObject({ status: 'done', code: 'DEADLINE', counts: { sent: 1, skipped: 2 }, codes: { DEADLINE: 2 } });
    expect(await code(s, Method.campaign_resume, { campaign: 'Teste' })).toBe(ErrorCode.WRONG_STATUS);
    expect(s.tab.to).toHaveLength(1);
  });

  it('a fila é por ordem de chegada: a leitura em andamento termina, o envio vai, e a leitura pedida depois dele também', async () => {
    const order: string[] = [];
    let free = () => {};
    const reading: JobType<{ n: string }> = {
      type: 'leitura', paramsSchema: { safeParse: (x: unknown) => ({ success: true, data: x }) } as any,
      step: async (_ctx, job) => {
        order.push(job.params.n);
        if (job.params.n === 'antes') await new Promise<void>((r) => (free = r));
        return { cursor: null, progress: { done: 1, total: 1, unit: 'x' }, done: {} };
      },
    };
    const s = await setup(undefined, { people: 1, jobTypes: [reading] });
    s.tab.before = (m) => void (m === 'box_submit' && order.push('envio'));
    const { jobs } = s.td.daemon;
    jobs.start('leitura', { n: 'antes' });
    await until(() => order.length === 1);
    await ready(s, [0]);
    await until(() => jobsOf(s, 'outbound').length === 1);
    jobs.start('leitura', { n: 'depois' });
    // Só um envio na fila, por mais que o tempo passe.
    for (let i = 0; i < 5; i++) await s.clock.advance(HOUR);
    expect(jobsOf(s, 'outbound')).toHaveLength(1);
    expect(order).toEqual(['antes']);
    free();
    await settle(s);
    expect(order).toEqual(['antes', 'envio', 'depois']);
  });
});

describe('um lead descartado', () => {
  it('depois de aprovada a mensagem: pulado na vez dele, sem abrir o perfil, e os outros seguem', async () => {
    const s = await setup();
    s.tab.visible = false;
    await ready(s, [0, 1]);
    s.leads.setStatus(lead(0).id, 'descartado', 'não é o perfil');
    s.tab.visible = true;
    expect(await pass(s, 2 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    await pass(s, 2 * HOUR, undefined, 5 * MIN);
    expect(sentTo(s)).toEqual(['bia']);
    expect(await view(s)).toMatchObject({ counts: { sent: 1, skipped: 1, failed: 0, approved: 0 }, codes: { WRONG_STATUS: 1 } });
    expect(s.tab.of('navigate').some((p) => p.url.includes(lead(0).username))).toBe(false);
    expect([s.leads.status(lead(0).id), s.leads.contactReached(lead(0).id)]).toEqual(['descartado', null]);
    // Desfeito o descarte depois disso, é um lead como outro: entra noutra campanha, sem correção no histórico.
    await ok(s, Method.campaign_pause, { campaign: 'Teste', end: true });
    expect(s.leads.setStatus(lead(0).id, 'novo', 'mudei de ideia').ok).toBe(true);
    await ok(s, Method.campaign_create, { name: 'Outra', baseText: 'Outro começo', target: { ids: [lead(0).id] } });
    expect(await write(s, [0], 'Outra')).toMatchObject({ saved: 1 });
  });

  it('desfeito antes da vez dele, a aprovação continua valendo', async () => {
    const s = await setup();
    s.tab.visible = false;
    await ready(s, [0]);
    s.leads.setStatus(lead(0).id, 'descartado', 'engano');
    s.leads.setStatus(lead(0).id, 'novo', 'era engano');
    s.tab.visible = true;
    expect(await pass(s, 2 * HOUR, () => s.tab.to.length === 1)).toBe(true);
  });

  it('enquanto a mensagem é digitada: nada é enviado, conta como pulado, e a campanha não pausa nem tenta de novo', async () => {
    const s = await setup();
    let hit = false;
    s.tab.before = (m) => {
      if (m !== 'box_type' || hit) return;
      hit = true;
      s.leads.setStatus(lead(0).id, 'descartado', 'não é o perfil');
    };
    await ready(s, [0], { target: { ids: [lead(0).id] } });
    await pass(s, 3 * HOUR, undefined, 5 * MIN);
    expect([hit, s.tab.count('box_submit'), s.tab.delivered]).toEqual([true, 0, []]);
    expect(await view(s)).toMatchObject({ status: 'done', code: 'COMPLETED', counts: { sent: 0, skipped: 1, failed: 0 }, codes: { WRONG_STATUS: 1 } });
    expect(jobsOf(s, 'outbound')).toHaveLength(1);
  });

  it('antes da aprovação: nem o lote nem o terminal a aprovam, com o motivo; e quem não é mais lead também não', async () => {
    const s = await setup();
    s.tab.visible = false;
    await create(s);
    await write(s, [0, 1, 2]);
    const { entries } = await page(s);
    s.leads.setStatus(lead(0).id, 'descartado', 'não é o perfil');
    s.store.db.sql.prepare('DELETE FROM leads WHERE user_id = ?').run(lead(1).id);
    const terminal = (i: number) => rpc(s, Method.outbound_approve, { id: entries[i]!.messageId, text: entries[i]!.text, by: 'eu', via: 'terminal' });
    expect((await terminal(0)).error).toMatchObject({ code: ErrorCode.WRONG_STATUS, message: expect.stringContaining('descartado') });
    expect((await terminal(1)).error).toMatchObject({ code: ErrorCode.WRONG_STATUS, message: expect.stringContaining('Não é mais um lead') });
    expect(await approveAll(s)).toMatchObject({ approved: 1, failed: 2, failures: [{ leadId: lead(0).id, code: ErrorCode.WRONG_STATUS }, { leadId: lead(1).id }] });
    expect((await view(s)).counts).toMatchObject({ draft: 2, approved: 1 });
  });

  it('claim recusa sozinho, na transação do clique', async () => {
    const s = await setup();
    s.tab.visible = false;
    await ready(s, [0]);
    const { messageId } = (await page(s, 'approved')).entries[0]!;
    s.store.db.sql.prepare("UPDATE campaign_entries SET job_id = 'j' WHERE message_id = ?").run(messageId);
    const claim = () => new Outbox(s.store).claim(messageId!, { text: textOf(0), personId: lead(0).id, jobId: 'j', accountId: TEST_ACCOUNT.id }, 'dm_new', TEST_ACCOUNT.id);
    s.leads.setStatus(lead(0).id, 'descartado', 'não é o perfil');
    expect(claim()).toMatchObject({ ok: false, code: ErrorCode.WRONG_STATUS });
    s.leads.setStatus(lead(0).id, 'novo', 'era engano');
    expect(claim().ok).toBe(true);
  });
});

describe('ninguém recebe duas', () => {
  it('contatado por fora depois de aprovado, ou com uma conversa que já existia: pulado', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    await ready(s, [0, 1, 2]);
    await ok(s, Method.campaign_pause, { campaign: 'Teste' });
    await settle(s);
    const already = s.tab.to.length;
    // Uma DM avulsa, aprovada e enviada, para um lead da campanha.
    const target = already === 0 ? 0 : 1;
    const box = new Outbox(s.store);
    const m = box.create({ kind: 'dm', userId: lead(target).id, handle: lead(target).username, text: 'Avulsa' });
    // Aprová-la agora é recusado; a de antes desta regra, ou de outro caminho, já foi.
    expect(box.approve(m.id, 'Avulsa', 'eu', 'terminal')).toMatchObject({ ok: false, code: ErrorCode.IN_CAMPAIGN });
    s.td.daemon.db.sql.prepare("UPDATE messages SET status = 'sending', sending_at = ? WHERE id = ?").run(s.clock.now(), m.id);
    expect(box.sent(m.id, 'network').ok).toBe(true);
    // O resto já conversa com a conta, por fora deste banco.
    tab.history = [{ from: TEST_ACCOUNT.id, text: 'Oi de meses atrás' }];
    await ok(s, Method.campaign_resume, { campaign: 'Teste' });
    await pass(s, 6 * HOUR, undefined, 5 * MIN);
    expect(new Set(s.tab.to).size).toBe(s.tab.to.length);
    const v = await view(s);
    expect(v).toMatchObject({ status: 'done', codes: { ALREADY_CONTACTED: 3 - already } });
    expect(v.counts.sent).toBe(already);
    for (let i = 0; i < 3; i++) expect(s.leads.status(lead(i).id)).toBe('contatado');
  });

  it('só o job do agendador envia: um pedido avulso da mesma mensagem não sai', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    // Com a conta trocada, o agendador fica parado.
    tab.account = TEST_ACCOUNT_B;
    await create(s, { account: undefined });
    await write(s, [0]);
    tab.account = TEST_ACCOUNT;
    await approveAll(s);
    await settle(s);
    const { messageId } = (await page(s, 'approved')).entries[0]!;
    const r = s.td.daemon.jobs.start('outbound', { id: messageId, action: 'send' });
    if (!r.ok) throw new Error(r.code);
    await settle(s);
    expect(s.td.daemon.jobs.get(r.job.id)).toMatchObject({ status: 'failed', errorCode: ErrorCode.CAMPAIGN_STOPPED });
    expect(tab.count('box_type')).toBe(0);
    tab.account = TEST_ACCOUNT_B;
    expect(await pass(s, HOUR, () => tab.to.length === 1)).toBe(true);
    await pass(s, HOUR);
    expect(tab.to).toHaveLength(1);
  });

  it('pausar com a mensagem sendo digitada: não sai; retomar envia uma vez', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    let n = 0;
    tab.before = async (m) => void (m === 'box_type' && n++ === 0 && (await ok(s, Method.campaign_pause, { campaign: 'Teste' })));
    await ready(s, [0, 1]);
    await pass(s, 2 * HOUR, undefined, 5 * MIN);
    expect(tab.delivered).toEqual([]);
    expect(await view(s)).toMatchObject({ status: 'paused', code: 'USER', counts: { approved: 2 } });
    await ok(s, Method.campaign_resume, { campaign: 'Teste' });
    await pass(s, 4 * HOUR, undefined, 5 * MIN);
    expect(sentTo(s)).toEqual(['ana', 'bia']);
  });

  it('o daemon cai durante a digitação, ou logo depois do clique: ao voltar, ninguém recebe de novo', async () => {
    for (const when of ['box_type', 'box_submit'] as const) {
      const tab = new FakeOutboundTab();
      const s = await setup(tab);
      let hit = false;
      const down = new Promise<void>((resolve) => {
        tab.before = async (m) => {
          if (m !== when || hit) return;
          hit = true;
          if (when === 'box_submit') {
            // O texto chegou do outro lado, e o daemon não viu a resposta.
            tab.delivered.push(textOf(0));
            tab.to.push(lead(0).username);
          }
          resolve();
          await new Promise(() => {});
        };
      });
      await ready(s, [0, 1]);
      await down;
      await s.close();
      tab.before = null;
      const again = await setup(tab, { dirs: s.dirs, clock: s.clock });
      await pass(again, 5 * HOUR, undefined, 5 * MIN);
      if (when === 'box_submit') {
        // Pode ter ido: a campanha para, e o usuário decide.
        expect(await view(again)).toMatchObject({ status: 'paused', code: ErrorCode.SEND_UNCERTAIN, counts: { uncertain: 1, approved: 1 } });
        expect(sentTo(again)).toEqual(['ana']);
        await ok(again, Method.campaign_resume, { campaign: 'Teste' });
        await pass(again, 5 * HOUR, undefined, 5 * MIN);
      }
      expect(sentTo(again), when).toEqual(['ana', 'bia']);
      await again.close();
    }
  });

  it('sem resposta certa, ou recusada pelo Instagram: a campanha pausa, e a pessoa não é tentada de novo', async () => {
    for (const [send, status, c] of [['silent', 'uncertain', ErrorCode.SEND_UNCERTAIN], ['refused', 'failed', ErrorCode.SEND_REFUSED]] as const) {
      const tab = new FakeOutboundTab();
      tab.send = send;
      const s = await setup(tab);
      await ready(s, [0, 1]);
      await pass(s, 3 * HOUR, undefined, 5 * MIN);
      expect(await view(s), send).toMatchObject({ status: 'paused', code: c, counts: { [status]: 1, approved: 1 } });
      expect(tab.count('box_submit')).toBe(1);
      tab.send = 'ok';
      await ok(s, Method.campaign_resume, { campaign: 'Teste' });
      await pass(s, 5 * HOUR, undefined, 5 * MIN);
      expect(tab.of('box_submit').map((p) => p.box.thread.split('_')[0]), send).toEqual(['ana', 'bia']);
      await s.close();
    }
  });

  it('a página não deixa enviar: tenta de novo uma vez, pula, e três falhas seguidas pausam a campanha', async () => {
    const tab = new FakeOutboundTab();
    tab.send = 'no_click';
    const s = await setup(tab);
    await ready(s, [0, 1, 2]);
    await pass(s, 12 * HOUR, undefined, 5 * MIN);
    expect(await view(s)).toMatchObject({ status: 'paused', code: ErrorCode.BOX_MISMATCH });
    expect(tab.count('box_submit')).toBe(3);
    tab.send = 'ok';
    await ok(s, Method.campaign_resume, { campaign: 'Teste' });
    await pass(s, 6 * HOUR, undefined, 5 * MIN);
    // As três tinham falhado uma vez cada: a segunda tentativa vale.
    expect(sentTo(s).sort()).toEqual(['ana', 'bia', 'caio']);
    expect(new Set(s.tab.to).size).toBe(3);
  });

  it('quem tem uma DM avulsa aprovada não entra; descartar com correção não apaga o contato', async () => {
    const s = await setup();
    const box = new Outbox(s.store);
    const m = box.create({ kind: 'dm', userId: lead(0).id, handle: lead(0).username, text: 'Avulsa' });
    box.approve(m.id, 'Avulsa', 'eu', 'terminal');
    expect((await create(s)).leftOut).toEqual({ WRONG_STATUS: 1 });
    // E ao contrário: com a da campanha aprovada, a avulsa não é.
    s.tab.visible = false;
    await write(s, [1]);
    await approveAll(s);
    const other = box.create({ kind: 'dm', userId: lead(1).id, handle: lead(1).username, text: 'Avulsa também' });
    expect(await code(s, Method.outbound_approve, { id: other.id, text: other.text, by: 'eu', via: 'terminal' })).toBe(ErrorCode.IN_CAMPAIGN);
    await ok(s, Method.campaign_pause, { campaign: 'Teste', end: true });
    s.leads.setStatus(lead(1).id, 'contatado', 'por fora');
    s.leads.setStatus(lead(1).id, 'descartado', 'não quis', { correction: true });
    expect(s.leads.setStatus(lead(1).id, 'novo', 'de volta').ok).toBe(false);
    expect(s.leads.contactReached(lead(1).id)).toBe('contatado');
  });

  it('aprovada no terminal, sai logo; pausada a campanha, a navegação do intervalo também para', async () => {
    const s = await setup();
    await create(s);
    await write(s, [0, 1]);
    await settle(s);
    const drafts = (await page(s)).entries;
    for (const d of drafts) await ok(s, Method.outbound_approve, { id: d.messageId, text: d.text, by: 'eu', via: 'terminal' });
    await settle(s);
    expect(sentTo(s)).toEqual(['ana']);
    // A navegação do intervalo fica presa na página; a pausa a cancela.
    let hold = true;
    s.tab.before = async (m) => {
      while (m === 'navigate' && hold) await new Promise((r) => setTimeout(r, 2));
    };
    for (let i = 0; i < 60 && jobsOf(s, 'browse').length === 0; i++) {
      await s.clock.advance(MIN);
      await new Promise((r) => setTimeout(r, 10));
    }
    await until(() => jobsOf(s, 'browse')[0]?.status === 'running');
    await ok(s, Method.campaign_pause, { campaign: 'Teste' });
    await until(() => jobsOf(s, 'browse')[0]?.status === 'cancelled');
    hold = false;
    await settle(s);
    expect(sentTo(s)).toEqual(['ana']);
  });

  it('uma correção no histórico, uma pessoa por vez, libera outra primeira mensagem; o texto de antes continua proibido', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab);
    await ready(s, [0, 1]);
    await pass(s, 4 * HOUR, () => tab.to.length === 2, 5 * MIN);
    await pass(s, HOUR);
    const fix = (target: unknown) => ok(s, Method.leads_update, { target, change: { status: 'novo', reason: 'conta de teste', correction: true } });
    // Em lote, ninguém que recebeu uma DM é liberado; nem por um filtro que pega um só.
    expect(await fix({ filter: { list: 'Lista' } })).toMatchObject({ failed: 2 });
    s.leads.addTag(lead(0).id, 'uma');
    expect(await fix({ filter: { tags: ['uma'] } })).toMatchObject({ failed: 1 });
    expect(s.leads.status(lead(0).id)).toBe('contatado');
    const again = (name: string) => ({ name, baseText: BASE, target: { ids: [lead(0).id] } });
    expect(await code(s, Method.campaign_create, again('Dois'))).toBe(ErrorCode.NOT_FOUND);
    await fix({ ids: [lead(0).id] });
    await create(s, again('Dois'));
    expect(await ok(s, Method.campaign_write, { campaign: 'Dois', messages: [{ lead: lead(0).id, text: textOf(0) }] })).toMatchObject({ saved: 0, failures: [{ code: ErrorCode.DUPLICATE_MESSAGE }] });
    await write(s, [0], 'Dois', () => 'Ana, uma segunda ideia para as suas peças.');
    // Quem aprova vê que ela já recebeu uma.
    expect((await page(s, 'draft', { campaign: 'Dois' })).entries[0]!.lastDmAt).toBe(sentAt(s)[0]);
    await approveAll(s, 'Dois');
    // A conversa mostra a de antes da correção, que não conta.
    tab.delivered.splice(0);
    tab.to.splice(0);
    tab.history = [{ from: TEST_ACCOUNT.id, text: textOf(0), at: s.clock.now() - 2 * HOUR }, { from: lead(0).id, text: 'Oi!', at: s.clock.now() - 2 * HOUR }];
    expect(await pass(s, 2 * HOUR, () => tab.to.length === 1)).toBe(true);
    await pass(s, 2 * HOUR, undefined, 5 * MIN);
    expect(tab.delivered).toEqual(['Ana, uma segunda ideia para as suas peças.']);
    expect(tab.of('box_submit').at(-1).cls).toBe('dm_new');
    expect(await code(s, Method.campaign_create, again('Três'))).toBe(ErrorCode.NOT_FOUND);
  });
});

describe('toque de aquecimento', () => {
  it('seguir antes da DM, só de quem está aprovado; sem post para curtir, a DM vai sem ele', async () => {
    const s = await setup();
    await create(s, { warmup: 'follow' });
    await write(s, [0]);
    await pass(s, HOUR, undefined, 5 * MIN);
    expect(s.tab.calls).toEqual([]);
    await approveAll(s);
    expect(await pass(s, 5 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    const [touch] = jobsOf(s, 'engage');
    expect(touch).toMatchObject({ status: 'done', params: { action: 'follow', handle: lead(0).username } });
    expect(jobsOf(s, 'engage')).toHaveLength(1);
    expect(sentAt(s)[0]! - touch!.finishedAt!).toBeGreaterThanOrEqual(CAMPAIGN_WARMUP_LEAD_MS);
    expect((await page(s, 'sent')).entries[0]!.warmup).toBe('done');
    await ok(s, Method.campaign_pause, { campaign: 'Teste', end: true });

    s.store.upsertPost(post(1, media('image'), { id: '3100000000000000001_' + lead(1).id, pk: '3100000000000000001', shortcode: 'EXEMPLO01', owner: user(lead(1).id, lead(1).username) }));
    await create(s, { name: 'Curtir', warmup: 'like' });
    await write(s, [1, 2], 'Curtir');
    await approveAll(s, 'Curtir');
    expect(await pass(s, 8 * HOUR, () => s.tab.to.length === 3, 5 * MIN)).toBe(true);
    const e = (await page(s, 'sent', { campaign: 'Curtir' })).entries;
    // O post da aba simulada é de outra pessoa: nada é curtido, e o toque nunca impede a DM.
    expect(e.map((x) => x.warmup)).toEqual([ErrorCode.WRONG_PERSON, 'NO_POST']);
    expect(s.tab.liked).toBe(false);
  });

  it('o handle hoje é de outra pessoa, ou a conta ativa é outra: ninguém é seguido', async () => {
    const tab = new FakeOutboundTab();
    const s = await setup(tab, { people: 1 });
    tab.handles[lead(0).username] = '2999999999';
    await ready(s, [0], { warmup: 'follow' });
    await pass(s, 4 * HOUR, undefined, 5 * MIN);
    expect(tab.count('follow_set')).toBe(0);
    expect(await view(s)).toMatchObject({ status: 'done', codes: { WRONG_PERSON: 1 } });

    // A conta muda com o toque já na fila.
    const reading: JobType<object> = { type: 'leitura', paramsSchema: { safeParse: (x: unknown) => ({ success: true, data: x }) } as any, step: async () => { await gate; return { cursor: null, progress: { done: 1, total: 1, unit: 'x' }, done: {} }; } };
    let free = () => {};
    const gate = new Promise<void>((r) => (free = r));
    const t = new FakeOutboundTab();
    const b = await setup(t, { people: 1, jobTypes: [reading] });
    b.td.daemon.jobs.start('leitura', {});
    await ready(b, [0], { warmup: 'follow' });
    await until(() => jobsOf(b, 'engage').length === 1);
    t.account = TEST_ACCOUNT_B;
    free();
    await pass(b, 2 * HOUR, undefined, 5 * MIN);
    expect([t.count('follow_set'), t.count('box_type')]).toEqual([0, 0]);
    expect((await view(b)).waiting).toMatchObject({ code: ErrorCode.ACCOUNT_CHANGED });

    // Ou no meio do próprio toque, com o perfil já aberto.
    const u = new FakeOutboundTab();
    const c = await setup(u, { people: 1 });
    u.before = (m) => void (m === 'navigate' && (u.account = TEST_ACCOUNT_B));
    await ready(c, [0], { warmup: 'follow' });
    await pass(c, HOUR, undefined, 5 * MIN);
    expect(u.count('follow_set')).toBe(0);
  });

  it('o toque esperando o orçamento dele não segura a DM nem as outras campanhas', async () => {
    const s = await setup(undefined, { people: 2, config: (c) => Object.assign(c.classes.follow, { perHour: 1, perDay: 1 }) });
    await create(s, { warmup: 'follow', target: { ids: [lead(0).id] } });
    await write(s, [0]);
    await create(s, { name: 'Dois', target: { ids: [lead(1).id] } });
    await write(s, [1], 'Dois');
    // Outro job gasta a única vaga entre a conferência e a licença.
    let spent = false;
    s.tab.before = async (m) => {
      if (m !== 'navigate' || spent) return;
      spent = true;
      await s.td.daemon.governor.acquire('follow');
    };
    await approveAll(s);
    await approveAll(s, 'Dois');
    expect(await pass(s, 4 * HOUR, () => s.tab.to.length === 2)).toBe(true);
    await pass(s, MIN);
    expect((await page(s, 'sent')).entries[0]!.warmup).toBe(ErrorCode.BUDGET_EXHAUSTED);
  });
});

describe('retenção', () => {
  it('um lead à espera numa campanha não esfria; depois dela saem o texto, o handle e as linhas dele', async () => {
    const s = await setup(undefined, { people: 4 });
    await create(s, { days: 90 });
    await write(s, [0, 1]);
    s.clock.setNow(s.clock.now() + 89 * DAY);
    expect(runRetention(s.store, 30, true)).toMatchObject({ leads: 0, remaining: 4 });
    expect((await view(s)).counts).toMatchObject({ draft: 2, to_write: 2 });
    await approveAll(s);
    expect(await pass(s, 10 * HOUR, () => s.tab.to.length === 2, 5 * MIN)).toBe(true);
    await ok(s, Method.campaign_pause, { campaign: 'Teste', end: true });
    s.clock.setNow(s.clock.now() + 100 * DAY);
    expect(runRetention(s.store, 90, true)).toMatchObject({ leads: 4, messages: 2, remaining: 0 });
    const { sql } = s.td.daemon.db;
    expect(sql.prepare('SELECT m.text, m.handle, e.user_id FROM campaign_entries e LEFT JOIN messages m ON m.id = e.message_id ORDER BY e.id').all()).toEqual([0, 1].map((i) => ({ text: null, handle: null, user_id: lead(i).id })));
    expect(sql.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect((await page(s, 'sent')).entries.map((e) => e.lead)).toEqual([null, null]);
    // De volta ao banco, quem já recebeu continua fora de outra campanha.
    s.store.upsertUser(user(lead(0).id, lead(0).username));
    s.leads.save(lead(0).id, { interaction: 'manual' });
    expect(await code(s, Method.campaign_create, { name: 'Depois', baseText: BASE, target: { ids: [lead(0).id] } })).toBe(ErrorCode.NOT_FOUND);
  });
});

// Follow-up (sessão 6.5) com o daemon de verdade, a aba e o inbox simulados e o relógio falso: um por pessoa, para sempre; só a quem recebeu a primeira e não
// respondeu, depois dos dias pedidos, da mesma conta, com outro texto; e nada sai na dúvida. Pessoas, ids e textos inventados.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, FOLLOW_UP_DEFAULT_DAYS, Method } from '@insta/shared';
import type { CampaignView } from '@insta/shared';
import { Outbox, runRetention, suppress, textHash } from '../src/index';
import { sinceFirst } from '../src/jobs/outbound';
import { TEST_ACCOUNT, TEST_ACCOUNT_B } from '../src/testing';
import { DAY, HOUR, MIN, approveAll, closeAll, code, create, lead, ok, page, pass, ready, rpc, settle, setup, textOf, view, write } from './campaign-setup';
import type { Opts, S } from './campaign-setup';
import { FakeInbox } from './fake-inbox';
import type { FakeMessage, FakeThread } from './fake-inbox';
import { FakeOutboundTab } from './fake-outbound-tab';
import { user } from './ig-builders';

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeAll);

const FU = 'Teste (follow-up)';
const FU_BASE = 'Oi {nome}, passando para saber se minha mensagem chegou.';
const WORDS = ['do forno', 'das cordas', 'do ponto cruz', 'da madeira', 'do canteiro', 'da tinta', 'do pão', 'da luz'];
const again = (i: number) => lead(i).fullName.split(' ')[0] + ', fiquei pensando na parte ' + WORDS[i] + '. Conseguiu ver minha mensagem?';
const me = (i: number, at: number): FakeMessage => ({ from: TEST_ACCOUNT.id, text: textOf(i), at });
const them = (i: number, at: number, text = 'Oi! Pode sim'): FakeMessage => ({ from: lead(i).id, text, at });

/** Leads que já receberam a primeira mensagem, agora, da conta de teste, e a conversa de cada um no inbox. */
async function firsts(who: number[], opts: Opts = {}) {
  const tab = new FakeOutboundTab();
  const inbox = new FakeInbox(tab);
  const s = { ...(await setup(tab, { people: who.length, ...opts })), inbox };
  tab.visible = false;
  await ready(s, who, { target: { ids: who.map((i) => lead(i).id) } });
  const at = s.clock.now();
  for (const i of who) {
    const { id } = s.store.db.sql.prepare("SELECT id FROM messages WHERE user_id = ? AND status = 'approved'").get(lead(i).id) as { id: string };
    delivered(s, id, i, at);
    talk(s, i, []);
  }
  tab.visible = true;
  await ok(s, Method.campaign_pause, { campaign: 'Teste', end: true });
  return s;
}
type F = S & { inbox: FakeInbox };
function delivered(s: S, id: string, i: number, at = s.clock.now()): void {
  s.store.db.sql.prepare("UPDATE messages SET status = 'sent', confirmed_by = 'both', class = 'dm_new', account_id = ?, thread_id = ?, remote_id = ?, sending_at = ?, sent_at = ?, updated_at = ? WHERE id = ?")
    .run(TEST_ACCOUNT.id, '8' + lead(i).id, 'mid.$r' + i, at, at, at, id);
  s.leads.markContacted(lead(i).id, 'DM enviada');
}
/** A conversa no inbox: a primeira mensagem, e o que veio depois. Lida, a não ser que se diga. */
function talk(s: F, i: number, after: FakeMessage[], more: Partial<FakeThread> = {}): void {
  const { sent_at } = s.store.db.sql.prepare("SELECT MIN(sent_at) AS sent_at FROM messages WHERE user_id = ? AND status = 'sent'").get(lead(i).id) as { sent_at: number };
  const messages = [me(i, sent_at), ...after];
  s.inbox.threads = [...s.inbox.threads.filter((t) => t.user.id !== lead(i).id), { id: '8' + lead(i).id, user: lead(i), messages, readUntil: messages.at(-1)!.at, ...more }];
  s.tab.history = s.inbox.threads.flatMap((t) => t.messages.map((m) => ({ from: m.from, text: m.text ?? '', at: m.at, with: t.user.username })));
}
const follow = (s: S, more: Record<string, unknown> = {}) => ok(s, Method.campaign_follow_up, { campaign: 'Teste', baseText: FU_BASE, ...more });
/** Escritos, vistos e aprovados. */
async function approved(s: S, who: number[], more: Record<string, unknown> = {}) {
  await follow(s, more);
  expect(await write(s, who, FU, again)).toMatchObject({ failed: 0 });
  return approveAll(s, FU);
}
const leftOut = async (s: S, more: Record<string, unknown> = {}): Promise<Record<string, number>> => {
  const r = await rpc(s, Method.campaign_follow_up, { campaign: 'Teste', baseText: FU_BASE, ...more });
  if (r.ok) return r.result.leftOut;
  return Object.fromEntries([...r.error.message.matchAll(/([A-Z_]+): (\d+)/g)].map((m: string[]) => [m[1]!, Number(m[2])]));
};
const paths = (s: S) => s.tab.of('navigate').map((p) => new URL(p.url).pathname);
const fu = (s: S): Promise<CampaignView> => view(s, FU);

describe('um follow-up aprovado', () => {
  it('sai uma vez para cada um que não respondeu, com o inbox lido antes, e a campanha da primeira continua acabada', async () => {
    const s = await firsts([0, 1, 2]);
    await s.clock.advance(6 * DAY);
    talk(s, 1, [them(1, s.clock.now() - DAY)]);
    // A resposta da segunda ainda não foi vista por ninguém: ela entra, e a leitura antes do primeiro envio a tira.
    const made = await follow(s);
    expect(made).toMatchObject({ leftOut: {}, campaign: { name: FU, status: 'active', warmup: 'none', account: { id: TEST_ACCOUNT.id }, followUp: { of: { name: 'Teste' }, afterDays: FOLLOW_UP_DEFAULT_DAYS, openUnlisted: false }, counts: { to_write: 3 } } });
    const todo = await page(s, 'to_write', { campaign: FU });
    expect(todo.entries[0]).toMatchObject({ first: { text: textOf(0) }, lastDmAt: null });
    expect(todo.entries[0]!.first!.dueAt - todo.entries[0]!.first!.sentAt).toBe(FOLLOW_UP_DEFAULT_DAYS * DAY);
    await write(s, [0, 1, 2], FU, again);
    // Sem o sim do usuário nada sai.
    await pass(s, 5 * HOUR, undefined, 10 * MIN);
    expect(s.tab.delivered).toEqual([]);
    expect(await approveAll(s, FU)).toMatchObject({ approved: 3 });
    expect(await pass(s, 6 * HOUR, () => s.tab.to.length === 2, 2 * MIN)).toBe(true);
    await pass(s, 6 * HOUR, undefined, 5 * MIN);
    expect(s.tab.delivered).toEqual([again(0), again(2)]);
    expect(await fu(s)).toMatchObject({ status: 'done', code: 'COMPLETED', counts: { sent: 2, skipped: 1 }, codes: { REPLIED: 1 } });
    expect(s.leads.status(lead(1).id)).toBe('respondeu');
    expect(paths(s)).not.toContain('/' + lead(1).username + '/');
    // Antes de cada perfil, a lista do inbox; nenhuma conversa aberta por ela mesma.
    const visits = paths(s).filter((p) => p === '/direct/inbox/' || p.includes('_exemplo'));
    expect(visits).toEqual(['/direct/inbox/', '/' + lead(0).username + '/', '/direct/inbox/', '/' + lead(2).username + '/']);
    expect(s.inbox.opened).toEqual([]);
    // Conta como DM nova, também depois de a conversa existir.
    expect(s.tab.of('box_submit').map((p) => p.cls)).toEqual(['dm_new', 'dm_new']);
    expect(await view(s)).toMatchObject({ status: 'done', code: 'ENDED', counts: { sent: 3 } });
    // Acabou: nem outro follow-up, nem um follow-up do follow-up, nem outra primeira mensagem.
    expect(await leftOut(s)).toEqual({ ALREADY_CONTACTED: 2, REPLIED: 1 });
    expect(await code(s, Method.campaign_follow_up, { campaign: FU, baseText: 'Outra coisa ainda' })).toBe(ErrorCode.WRONG_STATUS);
    expect((await rpc(s, Method.campaign_create, { name: 'Outra', baseText: 'Outro começo', target: { filter: { list: 'Lista' } } })).error.message).toContain('ALREADY_CONTACTED: 3');
  });

  it('espera os dias de cada um; quem só os completa depois do prazo fica de fora', async () => {
    const s = await firsts([0, 1]);
    const t0 = s.clock.now();
    s.store.db.sql.prepare('UPDATE messages SET sent_at = sent_at + ? WHERE user_id = ?').run(2 * DAY, lead(1).id);
    talk(s, 1, []);
    await s.clock.advance(3 * DAY);
    expect(await leftOut(s, { days: 1, name: 'Curta' })).toEqual({ TOO_EARLY: 2 });
    await approved(s, [0, 1], { afterDays: 4 });
    await pass(s, 5 * MIN);
    expect((await fu(s)).waiting).toEqual({ code: ErrorCode.TOO_EARLY, until: t0 + 4 * DAY });
    // Nem pelo job, por fora do agendador, ele sai antes.
    const { messageId } = (await page(s, 'approved', { campaign: FU })).entries[0]!;
    expect(new Outbox(s.store).refusal(messageId!, { text: again(0), personId: lead(0).id, accountId: TEST_ACCOUNT.id })!.code).toBe(ErrorCode.TOO_EARLY);
    await pass(s, 4 * DAY - (s.clock.now() - t0) - MIN, undefined, HOUR);
    expect(s.tab.delivered).toEqual([]);
    expect(await pass(s, 2 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    await pass(s, DAY, undefined, HOUR);
    expect(s.tab.delivered).toEqual([again(0)]);
    expect(await pass(s, 2 * DAY, () => s.tab.to.length === 2, HOUR)).toBe(true);
    expect(s.tab.delivered).toEqual([again(0), again(1)]);
  });

  it('com a conta trocada na aba, espera a da primeira mensagem', async () => {
    const s = await firsts([0]);
    await s.clock.advance(6 * DAY);
    await approved(s, [0]);
    s.tab.account = TEST_ACCOUNT_B;
    await pass(s, 3 * HOUR, undefined, 10 * MIN);
    expect(s.tab.count('box_type')).toBe(0);
    expect((await fu(s)).waiting).toMatchObject({ code: ErrorCode.ACCOUNT_CHANGED });
    s.tab.account = TEST_ACCOUNT;
    expect(await pass(s, 3 * HOUR, () => s.tab.to.length === 1)).toBe(true);
  });
});

describe('quem não recebe follow-up', () => {
  it('respondeu, converteu, descartado, suprimido, corrigido, sem certeza da primeira, com outra DM depois, ou de outra conta', async () => {
    const s = await firsts([0, 1, 2, 3, 4, 5, 6, 7]);
    await s.clock.advance(6 * DAY);
    const { sql } = s.store.db;
    s.leads.setStatus(lead(0).id, 'respondeu', 'respondeu por fora');
    s.leads.setStatus(lead(1).id, 'convertido', 'comprou');
    s.leads.setStatus(lead(2).id, 'descartado', 'não é o perfil');
    suppress(s.store, { userId: lead(3).id }, 'opt_out');
    s.leads.setStatus(lead(4).id, 'novo', 'engano', { correction: true });
    sql.prepare("UPDATE messages SET status = 'uncertain' WHERE user_id = ?").run(lead(5).id);
    const box = new Outbox(s.store);
    delivered(s, box.create({ kind: 'dm', userId: lead(6).id, handle: lead(6).username, text: 'Avulsa' }).id, 6);
    sql.prepare('UPDATE messages SET account_id = ? WHERE user_id = ?').run(TEST_ACCOUNT_B.id, lead(7).id);
    const r = await rpc(s, Method.campaign_follow_up, { campaign: 'Teste', baseText: FU_BASE });
    expect(r.error.code).toBe(ErrorCode.NOT_FOUND);
    expect(await leftOut(s)).toEqual({ REPLIED: 2, WRONG_STATUS: 2, SUPPRESSED: 1, SEND_UNCERTAIN: 1, ALREADY_CONTACTED: 1, ACCOUNT_CHANGED: 1 });
    expect(await ok(s, Method.campaign_list)).toMatchObject({ campaigns: [{ name: 'Teste' }] });
  });

  it('uma resposta vista no inbox vale também depois de uma correção no histórico', async () => {
    const s = await firsts([0]);
    await s.clock.advance(6 * DAY);
    s.store.db.sql.prepare('INSERT INTO dm_replies (user_id, account_id, thread_id, first_at, last_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(lead(0).id, TEST_ACCOUNT.id, 't', s.clock.now() - DAY, s.clock.now() - DAY, s.clock.now());
    s.leads.setStatus(lead(0).id, 'respondeu', 'respondeu');
    s.leads.setStatus(lead(0).id, 'contatado', 'era uma resposta automática', { correction: true });
    expect(await leftOut(s)).toEqual({ REPLIED: 1 });
  });

  it('ninguém recebeu a primeira, ou o texto-base é o mesmo: nenhuma campanha', async () => {
    const s = await setup();
    await create(s);
    expect(await code(s, Method.campaign_follow_up, { campaign: 'Teste', baseText: FU_BASE })).toBe(ErrorCode.NOT_FOUND);
    const t = await firsts([0]);
    await t.clock.advance(6 * DAY);
    for (const baseText of ['oi {nome}, vi seu trabalho e queria te mostrar uma ideia!!', 'Veja exemplo.com']) expect(await code(t, Method.campaign_follow_up, { campaign: 'Teste', baseText })).toBe(ErrorCode.TEXT_REJECTED);
    expect(await code(t, Method.campaign_follow_up, { campaign: 'Teste', baseText: FU_BASE, afterDays: 1 })).toBe(ErrorCode.BAD_REQUEST);
  });
});

describe('um por pessoa, para sempre', () => {
  it('nem depois de uma correção, de outra campanha e de outra primeira mensagem', async () => {
    const s = await firsts([0]);
    await s.clock.advance(6 * DAY);
    await approved(s, [0]);
    expect(await pass(s, 3 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    await pass(s, HOUR);
    await s.clock.advance(DAY);
    // O usuário corrige o histórico, um lead por vez, e ela recebe outra primeira mensagem.
    s.leads.setStatus(lead(0).id, 'novo', 'pode receber outra', { correction: true });
    s.tab.visible = false;
    await create(s, { name: 'Segunda', baseText: 'Outro começo de conversa' });
    await write(s, [0], 'Segunda', () => 'Ana, uma pergunta nova sobre o forno.');
    await approveAll(s, 'Segunda');
    const { id } = s.store.db.sql.prepare("SELECT id FROM messages WHERE status = 'approved'").get() as { id: string };
    delivered(s, id, 0);
    await s.clock.advance(6 * DAY);
    for (const campaign of ['Segunda', 'Teste']) expect((await rpc(s, Method.campaign_follow_up, { campaign, baseText: 'Mais uma coisa', name: 'X ' + campaign })).error.message).toContain('ALREADY_CONTACTED: 1');
  });

  it('nem depois de a retenção apagar a pessoa e ela voltar a ser lead; e quem respondeu antes dela continua de fora', async () => {
    const s = await firsts([0, 1, 2]);
    await s.clock.advance(6 * DAY);
    s.leads.markReplied(lead(1).id, 'respondeu');
    s.leads.setStatus(lead(1).id, 'descartado', 'não quer');
    await approved(s, [0], {});
    expect(await pass(s, 3 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    await pass(s, HOUR);
    await ok(s, Method.campaign_pause, { campaign: FU, end: true });
    await s.clock.advance(100 * DAY);
    expect(runRetention(s.store, 90, true).leads).toBe(3);
    expect(await leftOut(s)).toEqual({ NOT_FOUND: 3 });
    for (const i of [0, 1, 2]) {
      s.store.upsertUser(user(lead(i).id, lead(i).username, { fullName: lead(i).fullName }));
      s.leads.save(lead(i).id, { interaction: 'manual' });
    }
    // A terceira recebeu só a primeira, há tempo: pode. Mas não o que já recebeu, que hoje só se conhece pelo hash.
    expect(await follow(s, { name: 'Voltaram' })).toMatchObject({ leftOut: { ALREADY_CONTACTED: 1, REPLIED: 1 }, campaign: { counts: { to_write: 1 } } });
    // A pontuação muda o hash do texto, mas não a chave das palavras dele.
    for (const text of [textOf(2).toUpperCase(), textOf(2).replaceAll('!', '...') + ' 🙂']) expect((await write(s, [2], 'Voltaram', () => text)).failures, text).toMatchObject([{ code: ErrorCode.DUPLICATE_MESSAGE }]);
    expect((await page(s, 'to_write', { campaign: 'Voltaram' })).entries[0]!.first).toMatchObject({ text: null });
  });

  it('uma resposta que chega depois de a retenção apagar a pessoa também não se perde na retenção seguinte', async () => {
    const s = await firsts([0]);
    await s.clock.advance(100 * DAY);
    runRetention(s.store, 90, true);
    s.store.db.sql.prepare('INSERT INTO dm_replies (user_id, account_id, thread_id, first_at, last_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(lead(0).id, TEST_ACCOUNT.id, 't', s.clock.now(), s.clock.now(), s.clock.now());
    await s.clock.advance(100 * DAY);
    runRetention(s.store, 90, true);
    expect(s.store.db.sql.prepare('SELECT COUNT(*) AS n FROM dm_replies').get()).toEqual({ n: 0 });
    s.store.upsertUser(user(lead(0).id, lead(0).username, { fullName: lead(0).fullName }));
    s.leads.save(lead(0).id, { interaction: 'manual' });
    expect(await leftOut(s)).toEqual({ REPLIED: 1 });
  });

  it('um envio sem resposta certa conta como follow-up; só o usuário, dizendo que não está lá, libera', async () => {
    const s = await firsts([0, 1]);
    await s.clock.advance(6 * DAY);
    s.tab.send = 'drop';
    await approved(s, [0, 1]);
    expect(await pass(s, 3 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    await pass(s, HOUR);
    expect(await fu(s)).toMatchObject({ status: 'paused', code: ErrorCode.SEND_UNCERTAIN, counts: { uncertain: 1 } });
    s.tab.send = 'ok';
    await ok(s, Method.campaign_resume, { campaign: FU });
    await pass(s, DAY, undefined, HOUR);
    expect(s.tab.delivered).toEqual([again(0), again(1)]);
    expect(await leftOut(s)).toEqual({ ALREADY_CONTACTED: 2 });
    const { messageId } = (await page(s, 'uncertain', { campaign: FU })).entries[0]!;
    await ok(s, Method.outbound_resolve, { id: messageId, sent: false });
    expect(await follow(s, { name: 'De novo' })).toMatchObject({ leftOut: { ALREADY_CONTACTED: 1 }, campaign: { counts: { to_write: 1 } } });
  });

  it('o daemon cai durante a digitação, ou logo depois do clique: ao voltar, no máximo um chega', async () => {
    for (const when of ['box_type', 'box_submit'] as const) {
      const s = await firsts([0]);
      await s.clock.advance(6 * DAY);
      let hit = false;
      const down = new Promise<void>((resolve) => {
        s.tab.before = async (m) => {
          if (m !== when || hit) return;
          hit = true;
          if (when === 'box_submit') {
            s.tab.delivered.push(again(0));
            s.tab.to.push(lead(0).username);
          }
          resolve();
          await new Promise(() => {});
        };
      });
      await approved(s, [0]);
      // Anda até o ponto da queda; depois dela o banco fecha no meio de uma volta.
      void pass(s, HOUR, () => hit).catch(() => {});
      await down;
      await s.close();
      s.tab.before = null;
      const back = await setup(s.tab, { clock: s.clock, dirs: s.dirs, people: 1 });
      await pass(back, DAY, undefined, 30 * MIN);
      expect(s.tab.delivered, when).toEqual([again(0)]);
      expect((await fu(back)).counts, when).toMatchObject(when === 'box_type' ? { sent: 1 } : { uncertain: 1 });
    }
  });
});

describe('o texto', () => {
  it('nunca o que a pessoa já recebeu, nem com outra pontuação, nem o de outra pessoa', async () => {
    const s = await firsts([0, 1]);
    await s.clock.advance(6 * DAY);
    await follow(s);
    const texts = [textOf(0), textOf(0).toUpperCase(), textOf(0).replace('!', '...') + ' 🙂', textOf(0).replace(', Ana', '')];
    for (const text of texts) expect((await write(s, [0], FU, () => text)).failures[0], text).toMatchObject({ code: expect.stringMatching(/DUPLICATE_MESSAGE|TEXT_REJECTED/) });
    expect((await write(s, [0], FU, () => textOf(1))).failures[0].code).toBe(ErrorCode.TEXT_REJECTED);
    expect(await write(s, [0], FU, again)).toMatchObject({ saved: 1 });
    expect((await write(s, [1], FU, () => again(0))).failures[0].code).toBe(ErrorCode.TEXT_REJECTED);
    // Editado pela página, passa pelo mesmo.
    const { messageId } = (await page(s, 'draft', { campaign: FU })).entries[0]!;
    expect(await code(s, Method.outbound_edit, { id: messageId, text: textOf(0) })).toBe(ErrorCode.DUPLICATE_MESSAGE);
  });
});

describe('na dúvida, não sai', () => {
  const cases: { name: string; set: (s: F) => void; open?: boolean; code: string }[] = [
    { name: 'a conversa está não lida', set: (s) => talk(s, 0, [], { readUntil: 0 }), code: ErrorCode.REPLY_UNKNOWN },
    { name: 'a conversa não está na lista, e o usuário não deixou abrir', set: (s) => talk(s, 0, [], { unlisted: true }), code: ErrorCode.REPLY_UNKNOWN },
    { name: 'a conversa aberta tem uma resposta que a lista não mostrou', set: (s) => talk(s, 0, [them(0, s.clock.now() - HOUR)], { unlisted: true }), open: true, code: ErrorCode.REPLIED },
    { name: 'a conta já escreveu de novo, à mão', set: (s) => talk(s, 0, [{ from: TEST_ACCOUNT.id, text: 'Escrita à mão', at: s.clock.now() - HOUR }]), code: ErrorCode.ALREADY_CONTACTED },
    { name: 'a conta mandou o mesmo texto de novo, à mão', set: (s) => talk(s, 0, [me(0, s.clock.now() - HOUR)]), code: ErrorCode.ALREADY_CONTACTED },
    { name: 'a resposta que a lista não mostrou está antes do mesmo texto, mandado de novo à mão', set: (s) => talk(s, 0, [them(0, s.clock.now() - 2 * HOUR), me(0, s.clock.now() - HOUR)], { unlisted: true }), open: true, code: ErrorCode.REPLIED },
    { name: 'a primeira mensagem não aparece na conversa', set: (s) => void (s.tab.history = [{ from: TEST_ACCOUNT.id, text: 'Outra coisa', at: 1 }]), code: ErrorCode.REPLY_UNKNOWN },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const s = await firsts([0]);
      await s.clock.advance(6 * DAY);
      c.set(s);
      await approved(s, [0], { openUnlisted: c.open === true });
      await pass(s, 6 * HOUR, undefined, 5 * MIN);
      expect(s.tab.count('box_type')).toBe(0);
      expect(await fu(s)).toMatchObject({ status: 'done', counts: { skipped: 1, sent: 0 }, codes: { [c.code]: 1 } });
      expect(s.leads.status(lead(0).id)).toBe(c.code === ErrorCode.REPLIED ? 'respondeu' : 'contatado');
      // Uma conversa não lida, ou que não se sabe, nunca é aberta.
      if (c.code === ErrorCode.REPLY_UNKNOWN && c.name.startsWith('a conversa')) expect(s.tab.count('thread_open')).toBe(0);
      if (c.code === ErrorCode.REPLIED) expect(s.store.db.sql.prepare('SELECT user_id, last_at, shown_at FROM dm_replies').all()).toEqual([{ user_id: lead(0).id, last_at: s.tab.history.find((m) => m.from === lead(0).id)!.at, shown_at: null }]);
    });
  }

  it('fora da lista, com o sim do usuário para abrir, e sem resposta: sai', async () => {
    const s = await firsts([0]);
    await s.clock.advance(6 * DAY);
    talk(s, 0, [], { unlisted: true });
    await approved(s, [0], { openUnlisted: true });
    expect(await pass(s, 3 * HOUR, () => s.tab.to.length === 1)).toBe(true);
  });

  it('uma leitura do inbox tira de uma vez todos os que não dá para saber, e o próximo envio não espera por eles', async () => {
    const s = await firsts([0, 1, 2, 3]);
    await s.clock.advance(6 * DAY);
    for (const i of [0, 1, 2, 3]) talk(s, i, [], i === 3 ? { readUntil: 0 } : { unlisted: true });
    await approved(s, [0, 1, 2, 3]);
    await pass(s, 5 * MIN);
    expect(await fu(s)).toMatchObject({ status: 'done', counts: { sent: 0, skipped: 4 }, codes: { REPLY_UNKNOWN: 4 } });
    expect(paths(s)).toEqual(['/direct/inbox/']);
    // Nada saiu: nenhum intervalo entre envios começou.
    expect(s.store.db.sql.prepare('SELECT MAX(next_at) AS at FROM campaigns').get()).toEqual({ at: null });
  });

  it('quem saiu de contatado depois de aprovado é pulado sem abrir nada; e a aprovação confere as mesmas regras', async () => {
    const s = await firsts([0, 1]);
    await s.clock.advance(6 * DAY);
    s.tab.visible = false;
    await approved(s, [0]);
    s.leads.setStatus(lead(0).id, 'descartado', 'não quer');
    await write(s, [1], FU, again);
    const { messageId, text } = (await page(s, 'draft', { campaign: FU })).entries[0]!;
    // Uma DM avulsa aprovada para a mesma pessoa: ela receberia as duas.
    const box = new Outbox(s.store);
    const loose = box.create({ kind: 'dm', userId: lead(1).id, handle: lead(1).username, text: 'Avulsa' });
    expect(box.approve(loose.id, 'Avulsa', 'eu', 'terminal').ok).toBe(true);
    expect(box.approve(messageId!, text!, 'eu', 'terminal')).toMatchObject({ ok: false, code: ErrorCode.WRONG_STATUS });
    expect(box.cancel(loose.id).ok).toBe(true);
    s.leads.markReplied(lead(1).id, 'respondeu');
    expect(box.approve(messageId!, text!, 'eu', 'terminal')).toMatchObject({ ok: false, code: ErrorCode.REPLIED });
    const before = paths(s).length;
    s.tab.visible = true;
    await pass(s, HOUR, undefined, 5 * MIN);
    expect((await fu(s)).codes).toEqual({ WRONG_STATUS: 1 });
    expect(paths(s)).toHaveLength(before);
  });

  it('claim, na transação do clique, recusa sozinho', async () => {
    const s = await firsts([0]);
    await s.clock.advance(6 * DAY);
    s.tab.visible = false;
    await approved(s, [0]);
    const { messageId } = (await page(s, 'approved', { campaign: FU })).entries[0]!;
    s.store.db.sql.prepare("UPDATE campaign_entries SET job_id = 'j' WHERE message_id = ?").run(messageId);
    const box = new Outbox(s.store);
    const claim = () => box.claim(messageId!, { text: again(0), personId: lead(0).id, jobId: 'j', accountId: TEST_ACCOUNT.id }, 'dm_new', TEST_ACCOUNT.id);
    s.store.db.sql.prepare('INSERT INTO dm_replies (user_id, account_id, thread_id, first_at, last_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(lead(0).id, TEST_ACCOUNT.id, 't', s.clock.now(), s.clock.now(), s.clock.now());
    expect(claim()).toMatchObject({ ok: false, code: ErrorCode.REPLIED });
    s.store.db.sql.prepare('DELETE FROM dm_replies').run();
    expect(claim().ok).toBe(true);
    expect(claim().ok).toBe(false);
  });

  it('o que muda enquanto ela é digitada é conferido de novo antes do clique', async () => {
    const changes: [string, (s: F) => void | Promise<void>, string][] = [
      ['respondeu', (s) => void s.leads.markReplied(lead(0).id, 'respondeu'), 'REPLIED'],
      ['descartado', (s) => void s.leads.setStatus(lead(0).id, 'descartado', 'não quer'), 'WRONG_STATUS'],
      ['corrigido', (s) => void s.leads.setStatus(lead(0).id, 'novo', 'engano', { correction: true }), 'WRONG_STATUS'],
      ['suprimido', (s) => void suppress(s.store, { userId: lead(0).id }, 'opt_out'), 'SUPPRESSED'],
      ['outra DM', (s) => delivered(s, new Outbox(s.store).create({ kind: 'dm', userId: lead(0).id, handle: lead(0).username, text: 'Avulsa' }).id, 0), 'ALREADY_CONTACTED'],
    ];
    for (const [name, change, why] of changes) {
      const s = await firsts([0]);
      await s.clock.advance(6 * DAY);
      let done = false;
      s.tab.before = async (m) => {
        if (m !== 'box_type' || done) return;
        done = true;
        await change(s);
      };
      await approved(s, [0]);
      await pass(s, 6 * HOUR, undefined, 5 * MIN);
      expect(done, name).toBe(true);
      expect(s.tab.count('box_submit'), name).toBe(0);
      expect(await fu(s), name).toMatchObject({ counts: { sent: 0, skipped: 1 }, codes: { [why]: 1 } });
      await s.close();
    }
  });

  it('o que o inbox disse vale por 15 min: passou disso, nada sai, e a próxima vez lê de novo', async () => {
    const s = await firsts([0]);
    await s.clock.advance(6 * DAY);
    let n = 0;
    s.tab.before = async (m) => {
      if (m === 'box_type' && n++ === 0) await s.clock.advance(16 * MIN);
    };
    await approved(s, [0]);
    expect(await pass(s, 6 * HOUR, () => s.tab.to.length === 1)).toBe(true);
    expect(s.tab.count('box_submit')).toBe(1);
    expect(paths(s).filter((p) => p === '/direct/inbox/')).toHaveLength(2);
  });
});

describe('desfazer', () => {
  it('um follow-up rejeitado volta como follow-up, com as regras dele', async () => {
    const s = await firsts([0, 1]);
    await s.clock.advance(6 * DAY);
    s.tab.visible = false;
    await approved(s, [0, 1]);
    const ids = (await page(s, 'approved', { campaign: FU })).entries.map((e) => e.messageId!);
    for (const id of ids) await ok(s, Method.outbound_cancel, { id });
    await settle(s);
    s.leads.markReplied(lead(1).id, 'respondeu');
    expect(await code(s, Method.outbound_reopen, { id: ids[0] })).toBe('ok');
    expect(await code(s, Method.outbound_reopen, { id: ids[1] })).toBe(ErrorCode.REPLIED);
    expect(await fu(s)).toMatchObject({ status: 'paused', code: 'REOPENED', counts: { draft: 1, skipped: 1 } });
  });
});

describe('sinceFirst', () => {
  const T = 1_000_000_000;
  const who = { viewerId: '1', personId: '2' };
  const first = { at: T, remoteId: 'mid.a', textHash: textHash('Oi, Ana!') };
  const m = (senderId: string | null, at: number | null, text: string | null = 'x', more: object = {}) => ({ id: null, senderId, text, at, kind: 'text' as const, contentType: null, ...more });
  const mine = m('1', T - 1_000, 'Oi, Ana!');
  it('o que a conversa diz depois da primeira mensagem', () => {
    const at = (...list: ReturnType<typeof m>[]) => sinceFirst(list, who, first);
    expect(at(mine)).toBe('quiet');
    expect(at(m('1', T, null, { id: 'mid.a' }))).toBe('quiet');
    expect(at(m('2', T - 60_000), mine)).toBe('quiet');
    expect(at(mine, m('2', T + 1))).toBe('replied');
    expect(at(mine, m('2', null))).toBe('replied');
    expect(at(mine, m('2', T + 1, null, { kind: 'media' }))).toBe('replied');
    // Sem a primeira na tela: uma resposta de depois dela ainda conta; o resto não se sabe.
    expect(at(m('2', T - 60_000))).toBe('replied');
    expect(at(m('2', T - 86_400_000))).toBe('unknown');
    expect(at()).toBe('unknown');
    expect(at({ ...mine, at: null })).toBe('unknown');
    expect(at(mine, m('1', T + 1))).toBe('ours');
    // O mesmo texto de novo não é a primeira.
    expect(at(mine, m('1', T + 1, 'Oi, Ana!'))).toBe('ours');
    expect(at(mine, m('2', T + 1), m('1', T + 2, 'Oi, Ana!'))).toBe('replied');
    // Um aviso (a pessoa curtiu a mensagem), ou alguém que não se sabe quem é.
    expect(at(mine, m('2', T + 1, null, { kind: 'notice' }))).toBe('unknown');
    expect(at(mine, m(null, T + 1))).toBe('unknown');
  });
});

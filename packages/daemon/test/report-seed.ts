// Campanhas inventadas, ricas o bastante para cada número do relatório (sessão 6.5): os totais esperados, contados à mão, estão em report.test.ts. As mensagens passam
// pelas regras de verdade (campanha, texto, aprovação); só o envio é gravado direto, porque aqui não há aba. Pessoas, handles, ids e textos inventados.
import { Campaigns, Leads, Outbox, recordReply, runRetention } from '../src/index';
import type { LeadSource, Store } from '../src/index';
import type { LeadStatus } from '@insta/shared';
import type { CampaignRow } from '../src/campaigns/rules';
import { media, post, user } from './ig-builders';

const DAY = 86_400_000;
const MIN = 60_000;
export const A = '9000000001';
export const B = '9000000002';
export const X = { id: '1000000011', handle: 'criador_xis' };
export const Y = { id: '1000000012', handle: 'criador_ypsilon' };
const NAMES = ['Ana', 'Bia', 'Caio', 'Davi', 'Eva', 'Fábio', 'Gil', 'Hugo', 'Iara', 'João'];
export const id = (n: number) => String(2_000_001_000 + n);
export const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

export const T1 = 'Oi {nome}! Vi seu trabalho e queria te mostrar uma ideia.';
export const T2 = 'Oi {nome}! Tenho uma pergunta rápida sobre o que você publica.';
export const T3 = 'Oi {nome}! Este é um texto só da campanha antiga.';
export const F1 = 'Oi {nome}, passando só para saber se minha mensagem chegou.';

/** clock: o relógio do store, que aqui anda como se quer. No fim ele está em NOW. */
export function seedReport(store: Store, clock: { t: number }): void {
  const NOW = clock.t;
  const { sql } = store.db;
  const leads = new Leads(store);
  const box = new Outbox(store);
  const camps = new Campaigns(store);
  const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r as Extract<T, { ok: true }>;
  };
  store.upsertAccount(A, 'conta_teste_a');
  store.upsertAccount(B, 'conta_teste_b');
  // P1 e P2 são de X; P3, de Y.
  const posts = [X, X, Y].map((c, i) => {
    const owner = user(c.id, c.handle);
    store.upsertUser(owner);
    const p = post(i + 1, media('image'), { owner });
    const made = { ...p, id: p.pk + '_' + c.id };
    store.upsertPost(made);
    return made.id;
  });
  const from: Record<string, LeadSource> = {
    c1: { interaction: 'commented', postId: posts[0]! }, c2: { interaction: 'commented', postId: posts[1]! }, c3: { interaction: 'commented', postId: posts[2]! },
    l1: { interaction: 'liked', postId: posts[0]! }, l2: { interaction: 'liked', postId: posts[1]! },
    fx: { interaction: 'follower', creatorId: X.id }, fy: { interaction: 'follower', creatorId: Y.id }, m: { interaction: 'manual' },
  };
  const person = (n: number, ...origins: string[]) => {
    store.upsertUser(user(id(n), 'pessoa' + n + '_exemplo', { fullName: NAMES[n % 10] + ' Exemplo' }));
    for (const o of origins) must(leads.save(id(n), from[o]!));
  };
  const sent = (messageId: string, account: string) => {
    sql.prepare("UPDATE messages SET status = 'sent', confirmed_by = 'both', class = 'dm_new', account_id = ?, sending_at = ?, sent_at = ?, updated_at = ? WHERE id = ?").run(account, clock.t, clock.t, clock.t, messageId);
    leads.markContacted(box.get(messageId)!.user_id!, 'DM enviada');
  };
  const campaign = (name: string, baseText: string, who: number[], account = A) => must(camps.create({ name, baseText, leads: who.map(id), accountId: account })).campaign;
  const write = (c: CampaignRow, who: number[], what: string) => {
    for (const n of who) {
      const { message } = must(camps.write(c, id(n), 'Oi, ' + NAMES[n % 10] + '! ' + what + ' de número ' + n + '. Topa conversar?'));
      must(box.approve(message.id, message.text!, 'teste', 'terminal'));
    }
  };
  const messageOf = (c: CampaignRow, n: number) => (sql.prepare('SELECT message_id AS id FROM campaign_entries WHERE campaign_id = ? AND user_id = ?').get(c.id, id(n)) as { id: string }).id;
  const deliver = (c: CampaignRow, who: number[], account = A) => {
    for (const n of who) {
      sent(messageOf(c, n), account);
      clock.t += 20 * MIN;
    }
  };
  /** A pessoa responde agora, e o inbox é lido 1 h depois. */
  const reply = (n: number, account = A) => {
    const at = clock.t;
    clock.t += 60 * MIN;
    const r = recordReply(store, { userId: id(n), accountId: account, threadId: 't' + n, messages: [{ id: null, senderId: id(n), text: 'resposta inventada', at, kind: 'text', contentType: null }] });
    if (r === null) throw new Error('sem resposta: ' + n);
  };
  const status = (n: number, to: LeadStatus, correction = false) => must(leads.setStatus(id(n), to, 'motivo inventado', { correction }));
  const loose = (n: number) => {
    const m = box.create({ kind: 'dm', userId: id(n), handle: 'pessoa' + n + '_exemplo', text: 'Uma DM avulsa inventada, ' + n });
    sent(m.id, A);
    clock.t += 30 * MIN;
  };

  // Antiga, há 200 dias: 3. 901 respondeu e foi descartada, e 902 não respondeu (a retenção, no fim, apaga as duas); 903 converteu, e fica.
  clock.t = NOW - 200 * DAY;
  person(901, 'c1');
  person(902, 'fx');
  person(903, 'fy');
  const old = campaign('Antiga', T3, [901, 902, 903]);
  write(old, [901, 902, 903], 'Vi seu projeto');
  deliver(old, [901, 902, 903]);
  clock.t += DAY;
  reply(901);
  reply(903);
  clock.t += DAY;
  status(901, 'descartado');
  status(903, 'convertido');
  camps.end(old.id, 'COMPLETED');

  // Outubro, há 60 dias, 40 leads: 1 a 36 receberam, 37 sem resposta certa, 38 a 40 rejeitadas.
  clock.t = NOW - 60 * DAY;
  for (const n of range(1, 10)) person(n, 'c1');
  for (const n of range(11, 15)) person(n, 'c1', 'l2'); // dois posts do mesmo criador
  for (const n of range(16, 18)) person(n, 'l1', 'fy'); // dois criadores
  for (const n of range(19, 30)) person(n, 'fx');
  for (const n of range(31, 36)) person(n, 'c3');
  for (const n of range(37, 40)) person(n, 'm');
  const october = campaign('Outubro', T1, range(1, 40));
  write(october, range(1, 40), 'Vi seu vídeo');
  deliver(october, range(1, 36));
  sql.prepare("UPDATE messages SET status = 'uncertain', code = 'SEND_UNCERTAIN', account_id = ?, sending_at = ?, updated_at = ? WHERE id = ?").run(A, clock.t, clock.t, messageOf(october, 37));
  for (const n of range(38, 40)) must(box.cancel(messageOf(october, n)));
  clock.t = NOW - 58 * DAY;
  for (const n of [1, 2, 11, 16, 19]) reply(n);
  status(3, 'respondeu'); // anotada à mão
  reply(4);
  status(4, 'contatado', true); // desfeita por uma correção: não conta
  status(1, 'convertido');
  status(5, 'convertido'); // sem resposta anotada
  person(6, 'c2'); // uma origem de depois da mensagem: não conta
  // O follow-up dela, há 50 dias: 15 de 27 que podiam.
  clock.t = NOW - 50 * DAY;
  camps.end(october.id, 'COMPLETED');
  const follow = must(camps.followUp(camps.find('Outubro')!, { baseText: F1 })).campaign;
  const again = [7, 8, 9, 10, 12, 13, 14, 15, 17, 18, 20, 21, 22, 31, 32];
  write(follow, again, 'Passando de novo');
  deliver(follow, again);
  clock.t += DAY;
  for (const n of [7, 12, 31]) reply(n);
  status(7, 'convertido');
  camps.end(follow.id, 'ENDED');

  // Novembro, há 3 dias, 8: 51 respondeu; 52 só respondeu a uma DM avulsa, mandada depois. 59 só recebeu uma avulsa.
  clock.t = NOW - 40 * DAY;
  for (const n of range(51, 58)) person(n, n % 2 === 1 ? 'fx' : 'c3');
  clock.t = NOW - 3 * DAY;
  const november = campaign('Novembro', T2, range(51, 58));
  write(november, range(51, 58), 'Tenho uma pergunta');
  deliver(november, range(51, 58));
  reply(51);
  loose(52);
  reply(52);
  person(59, 'fx');
  loose(59);
  reply(59);

  // Da conta B, há 2 dias, o texto-base de Outubro com outra caixa, 4: a 34 já o tinha recebido da A, e foi corrigida. 34 e 61 respondem à B.
  clock.t = NOW - 2 * DAY;
  for (const n of range(61, 63)) person(n, 'l1');
  status(34, 'qualificado', true);
  clock.t += MIN;
  const other = campaign('Conta B', T1.toUpperCase(), [34, 61, 62, 63], B);
  write(other, [34, 61, 62, 63], 'Assunto da outra conta');
  deliver(other, [34, 61, 62, 63], B);
  reply(34, B);
  reply(61, B);

  // O inbox da conta A foi lido depois de tudo; o da B, nunca.
  clock.t = NOW - 60 * MIN;
  sql.prepare("INSERT INTO jobs (id, type, status, params, rev, created_at, updated_at, finished_at, account_id) VALUES ('00000000-0000-4000-8000-000000000001', 'inbox', 'done', '{\"requests\":true}', 1, ?, ?, ?, ?)").run(clock.t, clock.t, clock.t, A);
  clock.t = NOW;
  runRetention(store, 90, true);
}

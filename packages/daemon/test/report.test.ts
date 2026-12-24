// Relatório das campanhas (sessão 6.5): cada número contra uma conta feita à mão sobre as campanhas inventadas de report-seed.ts, e de novo por SQL direto no que dá para
// contar por outro caminho. Pessoas e textos inventados.
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { CampaignReport, LeadStatus, ReportNumbers } from '@insta/shared';
import { Campaigns, Leads, Store, campaignReport, openDatabase, recordReply, runRetention, wilson } from '../src/index';
import type { Clock, Db } from '../src/index';
import { tempDir, teardown } from './comments-setup';
import { user } from './ig-builders';
import { A, B, F1, T1, T2, T3, X, Y, seedReport } from './report-seed';

vi.setConfig({ testTimeout: 30_000 });
const dbs: Db[] = [];
afterAll(async () => {
  for (const d of dbs.splice(0)) d.close();
  await teardown();
});
function open() {
  const clock = { t: 1_800_000_000_000 };
  const db = openDatabase(tempDir());
  dbs.push(db);
  return { clock, store: new Store(db, { now: () => clock.t, sleep: async () => {} } satisfies Clock) };
}
/** As campanhas de report-seed.ts, uma vez só: o relatório não muda nada. */
let seeded: ReturnType<typeof open> | null = null;
function seed() {
  if (seeded === null) {
    seeded = open();
    seedReport(seeded.store, seeded.clock);
  }
  return seeded;
}
/** Enviadas, respondidas, convertidas. */
const n = (x: ReportNumbers) => [x.sent, x.replied, x.converted];
const find = (r: CampaignReport, name: string) => r.campaigns.rows.find((c) => c.name === name)!;

describe('campaign_report', () => {
  it('os totais e cada campanha, contados à mão', () => {
    const { store, clock } = seed();
    const r = campaignReport(store, null, 50);
    // Antiga: 3 receberam; 901 (apagada depois de responder) e 903 responderam; 903 converteu.
    expect([n(find(r, 'Antiga')), find(r, 'Antiga').leads]).toEqual([[3, 2, 1], 3]);
    // Outubro: 36 de 40. Responderam 1, 2, 11, 16, 19, a 3 (à mão) e, depois do follow-up, 7, 12 e 31. A 4 foi desfeita; a 34 respondeu à outra conta. Converteram 1, 5 e 7.
    expect(find(r, 'Outubro')).toMatchObject({ leads: 40, status: 'done', uncertain: 1, recent: 0, small: false });
    expect([n(find(r, 'Outubro')), n(find(r, 'Outubro').followUps)]).toEqual([[36, 9, 3], [15, 3, 1]]);
    // Novembro: 51. A 52 respondeu à DM avulsa que saiu depois.
    expect([n(find(r, 'Novembro')), find(r, 'Novembro').recent, find(r, 'Novembro').small]).toEqual([[8, 1, 0], 7, true]);
    expect([n(find(r, 'Conta B')), find(r, 'Conta B').recent]).toEqual([[4, 2, 0], 2]);
    expect([n(r.totals), n(r.totals.followUps), r.totals.uncertain, r.totals.recent]).toEqual([[51, 14, 4], [15, 3, 1], 1, 9]);
    // O follow-up não é uma campanha à parte aqui, e não soma em sent.
    expect(r.campaigns.rows.map((c) => c.name)).toEqual(['Conta B', 'Novembro', 'Outubro', 'Antiga']);
    // Corrigidas depois da mensagem: 4, e 34 na campanha da conta A. Apagadas: 901 e 902.
    expect([r.corrected, r.erased]).toEqual([2, 2]);
    expect(r.inbox).toEqual([
      { accountId: A, handle: 'conta_teste_a', checkedAt: clock.t - 3_600_000, lastSentAt: expect.any(Number) }, { accountId: B, handle: 'conta_teste_b', checkedAt: null, lastSentAt: expect.any(Number) },
    ]);
  });

  it('por origem: uma pessoa com várias conta em cada uma, e só o que se sabia quando a mensagem saiu', () => {
    const { store } = seed();
    const r = campaignReport(store, null, 50);
    expect(r.byInteraction.rows.map((x) => [x.interaction, ...n(x)])).toEqual([
      ['commented', 26, 8, 3], // 1 a 15 e 31 a 36 (7), 4 de Novembro (0), a 34 de novo pela conta B (1)
      ['follower', 20, 4, 1], // 16 a 30 (16 e 19), 903, 4 de Novembro (51)
      ['liked', 11, 4, 0], // 11 a 18 (11, 12, 16), 61 a 63 (61)
    ]);
    expect(r.byCreator.rows.map((x) => [x.handle, ...n(x)])).toEqual([[X.handle, 37, 10, 3], [Y.handle, 15, 4, 1]]);
    expect(r.byPost.rows.map((x) => [x.shortcode, x.handle, ...n(x)])).toEqual([['EXEMPLO01', X.handle, 21, 8, 3], ['EXEMPLO03', Y.handle, 11, 2, 0], ['EXEMPLO02', X.handle, 5, 2, 0]]);
    // 901 e 902: a retenção apagou de onde vieram, não que receberam.
    expect(n(r.unknownOrigin)).toEqual([2, 1, 0]);
    // 11 a 15 (dois posts) e 16 a 18 (dois criadores).
    expect(r.severalOrigins).toBe(8);
  });

  it('por texto-base: a resposta é da última mensagem que a pessoa tinha recebido, e aqui elas somam o total', () => {
    const { store } = seed();
    const { byText, totals } = campaignReport(store, null, 50);
    expect(byText.rows.map((x) => [x.kind, x.campaigns, ...n(x)])).toEqual([['first', 2, 40, 8, 2], ['follow_up', 1, 15, 3, 1], ['first', 1, 8, 1, 0], ['first', 1, 3, 2, 1]]);
    expect(byText.rows.slice(1).map((x) => x.text)).toEqual([F1, T2, T3]);
    expect(byText.rows[0]!.text.toLowerCase()).toBe(T1.toLowerCase());
    expect([byText.rows.reduce((s, x) => s + x.replied, 0), byText.rows.reduce((s, x) => s + x.converted, 0)]).toEqual([totals.replied, totals.converted]);
  });

  it('por outro caminho: o SQL direto dá os mesmos números', () => {
    const { store } = seed();
    const one = (sql: string) => Object.values(store.db.sql.prepare(sql).get() as object)[0];
    const r = campaignReport(store, null, 50);
    expect(r.totals.sent).toBe(one("SELECT COUNT(*) FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE e.kind = 'first' AND m.status = 'sent'"));
    expect(r.totals.followUps.sent).toBe(one("SELECT COUNT(*) FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE e.kind = 'follow_up' AND m.status = 'sent'"));
    expect(r.totals.uncertain).toBe(one("SELECT COUNT(*) FROM messages WHERE status = 'uncertain'"));
    expect(r.totals.converted).toBe(one("SELECT COUNT(*) FROM leads WHERE status = 'convertido'"));
    // Quem respondeu, menos 52 e 59 (só a uma avulsa) e a 4 (corrigida), mais a 3 (à mão) e a 901 (apagada).
    expect(r.totals.replied).toBe(Number(one('SELECT COUNT(DISTINCT user_id) FROM dm_replies')) - 3 + 1 + Number(one("SELECT COUNT(*) FROM lead_past_contacts WHERE status = 'respondeu'")));
  });

  it('uma campanha só, ou o follow-up dela, que é o relatório da primeira', () => {
    const { store } = seed();
    const camps = new Campaigns(store);
    const r = campaignReport(store, camps.find('Outubro'), 50);
    expect(r).toMatchObject({ campaign: { name: 'Outubro' }, campaigns: { total: 1 }, erased: 0 });
    expect([n(r.totals), n(r.totals.followUps), r.byText.total]).toEqual([[36, 9, 3], [15, 3, 1], 2]);
    expect(campaignReport(store, camps.find('Outubro (follow-up)'), 50)).toEqual(r);
    // As linhas a mais ficam de fora, com o total dito.
    expect(campaignReport(store, null, 1).byPost).toMatchObject({ rows: [{ shortcode: 'EXEMPLO01' }], total: 3 });
  });

  describe('um caso de cada vez', () => {
    const DAY = 86_400_000;
    const MIN = 60_000;
    const T = 1_800_000_000_000;
    /** Uma pessoa, com o que houve em ordem: [quando, o quê]. first, other e follow são mensagens de campanha; loose é avulsa; @b, da outra conta. */
    function story(...events: [number, 'first' | 'first@b' | 'follow' | 'loose' | 'loose@b' | 'reply' | 'reply@b' | 'respondeu' | 'convertido' | 'descartado' | 'corrigido' | 'retenção'][]) {
      const { store, clock } = open();
      const { sql } = store.db;
      const leads = new Leads(store);
      store.upsertUser(user('2000000001', 'pessoa_exemplo'));
      leads.save('2000000001', { interaction: 'manual' });
      let made = 0;
      let last = '';
      for (const [at, what] of events) {
        clock.t = T + at;
        const [name, b] = what.split('@');
        const account = b === undefined ? A : B;
        if (name === 'first' || name === 'follow' || name === 'loose') {
          const id = 'm' + ++made;
          sql.prepare("INSERT INTO messages (id, kind, user_id, text, text_hash, status, account_id, created_at, updated_at, sent_at) VALUES (?, 'dm', '2000000001', 't', ?, 'sent', ?, ?, ?, ?)").run(id, id, account, clock.t, clock.t, clock.t);
          if (name !== 'loose') {
            sql.prepare("INSERT INTO campaigns (id, key, name, base_text, account_id, warmup, status, deadline, created_at, updated_at, follow_up_of, follow_up_days) VALUES (?1, ?1, ?1, ?1, ?2, 'none', 'done', 0, ?3, ?3, ?4, 5)").run('c' + made, account, clock.t, name === 'follow' ? last : null);
            sql.prepare('INSERT INTO campaign_entries (campaign_id, user_id, kind, message_id, created_at) VALUES (?, ?, ?, ?, ?)').run('c' + made, '2000000001', name === 'follow' ? 'follow_up' : 'first', id, clock.t);
            if (name === 'first') last = 'c' + made;
          }
          leads.markContacted('2000000001', 'DM enviada');
        } else if (name === 'reply') recordReply(store, { userId: '2000000001', accountId: account, threadId: 't', messages: [{ id: null, senderId: '2000000001', text: 'x', at: clock.t, kind: 'text', contentType: null }] });
        else if (name === 'corrigido') leads.setStatus('2000000001', 'qualificado', 'engano', { correction: true });
        else if (name === 'retenção') runRetention(store, 90, true);
        else leads.setStatus('2000000001', name as LeadStatus, 'motivo');
      }
      const r = campaignReport(store, null, 50);
      return { totals: n(r.totals), followUps: n(r.totals.followUps), rows: r.campaigns.rows.map((c) => [c.name, ...n(c)].join(' ')).sort(), recent: r.totals.recent };
    }

    it('a venda que veio de uma conversa por DM avulsa é da campanha que a começou', () => {
      expect(story([0, 'first'], [DAY, 'reply'], [DAY + MIN, 'loose'], [2 * DAY, 'convertido']).totals).toEqual([1, 1, 1]);
      // Mas não a que veio depois de outra campanha.
      expect(story([0, 'first'], [DAY, 'corrigido'], [2 * DAY, 'first@b'], [3 * DAY, 'convertido']).rows).toEqual(['c1 1 0 0', 'c2 1 0 1']);
    });
    it('uma resposta é da última mensagem que saiu antes dela, ao minuto', () => {
      expect(story([0, 'first'], [DAY, 'reply'], [DAY + 4 * MIN, 'loose']).totals).toEqual([1, 1, 0]);
      expect(story([0, 'first'], [DAY, 'loose'], [DAY + MIN, 'reply']).totals).toEqual([1, 0, 0]);
      expect(story([0, 'first'], [6 * DAY, 'reply'], [6 * DAY + 2 * MIN, 'follow'])).toMatchObject({ totals: [1, 1, 0], followUps: [1, 0, 0] });
      expect(story([0, 'first'], [6 * DAY, 'follow'], [6 * DAY + 2 * MIN, 'reply'])).toMatchObject({ totals: [1, 1, 0], followUps: [1, 1, 0] });
    });
    it('duas contas: a resposta a uma não é da outra, nem uma DM da outra encerra a conversa', () => {
      expect(story([0, 'first'], [DAY, 'corrigido'], [2 * DAY, 'first@b'], [3 * DAY, 'reply@b']).rows).toEqual(['c1 1 0 0', 'c2 1 1 0']);
      expect(story([0, 'first'], [DAY, 'corrigido'], [2 * DAY, 'first@b'], [3 * DAY, 'reply']).rows).toEqual(['c1 1 1 0', 'c2 1 0 0']);
      expect(story([0, 'first'], [DAY, 'loose@b'], [2 * DAY, 'reply']).totals).toEqual([1, 1, 0]);
    });
    it('o que foi anotado à mão no funil é da última mensagem, de qualquer conta', () => {
      expect(story([0, 'first'], [DAY, 'respondeu']).totals).toEqual([1, 1, 0]);
      expect(story([0, 'first'], [DAY, 'loose@b'], [2 * DAY, 'respondeu']).totals).toEqual([1, 0, 0]);
    });
    it('recent conta da última mensagem da pessoa: o follow-up reabre o prazo', () => {
      expect([story([0, 'first'], [8 * DAY, 'descartado']).recent, story([0, 'first'], [6 * DAY, 'follow'], [8 * DAY, 'descartado']).recent]).toEqual([0, 1]);
    });
    it('depois da retenção fica até onde o contato foi; de quem converteu, não se sabe mais se respondeu', () => {
      expect(story([0, 'first'], [DAY, 'reply'], [2 * DAY, 'descartado'], [100 * DAY, 'retenção']).totals).toEqual([1, 1, 0]);
      expect(story([0, 'first'], [DAY, 'reply'], [2 * DAY, 'convertido'], [3 * DAY, 'descartado'], [100 * DAY, 'retenção']).totals).toEqual([1, 0, 1]);
    });
  });

  it('sem nenhum envio, tudo zero e nenhuma taxa', () => {
    const { store } = open();
    expect(campaignReport(store, null)).toMatchObject({ totals: { sent: 0, replyRate: null, small: true, lastSentAt: null }, campaigns: { rows: [], total: 0 }, byText: { total: 0 }, inbox: [] });
  });

  it('a faixa da taxa (Wilson, 95%), contra valores conhecidos', () => {
    expect(wilson(0, 0)).toBeNull();
    const near = (hits: number, of: number, low: number, high: number) => {
      const w = wilson(hits, of)!;
      expect(w.low).toBeCloseTo(low, 3);
      expect(w.high).toBeCloseTo(high, 3);
    };
    near(1, 2, 0.095, 0.905);
    near(0, 10, 0, 0.278);
    near(10, 10, 0.722, 1);
    near(50, 100, 0.404, 0.596);
  });
});

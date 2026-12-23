// Leads (sessão 5.1): o modelo, o funil, a supressão, a retenção e a migração 13. Handles, ids e textos inventados.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, LEAD_RETENTION_DEFAULT_DAYS, LEAD_STATUSES, Method } from '@insta/shared';
import type { LeadStatus, LeadsRetentionResult } from '@insta/shared';
import { Leads, LeadsConfigError, MIGRATIONS, SCHEMA_VERSION, Store, loadLeadRetentionDays, openDatabase, runRetention, suppress, suppressionOf, unsuppress } from '../src/index';
import { runInstaCli } from '../src/insta-cli';
import { FakeClock, TEST_EPOCH, rpcCall, startTestDaemon } from '../src/testing';
import { comment, media, post, user } from './ig-builders';

const DAY = 86_400_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-leads-test-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const uid = (n: number) => String(8_000_000_000 + n);
const handle = (n: number) => 'lead_' + n;
const manual = { interaction: 'manual' } as const;

function setup() {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(dir);
  cleanups.push(() => db.close());
  const store = new Store(db, clock);
  const leads = new Leads(store);
  const person = (n: number) => store.upsertUser(user(uid(n), handle(n), { fullName: 'Pessoa ' + n, biography: 'bio inventada ' + n }))!;
  const lead = (n: number, status?: LeadStatus) => {
    const id = person(n);
    expect(leads.save(id, manual)).toEqual({ ok: true, changed: true });
    if (status !== undefined && status !== 'novo') expect(leads.setStatus(id, status, 'teste')).toEqual({ ok: true, changed: true });
    return id;
  };
  const rows = (table: string) => (db.sql.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n: number }).n;
  const pass = (days: number) => clock.setNow(clock.now() + days * DAY);
  return { dir, clock, db, store, leads, person, lead, rows, pass };
}

describe('modelo de leads', () => {
  it('um lead por pessoa, com várias origens; a mesma origem de novo só atualiza a data', () => {
    const s = setup();
    const id = s.person(1);
    expect(s.leads.save(id, { interaction: 'commented', postId: '3100_8', jobId: 'job-a' })).toEqual({ ok: true, changed: true });
    s.pass(1);
    expect(s.leads.save(id, { interaction: 'commented', postId: '3100_8' })).toEqual({ ok: true, changed: false });
    s.leads.save(id, { interaction: 'liked', postId: '3100_8' });
    s.leads.save(id, { interaction: 'follower', creatorId: '900' });
    expect(s.rows('leads')).toBe(1);
    expect(s.leads.get(id)!.sources).toEqual([
      { interaction: 'commented', target_id: '3100_8', job_id: 'job-a', first_seen_at: TEST_EPOCH, last_seen_at: TEST_EPOCH + DAY },
      { interaction: 'liked', target_id: '3100_8', job_id: null, first_seen_at: TEST_EPOCH + DAY, last_seen_at: TEST_EPOCH + DAY },
      { interaction: 'follower', target_id: '900', job_id: null, first_seen_at: TEST_EPOCH + DAY, last_seen_at: TEST_EPOCH + DAY },
    ]);
  });

  it('pessoa fora do banco ou origem fora do formato não vira lead', () => {
    const s = setup();
    expect(s.leads.save(uid(1), manual)).toMatchObject({ ok: false, code: ErrorCode.NOT_FOUND });
    s.person(1);
    expect(s.leads.save(uid(1), { interaction: 'liked', postId: 'não é id' })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(s.leads.save(uid(1), { interaction: 'suggested', creatorId: '3100_8' })).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    expect(s.rows('leads')).toBe(0);
  });

  it('listas (nome sem diferença de maiúscula ou espaço), etiquetas e notas, sem repetir; cada mudança conta como atividade', () => {
    const s = setup();
    const id = s.lead(1);
    const list = s.leads.list('Lojas de  Roupa')!;
    expect(s.leads.list(' lojas de roupa ')).toBe(list);
    expect(s.leads.list('  ')).toBeNull();
    expect(s.leads.addToList(id, list)).toEqual({ ok: true, changed: true });
    expect(s.leads.addToList(id, list)).toEqual({ ok: true, changed: false });
    expect(s.leads.addToList(id, list + 1)).toMatchObject({ ok: false, code: ErrorCode.NOT_FOUND });
    s.leads.addTag(id, 'Quente');
    expect(s.leads.addTag(id, 'quente ')).toEqual({ ok: true, changed: false });
    expect(s.leads.addTag(id, 'x'.repeat(61))).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    s.pass(2);
    s.leads.addNote(id, ' pediu catálogo ');
    expect(s.leads.addNote(id, ' ')).toMatchObject({ ok: false });
    expect(s.leads.get(id)).toMatchObject({
      lists: [{ id: list, name: 'Lojas de Roupa' }], tags: ['quente'], notes: [{ text: 'pediu catálogo', created_at: TEST_EPOCH + 2 * DAY }], updated_at: TEST_EPOCH + 2 * DAY, suppressed: [],
    });
    expect(s.leads.removeTag(id, 'QUENTE')).toEqual({ ok: true, changed: true });
    expect(s.leads.removeFromList(id, list)).toEqual({ ok: true, changed: true });
    expect(s.leads.get(id)).toMatchObject({ lists: [], tags: [] });
    expect(s.leads.addTag(uid(99), 'x')).toMatchObject({ ok: false, code: ErrorCode.NOT_FOUND });
  });
});

describe('funil', () => {
  it('percorre as etapas com data e motivo no histórico; o mesmo status não grava nada; motivo é obrigatório', () => {
    const s = setup();
    const id = s.lead(1);
    for (const to of LEAD_STATUSES.slice(1)) {
      s.pass(1);
      expect(s.leads.setStatus(id, to, ' motivo ' + to)).toEqual({ ok: true, changed: true });
    }
    expect(s.leads.setStatus(id, 'descartado', 'de novo')).toEqual({ ok: true, changed: false });
    expect(s.leads.setStatus(id, 'convertido', '  ')).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    const h = s.leads.get(id)!.history;
    expect(h.map((x) => x.to_status)).toEqual(LEAD_STATUSES);
    expect(h[0]).toEqual({ from_status: null, to_status: 'novo', reason: 'lead salvo', correction: 0, at: TEST_EPOCH });
    expect(h[3]).toEqual({ from_status: 'aprovado', to_status: 'contatado', reason: 'motivo contatado', correction: 0, at: TEST_EPOCH + 3 * DAY });
    expect(s.leads.setStatus(uid(99), 'aprovado', 'x')).toMatchObject({ ok: false, code: ErrorCode.NOT_FOUND });
  });

  it('avaliações vão e voltam; um contato que aconteceu não some, nem passando por descartado', () => {
    const s = setup();
    const id = s.lead(1, 'aprovado');
    expect(s.leads.setStatus(id, 'novo', 'reavaliar')).toMatchObject({ ok: true });
    expect(s.leads.setStatus(id, 'descartado', 'fora do perfil')).toMatchObject({ ok: true });
    expect(s.leads.setStatus(id, 'aprovado', 'engano')).toMatchObject({ ok: true });
    s.leads.setStatus(id, 'respondeu', 'respondeu');
    for (const to of ['novo', 'qualificado', 'aprovado', 'contatado'] as const) expect(s.leads.setStatus(id, to, 'x'), to).toMatchObject({ ok: false, code: ErrorCode.BAD_REQUEST });
    s.leads.setStatus(id, 'descartado', 'não quer');
    expect(s.leads.setStatus(id, 'contatado', 'x')).toMatchObject({ ok: false });
    expect(s.leads.setStatus(id, 'respondeu', 'reaberto')).toMatchObject({ ok: true });
    expect(s.leads.get(id)!.status).toBe('respondeu');
  });

  it('uma correção desfaz o engano, fica marcada, e a regra passa a contar dela', () => {
    const s = setup();
    const id = s.lead(1, 'convertido');
    expect(s.leads.setStatus(id, 'qualificado', 'marcado por engano', { correction: true })).toEqual({ ok: true, changed: true });
    expect(s.leads.contactReached(id)).toBeNull();
    expect(s.leads.setStatus(id, 'novo', 'x')).toMatchObject({ ok: true });
    s.leads.setStatus(id, 'contatado', 'agora sim');
    expect(s.leads.contactReached(id)).toBe('contatado');
    expect(s.leads.setStatus(id, 'novo', 'x')).toMatchObject({ ok: false });
    expect(s.leads.get(id)!.history.map((h) => h.correction)).toEqual([0, 0, 1, 0, 0]);
  });
});

describe('supressão', () => {
  it('vale pelo id, para lead e não lead, com cada motivo por si', () => {
    const s = setup();
    const id = s.lead(1);
    expect(suppressionOf(s.store, { userId: id })).toEqual([]);
    suppress(s.store, { userId: id }, 'customer');
    suppress(s.store, { userId: id }, 'opt_out');
    suppress(s.store, { userId: id }, 'opt_out');
    suppress(s.store, { userId: uid(50) }, 'blocked'); // nunca vista
    expect(suppressionOf(s.store, { userId: id })).toEqual(['customer', 'opt_out']);
    expect(s.leads.get(id)!.suppressed).toEqual(['customer', 'opt_out']);
    expect(suppressionOf(s.store, { userId: uid(50) })).toEqual(['blocked']);
    expect(unsuppress(s.store, { userId: id }, 'customer')).toBe(true);
    expect(unsuppress(s.store, { userId: id }, 'customer')).toBe(false);
    expect(suppressionOf(s.store, { userId: id })).toEqual(['opt_out']);
  });

  it('só com o handle: vale já, passa para o id na primeira leitura e sobrevive à troca de handle', () => {
    const s = setup();
    suppress(s.store, { handle: 'Cliente_Antigo' }, 'customer');
    expect(suppressionOf(s.store, { userId: uid(7), handle: 'cliente_antigo' })).toEqual(['customer']);
    s.store.upsertUser(user(uid(7), 'cliente_antigo'));
    expect(s.db.sql.prepare('SELECT person FROM suppressions').all()).toEqual([{ person: uid(7) }]);
    s.store.upsertUser(user(uid(7), 'handle_novo'));
    expect(suppressionOf(s.store, { userId: uid(7) })).toEqual(['customer']);
    expect(suppressionOf(s.store, { userId: uid(8), handle: 'handle_novo' })).toEqual(['customer']);
  });

  it('handle que o banco conhece com outra pessoa: vale para a do banco e para quem ele for na próxima leitura', () => {
    const s = setup();
    s.person(1); // o banco acha que lead_1 é dela, mas ela já trocou de handle
    suppress(s.store, { handle: handle(1) }, 'opt_out');
    s.store.upsertUser(user(uid(2), handle(1)));
    expect(suppressionOf(s.store, { userId: uid(1) })).toEqual(['opt_out']);
    expect(suppressionOf(s.store, { userId: uid(2) })).toEqual(['opt_out']);
    // No envio, o handle que vai ser aberto também conta: hoje ele é de alguém suprimido.
    expect(suppressionOf(s.store, { userId: uid(3), handle: handle(1) })).toEqual(['opt_out']);
  });

  it('uma leitura sem o handle não resolve a supressão dada por handle para a pessoa errada', () => {
    const s = setup();
    s.person(1);
    suppress(s.store, { handle: handle(1) }, 'opt_out');
    s.store.upsertUser(user(uid(1), null));
    s.store.upsertUser(user(uid(2), handle(1)));
    expect(suppressionOf(s.store, { userId: uid(2) })).toEqual(['opt_out']);
  });

  it('liberar tira só a entrada exata: nunca outra pessoa que teve ou tem o mesmo handle', () => {
    const s = setup();
    s.person(1);
    suppress(s.store, { handle: handle(1) }, 'opt_out');
    expect(unsuppress(s.store, { userId: uid(1) }, 'opt_out')).toBe(true);
    s.store.upsertUser(user(uid(2), handle(1)));
    expect(suppressionOf(s.store, { userId: uid(2) })).toEqual(['opt_out']);
    suppress(s.store, { userId: uid(3) }, 'customer');
    s.store.upsertUser(user(uid(3), 'outro'));
    expect(unsuppress(s.store, { handle: 'outro' }, 'customer')).toBe(false);
    expect(suppressionOf(s.store, { userId: uid(3) })).toEqual(['customer']);
  });

  it('sem um id válido, ou com um handle fora do formato, lança: nunca passa por não suprimida', () => {
    const s = setup();
    for (const p of [{}, { handle: handle(1) }, { userId: 'abc' }, { userId: uid(1), handle: 'explore' }]) {
      expect(() => suppressionOf(s.store, p as { userId: string }), JSON.stringify(p)).toThrow(/supressão/);
    }
    for (const p of [{}, { userId: 'abc' }, { handle: 'não é handle' }]) expect(() => suppress(s.store, p as { userId: string }, 'opt_out'), JSON.stringify(p)).toThrow(/supressão/);
  });
});

describe('retenção', () => {
  const N = 30;

  it('frio = sem atividade há mais de N dias, fora quem respondeu ou converteu; a prévia conta igual e não apaga nada', () => {
    const s = setup();
    LEAD_STATUSES.forEach((st, i) => s.lead(i + 1, st));
    s.pass(N);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 0, remaining: 7 }); // exatamente N dias ainda não é frio
    s.pass(1);
    const preview = runRetention(s.store, N, false);
    expect(preview).toMatchObject({
      applied: false, days: N, leads: 5, byStatus: { novo: 1, qualificado: 1, aprovado: 1, contatado: 1, descartado: 1 }, profiles: { deleted: 5, kept: 0 }, remaining: 2,
    });
    expect([s.rows('leads'), s.rows('users'), s.rows('lead_past_contacts')]).toEqual([7, 7, 0]);
    const done = runRetention(s.store, N, true);
    expect(done).toEqual({ ...preview, applied: true });
    expect([s.rows('leads'), s.rows('users')]).toEqual([2, 2]);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 0, remaining: 2 });
  });

  it('conta o status de agora: quem respondeu e depois foi descartado também esfria', () => {
    const s = setup();
    const id = s.lead(1, 'respondeu');
    s.leads.setStatus(id, 'descartado', 'disse não');
    s.pass(N + 1);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 1, byStatus: { descartado: 1 } });
  });

  it('quem está na fila de um job que não terminou espera; terminado, o handle sai dele', () => {
    const s = setup();
    s.lead(1);
    s.lead(2);
    s.store.insertJob('perfis', 'profile', { handles: [handle(1), 'outra_pessoa'], enrich: true });
    s.store.insertJob('parecidas', 'similar', { handle: 'criador_exemplo', depth: 2 });
    s.store.updateJob('perfis', { status: 'paused' });
    s.store.updateJob('parecidas', { status: 'paused', cursor: { rootId: '900', queue: ['outra_pessoa', handle(2)], i: 1 } });
    s.pass(N + 1);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 0, remaining: 2 });
    s.store.updateJob('perfis', { status: 'cancelled' });
    s.store.updateJob('parecidas', { status: 'cancelled' });
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 2 });
    expect(s.store.getJob('perfis')!.params).toEqual({ handles: ['outra_pessoa'], enrich: true });
    expect(s.store.getJob('parecidas')!.cursor).toEqual({ rootId: '900', queue: ['outra_pessoa'], i: 1 });
  });

  it('o texto apagado não fica legível no arquivo do banco', () => {
    const s = setup();
    for (let n = 1; n <= 50; n++) {
      s.store.upsertUser(user(uid(n), handle(n), { biography: 'MARCA-DA-BIO '.repeat(20) }));
      s.leads.save(uid(n), manual);
      s.leads.addNote(uid(n), 'MARCA-DA-NOTA '.repeat(20));
    }
    s.db.sql.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const onDisk = () => ['insta.db', 'insta.db-wal'].map((f) => (existsSync(join(s.dir, f)) ? readFileSync(join(s.dir, f), 'latin1') : '')).join('');
    expect(onDisk().includes('MARCA-DA-BIO')).toBe(true);
    s.pass(N + 1);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 50 });
    expect(onDisk().includes('MARCA-DA')).toBe(false);
  });

  it('atividade no lead, leitura recente da pessoa ou uma lista de filtro recente seguram o lead', () => {
    const s = setup();
    const [a, b, c] = [s.lead(1), s.lead(2), s.lead(3)];
    s.lead(4);
    s.pass(N + 1);
    s.leads.addNote(a, 'ligar em janeiro');
    s.person(2);
    s.store.savePeopleList({ id: 'recente', created_at: s.clock.now(), origin: '{}', criteria: '{}', counts: '{}' }, [{ userId: c, score: null }]);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 1, remaining: 3 });
    expect([a, b, c].map((id) => s.leads.get(id)?.status)).toEqual(['novo', 'novo', 'novo']);
  });

  it('a supressão sobrevive, só com o id, o motivo e a data; quem já foi contatado não volta como novo', () => {
    const s = setup();
    const id = s.lead(1, 'contatado');
    s.leads.setStatus(id, 'descartado', 'pediu para parar');
    suppress(s.store, { userId: id }, 'opt_out');
    s.lead(2);
    s.pass(N + 1);
    runRetention(s.store, N, true);
    expect(s.store.getUser(id)).toBeNull();
    expect(s.db.sql.prepare('SELECT * FROM suppressions').all()).toEqual([{ person: id, reason: 'opt_out', created_at: TEST_EPOCH }]);
    expect(s.db.sql.prepare('SELECT * FROM lead_past_contacts').all()).toEqual([{ user_id: id, status: 'contatado', discarded: 1, at: s.clock.now() }]);
    expect(suppressionOf(s.store, { userId: id })).toEqual(['opt_out']);
    s.person(1);
    s.leads.save(id, manual);
    expect(s.leads.get(id)).toMatchObject({ status: 'descartado', suppressed: ['opt_out'], notes: [], history: [{ from_status: null, to_status: 'contatado' }, { from_status: 'contatado', to_status: 'descartado' }] });
    expect(s.leads.setStatus(id, 'aprovado', 'x')).toMatchObject({ ok: false });
    expect(s.rows('lead_past_contacts')).toBe(0);
    s.person(2);
    s.leads.save(uid(2), manual);
    expect(s.leads.get(uid(2))!.status).toBe('novo');
  });

  it('apaga o que o banco e os arquivos têm da pessoa, e só dela', () => {
    const s = setup();
    const creator = user('900', 'criador_exemplo');
    const p = post(1, media('video'), { id: '3100_900', pk: '3100', owner: creator });
    const cold = s.lead(1);
    const other = s.person(2);
    const own = post(2, media('image'), { id: '3200_' + cold, pk: '3200', owner: user(cold, handle(1)) });
    s.store.upsertPost(p);
    s.store.upsertPost(own);
    const jobs = { audience: 'job-audiencia', profile: 'job-perfil', similar: 'job-parecidas' };
    s.store.insertJob(jobs.audience, 'audience', { handle: 'criador_exemplo' });
    s.store.insertJob(jobs.profile, 'profile', { handles: [handle(1), handle(2)], enrich: true });
    s.store.insertJob(jobs.similar, 'similar', { handle: 'criador_exemplo', depth: 2 });
    s.store.updateJob(jobs.similar, { cursor: { rootId: '900', queue: [handle(1), handle(2)], i: 2 } });
    for (const id of [cold, other]) {
      s.store.upsertComment(p.id!, comment(id + '1', 'texto inventado', user(id, null), 1));
      s.store.addEdge('commented', id, p.id!, jobs.audience);
      s.store.addEdge('suggested', '900', id, jobs.similar);
      s.store.addEdge('suggested', cold, other, jobs.similar);
    }
    s.store.addJobComments(jobs.audience, [cold + '1', other + '1']);
    s.store.addJobItems(jobs.audience, [{ kind: 'post', refId: p.id! }, ...[cold, other].flatMap((id) => [{ kind: 'user' as const, refId: id }, { kind: 'edge' as const, refId: 'commented:' + id + ':' + p.id! }])]);
    s.store.addJobItems(jobs.profile, [{ kind: 'user', refId: cold }, { kind: 'post', refId: own.id! }, { kind: 'user', refId: other }]);
    s.store.addJobItems(jobs.similar, [...[cold, other].map((id) => ({ kind: 'edge' as const, refId: 'suggested:900:' + id })), { kind: 'edge', refId: 'suggested:' + cold + ':' + other }, { kind: 'post', refId: own.id! }]);
    s.store.recordProfileLookup({ handle: handle(1), userId: cold, code: null, jobId: jobs.profile, readBy: null });
    s.store.recordProfileLookup({ handle: handle(2), userId: other, code: null, jobId: jobs.profile, readBy: null });
    s.store.recordSearch({
      id: 'busca', type: 'accounts', query: 'exemplo', kind: null, limit: 10, seen: 2, resultCount: 2, stop: null, code: null, tagFound: null, finished: true, readBy: null,
      results: [{ position: 1, itemType: 'user', userId: cold }, { position: 2, itemType: 'user', userId: other }],
    });
    s.store.savePeopleList({ id: 'velha', created_at: s.clock.now(), origin: '{}', criteria: '{}', counts: '{}' }, [{ userId: cold, score: null }, { userId: other, score: null }]);
    mkdirSync(join(s.dir, 'jobs'));
    const file = join(s.dir, 'jobs', jobs.audience + '.jsonl');
    const foreign = join(tempDir(), 'de-outro-banco.jsonl');
    const lines = [
      { kind: 'user', id: cold, username: handle(1) }, { kind: 'user', id: other, username: handle(2) }, { kind: 'post', id: own.id, ownerId: cold }, { kind: 'post', id: p.id, ownerId: '900' },
      { kind: 'edge', edge: 'commented', srcId: cold, dstId: p.id }, { kind: 'edge', edge: 'suggested', srcId: '900', dstId: cold }, { kind: 'edge', edge: 'suggested', srcId: cold, dstId: other },
    ].map((l) => JSON.stringify(l));
    for (const f of [file, foreign]) writeFileSync(f, lines.join('\n') + '\n', { mode: 0o600 });
    for (const id of Object.values(jobs)) s.store.updateJob(id, { status: 'done' });
    // Banco copiado: result_path aponta para o arquivo do original, que não pode mudar.
    s.store.updateJob(jobs.audience, { resultPath: foreign });

    s.pass(N + 1);
    runRetention(s.store, N, false);
    expect(readFileSync(file, 'utf8')).toBe(lines.join('\n') + '\n');
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 1, profiles: { deleted: 1, kept: 0 }, posts: 1, comments: 1, relations: 2, peopleLists: 1 });

    expect(readFileSync(file, 'utf8')).toBe([lines[1], lines[3], lines[6]].join('\n') + '\n');
    expect(readFileSync(foreign, 'utf8')).toBe(lines.join('\n') + '\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(file + '.' + process.pid + '.tmp')).toBe(false);
    expect(s.store.jobItems(jobs.audience).map((i) => i.ref_id)).toEqual([p.id, other, 'commented:' + other + ':' + p.id]);
    expect(s.store.jobItems(jobs.profile).map((i) => i.ref_id)).toEqual([other]);
    expect(s.store.jobSuggestions(jobs.similar)).toEqual([{ srcId: '900', dstId: other }, { srcId: cold, dstId: other }]);
    expect(s.store.jobCommenters(jobs.audience, { limit: 10 }).map((c) => c.id)).toEqual([other]);
    expect((s.store.getJob(jobs.profile)!.params as { handles: string[] }).handles).toEqual([handle(2)]);
    expect(s.store.getJob(jobs.similar)!.cursor).toEqual({ rootId: '900', queue: [handle(2)], i: 2 });
    expect(s.store.profileLookups([handle(1), handle(2)]).map((l) => l.handle)).toEqual([handle(2)]);
    expect(s.store.searchResults('busca').map((r) => r.user_id)).toEqual([other]);
    expect(s.store.getPost(own.id!)).toBeNull();
    expect(s.store.getPost(p.id!)).not.toBeNull();
    expect(s.store.getUser(other)).toMatchObject({ full_name: 'Pessoa 2' });
    // Nada no banco diz quem era: nem o handle, nem o nome, nem a bio.
    const tables = (s.db.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const t of tables) expect(JSON.stringify(s.db.sql.prepare('SELECT * FROM ' + t).all()), t).not.toMatch(/lead_1\b|Pessoa 1\b|bio inventada 1\b/);
  });

  it('quem também é um criador que outra leitura usa perde só o lead', () => {
    const s = setup();
    const byJob = s.lead(1);
    const byPost = s.lead(2);
    const byAccount = s.lead(3);
    const plain = s.lead(4);
    const renamed = s.lead(5);
    s.store.insertJob('job-antigo', 'followers', { handle: 'handle_antigo', limit: 10 });
    s.store.updateJob('job-antigo', { status: 'done', cursor: { userId: renamed } });
    s.store.addEdge('follows', '901', renamed);
    s.store.insertJob('job-seguidores', 'followers', { handle: handle(1), limit: 10 });
    const p = post(1, media('video'), { id: '3100_' + byPost, pk: '3100', owner: user(byPost, handle(2)) });
    s.store.upsertPost(p);
    s.store.insertJob('job-busca', 'search', { type: 'hashtag' });
    s.store.addJobItems('job-busca', [{ kind: 'post', refId: p.id! }]);
    s.store.upsertAccount(byAccount, handle(3));
    s.store.addEdge('follows', plain, byJob);
    s.pass(N + 1);
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 5, profiles: { deleted: 1, kept: 4 }, relations: 1, remaining: 0 });
    expect(s.store.edges('follows', renamed)).toHaveLength(1);
    expect([byJob, byPost, byAccount, plain].map((id) => s.store.getUser(id) !== null)).toEqual([true, true, true, false]);
    expect(s.store.getPost(p.id!)).not.toBeNull();
  });

  it('se um arquivo não pode ser limpo, o banco volta atrás', () => {
    const s = setup();
    const id = s.lead(1);
    s.store.insertJob('job', 'likers', { shortcode: 'EXEMPLO01' });
    s.store.addJobItems('job', [{ kind: 'user', refId: id }]);
    const path = join(s.dir, 'jobs', 'job.jsonl');
    mkdirSync(path, { recursive: true });
    s.store.updateJob('job', { resultPath: path });
    s.pass(N + 1);
    expect(() => runRetention(s.store, N, true)).toThrow();
    expect(s.leads.get(id)).not.toBeNull();
    expect(s.store.jobItems('job')).toHaveLength(1);
    rmSync(path, { recursive: true }); // sem arquivo, segue
    expect(runRetention(s.store, N, true)).toMatchObject({ leads: 1 });
  });

  it('o prazo vem do config.json a cada uso; fora do formato a retenção não roda e diz o campo', () => {
    const dir = tempDir();
    expect(loadLeadRetentionDays(dir)).toBe(LEAD_RETENTION_DEFAULT_DAYS);
    const config = (v: unknown) => writeFileSync(join(dir, 'config.json'), JSON.stringify(v));
    config({ leads: { retentionDays: 45 } });
    expect(loadLeadRetentionDays(dir)).toBe(45);
    config({ leads: {} });
    expect(loadLeadRetentionDays(dir)).toBe(LEAD_RETENTION_DEFAULT_DAYS);
    for (const bad of [{ retentionDays: 1 }, { retentionDays: '45' }, { dias: 45 }, 45]) {
      config({ leads: bad });
      expect(() => loadLeadRetentionDays(dir), JSON.stringify(bad)).toThrow(LeadsConfigError);
    }
  });

  it('pnpm insta retention, com o daemon de verdade: prévia, --apply, --json, config e uso', async () => {
    const skew = { ms: 0 };
    const td = await startTestDaemon({ clock: { now: () => TEST_EPOCH + skew.ms, sleep: () => new Promise(() => {}) } });
    cleanups.push(() => td.close());
    const { store } = td.daemon;
    const leads = new Leads(store);
    for (const n of [1, 2]) {
      store.upsertUser(user(uid(n), handle(n)));
      leads.save(uid(n), manual);
    }
    leads.setStatus(uid(2), 'respondeu', 'respondeu');
    const cli = async (...args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runInstaCli(['retention', ...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, { env: { INSTA_CONFIG_DIR: td.configDir, INSTA_PORT: String(td.port) } });
      return { code, out, err };
    };
    skew.ms = 46 * DAY;
    expect((await cli()).out[0]).toBe('prévia, nada foi apagado: 0 leads frios (sem atividade há mais de 90 dias)');
    writeFileSync(join(td.configDir, 'config.json'), JSON.stringify({ leads: { retentionDays: 45 } }));
    const preview = await cli();
    expect(preview).toMatchObject({ code: 0, err: [] });
    expect(preview.out[0]).toBe('prévia, nada foi apagado: 1 leads frios (sem atividade há mais de 45 dias): novo 1');
    expect(preview.out.at(-1)).toMatch(/--apply/);
    expect(leads.get(uid(1))).not.toBeNull();
    const done = await cli('--apply', '--json');
    expect(JSON.parse(done.out[0]!) as LeadsRetentionResult).toMatchObject({ applied: true, days: 45, leads: 1, byStatus: { novo: 1 }, remaining: 1 });
    expect(leads.get(uid(1))).toBeNull();
    expect(done.out[0]).not.toMatch(/lead_|8000000001/);
    expect(await cli('--tudo')).toMatchObject({ code: 2, out: [] });
    writeFileSync(join(td.configDir, 'config.json'), JSON.stringify({ leads: { retentionDays: 0 } }));
    const bad = await cli('--apply');
    expect(bad.code).toBe(1);
    expect(bad.err[0]).toMatch(/BAD_REQUEST: .*leads\.retentionDays/);
    expect((await rpcCall(td.port, td.token, Method.leads_retention, { days: 1 })).json).toMatchObject({ ok: false, error: { code: ErrorCode.BAD_REQUEST } });
    expect(td.logs.join('\n')).not.toMatch(/lead_|8000000001/);
  });
});

describe('migração 13', () => {
  it('um banco da versão 12 sobe com as pessoas intactas e as tabelas vazias', () => {
    const dir = tempDir();
    const v12 = openDatabase(dir, { migrations: MIGRATIONS.slice(0, 12) });
    v12.sql.prepare('INSERT INTO users (id, username, first_seen_at, updated_at) VALUES (?, ?, 1, 1)').run(uid(1), handle(1));
    v12.close();
    const db = openDatabase(dir);
    cleanups.push(() => db.close());
    expect(db.version).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(13);
    const store = new Store(db, new FakeClock());
    const leads = new Leads(store);
    expect(leads.save(uid(1), manual)).toEqual({ ok: true, changed: true });
    expect(leads.get(uid(1))).toMatchObject({ status: 'novo', suppressed: [] });
  });
});

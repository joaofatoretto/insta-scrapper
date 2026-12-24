// Métodos das tools de leads (sessão 5.2): origem de cada pessoa, busca, lotes e a exportação em CSV. Handles, ids e textos inventados.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, leadsListResultSchema, leadsSaveResultSchema } from '@insta/shared';
import type { LeadStatus, LeadView, LeadsListResult, LeadsSaveResult, LeadsUpdateResult } from '@insta/shared';
import { ExportPathError, Leads, csvCell, exportTarget, leadsCsv, runRetention, suppress, writeExport } from '../src/index';
import { runInstaCli } from '../src/insta-cli';
import { rpcCall, startTestDaemon } from '../src/testing';
import { HANDLE, OWNER, comment, media, pk, post, sc, user } from './ig-builders';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
function tempDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'insta-leads-tools-')));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const uid = (n: number) => String(8_000_000_000 + n);
const handle = (n: number) => 'lead_' + n;
const postId = (n: number) => pk(n) + '_' + OWNER;
let seq = 0;

async function setup() {
  const td = await startTestDaemon();
  cleanups.push(() => td.close());
  const { store } = td.daemon;
  const leads = new Leads(store);
  store.upsertUser(user(OWNER, HANDLE));
  const person = (n: number) => store.upsertUser(user(uid(n), handle(n), { fullName: 'Pessoa ' + n, biography: 'bio inventada ' + n, followerCount: n }))!;
  /** Um job terminado com estas arestas; as de comentário ganham também o comentário. */
  const job = (type: string, edges: string[], cursor: unknown = null) => {
    const id = '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
    store.insertJob(id, type, {});
    store.addJobItems(id, edges.map((refId) => ({ kind: 'edge' as const, refId })));
    for (const e of edges) {
      const [kind, src, dst] = e.split(':') as [string, string, string];
      if (kind !== 'commented') continue;
      const c = String(17_000_000_000 + ++seq);
      store.upsertComment(dst, comment(c, 'comentário inventado', user(src, store.getUser(src)!.username), 1_763_476_183));
      store.addJobComments(id, [c]);
    }
    store.updateJob(id, { status: 'done', cursor });
    return id;
  };
  const rpc = async (method: string, params: unknown): Promise<any> => (await rpcCall(td.port, td.token, method, params)).json;
  const save = async (params: Record<string, unknown>): Promise<LeadsSaveResult> => leadsSaveResultSchema.parse((await rpc(Method.leads_save, { list: 'Teste', ...params })).result);
  const list = async (params: Record<string, unknown> = {}): Promise<LeadsListResult> => leadsListResultSchema.parse((await rpc(Method.leads_list, params)).result);
  const update = async (target: unknown, change: unknown): Promise<LeadsUpdateResult> => (await rpc(Method.leads_update, { target, change })).result as LeadsUpdateResult;
  const lead = (n: number, status?: LeadStatus) => {
    const id = person(n);
    leads.save(id, { interaction: 'manual' });
    if (status !== undefined) leads.setStatus(id, status, 'teste');
    return id;
  };
  return { td, store, leads, person, job, rpc, save, list, update, lead };
}

describe('leads_save', () => {
  it('de um job de audiência: os posts que cada um comentou ou curtiu, na ordem da lista; de novo, ninguém repete', async () => {
    const s = await setup();
    [1, 2, 3].forEach(s.person);
    [1, 2].forEach((n) => s.store.upsertPost(post(n, media('image'))));
    const jobId = s.job('audience', ['commented:' + uid(1) + ':' + postId(1), 'commented:' + uid(2) + ':' + postId(1), 'commented:' + uid(2) + ':' + postId(2), 'liked:' + uid(2) + ':' + postId(1)]);
    const first = await s.save({ source: { jobId }, list: ' Loja  de Teste ' });
    expect(first).toEqual({
      list: 'Loja de Teste', origin: { kind: 'job', id: jobId, jobType: 'audience', jobStatus: 'done' }, unknown: [],
      counts: { total: 2, considered: 2, created: 2, existing: 0, unknown: 0, added: 2, suppressed: 0, returned: 0, originLost: 0 },
    });
    const found = await s.list({ list: 'LOJA DE TESTE' });
    expect(found.leads.map((l) => l.id)).toEqual([uid(2), uid(1)]);
    expect(found.leads[0]!.origins.map((o) => [o.interaction, o.shortcode, o.handle, o.jobId]).sort()).toEqual([
      ['commented', sc(1), HANDLE, jobId], ['commented', sc(2), HANDLE, jobId], ['liked', sc(1), HANDLE, jobId],
    ]);
    const again = await s.save({ source: { jobId }, list: 'loja de teste' });
    expect(again).toMatchObject({ list: 'Loja de Teste', counts: { created: 0, existing: 2, added: 0 } });
    expect(await s.save({ source: { jobId }, list: 'Outra', limit: 1 })).toMatchObject({ counts: { total: 2, considered: 1, existing: 1, added: 1 } });
    expect((await s.list({ list: 'Outra' })).leads.map((l) => l.id)).toEqual([uid(2)]);
    expect(s.td.logs.join('\n')).not.toMatch(/lead_|80000000|Loja/);
  });

  it('seguidores, seguindo e sugeridas: a pessoa é a ponta que não é o criador', async () => {
    const s = await setup();
    [1, 2, 3].forEach(s.person);
    for (const [type, edge, interaction] of [
      ['followers', 'follows:' + uid(1) + ':' + OWNER, 'follower'], ['following', 'follows:' + OWNER + ':' + uid(2), 'following'], ['similar', 'suggested:' + OWNER + ':' + uid(3), 'suggested'],
    ] as const) {
      await s.save({ source: { jobId: s.job(type, [edge]) }, list: type });
      expect((await s.list({ list: type })).leads).toMatchObject([{ origins: [{ interaction, targetId: OWNER, handle: HANDLE, shortcode: null }] }]);
    }
    expect((await s.list()).total).toBe(3);
  });

  it('de um filtro (e de um filtro de filtro), a origem é a do job; com o job fora do banco, manual, e a resposta conta', async () => {
    const s = await setup();
    [1, 2, 3].forEach(s.person);
    const jobId = s.job('followers', [1, 2, 3].map((n) => 'follows:' + uid(n) + ':' + OWNER));
    const one = (await s.rpc(Method.people_filter, { source: { jobId }, filters: { followers: { min: 2 } } })).result.listId as string;
    const two = (await s.rpc(Method.people_filter, { source: { listId: one }, filters: { followers: { min: 3 } } })).result.listId as string;
    expect(await s.save({ source: { listId: two } })).toMatchObject({ origin: { kind: 'list', id: two }, counts: { created: 1, originLost: 0 } });
    expect((await s.list()).leads).toMatchObject([{ id: uid(3), origins: [{ interaction: 'follower', jobId }] }]);
    s.store.db.sql.prepare('DELETE FROM people_lists WHERE id = ?').run(one);
    expect(await s.save({ source: { listId: two }, list: 'b' })).toMatchObject({ counts: { existing: 1, originLost: 1 } });
    s.store.db.sql.prepare('DELETE FROM job_items WHERE job_id = ?').run(jobId);
    s.store.db.sql.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
    const alone = (await s.rpc(Method.people_filter, { source: { handles: [handle(1)] }, filters: {} })).result.listId as string;
    expect(await s.save({ source: { listId: alone } })).toMatchObject({ counts: { created: 1, originLost: 0 } });
    expect((await s.rpc(Method.leads_save, { source: { jobId }, list: 'x' })).error).toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('handles: quem o banco não conhece volta em unknown; ninguém conhecido não cria a lista; suprimido entra marcado; contatado antes volta nesse ponto', async () => {
    const s = await setup();
    [1, 2].forEach(s.person);
    suppress(s.store, { userId: uid(1) }, 'opt_out');
    s.store.db.sql.prepare("INSERT INTO lead_past_contacts (user_id, status, discarded, at) VALUES (?, 'contatado', 0, 1)").run(uid(2));
    expect(await s.save({ source: { handles: ['nao_lido'] }, list: 'Vazia' })).toMatchObject({ list: null, counts: { unknown: 1, created: 0 }, unknown: ['nao_lido'] });
    expect((await s.rpc(Method.leads_list, { list: 'Vazia' })).error).toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(await s.save({ source: { handles: [handle(1), 'nao_lido', handle(2)] } })).toMatchObject({ counts: { total: 3, created: 2, unknown: 1, suppressed: 1, returned: 1 } });
    const all = await s.list({ list: 'Teste' });
    expect(all).toMatchObject({ total: 2, suppressed: 1, byStatus: { novo: 1, contatado: 1 } });
    expect(all.leads.map((l) => l.suppressed)).toEqual([['opt_out'], []]);
    expect(all.leads[0]!.origins).toMatchObject([{ interaction: 'manual', targetId: null }]);
    for (const bad of [{ source: { handles: [handle(1)] }, list: '  ' }, { source: { handles: [handle(1)] }, list: 'x'.repeat(61) }, { source: {}, list: 'a' }]) {
      expect((await s.rpc(Method.leads_save, bad)).error).toMatchObject({ code: ErrorCode.BAD_REQUEST });
    }
  });
});

describe('leads_list e leads_get', () => {
  it('combina status (um deles), etiquetas (todas) e lista; pagina e conta o total', async () => {
    const s = await setup();
    [1, 2, 3, 4].forEach((n) => s.lead(n, n > 2 ? 'qualificado' : undefined));
    s.leads.addTag(uid(1), 'quente');
    [3, 4].forEach((n) => s.leads.addTag(uid(n), 'Quente'));
    s.leads.addTag(uid(4), 'sp');
    const l = s.leads.list('Lojas')!;
    [4, 1].forEach((n) => s.leads.addToList(uid(n), l));
    const ids = async (f: Record<string, unknown>) => (await s.list(f)).leads.map((x) => x.person.username).sort();
    expect(await ids({ statuses: ['novo'] })).toEqual([handle(1), handle(2)]);
    expect(await ids({ statuses: ['novo', 'qualificado'], tags: ['QUENTE'] })).toEqual([handle(1), handle(3), handle(4)]);
    expect(await ids({ tags: ['quente', 'sp'] })).toEqual([handle(4)]);
    expect(await ids({ list: 'lojas', statuses: ['qualificado'] })).toEqual([handle(4)]);
    expect(await ids({ tags: ['nenhuma'] })).toEqual([]);
    const page = await s.list({ offset: 1, limit: 2 });
    expect(page).toMatchObject({ total: 4, byStatus: { novo: 2, qualificado: 2 }, lists: [{ name: 'Lojas', leads: 2 }], tags: [{ name: 'quente', leads: 3 }, { name: 'sp', leads: 1 }] });
    expect(page.leads).toHaveLength(2);
    expect((await s.rpc(Method.leads_list, { statuses: ['quente'] })).error).toMatchObject({ code: ErrorCode.BAD_REQUEST });
  });

  it('a ficha por id ou handle, com notas e histórico do mais novo ao mais velho; quem não é lead não é achado', async () => {
    const s = await setup();
    s.lead(1, 'qualificado');
    s.leads.addNote(uid(1), 'primeira');
    s.leads.addNote(uid(1), 'segunda');
    s.person(2);
    const { lead } = (await s.rpc(Method.leads_get, { handle: handle(1).toUpperCase() })).result as { lead: LeadView };
    expect(lead).toMatchObject({ id: uid(1), status: 'qualificado', suppressed: [], person: { biography: 'bio inventada 1' } });
    expect(lead.notes.map((n) => n.text)).toEqual(['segunda', 'primeira']);
    expect(lead.history).toMatchObject([{ from: 'novo', to: 'qualificado', reason: 'teste', correction: false }, { from: null, to: 'novo' }]);
    expect((await s.rpc(Method.leads_get, { id: uid(1) })).result.lead).toEqual(lead);
    for (const q of [{ id: uid(2) }, { handle: handle(2) }, { handle: 'ninguem' }]) expect((await s.rpc(Method.leads_get, q)).error).toMatchObject({ code: ErrorCode.NOT_FOUND });
  });
});

describe('handle reaproveitado', () => {
  it('vale de quem o tem agora, não da consulta velha; com duas pessoas e nenhuma notícia mais nova, ninguém muda', async () => {
    const s = await setup();
    s.lead(1);
    s.store.recordProfileLookup({ handle: 'loja_x', userId: uid(1), code: null, jobId: null, readBy: null });
    // A pessoa 1 passou a outro handle; só ela já teve loja_x: ainda é ela.
    expect(await s.update({ handles: ['loja_x'] }, { addTags: ['a'] })).toMatchObject({ changed: 1 });
    s.store.upsertUser(user(uid(2), 'loja_x'));
    s.leads.save(uid(2), { interaction: 'manual' });
    expect(await s.update({ handles: ['loja_x'] }, { status: 'descartado', reason: 'teste' })).toMatchObject({ matched: 1, changed: 1 });
    expect([s.leads.status(uid(1)), s.leads.status(uid(2))]).toEqual(['novo', 'descartado']);
    // Duas linhas do banco com o mesmo handle: uma delas está velha.
    s.store.upsertUser(user(uid(3), 'loja_x'));
    s.leads.save(uid(3), { interaction: 'manual' });
    expect(await s.update({ handles: ['loja_x'] }, { note: 'x' })).toMatchObject({ failed: 1, failures: [{ id: null, handle: 'loja_x', message: expect.stringContaining('use o id') }] });
    expect((await s.rpc(Method.leads_get, { handle: 'loja_x' })).error).toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(await s.save({ source: { handles: ['loja_x'] } })).toMatchObject({ counts: { unknown: 1 } });
    // A leitura do perfil decide.
    await new Promise((r) => setTimeout(r, 5));
    s.store.recordProfileLookup({ handle: 'loja_x', userId: uid(3), code: null, jobId: null, readBy: null });
    expect((await s.rpc(Method.leads_get, { handle: 'loja_x' })).result.lead.id).toBe(uid(3));
    // Um só com ele no banco, mas uma consulta mais nova achou outra pessoa, que depois trocou de handle: a linha é velha, e ninguém muda.
    s.lead(4);
    await new Promise((r) => setTimeout(r, 5));
    s.store.recordProfileLookup({ handle: handle(4), userId: uid(1), code: null, jobId: null, readBy: null });
    expect(await s.update({ handles: [handle(4)] }, { note: 'x' })).toMatchObject({ changed: 0, failed: 1 });
  });
});

describe('leads_update', () => {
  it('em lote por ids, handles ou filtro: cada lead é um caso, e a falha de um não desfaz os outros', async () => {
    const s = await setup();
    s.lead(1);
    s.lead(2, 'respondeu');
    s.lead(3, 'descartado');
    s.person(4);
    expect(await s.update({ ids: [uid(1), uid(1), uid(2)] }, { addTags: ['Quente', 'quente'] })).toEqual({ matched: 2, changed: 2, unchanged: 0, failed: 0, failures: [] });
    expect(await s.update({ filter: { tags: ['quente'] } }, { addTags: ['sp'], removeTags: ['quente'] })).toMatchObject({ matched: 2, changed: 2 });
    expect((await s.list({ tags: ['sp'] })).leads.map((l) => l.tags)).toEqual([['sp'], ['sp']]);
    const moved = await s.update({ handles: [handle(1), handle(2), handle(4), 'ninguem'] }, { status: 'qualificado', reason: 'perfil de loja' });
    expect(moved).toMatchObject({ matched: 4, changed: 1, unchanged: 0, failed: 3 });
    expect(moved.failures.map((f) => [f.handle, f.code])).toEqual([[handle(2), ErrorCode.BAD_REQUEST], [handle(4), ErrorCode.NOT_FOUND], ['ninguem', ErrorCode.NOT_FOUND]]);
    expect(s.leads.get(uid(1))).toMatchObject({ status: 'qualificado', history: [{}, { reason: 'perfil de loja' }] });
    expect(await s.update({ ids: [uid(1)] }, { status: 'qualificado', reason: 'de novo' })).toMatchObject({ changed: 0, unchanged: 1 });
    expect(await s.update({ ids: [uid(2)] }, { status: 'novo', reason: 'engano', correction: true })).toMatchObject({ changed: 1 });
    expect(await s.update({ filter: { statuses: ['descartado'] } }, { note: ' ligou ' })).toMatchObject({ matched: 1, changed: 1 });
    expect(s.leads.get(uid(3))!.notes.map((n) => n.text)).toEqual(['ligou']);
    expect((await s.list()).total).toBe(3);
  });

  it('recusa um lote sem critério, uma lista que não existe e uma mudança fora do formato', async () => {
    const s = await setup();
    s.lead(1);
    const ids = { ids: [uid(1)] };
    for (const [target, change] of [
      [{ filter: {} }, { note: 'x' }], [{ filter: { tag: 'x' } }, { note: 'x' }], [{ ids: [] }, { note: 'x' }], [{ ...ids, handles: [handle(1)] }, { note: 'x' }], [ids, {}], [ids, { note: '  ' }],
      [ids, { addTags: ['a'], removeTags: ['A'] }], [ids, { status: 'aprovado', reason: ' ' }], [ids, { status: 'quente', reason: 'x' }], [ids, { addTags: [] }],
    ]) expect((await s.rpc(Method.leads_update, { target, change })).error, JSON.stringify([target, change])).toMatchObject({ code: ErrorCode.BAD_REQUEST });
    expect((await s.rpc(Method.leads_update, { target: { filter: { list: 'nenhuma' } }, change: { note: 'x' } })).error).toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(s.leads.get(uid(1))).toMatchObject({ status: 'novo', tags: [], notes: [] });
  });
});

/** Um leitor de CSV estrito, para conferir o que foi escrito. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ';' || c === '\r') {
      rows.at(-1)!.push(cell);
      cell = '';
      if (c === '\r') {
        i++;
        rows.push([]);
      }
    } else cell += c;
  }
  return rows.slice(0, -1);
}

describe('leads_export', () => {
  it('fórmulas viram texto, também para quem separa por ponto e vírgula; aspas e separadores ficam na mesma célula', () => {
    for (const s of ['=1+1', '+55 11', '-2', '@SUM(A1)', '\t=1', '\r=1', '  =1', '\u{200B}=1', '\u{FEFF}@x', '＝1', '"=1']) expect(csvCell(s).replace(/^"/, ''), JSON.stringify(s)).toMatch(/^'/);
    // Um leitor que separa por ; ignora as aspas no meio da coluna: nenhum pedaço pode começar como fórmula, nem uma quebra abrir outra linha.
    for (const s of ['oi;=1+1', 'oi; "=1";fim', 'oi\n=1+1\nfim', 'a;b;\r\n@x', 'a;;=1', 'a\u{2028}=1']) {
      const parts = csvCell(s).split(';').map((x) => x.replaceAll('"', '').trim());
      expect(csvCell(s), JSON.stringify(s)).not.toMatch(/[\r\n\u{2028}]/u);
      expect(parts.some((x) => /^[=+\-@]/.test(x)), JSON.stringify(s)).toBe(false);
    }
    // Um Excel em inglês separa por vírgula.
    for (const s of ['oi,=1+1', 'oi,"=1",fim', 'a,,+55', 'a,\u{200B}@x']) expect(csvCell(s).replaceAll('"', ''), JSON.stringify(s)).toMatch(/,'/);
    expect(csvCell('Moda; feito à mão, @loja')).toBe('"Moda; feito à mão, @loja"');
    expect(csvCell('a=1')).toBe('a=1');
    expect(csvCell('=HYPERLINK("http://x";"y")')).toBe('"\'=HYPERLINK(""http://x"";""y"")"');
    expect(csvCell(12)).toBe('12');
    expect(csvCell(null)).toBe('');
  });

  it('grava a lista com o que ela tem, marca a supressão e nunca substitui sem overwrite', async () => {
    const s = await setup();
    s.store.upsertPost(post(1, media('image')));
    s.store.upsertUser(user(uid(1), handle(1), { fullName: '=cmd|"/c calc"!A1', biography: 'linha 1\nlinha "2", fim', followerCount: 10, isPrivate: false }));
    s.person(2);
    await s.save({ source: { jobId: s.job('comments', ['commented:' + uid(1) + ':' + postId(1)]) }, list: 'Lojas' });
    await s.save({ source: { handles: [handle(2)] }, list: 'Lojas' });
    s.leads.addNote(uid(1), '-pediu preço');
    suppress(s.store, { userId: uid(2) }, 'customer');
    const dir = tempDir();
    const path = join(dir, 'leads.csv');
    const r = await s.rpc(Method.leads_export, { list: 'lojas', path });
    expect(r.result).toEqual({ path, leads: 2, suppressed: 1 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const text = readFileSync(path, 'utf8');
    expect(text.startsWith('\u{FEFF}id;handle;')).toBe(true);
    const [head, a, b] = parseCsv(text.slice(1)) as [string[], string[], string[]];
    const cell = (row: string[], name: string) => row[head.indexOf(name)];
    expect([a.length, b.length]).toEqual([head.length, head.length]);
    expect(cell(a, 'nome')).toBe('\'=cmd|"/c calc"!A1');
    expect(cell(a, 'bio')).toBe('linha 1 linha "2", fim');
    expect(cell(a, 'notas')).toBe("'-pediu preço");
    expect(cell(a, 'origens')).toBe('comentou em https://www.instagram.com/p/' + sc(1) + '/ de ' + HANDLE);
    expect([cell(a, 'suprimido'), cell(b, 'suprimido'), cell(b, 'origens'), cell(a, 'privado')]).toEqual(['', 'customer', 'manual', 'não']);

    expect((await s.rpc(Method.leads_export, { list: 'lojas', path })).error).toMatchObject({ code: ErrorCode.BAD_REQUEST, message: expect.stringContaining('já existe') });
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect((await s.rpc(Method.leads_export, { list: 'lojas', statuses: ['aprovado'], path, overwrite: true })).result).toEqual({ path: null, leads: 0, suppressed: 0 });
    expect(readFileSync(path, 'utf8')).toBe(text);
    s.leads.setStatus(uid(1), 'aprovado', 'teste');
    expect((await s.rpc(Method.leads_export, { list: 'lojas', statuses: ['aprovado'], path, overwrite: true })).result).toEqual({ path, leads: 1, suppressed: 0 });
    expect(parseCsv(readFileSync(path, 'utf8').slice(1))).toHaveLength(2);
    expect(readdirSync(dir)).toEqual(['leads.csv']);
    expect((await s.rpc(Method.leads_export, { list: 'nenhuma', path: join(dir, 'x.csv') })).error).toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(s.td.logs.join('\n')).not.toMatch(/lead_|lojas|leads\.csv/i);
  });

  it('nunca dentro de um repositório: nem direto, nem por .., nem por link simbólico, nem numa worktree', () => {
    const repo = fileURLToPath(new URL('../../..', import.meta.url));
    const dir = tempDir();
    symlinkSync(join(repo, 'docs'), join(dir, 'link'));
    mkdirSync(join(dir, 'arvore', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'arvore', '.git'), 'gitdir: /x');
    writeFileSync(join(dir, 'alvo.csv'), 'antes');
    symlinkSync(join(dir, 'alvo.csv'), join(dir, 'atalho.csv'));
    mkdirSync(join(dir, 'pasta.csv'));
    const refused = (path: string, why: RegExp, overwrite = false) => {
      expect(() => exportTarget(path, overwrite), path).toThrow(ExportPathError);
      expect(() => exportTarget(path, overwrite), path).toThrow(why);
    };
    refused(join(repo, 'x.csv'), /repositório/);
    refused(dir + '/link/x.csv', /repositório/);
    refused(join(repo, 'docs') + '/../packages/x.csv', /repositório/);
    refused(join(dir, 'arvore', 'sub', 'x.csv'), /repositório/);
    refused('x.csv', /absoluto/);
    refused('C:\\Users\\x.csv', /WSL/);
    refused(join(dir, 'x.txt'), /\.csv/);
    refused(join(dir, 'nao', 'x.csv'), /não existe/);
    refused(join(dir, 'atalho.csv'), /arquivo comum/, true);
    refused(join(dir, 'pasta.csv'), /arquivo comum/, true);
    expect(exportTarget(join(dir, 'arvore', '..', 'ok.CSV'), false)).toBe(join(dir, 'ok.CSV'));
    // Apareceu entre a conferência e a gravação.
    expect(() => writeExport(join(dir, 'alvo.csv'), 'depois', false)).toThrow(/já existe/);
    expect(readFileSync(join(dir, 'alvo.csv'), 'utf8')).toBe('antes');
    expect(leadsCsv([]).split('\r\n')).toHaveLength(2);
  });

  it('pnpm -s insta export-leads: caminho relativo a quem chamou, filtros repetidos e erros', async () => {
    const s = await setup();
    [1, 2].forEach((n) => s.lead(n));
    [1, 2].forEach((n) => s.leads.addToList(uid(n), s.leads.list('Lojas')!));
    ['a', 'b'].forEach((t) => s.leads.addTag(uid(1), t));
    s.leads.addTag(uid(2), 'a');
    const dir = tempDir();
    const cli = async (...args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const env = { INSTA_CONFIG_DIR: s.td.configDir, INSTA_PORT: String(s.td.port), INIT_CWD: dir };
      const code = await runInstaCli(['export-leads', ...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, { env });
      return { code, out, err };
    };
    expect(await cli('--list', 'lojas', '--out', 'l.csv', '--tag', 'a', '--tag', 'b', '--status', 'novo')).toEqual({ code: 0, err: [], out: ['1 leads em ' + join(dir, 'l.csv')] });
    expect(existsSync(join(dir, 'l.csv'))).toBe(true);
    expect(await cli('--list', 'lojas', '--out', 'l.csv')).toMatchObject({ code: 1, out: [], err: [expect.stringContaining('já existe')] });
    expect(JSON.parse((await cli('--list', 'lojas', '--out', 'l.csv', '--overwrite', '--json')).out[0]!)).toEqual({ path: join(dir, 'l.csv'), leads: 2, suppressed: 0 });
    expect((await cli('--list', 'lojas', '--out', 'C:\\x.csv')).err[0]).toContain('WSL');
    for (const bad of [[], ['--list', 'lojas'], ['--list', 'lojas', '--out', 'x.csv', '--status', 'quente'], ['--list', 'lojas', '--out', 'x.csv', '--nada']]) expect((await cli(...bad)).code).toBe(2);
  });
});

it('a retenção apaga também os leads salvos pelas tools, e a origem do lote continua certa para quem fica', async () => {
  const s = await setup();
  [1, 2].forEach(s.person);
  const jobId = s.job('followers', [1, 2].map((n) => 'follows:' + uid(n) + ':' + OWNER));
  await s.save({ source: { jobId } });
  s.store.db.sql.prepare('UPDATE leads SET updated_at = 1 WHERE user_id = ?').run(uid(1));
  s.store.db.sql.prepare('UPDATE users SET updated_at = 1 WHERE id = ?').run(uid(1));
  expect(runRetention(s.store, 90, true)).toMatchObject({ leads: 1, remaining: 1 });
  expect(await s.save({ source: { jobId }, list: 'b' })).toMatchObject({ counts: { total: 1, existing: 1, originLost: 0 } });
});

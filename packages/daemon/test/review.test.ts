// Página de revisão (sessão 6.4): quem pode falar com ela, e as operações sobre os métodos que já existem. Pessoas e textos inventados.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, REPORT_RECENT_DAYS, REPORT_SMALL_SAMPLE, REVIEW_HOLD_MS, REVIEW_PATH, campaignReportSchema, rpcErr, rpcOk } from '@insta/shared';
import type { CampaignView, ReportNumbers } from '@insta/shared';
import { Outbox, suppress, unsuppress } from '../src/index';
import { stopWaiting } from '../src/inbox/replies';
import { runOpener } from '../src/review/opener';
import type { OpenerIo } from '../src/review/opener';
import { ReviewSessions } from '../src/review/sessions';
import { httpRequest } from '../src/testing';
import { RECENT_DAYS, SMALL_SAMPLE, campaignState, moment, originText, reason, replies, short, waitingText } from '../review-page/labels';
import { teardown } from './comments-setup';
import { openReview, person, textOf } from './review-setup';
import type { Review } from './review-setup';

let r: Review | undefined;
const start = async (opts?: Parameters<typeof openReview>[0]) => (r = await openReview(opts));
afterEach(async () => {
  await r?.td.close();
  r = undefined;
  await teardown();
});

describe('quem pode usar as rotas', () => {
  it('outro site, outra porta, sem Origin ou de dentro de um quadro: recusado, sem CORS, e nada muda', async () => {
    const s = await start();
    const { entries, review } = await s.drafts();
    const body = { campaign: s.campaign, reviews: [review], ids: [entries[0]!.messageId] };
    const auth = { Authorization: 'Bearer ' + s.token };
    const bad: Record<string, string>[] = [
      { Origin: 'https://exemplo.com' }, { Origin: 'null' }, { Origin: 'http://127.0.0.1:1' }, { Origin: 'http://localhost:' + s.td.port }, { Origin: 'https://127.0.0.1:' + s.td.port },
      { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'none' },
    ];
    for (const h of bad) {
      for (const [name, b] of [['approve', body], ['session', {}]] as const) {
        const res = await s.post(name, b, { ...auth, ...h });
        expect([res.status, res.json.error?.code], JSON.stringify(h)).toEqual([403, ErrorCode.FORBIDDEN]);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
      }
    }
    const noOrigin = await httpRequest(s.td.port, { method: 'POST', path: REVIEW_PATH + '/api/session', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(noOrigin.status).toBe(403);
    // O que um formulário de outro site consegue mandar: sem JSON.
    expect((await s.post('session', {}, { 'Content-Type': 'text/plain' })).status).toBe(415);
    // A pergunta de CORS de outro site não ganha permissão nenhuma.
    const pre = await httpRequest(s.td.port, { method: 'OPTIONS', path: REVIEW_PATH + '/api/approve', headers: { Origin: 'https://exemplo.com', 'Access-Control-Request-Method': 'POST' } });
    expect(pre.status).toBe(405);
    expect(Object.keys(pre.headers).filter((k) => k.startsWith('access-control'))).toEqual([]);
    expect(await s.counts()).toMatchObject({ draft: 3, approved: 0 });
  });

  it('Host que não é o daemon: recusado antes de tudo (página e rotas)', async () => {
    const s = await start();
    for (const host of ['exemplo.com', 'exemplo.com:' + s.td.port, '127.0.0.1']) {
      expect((await httpRequest(s.td.port, { method: 'GET', path: REVIEW_PATH, headers: { Host: host } })).status).toBe(403);
      expect((await s.post('session', {}, { Host: host, Origin: 'http://' + host })).status).toBe(403);
    }
    // localhost é o mesmo daemon, com o Origin dele.
    expect((await s.post('session', {}, { Host: 'localhost:' + s.td.port, Origin: 'http://localhost:' + s.td.port })).json.ok).toBe(true);
  });

  it('sem o token da sessão, com outro, ou com o do daemon: 401; o da sessão não vale no /rpc', async () => {
    const s = await start();
    for (const h of [{}, { Authorization: 'Bearer ' + '0'.repeat(64) }, { Authorization: 'Bearer ' + s.td.token }, { Authorization: s.token }, { Cookie: 'token=' + s.token }]) {
      expect((await s.post('overview', {}, h as Record<string, string>)).status).toBe(401);
    }
    const rpc = await httpRequest(s.td.port, { method: 'POST', path: '/rpc', headers: { Authorization: 'Bearer ' + s.token }, body: JSON.stringify({ method: 'ping' }) });
    expect(rpc.status).toBe(401);
    expect((await s.op('overview')).ok).toBe(true);
    expect((await s.op('constructor')).error.code).toBe(ErrorCode.UNKNOWN_METHOD);
  });

  it('só há sessão com a revisão aberta; fechar derruba as que havia', async () => {
    const s = await start();
    await s.hold(false);
    expect(await s.op('overview')).toMatchObject({ ok: false, error: { code: 'REVIEW_CLOSED' } });
    expect((await s.post('session')).json.error.code).toBe('REVIEW_CLOSED');
    await s.hold();
    expect((await s.op('overview')).error.code).toBe(ErrorCode.UNAUTHORIZED);
    expect((await s.post('session')).json.result.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await s.rpc(Method.review_hold, { holder: 'x', on: true })).error.code).toBe(ErrorCode.BAD_REQUEST);
  });

  it('sem avisos a abertura vence; uma de duas que fecha não fecha a outra; as sessões velhas saem', () => {
    let now = 1_000;
    const s = new ReviewSessions(() => now);
    expect(s.start()).toBeNull();
    s.hold('a', true);
    s.hold('b', true);
    const token = s.start()!;
    s.hold('a', false);
    expect(s.valid(token)).toBe(true);
    now += REVIEW_HOLD_MS - 1;
    expect(s.valid(token)).toBe(true);
    now += 1;
    expect([s.valid(token), s.start()]).toEqual([false, null]);
    s.hold('a', true);
    expect(s.valid(token)).toBe(false);
    const first = s.start()!;
    for (let i = 0; i < 20; i++) s.start();
    expect(s.valid(first)).toBe(false);
  });

  it('a página: política fechada, sem quadro, sem cookie, sem token; só os arquivos dela', async () => {
    const s = await start();
    const page = await fetch(s.origin + REVIEW_PATH);
    expect(page.status).toBe(200);
    const csp = page.headers.get('content-security-policy')!;
    for (const x of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'", "require-trusted-types-for 'script'"]) expect(csp).toContain(x);
    expect(csp).not.toMatch(/unsafe|https?:|\*/);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('set-cookie')).toBeNull();
    expect(await page.text()).not.toMatch(/[0-9a-f]{64}/);
    expect((await fetch(s.origin + REVIEW_PATH + '/app.js')).headers.get('content-type')).toContain('text/javascript');
    for (const p of ['/x', '/../cli.js', '/%2e%2e/cli.js', '/constructor', '/api']) expect((await httpRequest(s.td.port, { method: 'GET', path: REVIEW_PATH + p })).status, p).toBe(404);
    expect((await fetch(s.origin + '/revisaox')).status).toBe(404);
  });

  it('os arquivos da página não buscam nada de fora nem montam HTML de um texto', () => {
    const dir = join(import.meta.dirname, '../review-page');
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), 'utf8').replace('http://www.w3.org/2000/svg', '');
      expect(text, f).not.toMatch(/https?:\/\/|innerHTML|outerHTML|insertAdjacentHTML|document\.write|localStorage|\beval\b/);
    }
  });
});

describe('as operações', () => {
  it('aprova só o que foi mostrado, em nome do usuário e pela página; nada além disso', async () => {
    const s = await start();
    const { entries, review } = await s.drafts();
    const ids = entries.map((e) => e.messageId!);
    // Um texto muda depois de mostrado: o lote inteiro cai.
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(1).id, text: 'Bia, este texto é outro, escrito depois.' }] });
    expect((await s.op('approve', { campaign: s.campaign, reviews: [review], ids })).error.code).toBe(ErrorCode.NOT_APPROVED);
    expect(await s.counts()).toMatchObject({ draft: 3, approved: 0 });
    // Sem ela, os outros dois valem; a que mudou continua rascunho.
    expect((await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [ids[0], ids[2]] })).result).toMatchObject({ approved: 2, failed: 0 });
    expect(await s.counts()).toMatchObject({ draft: 1, approved: 2 });
    const shown = (await s.op('message', { id: ids[0] })).result;
    expect(shown.entries).toHaveLength(1);
    expect(shown.entries[0]).toMatchObject({ messageId: ids[0], status: 'approved', approval: { by: 'usuário, na página de revisão', via: 'page' } });
    // Quem aprova e por onde não vêm do pedido, e não há "todas".
    for (const more of [{ by: 'outro' }, { via: 'chat' }, { all: true }]) expect((await s.op('approve', { campaign: s.campaign, reviews: [review], ids, ...more })).error.code).toBe(ErrorCode.BAD_REQUEST);
    expect((await s.op('approve', { campaign: s.campaign, reviews: [review] })).error.code).toBe(ErrorCode.BAD_REQUEST);
  });

  it('editar derruba a aprovação, passa pelas mesmas checagens e devolve o review do texto novo', async () => {
    const s = await start();
    const { entries, review } = await s.drafts();
    const id = entries[0]!.messageId!;
    await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [id] });
    expect((await s.op('edit', { id, text: 'Veja exemplo.com' })).error.code).toBe(ErrorCode.TEXT_REJECTED);
    expect(await s.counts()).toMatchObject({ approved: 1 });
    const edited = (await s.op('edit', { id, text: 'Ana, reescrevi pensando nas suas aulas.' })).result;
    expect(edited.entries[0]).toMatchObject({ messageId: id, status: 'draft', approval: null, text: 'Ana, reescrevi pensando nas suas aulas.' });
    expect(new Outbox(s.store).approved(id)).toBe(false);
    expect((await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [id] })).error.code).toBe(ErrorCode.NOT_APPROVED);
    expect((await s.op('approve', { campaign: s.campaign, reviews: [edited.review], ids: [id] })).result).toMatchObject({ approved: 1 });
  });

  it('rejeitar e desfazer; desfazer uma aprovação; o que já saiu ou está saindo não volta', async () => {
    const s = await start();
    const { entries, review } = await s.drafts();
    const [a, b, c] = entries.map((e) => e.messageId!) as [string, string, string];
    expect((await s.op('reject', { id: a })).result.entries[0]).toMatchObject({ status: 'skipped', code: 'CANCELLED' });
    const back = (await s.op('undo', { ids: [a] })).result;
    expect(back).toMatchObject({ failures: [], messages: [{ entries: [{ messageId: a, status: 'draft', text: textOf(0) }] }] });
    await s.op('approve', { campaign: s.campaign, reviews: [back.messages[0].review, review], ids: [a, b, c] });
    for (const [id, status] of [[a, 'sending'], [b, 'sent']]) s.store.db.sql.prepare('UPDATE messages SET status = ? WHERE id = ?').run(status!, id!);
    const undone = (await s.op('undo', { ids: [a, b, c] })).result;
    expect(undone.failures.map((f: any) => [f.id, f.code])).toEqual([[a, ErrorCode.WRONG_STATUS], [b, ErrorCode.WRONG_STATUS]]);
    expect(undone.messages[0].entries[0]).toMatchObject({ messageId: c, status: 'draft', approval: null });
    expect(new Outbox(s.store).approved(c)).toBe(false);
    // Rejeitada pelo agendador (com um motivo) não é uma escolha do usuário: não volta.
    new Outbox(s.store).cancel(c, 'NO_CONTROL');
    expect((await s.op('undo', { ids: [c] })).result.failures[0].code).toBe(ErrorCode.WRONG_STATUS);
  });

  it('uma rejeitada só volta se ainda pode: ninguém ficou com o mesmo texto, e a pessoa não foi contatada nem suprimida', async () => {
    const s = await start({ people: 4 });
    const { entries } = await s.drafts();
    const ids = entries.map((e) => e.messageId!);
    for (const id of ids.slice(0, 3)) await s.op('reject', { id });
    suppress(s.store, { userId: person(0).id }, 'declined');
    s.leads.setStatus(person(1).id, 'respondeu', 'falou por fora');
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(3).id, text: textOf(2).replace('Caio', 'Davi') }] });
    const { failures, messages } = (await s.op('undo', { ids: ids.slice(0, 3) })).result;
    expect(messages).toEqual([]);
    expect(failures.map((f: any) => f.code)).toEqual([ErrorCode.SUPPRESSED, ErrorCode.ALREADY_CONTACTED, ErrorCode.TEXT_REJECTED]);
  });

  it('quem a sessão 6.3 tirou da fila (respondeu, ou entrou na supressão) não volta por desfazer, nem depois de sair da supressão', async () => {
    const s = await start({ people: 4 });
    const { entries, review } = await s.drafts();
    const [a, b, c] = entries.map((e) => e.messageId!) as [string, string, string];
    await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [b] });
    await s.op('reject', { id: c });
    for (const i of [0, 1]) expect((await s.rpc(Method.suppression_add, { target: { userId: person(i).id }, reason: 'declined' })).result.cancelled).toBe(1);
    expect((await s.op('message', { id: b })).result.entries[0]).toMatchObject({ status: 'skipped', code: ErrorCode.SUPPRESSED, approval: null });
    expect(stopWaiting(s.store, person(3).id, ErrorCode.REPLIED)).toBe(1);
    // A rejeitada pelo usuário, de alguém que depois respondeu.
    s.leads.markReplied(person(2).id, 'respondeu');
    for (const i of [0, 1]) unsuppress(s.store, { userId: person(i).id }, 'declined');
    const { messages, failures } = (await s.op('undo', { ids: entries.map((e) => e.messageId!) })).result;
    expect(messages).toEqual([]);
    expect(failures.map((f: any) => f.code)).toEqual([ErrorCode.WRONG_STATUS, ErrorCode.WRONG_STATUS, ErrorCode.ALREADY_CONTACTED, ErrorCode.WRONG_STATUS]);
    expect(new Outbox(s.store).get(a)!.status).toBe('cancelled');
  });

  it('rejeitar a última termina a campanha; desfazer a traz de volta pausada, e só o usuário a retoma', async () => {
    const s = await start({ people: 1 });
    const id = (await s.drafts()).entries[0]!.messageId!;
    await s.op('reject', { id });
    await expect.poll(async () => (await s.op('overview')).result.campaigns[0]).toMatchObject({ status: 'done', code: 'COMPLETED' });
    expect((await s.op('undo', { ids: [id] })).result.messages[0]).toMatchObject({ campaign: { status: 'paused', code: 'REOPENED', counts: { draft: 1 } } });
    expect((await s.op('resume', { campaign: s.campaign })).result.campaign.status).toBe('active');
    expect((await s.op('pause', { campaign: s.campaign, end: true })).error.code).toBe(ErrorCode.BAD_REQUEST);
    expect((await s.op('pause', { campaign: s.campaign })).result.campaign).toMatchObject({ status: 'paused', code: 'USER' });
    // Encerrada de propósito, não volta.
    await s.op('reject', { id });
    await s.rpc(Method.campaign_pause, { campaign: 'Teste', end: true });
    s.store.db.sql.exec("UPDATE campaigns SET code = 'ENDED'");
    expect((await s.op('undo', { ids: [id] })).result.failures[0].code).toBe(ErrorCode.WRONG_STATUS);
  });

  it('só mensagens de campanha mudam por aqui; e um envio incerto só se resolve dizendo o que se viu', async () => {
    const s = await start();
    s.store.upsertUser({ ...s.store.getUser(person(0).id)!, id: '2000000099', username: 'avulsa_exemplo' } as never);
    const box = new Outbox(s.store);
    const loose = box.create({ kind: 'dm', userId: '2000000099', handle: 'avulsa_exemplo', text: 'Uma avulsa.' }).id;
    for (const [name, body] of [['message', { id: loose }], ['edit', { id: loose, text: 'Outro' }], ['reject', { id: loose }]] as const) expect((await s.op(name, body)).error.code, name).toBe(ErrorCode.NOT_FOUND);
    expect((await s.op('undo', { ids: [loose] })).result.failures[0].code).toBe(ErrorCode.NOT_FOUND);
    const id = (await s.drafts()).entries[0]!.messageId!;
    for (const m of [loose, id]) s.store.db.sql.prepare("UPDATE messages SET status = 'uncertain', code = 'SEND_UNCERTAIN', sending_at = updated_at WHERE id = ?").run(m);
    expect((await s.op('overview')).result.uncertain.map((u: any) => [u.id, u.campaign, u.text]).sort()).toEqual([[loose, null, 'Uma avulsa.'], [id, 'Teste', textOf(0)]].sort());
    for (const name of ['reject', 'edit', 'undo']) {
      const res = await s.op(name, name === 'undo' ? { ids: [id] } : name === 'edit' ? { id, text: 'Ana, outra.' } : { id });
      expect(res.error?.code ?? res.result.failures[0].code, name).toBe(ErrorCode.WRONG_STATUS);
    }
    expect((await s.op('resolve', { id, sent: false })).ok).toBe(true);
    expect((await s.op('resolve', { id: loose, sent: true })).ok).toBe(true);
    expect([box.get(id)!.status, box.get(loose)!.status]).toEqual(['failed', 'sent']);
    // A que não foi não volta a ser mandada por nenhum caminho da página.
    expect((await s.op('undo', { ids: [id] })).result.failures[0].code).toBe(ErrorCode.WRONG_STATUS);
  });

  it('o painel: fila na ordem, próximo envio, limites, disjuntor e erros, sem perguntar nada à aba', async () => {
    const s = await start();
    const { entries, review } = await s.drafts();
    const [a, b, c] = entries.map((e) => e.messageId!) as [string, string, string];
    await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [a, b] });
    s.store.db.sql.prepare("UPDATE messages SET status = 'failed', code = 'CANNOT_MESSAGE', updated_at = ? WHERE id = ?").run(s.store.now(), c);
    s.store.db.sql.prepare('UPDATE campaigns SET next_at = ?').run(s.store.now() + 600_000);
    const o = (await s.op('overview')).result;
    expect(o).toMatchObject({
      extensionConnected: false, queued: 2, queue: [{ id: a, campaign: 'Teste', name: 'Ana Exemplo', sending: false }, { id: b }], uncertain: [], breaker: { breaker: { open: false } },
      errors: [{ code: 'CANNOT_MESSAGE', job: null, handle: person(2).username, campaign: 'Teste' }],
    });
    expect(o.nextAt).toBeGreaterThan(o.at);
    expect(o.limits.classes.dm_new.day).toMatchObject({ used: 0 });
    s.td.daemon.breaker.trip({ code: 'SPAM', source: 'network', at: s.store.now() });
    expect((await s.op('overview')).result).toMatchObject({ breaker: { breaker: { open: true, code: 'SPAM' } }, campaigns: [{ status: 'paused', code: 'SPAM' }], queue: [] });
    expect((await s.op('resume', { campaign: s.campaign })).error.code).toBe(ErrorCode.BLOCKED);
  });

  it('o relatório: de uma campanha ou de todas, só com a sessão, e só com um pedido no formato', async () => {
    const s = await start();
    s.sent(0);
    s.leads.markReplied(person(0).id, 'respondeu');
    const one = (await s.op('report', { campaign: s.campaign })).result;
    expect(campaignReportSchema.parse(one)).toMatchObject({ campaign: { id: s.campaign, name: 'Teste' }, totals: { sent: 1, replied: 1, small: true } });
    expect((await s.op('report', { campaign: null })).result).toMatchObject({ campaign: null, totals: { sent: 1 } });
    // A de um follow-up vale pela das primeiras mensagens dele.
    s.sent(1, 6);
    expect((await s.op('report', { campaign: s.followUp([1]) })).result.campaign).toEqual({ id: s.campaign, name: 'Teste' });
    for (const body of [{}, { campaign: 'Teste' }, { campaign: s.campaign, rows: 5 }, { campaign: 1 }, []]) expect((await s.op('report', body)).error.code, JSON.stringify(body)).toBe(ErrorCode.BAD_REQUEST);
    expect((await s.post('report', { campaign: null })).status).toBe(401);
  });

  it('o log não tem texto, handle, id nem o token da sessão', async () => {
    const s = await start();
    const { entries, review } = await s.drafts();
    const id = entries[0]!.messageId!;
    await s.op('edit', { id, text: 'Ana, texto novo do log.' });
    await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [entries[1]!.messageId] });
    await s.op('approve', { campaign: s.campaign, reviews: ['não é um review'], ids: [id] });
    await s.op('reject', { id });
    await s.op('undo', { ids: [id] });
    const log = s.td.logs.join('\n');
    expect(log).toContain('revisão approve -> ok');
    for (const x of [s.token, id, 'texto novo', 'pessoa', 'Ana', 'exemplo', review!]) expect(log).not.toContain(x);
    const audit = JSON.stringify(s.store.db.sql.prepare('SELECT * FROM audit').all());
    for (const x of [s.token, 'texto novo', 'pessoa0']) expect(audit).not.toContain(x);
  });
});

describe('pnpm review', () => {
  function io(over: Partial<OpenerIo> & { up?: boolean; holds?: ((on: boolean) => ReturnType<typeof rpcOk> | ReturnType<typeof rpcErr>); rounds?: number } = {}) {
    const calls: boolean[] = [];
    const out: string[] = [];
    const stop = new AbortController();
    let up = over.up ?? true;
    let rounds = over.rounds ?? 2;
    const own = { exited: false, stopped: 0, stop: async () => void own.stopped++ };
    let started = 0;
    const it: OpenerIo = {
      port: 47999, holder: '0'.repeat(16), signal: stop.signal, out: (l) => void out.push(l), err: (l) => void out.push('! ' + l),
      answers: async () => up,
      startDaemon: () => {
        started++;
        up = !own.exited;
        return own;
      },
      rpc: () => async (_m, p) => {
        calls.push((p as { on: boolean }).on);
        return over.holds?.((p as { on: boolean }).on) ?? rpcOk({ path: REVIEW_PATH, ready: true });
      },
      sleep: async (ms) => {
        if (ms > 1_000 && --rounds <= 0) stop.abort();
      },
    };
    return { it, calls, out, own, started: () => started };
  }

  it('com o daemon no ar, só avisa; ao parar, fecha e não mexe no daemon', async () => {
    const t = io();
    expect(await runOpener(t.it)).toBe(0);
    expect(t.calls).toEqual([true, true, false]);
    expect(t.started()).toBe(0);
    // O endereço que o card do Jarvis lê é o primeiro que aparece, e não leva segredo nenhum.
    expect(t.out.join('\n').match(/http:\S+/g)).toEqual(['http://127.0.0.1:47999/revisao']);
  });

  it('sem daemon, começa um e o para no fim', async () => {
    const t = io({ up: false });
    expect(await runOpener(t.it)).toBe(0);
    expect([t.started(), t.own.stopped]).toEqual([1, 1]);
  });

  it('o daemon que não sobe, o de antes desta página, o de outro token e o sem build: erro que diz o que fazer, sem endereço', async () => {
    const dead = io({ up: false });
    dead.own.exited = true;
    expect(await runOpener(dead.it)).toBe(1);
    for (const [answer, says] of [[rpcErr('UNKNOWN_METHOD', 'x'), /pnpm build/], [rpcErr('UNAUTHORIZED', 'x'), /outro token/], [rpcOk({ path: REVIEW_PATH, ready: false }), /pnpm build/]] as const) {
      const t = io({ holds: () => answer });
      expect(await runOpener(t.it)).toBe(1);
      expect(t.out.join('\n')).toMatch(says);
      expect(t.out.join('\n')).not.toContain('http:');
    }
  });

  it('dois ao mesmo tempo: o que perdeu a porta usa o daemon do outro, e continua', async () => {
    const t = io({ up: false, rounds: 4 });
    const { startDaemon } = t.it;
    t.it.startDaemon = () => {
      const own = startDaemon();
      t.own.exited = true;
      return own;
    };
    expect(await runOpener(t.it)).toBe(0);
    expect([t.own.stopped, t.out.some((l) => l.startsWith('!'))]).toEqual([0, false]);
  });

  it('o daqui sai depois de o do outro já responder: continua com o do outro; sem ninguém respondendo, termina', async () => {
    for (const other of [true, false]) {
      let n = 0;
      const t = io({ up: false, rounds: 4, holds: (on) => {
        if (on && ++n === 1) t.own.exited = true;
        return n === 1 || other ? rpcOk({ path: REVIEW_PATH, ready: true }) : rpcErr('TIMEOUT', 'x');
      } });
      expect(await runOpener(t.it), String(other)).toBe(other ? 0 : 1);
    }
  });

  it('o daemon some e volta: diz uma vez cada coisa, e continua', async () => {
    let n = 0;
    const t = io({ rounds: 6, holds: (on) => (on && ++n >= 2 && n <= 4 ? rpcErr('TIMEOUT', 'x') : rpcOk({ path: REVIEW_PATH, ready: true })) });
    expect(await runOpener(t.it)).toBe(0);
    expect(t.out.filter((l) => l.includes('não responde'))).toHaveLength(1);
    expect(t.out.filter((l) => l.includes('voltou'))).toHaveLength(1);
  });
});

describe('o que a tela diz', () => {
  const now = new Date(2026, 0, 15, 12, 0).getTime();
  const c = { status: 'active', code: null, waiting: null, counts: { uncertain: 0 } } as unknown as CampaignView;
  it('datas, números e origens', () => {
    expect(moment(new Date(2026, 0, 15, 14, 5).getTime(), now)).toBe('às 14:05');
    expect(moment(new Date(2026, 0, 16, 9, 0).getTime(), now)).toBe('amanhã às 09:00');
    expect(short(3_240)).toBe('3,2 mil');
    expect(originText({ interaction: 'commented', handle: 'criador_exemplo' })).toBe('Comentou num post de @criador_exemplo');
    expect(originText({ interaction: 'following', handle: null })).toBe('É seguido por um criador que você leu');
  });
  it('uma taxa só com gente bastante, e nunca sem a faixa e a conta', () => {
    const n = (sent: number, replied: number, value: number, low: number, high: number): ReportNumbers => ({ sent, replied, converted: 0, replyRate: { value, low, high }, small: sent < REPORT_SMALL_SAMPLE });
    expect(replies(n(2, 1, 0.5, 0.095, 0.905))).toEqual({ count: '1 de 2', rate: null });
    expect(replies(n(40, 3, 0.075, 0.0258, 0.1986))).toEqual({ count: '3 de 40', rate: '7,5% (de 2,6% a 19,9%)' });
    expect([SMALL_SAMPLE, RECENT_DAYS]).toEqual([REPORT_SMALL_SAMPLE, REPORT_RECENT_DAYS]);
  });
  it('os motivos servem à primeira mensagem e ao follow-up', () => {
    for (const code of ['TOO_EARLY', 'REPLY_UNKNOWN', 'ALREADY_CONTACTED', 'REPLIED']) expect(reason(code), code).not.toContain('Código');
    for (const code of ['ALREADY_CONTACTED', 'REPLIED']) expect(reason(code), code).not.toContain('primeira mensagem');
    expect(waitingText({ code: 'TOO_EARLY', until: new Date(2026, 0, 16, 9, 0).getTime() }, now)).toContain('pode sair amanhã às 09:00');
    expect(waitingText({ code: 'TOO_EARLY', until: null }, now)).toContain('Esperando os dias');
  });
  it('o estado da campanha e o que ela espera', () => {
    expect(campaignState({ ...c, status: 'paused', code: 'USER' }, now)).toMatchObject({ label: 'Pausada', tone: 'off' });
    expect(campaignState({ ...c, status: 'paused', code: 'SPAM' }, now)).toMatchObject({ tone: 'stop', detail: expect.stringContaining('spam') });
    expect(campaignState({ ...c, status: 'done', code: 'COMPLETED', counts: { ...c.counts, uncertain: 1 } }, now).detail).toContain('Falta você conferir 1 envio');
    expect(waitingText({ code: 'GAP', until: new Date(2026, 0, 15, 12, 40).getTime() }, now)).toBe('Próximo envio só depois das 12:40.');
    expect(waitingText({ code: 'BUDGET_EXHAUSTED', until: new Date(2026, 0, 16, 8, 0).getTime() }, now)).toBe('O limite de envios acabou por agora; volta amanhã às 08:00.');
  });
});

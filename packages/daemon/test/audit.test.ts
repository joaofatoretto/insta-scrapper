// Log de auditoria: daemon real com relógio falso, extensão simulada e pasta de dados temporária. Nada de dado real.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method } from '@insta/shared';
import { AuditLog, auditDir, auditPath, auditRecordSchema, localDate, resolveGovernorConfig, sanitizeTarget } from '../src/index';
import { FakeClock, connectFakeExtension, rpcCall, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { TestDaemon } from '../src/testing';

const PAGE = 'abcdef0123456789abcdef0123456789';
const NAV = { method: 'click', ms: 400, totalMs: 2_000, pageId: PAGE };
const URL_PROFILE = 'https://www.instagram.com/perfil_inventado/';
const WHITELIST = ['ts', 'event', 'class', 'target', 'result', 'code', 'source', 'grant', 'waitedMs', 'retryAt', 'closesAt'];
const SP = 'America/Sao_Paulo';

let td: TestDaemon | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await td?.close();
  td = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Daemon com relógio falso, sem janela de horário e fuso de São Paulo (UTC-3); override parcial por cima. */
async function start(over: unknown = {}, clock = new FakeClock(Date.UTC(2026, 0, 15, 2, 30))) {
  const governorConfig = resolveGovernorConfig(
    { activeHours: { window: null, timeZone: SP }, ...(over as object) },
    testGovernorConfig(),
  );
  td = await startTestDaemon({ governorConfig, clock });
  return { s: td, clock };
}

function lines(dataDir: string, day: string): Record<string, unknown>[] {
  const p = auditPath(dataDir, day);
  return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function allLines(dataDir: string): Record<string, unknown>[] {
  const dir = auditDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => lines(dataDir, f.replace(/\.jsonl$/, '')));
}

describe('log de auditoria (T5)', () => {
  it('uma ação gera granted e depois completed no arquivo do dia local; a virada do dia local (São Paulo) vai para o arquivo seguinte', async () => {
    const { s, clock } = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => NAV } });
    // 02:30 UTC = 23:30 do dia 14 em São Paulo.
    expect(localDate(clock.now(), SP)).toBe('2026-01-14');
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: URL_PROFILE })).json.ok).toBe(true);
    clock.setNow(Date.UTC(2026, 0, 15, 3, 30)); // 00:30 do dia 15 em São Paulo
    expect((await rpcCall(s.port, s.token, Method.navigate, { url: 'https://www.instagram.com/p/ABC123/' })).json.ok).toBe(true);

    const d14 = lines(s.dataDir, '2026-01-14');
    expect(d14.map((l) => l.event)).toEqual(['action_granted', 'action_completed']);
    expect(d14[0]).toEqual({ ts: '2026-01-15T02:30:00.000Z', event: 'action_granted', class: 'page_view', target: 'profile', grant: expect.any(String), waitedMs: 0 });
    expect(d14[1]).toEqual({ ts: '2026-01-15T02:30:00.000Z', event: 'action_completed', class: 'page_view', target: 'profile', grant: d14[0]!.grant, result: 'ok' });
    const d15 = lines(s.dataDir, '2026-01-15');
    expect(d15.map((l) => [l.event, l.target])).toEqual([['action_granted', 'post'], ['action_completed', 'post']]);
    // Nem a URL nem o handle entram no arquivo.
    for (const f of readdirSync(auditDir(s.dataDir))) expect(readFileSync(join(auditDir(s.dataDir), f), 'utf8')).not.toMatch(/perfil_inventado|ABC123|instagram\.com/);
  });

  it('uma recusa é auditada com o código e o retryAt; o erro da extensão sai como completed com error', async () => {
    const { s, clock } = await start({ classes: { page_view: { perHour: 1, perDay: 1 } } });
    await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => { throw new Error('falha simulada'); } } });
    await rpcCall(s.port, s.token, Method.navigate, { url: URL_PROFILE });
    const r = await rpcCall(s.port, s.token, Method.navigate, { url: URL_PROFILE });
    expect(r.json.error.code).toBe(ErrorCode.BUDGET_EXHAUSTED);
    const day = lines(s.dataDir, localDate(clock.now(), SP));
    expect(day.map((l) => l.event)).toEqual(['action_granted', 'action_completed', 'action_denied']);
    expect(day[1]).toMatchObject({ result: 'error', code: 'INTERNAL' });
    expect(day[2]).toEqual({
      ts: expect.any(String), event: 'action_denied', class: 'page_view', target: 'profile', code: 'BUDGET_EXHAUSTED', retryAt: r.json.error.retryAt,
    });
  });

  it('disjuntor aberto, repetido, fechado pelo prazo e resetado: tudo auditado (código, origem, prazo)', async () => {
    const { s, clock } = await start();
    const { closesAt } = s.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    s.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    clock.setNow(closesAt);
    expect(s.daemon.breaker.snapshot()).toEqual({ open: false });
    s.daemon.breaker.trip({ code: 'CHALLENGE_URL', source: 'url' });
    s.daemon.breaker.reset();
    const events = allLines(s.dataDir).map((l) => [l.event, l.code ?? null, l.source ?? null]);
    expect(events).toEqual([
      ['breaker_opened', 'FEEDBACK_REQUIRED', 'network'],
      ['breaker_repeat', 'HTTP_429', 'network'],
      ['breaker_closed', 'FEEDBACK_REQUIRED', null],
      ['breaker_opened', 'CHALLENGE_URL', 'url'],
      ['breaker_reset', null, null],
    ]);
    expect(allLines(s.dataDir)[0]).toMatchObject({ closesAt });
  });

  it('pasta 700 e arquivos 600', async () => {
    const { s, clock } = await start();
    s.daemon.breaker.trip({ code: 'SPAM', source: 'network' });
    expect(statSync(auditDir(s.dataDir)).mode & 0o777).toBe(0o700);
    expect(statSync(auditPath(s.dataDir, localDate(clock.now(), SP))).mode & 0o777).toBe(0o600);
  });

  it('alvo que parece URL, handle ou texto livre é gravado como null; id numérico, tipo de página e tipo de lista ficam', () => {
    const dir = mkdtempSync(join(tmpdir(), 'insta-audit-test-'));
    dirs.push(dir);
    const clock = new FakeClock();
    const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock });
    const bad = ['https://www.instagram.com/perfil_inventado/', 'perfil_inventado', '@perfil_inventado', 'olá, tudo bem?', '/p/ABC/', '12 34', '', 'profile_grid_x', 'search_box_x', 'comment_replies_x'];
    for (const t of bad) {
      expect(sanitizeTarget(t)).toBeNull();
      expect(audit.write({ event: 'action_granted', class: 'like', target: t })).toBe(true);
    }
    audit.write({ event: 'action_granted', class: 'like', target: '17841400000000001' });
    audit.write({ event: 'action_granted', class: 'page_view', target: 'reel' });
    audit.write({ event: 'action_granted', class: 'list_scroll', target: 'profile_reels' });
    audit.write({ event: 'action_granted', class: 'list_scroll', target: 'search_results' });
    audit.write({ event: 'action_granted', class: 'list_scroll', target: 'profile_tagged' });
    audit.write({ event: 'action_granted', class: 'list_scroll', target: 'post_comments' });
    audit.write({ event: 'action_granted', class: 'list_scroll', target: 'comment_replies' });
    audit.write({ event: 'action_granted', class: 'page_view', target: 'search_box' });
    const got = lines(dir, localDate(clock.now(), 'UTC')).map((l) => l.target);
    expect(got).toEqual([...bad.map(() => null), '17841400000000001', 'reel', 'profile_reels', 'search_results', 'profile_tagged', 'post_comments', 'comment_replies', 'search_box']);
    expect(readFileSync(auditPath(dir, localDate(clock.now(), 'UTC')), 'utf8')).not.toMatch(/perfil_inventado|olá|ABC/);
  });

  it('nenhuma linha tem campo fora da lista branca, mesmo se quem chama passa campos extras ou um código desconhecido', async () => {
    const { s, clock } = await start({ classes: { page_view: { perHour: 2, perDay: 2 } } });
    await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => NAV } });
    for (let i = 0; i < 3; i++) await rpcCall(s.port, s.token, Method.navigate, { url: URL_PROFILE });
    s.daemon.breaker.trip({ code: 'SPAM', source: 'network' });
    s.daemon.audit.write({ event: 'action_completed', class: 'like', result: 'error', code: 'TEXTO_QUALQUER', url: URL_PROFILE, text: 'oi' } as never);
    const all = allLines(s.dataDir);
    expect(all.length).toBeGreaterThanOrEqual(7);
    for (const l of all) {
      for (const k of Object.keys(l)) expect(WHITELIST).toContain(k);
      expect(auditRecordSchema.safeParse(l).success).toBe(true);
    }
    expect(all.at(-1)).toEqual({ ts: new Date(clock.now()).toISOString(), event: 'action_completed', class: 'like', result: 'error' });
  });

  it('falha de escrita (a pasta de auditoria é um arquivo) não quebra o navigate nem derruba o daemon; loga uma linha sem conteúdo', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'insta-audit-broken-'));
    dirs.push(dataDir);
    writeFileSync(join(dataDir, 'audit'), 'não sou uma pasta');
    td = await startTestDaemon({ dataDir, clock: new FakeClock() });
    await connectFakeExtension(td.port, { token: td.token, handlers: { navigate: () => NAV } });
    for (let i = 0; i < 2; i++) expect((await rpcCall(td.port, td.token, Method.navigate, { url: URL_PROFILE })).json).toEqual({ ok: true, result: NAV });
    const fails = td.logs.filter((l) => l.startsWith('auditoria:'));
    expect(fails).toHaveLength(1);
    expect(fails[0]).toMatch(/^auditoria: falha ao gravar \([A-Z]+\); as ações seguem$/);
    expect(td.logs.join('\n')).not.toContain('perfil_inventado');
  });
});

describe('limits (método do daemon)', () => {
  it('números por classe, horário ativo, descanso e o disjuntor aberto', async () => {
    const { s } = await start();
    await connectFakeExtension(s.port, { token: s.token, handlers: { navigate: () => NAV } });
    await rpcCall(s.port, s.token, Method.navigate, { url: URL_PROFILE });
    const { closesAt } = s.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    const r = await rpcCall(s.port, s.token, Method.limits);
    expect(r.json.result.classes.page_view).toMatchObject({ hour: { used: 1 }, day: { used: 1 } });
    expect(r.json.result.activeHours).toMatchObject({ inside: true, timeZone: SP });
    expect(r.json.result.rest).toEqual({ resting: false, until: null });
    expect(r.json.result.breaker).toMatchObject({ open: true, code: 'FEEDBACK_REQUIRED', source: 'network', closesAt });
    expect(JSON.stringify(r.json)).not.toContain('perfil_inventado');
    expect((await rpcCall(s.port, s.token, Method.limits, { x: 1 })).json.error.code).toBe('BAD_REQUEST');
  });
});

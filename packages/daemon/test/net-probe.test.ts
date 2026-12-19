// A sonda net_probe contra um daemon de teste (porta aleatória, token em pasta temporária) e uma extensão simulada que
// responde net_responses e navigate com respostas inventadas. Prova que o arquivo só tem forma (nenhum valor).
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NetEntry } from '@insta/shared';
import { USAGE, buildReport, parseArgs, runNetProbe } from '../src/net-probe';
import { connectFakeExtension, startTestDaemon } from '../src/testing';
import type { TestDaemon } from '../src/testing';

const PAGE_A = '11111111111111111111111111111111';
const PAGE_B = '22222222222222222222222222222222';
const IG = 'https://www.instagram.com';

// Valores inventados e marcados: nenhum pode aparecer no arquivo nem na saída.
const MARKERS = ['VALOR', 'perfil_inventado', 'valor.inventado@example.com', 'valor.example', '31415926535', '987654321', 'SEGREDO', 'QVFsegredo'];
let seq = 0;
const entry = (url: string, body: string, extra: Partial<NetEntry> = {}): NetEntry => ({
  seq: ++seq, kind: 'fetch', method: 'GET', url, status: 200, startedAt: 1_000, endedAt: 1_250, body, ...extra,
});
function pageA(): NetEntry[] {
  seq = 0;
  return [
    entry(IG + '/api/v1/users/web_profile_info/?username=perfil_inventado', JSON.stringify({
      data: { user: { username: 'VALOR_perfil_inventado', biography: 'VALOR bio valor.inventado@example.com https://valor.example/x', follower_count: 987654321, is_private: false, edges: [{ id: '31415926535' }, { id: '27' }, { id: '28' }] } },
      status: 'ok',
    })),
    entry(IG + '/graphql/query', 'for (;;);' + JSON.stringify({ data: { xdt_api: { items: [{ code: 'VALOR_code', taken_at: 1_700_000_000 }] } } }), {
      method: 'POST', docId: '1234567890', friendlyName: 'InventadaQuery',
    }),
    entry(IG + '/graphql/query', JSON.stringify({ data: { a: 'VALOR_parte1' } }) + '\n' + JSON.stringify({ label: 'VALOR_label', data: { b: 2 } }), {
      kind: 'xhr', method: 'POST', docId: '1234567890', friendlyName: 'InventadaQuery',
    }),
    entry(IG + '/api/v1/feed/user/31415926535/?count=12&max_id=QVFsegredo', JSON.stringify({ by_user: { '987654321': { name: 'VALOR_x' } }, more_available: true })),
    entry(IG + '/api/v1/friendships/perfil_inventado/following/', '<html>VALOR SEGREDO</html>', { status: 500 }),
  ];
}

let td: TestDaemon | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await td?.close();
  td = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Daemon de teste + extensão simulada com um "buffer" por página e cursor como o do content script. */
async function rig(opts: { navigate?: boolean; later?: NetEntry[] } = {}) {
  td = await startTestDaemon();
  const pages: Record<string, NetEntry[]> = { [PAGE_A]: pageA() };
  let current = PAGE_A;
  const calls: unknown[] = [];
  await connectFakeExtension(td.port, {
    token: td.token,
    handlers: {
      net_responses: (raw) => {
        const p = (raw ?? {}) as { afterSeq?: number; pageId?: string; limit?: number };
        calls.push(['net_responses', p]);
        const list = pages[current]!;
        const last = list.at(-1)?.seq ?? 0;
        const cursor = p.pageId !== undefined && p.pageId !== current ? 0 : Math.min(p.afterSeq ?? 0, last);
        const after = list.filter((e) => e.seq > cursor);
        const entries = after.slice(0, Math.min(p.limit ?? 50, 2)); // lotes de 2 para exercitar a paginação
        return {
          pageId: current, entries, nextSeq: entries.at(-1)?.seq ?? cursor, truncated: entries.length < after.length, missed: 0,
          stats: { count: list.length, bytes: 1, dropped: 0, rejected: 0, skipped: 3, invalid: 0 },
        };
      },
      navigate: (raw) => {
        calls.push(['navigate', raw]);
        current = PAGE_B;
        seq = 0;
        pages[PAGE_B] = [entry(IG + '/api/v1/media/31415926535/comments/?min_id=QVFsegredo', JSON.stringify({ comments: [{ text: 'VALOR_comentário' }] }))];
        if (opts.later) setTimeout(() => pages[PAGE_B]!.push(...opts.later!), 100);
        return { method: 'location', ms: 900, totalMs: 2_500, pageId: PAGE_B };
      },
    },
  });
  const out = mkdtempSync(join(tmpdir(), 'insta-probe-test-'));
  dirs.push(out);
  const env = { INSTA_CONFIG_DIR: td.configDir, INSTA_PORT: String(td.port) };
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push('ERR ' + l) };
  return { td, out, env, lines, io, calls };
}

function readReport(dir: string) {
  const files = readdirSync(dir).filter((f) => /^net-probe-\d{8}-\d{6}\.json$/.test(f));
  expect(files).toHaveLength(1);
  const path = join(dir, files[0]!);
  return { path, text: readFileSync(path, 'utf8'), mode: statSync(path).mode & 0o777 };
}

describe('net-probe (CLI)', () => {
  it('sem --navigate: grava a forma de tudo o que está no buffer, paginando; nenhum valor no arquivo nem na saída', async () => {
    const r = await rig();
    expect(await runNetProbe(['--out', r.out], r.io, { env: r.env })).toBe(0);
    const { text, mode } = readReport(r.out);
    for (const m of MARKERS) expect(text, m).not.toContain(m);
    expect(mode).toBe(0o600);
    const report = JSON.parse(text);
    expect(report).toMatchObject({ tool: 'net-probe', version: 1, navigated: false, pages: 1, responses: 5 });
    expect(report.records.map((x: { endpoint: string }) => x.endpoint)).toEqual([
      '/api/v1/users/web_profile_info/?username',
      '/graphql/query',
      '/graphql/query',
      '/api/v1/feed/user/:id/?count&max_id',
      '/api/v1/friendships/:seg/following/',
    ]);
    // Chaves e tamanhos de lista aparecem; formatos e ids da query (doc_id, friendly name) também.
    const first = report.records[0];
    expect(first.shape.keys.data.keys.user.keys.edges).toMatchObject({ type: 'array', length: 3 });
    expect(Object.keys(first.shape.keys.data.keys.user.keys)).toEqual(['biography', 'edges', 'follower_count', 'is_private', 'username']);
    expect(report.records[1]).toMatchObject({ format: 'json', prefixed: true, docId: '1234567890', friendlyName: 'InventadaQuery', method: 'POST', durationMs: 250 });
    expect(report.records[2]).toMatchObject({ format: 'ndjson', kind: 'xhr' });
    expect(report.records[3].shape.keys.by_user).toMatchObject({ dataKeys: { count: 1 } });
    expect(report.records[4]).toMatchObject({ format: 'unparsable', status: 500 });
    expect(report.records[4].shape).toBeUndefined();
    // Resumo: os dois /graphql/query do mesmo doc_id juntos.
    expect(report.summary[0]).toMatchObject({ endpoint: '/graphql/query', docId: '1234567890', count: 2, kinds: ['fetch', 'xhr'], formats: ['json', 'ndjson'] });
    // Saída padrão: só contagens e o caminho.
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^net-probe: 5 respostas em 4 grupos \(1 página\(s\); 3 puladas pelo hook\) gravadas em /);
    for (const m of [...MARKERS, 'instagram.com', 'graphql']) expect(r.lines.join('\n'), m).not.toContain(m);
  });

  it('--navigate: marca o cursor, navega e coleta só a página nova; a URL não vai para o arquivo nem para a saída', async () => {
    const later = [entry(IG + '/graphql/query', JSON.stringify({ data: { novo_campo: 'VALOR_novo' } }), { docId: '42' })];
    const r = await rig({ later });
    const code = await runNetProbe(['--out', r.out, '--navigate', IG + '/perfil_inventado/', '--wait', '0.5'], r.io, { env: r.env, pollMs: 50 });
    expect(code).toBe(0);
    const { text } = readReport(r.out);
    for (const m of MARKERS) expect(text, m).not.toContain(m);
    const report = JSON.parse(text);
    expect(report).toMatchObject({ navigated: true, pages: 1, responses: 2 });
    expect(report.records.map((x: { endpoint: string }) => x.endpoint)).toEqual(['/api/v1/media/:id/comments/?min_id', '/graphql/query']);
    expect(r.calls[0]).toEqual(['net_responses', { afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 }]);
    expect(r.calls[1]).toEqual(['navigate', { url: IG + '/perfil_inventado/' }]);
    expect(r.calls[2]).toEqual(['net_responses', { afterSeq: 0, pageId: PAGE_B, limit: 200 }]);
    expect(r.lines.join('\n')).toContain('navegou por location em 900 ms');
    expect(r.lines.join('\n')).not.toContain('perfil_inventado');
  });

  it('recusa pasta de saída dentro do repositório (também por link simbólico) e URL de navegação fora do Instagram', async () => {
    const r = await rig();
    const repo = resolve(import.meta.dirname, '..', '..', '..');
    for (const out of [repo, join(repo, 'packages'), join(repo, 'nova', 'pasta')]) {
      expect(await runNetProbe(['--out', out], r.io, { env: r.env })).toBe(1);
    }
    expect(existsSync(join(repo, 'nova'))).toBe(false);
    expect(r.lines.every((l) => l.startsWith('ERR net-probe: A pasta de saída fica dentro do repositório'))).toBe(true);
    r.lines.length = 0;
    for (const url of ['https://evil.example/', IG + '/accounts/logout/']) {
      expect(await runNetProbe(['--out', r.out, '--navigate', url], r.io, { env: r.env })).toBe(1);
    }
    expect(r.lines.join('\n')).toContain('--navigate aceita só URLs de https://www.instagram.com');
    expect(readdirSync(r.out)).toEqual([]);
  });

  it('sem daemon, sem token, opção errada e --help: mensagens claras', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'insta-probe-cfg-'));
    dirs.push(dir);
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push('ERR ' + l) };
    expect(await runNetProbe(['--out', dir], io, { env: { INSTA_CONFIG_DIR: dir } })).toBe(1);
    expect(lines.pop()).toContain('Token não encontrado');
    // Token presente, porta sem ninguém ouvindo.
    const free = await new Promise<number>((res) => {
      const srv = createServer().listen(0, '127.0.0.1', () => {
        const p = (srv.address() as { port: number }).port;
        srv.close(() => res(p));
      });
    });
    const cfg = mkdtempSync(join(tmpdir(), 'insta-probe-cfg2-'));
    dirs.push(cfg);
    const t2 = await startTestDaemon({ configDir: cfg });
    await t2.daemon.close();
    expect(await runNetProbe(['--out', dir], io, { env: { INSTA_CONFIG_DIR: cfg, INSTA_PORT: String(free) } })).toBe(1);
    expect(lines.pop()).toContain('rode pnpm build e depois pnpm daemon');
    expect(await runNetProbe(['--wait', 'x'], io, {})).toBe(2);
    expect(await runNetProbe(['--nada'], io, {})).toBe(2);
    expect(await runNetProbe(['--help'], io, {})).toBe(0);
    expect(lines.at(-1)).toBe(USAGE);
    expect(parseArgs(['--out'])).toEqual({ error: '--out precisa de um valor' });
  });

  it('buildReport junta páginas e nunca leva a URL crua nem o corpo', () => {
    const e = pageA();
    const rep = buildReport([{ pageId: PAGE_A, entry: e[0]! }, { pageId: PAGE_B, entry: e[3]! }], { createdAt: new Date(0), navigated: false });
    expect(rep.pages).toBe(2);
    expect(rep.records.map((x) => x.page)).toEqual([1, 2]);
    const json = JSON.stringify(rep);
    for (const m of [...MARKERS, 'https://']) expect(json, m).not.toContain(m);
  });

  it('nomes do pedido (sessão 2.6): cada registro leva request como veio; o grupo junta cabeçalhos (ordem alfabética), campos e variáveis', () => {
    seq = 0;
    const gql = (request: NetEntry['request']) =>
      entry(IG + '/api/graphql', JSON.stringify({ data: { a: 'VALOR_x' } }), {
        kind: 'xhr', method: 'POST', friendlyName: 'InventadaQuery', ...(request ? { request } : {}),
      });
    const a = gql({ headers: ['content-type', 'x-csrftoken', 'x-fb-friendly-name'], fields: ['av', 'fb_dtsg', 'variables', 'doc_id'], variables: ['shortcode'] });
    const b = gql({ headers: ['content-type', 'x-asbd-id'], fields: ['av', 'lsd', 'variables'], variables: ['shortcode', 'child_comment_count'] });
    const c = gql(undefined);
    const rest = entry(IG + '/api/v1/media/31415926535/comments/?can_support_threading=true', JSON.stringify({ comments: [] }), {
      kind: 'xhr', request: { headers: ['x-ig-app-id', 'x-csrftoken'] },
    });
    const rep = buildReport([a, b, c, rest].map((entry) => ({ pageId: PAGE_A, entry })), { createdAt: new Date(0), navigated: false });
    expect(rep.records.map((r) => r.request)).toEqual([a.request, b.request, undefined, rest.request]);
    const g = rep.summary.find((x) => x.friendlyName === 'InventadaQuery')!;
    expect(g.count).toBe(3);
    expect(g.requestHeaders).toEqual(['content-type', 'x-asbd-id', 'x-csrftoken', 'x-fb-friendly-name']);
    expect(g.requestFields).toEqual(['av', 'fb_dtsg', 'variables', 'doc_id', 'lsd']);
    expect(g.requestVariables).toEqual(['shortcode', 'child_comment_count']);
    const r = rep.summary.find((x) => x.endpoint.includes('comments'))!;
    expect(r.requestHeaders).toEqual(['x-csrftoken', 'x-ig-app-id']);
    expect(r).not.toHaveProperty('requestFields');
    expect(r).not.toHaveProperty('requestVariables');
    // Sem nomes em nenhuma resposta do grupo: nenhum campo request*.
    const plain = buildReport([{ pageId: PAGE_A, entry: c }], { createdAt: new Date(0), navigated: false });
    expect(Object.keys(plain.summary[0]!).filter((k) => k.startsWith('request'))).toEqual([]);
    const text = JSON.stringify(rep);
    for (const m of MARKERS) expect(text).not.toContain(m);
  });
});

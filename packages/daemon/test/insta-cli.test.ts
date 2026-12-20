// pnpm -s insta export (sessão 3.2): argumentos, --json, o resumo, daemon fora do ar e uso. rpc simulado, e um daemon de teste
// para o caminho real (token e porta pelo ambiente). Dados inventados.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Method, rpcErr, rpcOk } from '@insta/shared';
import type { RpcResponse, VideoScriptExportResult } from '@insta/shared';
import { USAGE, parseExportArgs, runInstaCli } from '../src/insta-cli';
import { startTestDaemon } from '../src/testing';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const RESULT: VideoScriptExportResult = {
  root: '/home/usuario/video-script', library: '/home/usuario/.local/share/insta/library', run: 'teste', runPosts: 2, code: null,
  counts: {
    posts: 2, exported: 1, partial: 1, failed: 0, metaKept: 0, files: { linked: 2, copied: 0, converted: 0, present: 0 }, accounts: { written: 1, kept: 0, failed: 0 },
    codes: { NOT_DOWNLOADED: 1 },
  },
  posts: [
    { id: 'ig_EXEMPLO01', postId: '1_2', shortcode: 'EXEMPLO01', status: 'exported', code: null, kind: 'reel', mode: 'ig-reels', downloaded: true, dir: '/home/usuario/video-script/library/reels/ig_EXEMPLO01', missing: [], metaKept: false },
    { id: 'ig_EXEMPLO02', postId: '3_2', shortcode: 'EXEMPLO02', status: 'partial', code: 'NOT_DOWNLOADED', kind: 'image', mode: 'ig-reels', downloaded: false, dir: '/home/usuario/video-script/library/reels/ig_EXEMPLO02', missing: ['slide_01.jpg'], metaKept: false },
  ],
};

function rig(answer: RpcResponse | Error = rpcOk(RESULT)) {
  const calls: [string, unknown][] = [];
  const out: string[] = [];
  const err: string[] = [];
  const rpc = async (method: string, params?: unknown): Promise<RpcResponse> => {
    calls.push([method, params]);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, rpc, calls, out, err };
}

describe('pnpm -s insta export', () => {
  it('argumentos: --ids, --handle com --limit, --job, --run, --mode, --flag=valor', () => {
    expect(parseExportArgs(['--ids', 'EXEMPLO01, https://www.instagram.com/reel/EXEMPLO02/', '--run', 'teste'])).toEqual({
      ok: true, json: false, params: { posts: ['EXEMPLO01', 'EXEMPLO02'], run: 'teste' },
    });
    expect(parseExportArgs(['--handle=@conta_exemplo', '--limit', '30', '--mode', 'ig-reels', '--json'])).toEqual({
      ok: true, json: true, params: { handle: 'conta_exemplo', limit: 30, mode: 'ig-reels' },
    });
    expect(parseExportArgs(['--job', '5c1d6a52-0000-4000-8000-000000000001'])).toMatchObject({ ok: true, params: { jobId: '5c1d6a52-0000-4000-8000-000000000001' } });
    for (const [args, why] of [
      [[], /um \(e só um\)/],
      [['--ids', 'A1', '--handle', 'x'], /um \(e só um\)/],
      [['--ids', 'A1', '--limit', '3'], /--limit vale só/],
      [['--handle', 'x', '--limit', 'dez'], /--limit precisa/],
      [['--handle', 'x', '--limit', '0'], /--limit precisa/],
      [['--ids', '../fora'], /--ids/],
      [['--ids', 'A1', '--run', '../fora'], /--run/],
      [['--ids', 'A1', '--mode', 'ig-search'], /--mode/],
      [['--ids'], /precisa de um valor/],
      [['--ids', 'A1', '--dir', '/tmp'], /desconhecido: --dir/],
      [['--ids', 'A1', '--ids', 'A2'], /repetido/],
    ] as [string[], RegExp][]) {
      const r = parseExportArgs(args);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(why);
    }
  });

  it('--json: o resultado do daemon em uma linha no stdout; sem --json: o resumo sem legenda', async () => {
    const a = rig();
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01,EXEMPLO02', '--run', 'teste', '--json'], a.io, { rpc: a.rpc })).toBe(0);
    expect(a.calls).toEqual([[Method.video_script_export, { posts: ['EXEMPLO01', 'EXEMPLO02'], run: 'teste' }]]);
    expect(a.out).toHaveLength(1);
    expect(JSON.parse(a.out[0]!)).toEqual(RESULT);
    expect(a.err).toEqual([]);
    const b = rig();
    expect(await runInstaCli(['export', '--handle', 'conta_exemplo'], b.io, { rpc: b.rpc })).toBe(0);
    expect(b.out[0]).toBe('video-script em /home/usuario/video-script: 2 posts, 1 exportados, 1 parciais, 0 falhos');
    expect(b.out).toContain('run teste: 2 posts em runs/teste/reels.txt');
    expect(b.out).toContain('códigos: NOT_DOWNLOADED 1');
    expect(b.out).toContain('  ig_EXEMPLO02  partial  NOT_DOWNLOADED  faltam: slide_01.jpg');
  });

  it('erro do daemon e daemon fora do ar: stderr e código 1', async () => {
    const a = rig(rpcErr('VIDEO_SCRIPT_NOT_CONFIGURED', 'A pasta do video-script não está configurada.'));
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01', '--json'], a.io, { rpc: a.rpc })).toBe(1);
    expect(a.out).toEqual([]);
    expect(a.err).toEqual(['insta: VIDEO_SCRIPT_NOT_CONFIGURED: A pasta do video-script não está configurada.']);
    const b = rig(rpcOk({ outro: 1 }));
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01'], b.io, { rpc: b.rpc })).toBe(1);
    expect(b.err[0]).toMatch(/fora do formato/);
    // Caminho real: token num config dir temporário e uma porta sem ninguém ouvindo.
    const cfg = mkdtempSync(join(tmpdir(), 'insta-cli-test-'));
    dirs.push(cfg);
    writeFileSync(join(cfg, 'token'), 'a'.repeat(64) + '\n');
    const srv = http.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    await new Promise<void>((r) => srv.close(() => r()));
    const c = rig();
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01'], c.io, { env: { INSTA_CONFIG_DIR: cfg, INSTA_PORT: String(port) } })).toBe(1);
    expect(c.err).toEqual(['insta: O daemon não está no ar na porta ' + port + ' (pnpm daemon).']);
    // Sem token.
    const empty = mkdtempSync(join(tmpdir(), 'insta-cli-test-'));
    dirs.push(empty);
    const d = rig();
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01'], d.io, { env: { INSTA_CONFIG_DIR: empty, INSTA_PORT: String(port) } })).toBe(1);
    expect(d.err[0]).toMatch(/Token não encontrado/);
  });

  it('uso: sem comando ou desconhecido = 2; argumentos inválidos = motivo e uso, 2; --help = 0', async () => {
    const a = rig();
    expect(await runInstaCli([], a.io, { rpc: a.rpc })).toBe(2);
    expect(a.err).toEqual([USAGE]);
    const b = rig();
    expect(await runInstaCli(['importar'], b.io, { rpc: b.rpc })).toBe(2);
    expect(b.err).toEqual(['insta: comando desconhecido: importar', USAGE]);
    const c = rig();
    expect(await runInstaCli(['export', '--run', 'teste'], c.io, { rpc: c.rpc })).toBe(2);
    expect(c.err[1]).toBe(USAGE);
    expect(c.calls).toEqual([]);
    const d = rig();
    expect(await runInstaCli(['--help'], d.io, { rpc: d.rpc })).toBe(0);
    expect(d.out).toEqual([USAGE]);
    const e = rig();
    expect(await runInstaCli(['export', '--help'], e.io, { rpc: e.rpc })).toBe(0);
  });

  it('com um daemon de teste de verdade: token e porta do ambiente, NOT_CONFIGURED sem a pasta', async () => {
    const td = await startTestDaemon();
    cleanups.push(() => td.close());
    const a = rig();
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01'], a.io, { env: { INSTA_CONFIG_DIR: td.configDir, INSTA_PORT: String(td.port) } })).toBe(1);
    expect(a.err[0]).toMatch(/^insta: VIDEO_SCRIPT_NOT_CONFIGURED: /);
    const root = mkdtempSync(join(tmpdir(), 'insta-cli-vs-'));
    dirs.push(root);
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts', 'fetch.py'), '');
    writeFileSync(join(root, 'scripts', 'common.py'), '');
    const td2 = await startTestDaemon({ videoScript: { dir: root, convert: null } });
    cleanups.push(() => td2.close());
    const b = rig();
    expect(await runInstaCli(['export', '--ids', 'EXEMPLO01', '--json'], b.io, { env: { INSTA_CONFIG_DIR: td2.configDir, INSTA_PORT: String(td2.port) } })).toBe(0);
    expect(JSON.parse(b.out[0]!)).toMatchObject({ root, counts: { posts: 1, failed: 1, codes: { NOT_IN_DB: 1 } } });
  });
});

// Sonda net_probe (sessão 1.2, T4): grava a FORMA das respostas que a aba do Instagram capturou (chaves, tipos, tamanhos),
// nunca valores, num arquivo fora do repositório. Sessão 2.6 (T1): também os NOMES do que a página pôs no pedido (cabeçalhos,
// campos do corpo, chaves de variables), quando a extensão os manda; nunca os valores. Não é tool MCP: é uma CLI que fala com o daemon pelo /rpc (net_responses e,
// com --navigate, navigate). Na saída padrão só contagens e o caminho do arquivo.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  bodyShape, endpointOf, mergeShapes, navigableUrl, navigateResultSchema, netResponsesResultSchema,
} from '@insta/shared';
import type { NetEntry, NetRequestNames, RpcResponse, Shape, SizeRange } from '@insta/shared';
import { canonicalPath, isPathWithin, readToken, resolveConfigDir, resolvePort } from '@insta/shared/node';

export const USAGE = [
  'Uso: pnpm net-probe [--out <pasta>] [--navigate <url>] [--wait <segundos>]',
  '',
  'Grava a forma (chaves, tipos e tamanhos, nunca valores) das respostas que a aba do Instagram capturou.',
  'Precisa do daemon no ar (pnpm daemon) e da extensão conectada, com uma aba de https://www.instagram.com aberta.',
  '',
  '  --out <pasta>       onde gravar net-probe-<data-hora>.json (padrão: INSTA_PROBE_DIR ou <tmp>/insta-net-probe).',
  '                      Pasta dentro do repositório é recusada.',
  '  --navigate <url>    navega antes (link visível da SPA ou location) e coleta só o que chegar depois.',
  '  --wait <segundos>   continua coletando por esse tempo (padrão: 10 com --navigate, 0 sem).',
  '  --help              esta ajuda.',
  '',
  'Sem --navigate, grava o que já está no buffer da página. A URL de --navigate não vai para o arquivo.',
].join('\n');

export interface ProbeArgs {
  help: boolean;
  out?: string;
  navigate?: string;
  waitS?: number;
}

export function parseArgs(argv: string[]): ProbeArgs | { error: string } {
  const out: ProbeArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(a + ' precisa de um valor');
      return v;
    };
    try {
      if (a === '--help' || a === '-h') out.help = true;
      else if (a === '--out') out.out = value();
      else if (a === '--navigate') out.navigate = value();
      else if (a === '--wait') {
        const v = value();
        const n = Number(v);
        if (!/^[0-9]+(\.[0-9]+)?$/.test(v) || n > 600) return { error: '--wait precisa ser um número de segundos entre 0 e 600' };
        out.waitS = n;
      } else return { error: 'opção desconhecida: ' + a };
    } catch (err) {
      return { error: (err as Error).message };
    }
  }
  return out;
}

/** O que a sonda grava por resposta: só metadados sem dados e a forma do corpo. */
export interface ProbeRecord {
  page: number;
  seq: number;
  kind: NetEntry['kind'];
  method: string;
  endpoint: string;
  docId?: string;
  friendlyName?: string;
  status: number;
  bodyLength: number;
  durationMs: number;
  format: 'json' | 'ndjson' | 'unparsable';
  prefixed: boolean;
  shape?: Shape;
  /** Nomes do pedido (sessão 2.6): cabeçalhos, campos do corpo e chaves de variables. Ausente = a extensão não mandou. */
  request?: NetRequestNames;
}

/** Cópia dos nomes do pedido (só os campos conhecidos; o schema já validou cada nome). */
function requestNames(r: NetRequestNames): NetRequestNames {
  return {
    headers: [...r.headers],
    ...(r.fields !== undefined ? { fields: [...r.fields] } : {}),
    ...(r.variables !== undefined ? { variables: [...r.variables] } : {}),
  };
}

export function probeRecord(entry: NetEntry, page: number): ProbeRecord {
  const b = bodyShape(entry.body);
  return {
    page,
    seq: entry.seq,
    kind: entry.kind,
    method: entry.method,
    endpoint: endpointOf(entry.url),
    ...(entry.docId !== undefined ? { docId: entry.docId } : {}),
    ...(entry.friendlyName !== undefined ? { friendlyName: entry.friendlyName } : {}),
    status: entry.status,
    bodyLength: entry.body.length,
    durationMs: Math.max(0, entry.endedAt - entry.startedAt),
    format: b.format,
    prefixed: b.prefixed,
    ...(b.shape ? { shape: b.shape } : {}),
    ...(entry.request !== undefined ? { request: requestNames(entry.request) } : {}),
  };
}

export interface ProbeGroup {
  endpoint: string;
  docId?: string;
  friendlyName?: string;
  count: number;
  kinds: string[];
  methods: string[];
  statuses: number[];
  formats: string[];
  bodyLength: SizeRange;
  shape?: Shape;
  /** União dos nomes do pedido nas respostas do grupo (sessão 2.6): cabeçalhos em ordem alfabética; campos e chaves de variables na ordem em que apareceram. */
  requestHeaders?: string[];
  requestFields?: string[];
  requestVariables?: string[];
}

/** Resumo agrupado por endpoint, docId e friendlyName, com a forma mesclada. */
export function summarize(records: ProbeRecord[]): ProbeGroup[] {
  const groups = new Map<string, ProbeGroup>();
  const add = <T>(list: T[], v: T) => {
    if (!list.includes(v)) list.push(v);
  };
  for (const r of records) {
    const key = JSON.stringify([r.endpoint, r.docId ?? null, r.friendlyName ?? null]);
    let g = groups.get(key);
    if (!g) {
      g = {
        endpoint: r.endpoint,
        ...(r.docId !== undefined ? { docId: r.docId } : {}),
        ...(r.friendlyName !== undefined ? { friendlyName: r.friendlyName } : {}),
        count: 0, kinds: [], methods: [], statuses: [], formats: [], bodyLength: r.bodyLength,
      };
      groups.set(key, g);
    }
    g.count++;
    add(g.kinds, r.kind);
    add(g.methods, r.method);
    add(g.statuses, r.status);
    add(g.formats, r.format);
    const lo = Math.min(typeof g.bodyLength === 'number' ? g.bodyLength : g.bodyLength.min, r.bodyLength);
    const hi = Math.max(typeof g.bodyLength === 'number' ? g.bodyLength : g.bodyLength.max, r.bodyLength);
    g.bodyLength = lo === hi ? lo : { min: lo, max: hi };
    if (r.shape) g.shape = g.shape ? mergeShapes(g.shape, r.shape) : r.shape;
    if (r.request) {
      const union = (list: string[] | undefined, names: readonly string[]): string[] => {
        const out = list ?? [];
        for (const n of names) add(out, n);
        return out;
      };
      g.requestHeaders = union(g.requestHeaders, r.request.headers).sort();
      if (r.request.fields) g.requestFields = union(g.requestFields, r.request.fields);
      if (r.request.variables) g.requestVariables = union(g.requestVariables, r.request.variables);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.endpoint.localeCompare(b.endpoint));
}

export interface ProbeReport {
  tool: 'net-probe';
  version: 1;
  createdAt: string;
  navigated: boolean;
  pages: number;
  responses: number;
  summary: ProbeGroup[];
  records: ProbeRecord[];
}

/** Relatório só com forma: endpoint redigido, ids de query, status, tamanhos, tempos e formas. Nunca corpo, URL ou valores. */
export function buildReport(entries: { pageId: string; entry: NetEntry }[], meta: { createdAt: Date; navigated: boolean }): ProbeReport {
  const pages: string[] = [];
  const records = entries.map(({ pageId, entry }) => {
    if (!pages.includes(pageId)) pages.push(pageId);
    return probeRecord(entry, pages.indexOf(pageId) + 1);
  });
  return {
    tool: 'net-probe',
    version: 1,
    createdAt: meta.createdAt.toISOString(),
    navigated: meta.navigated,
    pages: pages.length,
    responses: records.length,
    summary: summarize(records),
    records,
  };
}

/** Falha esperada, com mensagem clara (sem stack). */
export class ProbeError extends Error {}

function rpc(port: number, token: string, method: string, params: unknown, timeoutMs: number): Promise<RpcResponse> {
  return new Promise((resolvePromise, reject) => {
    const body = JSON.stringify({ method, params });
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/rpc',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const r = JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse;
            if (typeof r?.ok !== 'boolean') throw new Error('formato');
            resolvePromise(r);
          } catch {
            reject(new ProbeError('Resposta inesperada do daemon (outro programa na porta ' + port + '?).'));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new ProbeError('O daemon não respondeu a tempo na porta ' + port + '.')));
    req.on('error', (err) =>
      reject(
        err instanceof ProbeError
          ? err
          : new ProbeError('O daemon não está no ar na porta ' + port + ': rode pnpm build e depois pnpm daemon na raiz do projeto.'),
      ),
    );
    req.end(body);
  });
}

export interface ProbeIo {
  out(line: string): void;
  err(line: string): void;
}

export interface ProbeDeps {
  env?: NodeJS.ProcessEnv;
  /** Raiz do repositório (padrão: três pastas acima deste arquivo, em src/ ou dist/). */
  repoRoot?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Intervalo entre as coletas durante --wait. */
  pollMs?: number;
}

function defaultRepoRoot(): string {
  return realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

/** Roda a sonda. Devolve o código de saída. */
export async function runNetProbe(argv: string[], io: ProbeIo, deps: ProbeDeps = {}): Promise<number> {
  const args = parseArgs(argv);
  if ('error' in args) {
    io.err('net-probe: ' + args.error + '\n\n' + USAGE);
    return 2;
  }
  if (args.help) {
    io.out(USAGE);
    return 0;
  }
  const env = deps.env ?? process.env;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());
  try {
    // Pasta de saída: nunca dentro do repositório (repositório público).
    const outDir = canonicalPath(args.out ?? env.INSTA_PROBE_DIR ?? join(tmpdir(), 'insta-net-probe'));
    const repo = canonicalPath(deps.repoRoot ?? defaultRepoRoot());
    if (isPathWithin(outDir, repo)) throw new ProbeError('A pasta de saída fica dentro do repositório (que é público): use outra, ex.: --out ' + join(tmpdir(), 'insta-net-probe'));
    let target: string | undefined;
    if (args.navigate !== undefined) {
      target = navigableUrl(args.navigate) ?? undefined;
      if (!target) throw new ProbeError('--navigate aceita só URLs de https://www.instagram.com (fora dos caminhos bloqueados).');
    }
    const configDir = resolveConfigDir(env);
    const token = readToken(configDir);
    if (!token) throw new ProbeError('Token não encontrado (rode pnpm daemon uma vez para criá-lo).');
    const port = resolvePort(env);
    const call = async (method: string, params: unknown, timeoutMs = 40_000) => {
      const r = await rpc(port, token, method, params, timeoutMs);
      if (!r.ok) throw new ProbeError(method + ' falhou: ' + r.error.code + ' (' + r.error.message + ')');
      return r.result;
    };
    const batch = async (params: object) => {
      const r = netResponsesResultSchema.safeParse(await call('net_responses', params));
      if (!r.success) throw new ProbeError('Resposta de net_responses fora do formato.');
      return r.data;
    };

    let cursor: { afterSeq: number; pageId?: string } = { afterSeq: 0 };
    if (target) {
      // Marca o fim do buffer atual (o cursor é limitado ao último seq) e navega; coleta só o que vier depois.
      const mark = await batch({ afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 });
      const nav = navigateResultSchema.safeParse(await call('navigate', { url: target }, 90_000));
      if (!nav.success) throw new ProbeError('Resposta de navigate fora do formato.');
      cursor = nav.data.pageId === mark.pageId ? { afterSeq: mark.nextSeq, pageId: mark.pageId } : { afterSeq: 0, pageId: nav.data.pageId };
      io.out('net-probe: navegou por ' + nav.data.method + ' em ' + nav.data.ms + ' ms');
    }

    const seen = new Set<string>();
    const collected: { pageId: string; entry: NetEntry }[] = [];
    let skipped = 0;
    const drain = async () => {
      for (let i = 0; i < 1_000; i++) {
        const b = await batch({ ...cursor, limit: 200 });
        skipped = b.stats.skipped;
        for (const entry of b.entries) {
          const key = b.pageId + ':' + entry.seq;
          if (seen.has(key)) continue;
          seen.add(key);
          collected.push({ pageId: b.pageId, entry });
        }
        cursor = { afterSeq: b.nextSeq, pageId: b.pageId };
        if (!b.truncated) return;
      }
    };
    await drain();
    const waitMs = (args.waitS ?? (target ? 10 : 0)) * 1_000;
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await sleep(Math.min(deps.pollMs ?? 1_000, Math.max(0, until - Date.now())));
      await drain();
    }

    const report = buildReport(collected, { createdAt: now(), navigated: target !== undefined });
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const path = join(outDir, 'net-probe-' + stamp(now()) + '.json');
    writeFileSync(path, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    io.out(
      'net-probe: ' + report.responses + ' respostas em ' + report.summary.length + ' grupos (' + report.pages + ' página(s); ' +
        skipped + ' puladas pelo hook) gravadas em ' + path,
    );
    return 0;
  } catch (err) {
    io.err('net-probe: ' + (err instanceof ProbeError ? err.message : 'erro inesperado (' + ((err as Error).name ?? 'erro') + ')'));
    return 1;
  }
}

// Executado direto (node packages/daemon/dist/net-probe.js): roda com o processo.
const entry = process.argv[1];
if (entry) {
  let isMain = false;
  try {
    isMain = import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    isMain = false;
  }
  if (isMain) {
    process.exitCode = await runNetProbe(process.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l) });
  }
}

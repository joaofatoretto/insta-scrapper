// CLI para scripts (pnpm -s insta, sessão 3.2): "export" grava posts e contas do banco (e a mídia que download_media já baixou)
// na biblioteca do video-script, pelo método video_script_export do daemon no ar (o token de ~/.config/insta/token). Saída
// padrão: um resumo curto (só números, ids e códigos); --json: o resultado JSON do daemon no stdout (para o fetch.py do
// video-script, sessão 3.3). "retention" (sessão 5.1) mostra quantos leads frios sairiam, e com --apply os apaga (leads_retention).
// "export-leads" (sessão 5.2) grava uma lista de leads em CSV (leads_export). "approve", "resolve" (sessão 6.1) e "cancel" (sessão 6.2) são as decisões do usuário sobre
// uma mensagem a enviar, só num terminal (outbound/cli.ts). "suppress" e "unsuppress" (sessão 6.3): a lista de supressão (leads/suppression-cli.ts).
// Daemon fora do ar ou erro do daemon = mensagem no stderr e código 1; argumentos inválidos = uso e 2.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  LEAD_RETENTION_DEFAULT_DAYS, LEAD_STATUSES, Method, VIDEO_SCRIPT_EXPORT_TIMEOUT_MS, VIDEO_SCRIPT_MAX_POSTS, VIDEO_SCRIPT_MODES, leadsExportParamsSchema, leadsExportResultSchema, leadsRetentionResultSchema, videoScriptExportParamsSchema, videoScriptExportResultSchema,
} from '@insta/shared';
import type { LeadsExportParams, LeadsRetentionResult, VideoScriptExportParams, VideoScriptExportResult } from '@insta/shared';
import { readToken, resolveConfigDir, resolvePort } from '@insta/shared/node';
import { createInterface } from 'node:readline/promises';
import { SUPPRESSION_USAGE, runSuppressionCli } from './leads/suppression-cli';
import { MESSAGE_USAGE, runMessageCli } from './outbound/cli';
import { httpRpc } from './rpc-client';
import type { Rpc } from './rpc-client';

/** Prazo da chamada (a exportação é síncrona: 200 posts com conversões de imagem cabem com folga). */
export const EXPORT_TIMEOUT_MS = VIDEO_SCRIPT_EXPORT_TIMEOUT_MS;
/** Apagar reescreve arquivos de resultado: folga para um banco grande. */
const RETENTION_TIMEOUT_MS = 120_000;
const LEADS_EXPORT_TIMEOUT_MS = 120_000;

export const USAGE = [
  'Uso: pnpm -s insta export (--ids <a,b,...> | --handle <h> [--limit <n>] | --job <id> [--limit <n>]) [--run <R>] [--mode <M>] [--json]',
  '',
  'Grava posts que já estão no banco na biblioteca do video-script (library/reels/ig_<shortcode>/meta.json, no formato do',
  'fetch.py), com a mídia que download_media já baixou (o download.py do video-script pula esses posts) e as contas com perfil',
  'lido (library/accounts/<handle>.json). Não lê o Instagram. A pasta do video-script vem da config do daemon',
  '(INSTA_VIDEO_SCRIPT_DIR ou "videoScript": { "dir": "..." } no config.json).',
  '',
  '  --ids <lista>    ids, shortcodes ou URLs de post, separados por vírgula (até ' + VIDEO_SCRIPT_MAX_POSTS + ')',
  '  --handle <h>     os posts da conta que estão no banco, do mais novo ao mais velho',
  '  --job <id>       os posts do resultado de um job (list_posts, ig_search, get_post), na ordem dele',
  '  --limit <n>      com --handle ou --job: quantos posts (1 a ' + VIDEO_SCRIPT_MAX_POSTS + ', padrão ' + VIDEO_SCRIPT_MAX_POSTS + ')',
  '  --run <R>        run do video-script: os ids exportados entram em runs/<R>/reels.txt',
  '  --mode <M>       source.mode de todos os posts: ' + VIDEO_SCRIPT_MODES.join(', ') + ' (padrão: inferido por post)',
  '  --json           o resultado do daemon em JSON no stdout',
  '',
  'Uso: pnpm -s insta retention [--apply] [--json]',
  '',
  'Leads frios: sem atividade nem leitura há mais de leads.retentionDays dias (config.json, padrão ' + LEAD_RETENTION_DEFAULT_DAYS + '), fora os que estão em',
  'respondeu ou convertido. Sem --apply só conta; com --apply apaga os leads e os dados dessas pessoas, sem volta. A supressão fica.',
  '',
  'Uso: pnpm -s insta export-leads --list <nome> --out <arquivo.csv> [--status <s>]... [--tag <t>]... [--overwrite] [--json]',
  '',
  'Grava uma lista de leads em CSV, numa pasta que já existe e fora de qualquer repositório git. --status (' + LEAD_STATUSES.join(', ') + ')',
  'e --tag exportam só parte da lista: repetidos, um dos status e todas as etiquetas. Um arquivo que já existe só é substituído com --overwrite.',
  '',
  ...MESSAGE_USAGE,
  '',
  ...SUPPRESSION_USAGE,
].join('\n');

/** O relatório da retenção: só contagens. */
export function describeRetention(r: LeadsRetentionResult): string[] {
  const statuses = Object.entries(r.byStatus).map(([s, n]) => s + ' ' + n).join(', ');
  return [
    (r.applied ? 'apagados: ' : 'prévia, nada foi apagado: ') + r.leads + ' leads frios (sem atividade há mais de ' + r.days + ' dias)' + (statuses === '' ? '' : ': ' + statuses),
    'perfis: ' + r.profiles.deleted + ' apagados, ' + r.profiles.kept + ' mantidos (criadores que outras leituras usam); com eles, ' + r.posts + ' posts, ' + r.comments + ' comentários e ' +
      r.relations + ' relações',
    'mensagens a eles: ' + r.messages + ' (das enviadas fica só que foram, sem o texto)',
    'listas salvas de filtros: ' + r.peopleLists,
    'leads que ficam: ' + r.remaining,
    ...(r.applied || (r.leads === 0 && r.peopleLists === 0) ? [] : ['Para apagar: pnpm -s insta retention --apply']),
  ];
}

type LeadsParsed = { ok: true; params: LeadsExportParams; json: boolean } | { ok: false; reason: string };

/** Os argumentos de "export-leads" → params do método. Um caminho relativo vale a partir de cwd. */
export function parseExportLeadsArgs(args: readonly string[], cwd: string): LeadsParsed {
  let v;
  try {
    v = parseArgs({
      args: [...args],
      options: {
        list: { type: 'string' }, out: { type: 'string' }, status: { type: 'string', multiple: true }, tag: { type: 'string', multiple: true },
        overwrite: { type: 'boolean' }, json: { type: 'boolean' },
      },
    }).values;
  } catch {
    return { ok: false, reason: 'argumentos inválidos' };
  }
  if (v.list === undefined || v.out === undefined) return { ok: false, reason: 'diga a lista (--list) e o arquivo (--out)' };
  const r = leadsExportParamsSchema.safeParse({
    // Um caminho do Windows vai como veio: o daemon o recusa e diz qual usar.
    list: v.list, path: /^[a-z]:[\\/]/i.test(v.out) ? v.out : resolve(cwd, v.out), ...(v.status ? { statuses: v.status } : {}), ...(v.tag ? { tags: v.tag } : {}), ...(v.overwrite ? { overwrite: true } : {}),
  });
  if (r.success) return { ok: true, params: r.data, json: v.json === true };
  const flag: Record<string, string> = { list: '--list', path: '--out', statuses: '--status', tags: '--tag' };
  return { ok: false, reason: (flag[String(r.error.issues[0]?.path[0])] ?? 'argumento') + ' inválido' };
}

export interface InstaCliIo {
  out(line: string): void;
  err(line: string): void;
  /** Só approve, resolve, cancel e unsuppress: há um terminal, e a pergunta. */
  tty?: boolean;
  ask?(question: string): Promise<string>;
}

type Parsed = { ok: true; params: VideoScriptExportParams; json: boolean } | { ok: false; reason: string };

const FLAGS = new Set(['--ids', '--handle', '--job', '--limit', '--run', '--mode']);

/** Os argumentos de "export" (--flag valor ou --flag=valor) → params do método, validados como o daemon valida. */
export function parseExportArgs(args: readonly string[]): Parsed {
  const v: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') {
      json = true;
      continue;
    }
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (!FLAGS.has(flag)) return { ok: false, reason: 'argumento desconhecido: ' + (a.startsWith('--') ? flag : a) };
    let value: string | undefined;
    if (eq > 0) value = a.slice(eq + 1);
    else {
      value = args[i + 1];
      if (value === undefined || value.startsWith('--')) return { ok: false, reason: flag + ' precisa de um valor' };
      i++;
    }
    if (flag in v) return { ok: false, reason: flag + ' repetido' };
    v[flag] = value;
  }
  const raw: Record<string, unknown> = {};
  if (v['--ids'] !== undefined) raw.posts = v['--ids'].split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (v['--handle'] !== undefined) raw.handle = v['--handle'];
  if (v['--job'] !== undefined) raw.jobId = v['--job'];
  if (v['--limit'] !== undefined) {
    if (!/^[0-9]{1,6}$/.test(v['--limit'])) return { ok: false, reason: '--limit precisa ser um inteiro de 1 a ' + VIDEO_SCRIPT_MAX_POSTS };
    raw.limit = Number(v['--limit']);
  }
  if (v['--run'] !== undefined) raw.run = v['--run'];
  if (v['--mode'] !== undefined) raw.mode = v['--mode'];
  const targets = ['--ids', '--handle', '--job'].filter((f) => v[f] !== undefined);
  if (targets.length !== 1) return { ok: false, reason: 'diga o que exportar com um (e só um) de --ids, --handle ou --job' };
  if (raw.limit !== undefined && v['--ids'] !== undefined) return { ok: false, reason: '--limit vale só com --handle ou --job' };
  const r = videoScriptExportParamsSchema.safeParse(raw);
  if (!r.success) {
    const field = String(r.error.issues[0]?.path[0] ?? '');
    const why: Record<string, string> = {
      posts: '--ids: de 1 a ' + VIDEO_SCRIPT_MAX_POSTS + ' ids, shortcodes ou URLs de post',
      handle: '--handle inválido (use "@handle", "handle" ou a URL do perfil)',
      jobId: '--job é o id (uuid) de um job',
      limit: '--limit precisa ser um inteiro de 1 a ' + VIDEO_SCRIPT_MAX_POSTS,
      run: '--run: minúsculas, dígitos, ponto, hífen e sublinhado, começando por letra ou dígito (até 100)',
      mode: '--mode é um de ' + VIDEO_SCRIPT_MODES.join(', '),
    };
    return { ok: false, reason: why[field] ?? 'argumentos inválidos' };
  }
  return { ok: true, params: r.data, json };
}

/** O resumo humano: números, ids e códigos (nada de legenda ou handle). */
export function describeExport(r: VideoScriptExportResult): string[] {
  const c = r.counts;
  const lines = [
    'video-script em ' + r.root + ': ' + c.posts + ' posts, ' + c.exported + ' exportados, ' + c.partial + ' parciais, ' + c.failed + ' falhos' +
      (r.code !== null ? ' (' + r.code + ')' : ''),
    'mídia: ' + c.files.linked + ' ligados, ' + c.files.copied + ' copiados, ' + c.files.converted + ' convertidos, ' + c.files.present + ' já estavam',
    'contas: ' + c.accounts.written + ' gravadas, ' + c.accounts.kept + ' mantidas' + (c.accounts.failed > 0 ? ', ' + c.accounts.failed + ' falhas' : ''),
  ];
  if (c.metaKept > 0) lines.push('meta.json mais novo mantido em ' + c.metaKept + ' posts (só runs e downloaded mudaram)');
  if (r.run !== null) lines.push('run ' + r.run + ': ' + (r.runPosts === null ? 'reels.txt não gravado' : r.runPosts + ' posts em runs/' + r.run + '/reels.txt'));
  const codes = Object.entries(c.codes);
  if (codes.length > 0) lines.push('códigos: ' + codes.map(([k, n]) => k + ' ' + n).join(', '));
  for (const p of r.posts) {
    if (p.status === 'exported') continue;
    lines.push('  ' + (p.id ?? p.postId ?? p.shortcode ?? '?') + '  ' + p.status + '  ' + (p.code ?? '') + (p.missing.length > 0 ? '  faltam: ' + p.missing.join(', ') : ''));
  }
  if (c.partial > 0) {
    lines.push('Parciais: a mídia não está toda na biblioteca (download_media antes) ou o carrossel está incompleto (get_post); o download.py do video-script baixa o que falta pelas URLs do meta, se não venceram.');
  }
  return lines;
}

/** Roda a CLI; devolve o código de saída. rpc injetável nos testes. */
export async function runInstaCli(argv: string[], io: InstaCliIo, deps: { env?: NodeJS.ProcessEnv; rpc?: Rpc } = {}): Promise<number> {
  const cmd = argv[0];
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.out(USAGE);
    return 0;
  }
  if (cmd !== 'export' && cmd !== 'retention' && cmd !== 'export-leads' && cmd !== 'approve' && cmd !== 'resolve' && cmd !== 'cancel' && cmd !== 'suppress' && cmd !== 'unsuppress') {
    if (cmd !== undefined) io.err('insta: comando desconhecido: ' + cmd);
    io.err(USAGE);
    return 2;
  }
  if (argv.slice(1).some((a) => a === '--help' || a === '-h')) {
    io.out(USAGE);
    return 0;
  }
  /** O rpc do daemon no ar (ou o dos testes). */
  const connect = (timeoutMs: number): Rpc => {
    if (deps.rpc) return deps.rpc;
    const env = deps.env ?? process.env;
    const token = readToken(resolveConfigDir(env));
    if (!token) throw new Error('Token não encontrado (rode pnpm daemon uma vez para criá-lo).');
    return httpRpc(resolvePort(env), token, timeoutMs);
  };
  if (cmd === 'approve' || cmd === 'resolve' || cmd === 'cancel') {
    return runMessageCli(cmd, argv.slice(1), { out: io.out, err: io.err, tty: io.tty === true && io.ask !== undefined, ask: async (q) => io.ask!(q) }, () => connect(40_000));
  }
  if (cmd === 'suppress' || cmd === 'unsuppress') {
    return runSuppressionCli(cmd, argv.slice(1), { out: io.out, err: io.err, tty: io.tty === true && io.ask !== undefined, ask: async (q) => io.ask!(q) }, () => connect(40_000));
  }
  if (cmd === 'retention') return retention(argv.slice(1), io, connect);
  // O pnpm roda o script na raiz do projeto: INIT_CWD é a pasta de quem chamou.
  if (cmd === 'export-leads') return exportLeads(argv.slice(1), io, connect, (deps.env ?? process.env).INIT_CWD ?? process.cwd());
  const parsed = parseExportArgs(argv.slice(1));
  if (!parsed.ok) {
    io.err('insta: ' + parsed.reason);
    io.err(USAGE);
    return 2;
  }
  try {
    const r = await connect(EXPORT_TIMEOUT_MS)(Method.video_script_export, parsed.params);
    if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);
    const result = videoScriptExportResultSchema.safeParse(r.result);
    if (!result.success) throw new Error('o daemon respondeu fora do formato (versões diferentes? rode pnpm build e reinicie o daemon).');
    if (parsed.json) io.out(JSON.stringify(result.data));
    else for (const l of describeExport(result.data)) io.out(l);
    return 0;
  } catch (err) {
    io.err('insta: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  }
}

async function retention(args: readonly string[], io: InstaCliIo, connect: (timeoutMs: number) => Rpc): Promise<number> {
  const unknown = args.find((a) => a !== '--apply' && a !== '--json');
  if (unknown !== undefined) {
    io.err('insta: argumento desconhecido: ' + unknown);
    io.err(USAGE);
    return 2;
  }
  try {
    const r = await connect(RETENTION_TIMEOUT_MS)(Method.leads_retention, args.includes('--apply') ? { apply: true } : {});
    if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);
    const result = leadsRetentionResultSchema.safeParse(r.result);
    if (!result.success) throw new Error('o daemon respondeu fora do formato (versões diferentes? rode pnpm build e reinicie o daemon).');
    if (args.includes('--json')) io.out(JSON.stringify(result.data));
    else for (const l of describeRetention(result.data)) io.out(l);
    return 0;
  } catch (err) {
    io.err('insta: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  }
}

async function exportLeads(args: readonly string[], io: InstaCliIo, connect: (timeoutMs: number) => Rpc, cwd: string): Promise<number> {
  const parsed = parseExportLeadsArgs(args, cwd);
  if (!parsed.ok) {
    io.err('insta: ' + parsed.reason);
    io.err(USAGE);
    return 2;
  }
  try {
    const r = await connect(LEADS_EXPORT_TIMEOUT_MS)(Method.leads_export, parsed.params);
    if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);
    const result = leadsExportResultSchema.safeParse(r.result);
    if (!result.success) throw new Error('o daemon respondeu fora do formato (versões diferentes? rode pnpm build e reinicie o daemon).');
    const { path, leads, suppressed } = result.data;
    if (parsed.json) io.out(JSON.stringify(result.data));
    else if (path === null) io.out('nenhum lead com estes filtros nesta lista: nada foi gravado');
    else io.out(leads + ' leads em ' + path + (suppressed > 0 ? ' (' + suppressed + ' na supressão, marcados na coluna suprimido: não podem receber DM)' : ''));
    return 0;
  } catch (err) {
    io.err('insta: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  }
}

// Executado direto (node packages/daemon/dist/insta-cli.js).
const entry = process.argv[1];
if (entry) {
  let isMain = false;
  try {
    isMain = import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    isMain = false;
  }
  if (isMain) {
    process.exitCode = await runInstaCli(process.argv.slice(2), {
      out: (l) => console.log(l),
      err: (l) => console.error(l),
      tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
      async ask(q) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await rl.question(q);
        } finally {
          rl.close();
        }
      },
    });
  }
}

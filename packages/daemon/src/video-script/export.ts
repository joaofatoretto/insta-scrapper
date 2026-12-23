// Exportação para o video-script (sessão 3.2): grava posts e contas que já estão no banco na biblioteca do video-script, no
// formato do fetch.py dele (library/reels/ig_<shortcode>/meta.json e library/accounts/<handle>.json), com a mídia que a
// biblioteca da sessão 3.1 já baixou (media.ts) e, com run, os ids em runs/<run>/reels.txt (como common.add_run_ids).
// Lê só o banco e a biblioteca; grava só dentro da pasta do video-script (a da config). Nada lê o Instagram nem o CDN.
// Shortcode e handle são conferidos antes de virar caminho: nunca sai da pasta do video-script.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, VIDEO_SCRIPT_MAX_POSTS } from '@insta/shared';
import type {
  VideoScriptExportParams, VideoScriptExportPost, VideoScriptExportResult, VideoScriptMode, VideoScriptSourceMode,
} from '@insta/shared';
import type { PostRow, Store, UserRow } from '../db/store';
import type { ImageConverter } from '../media/ffmpeg';
import { rowType } from '../post-rows';
import { resolvePostTargets } from '../jobs/targets';
import { buildAccount, buildMeta, childrenMissing, fetchedAtMs, keepNewerMeta, mergeMeta, postUrl, pyJson } from './meta';
import type { JsonObject } from './meta';
import { placeMedia } from './media';
import type { MediaFs } from './media';

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** O que a exportação precisa do daemon. */
export interface VideoScriptExportEnv {
  /** Raiz do video-script (absoluta, já conferida: looksLikeVideoScript). */
  root: string;
  /** Pasta da biblioteca da sessão 3.1. */
  library: string;
  /** webp/png/heic → jpg; null = sem conversão. */
  convert: ImageConverter | null;
  /** link e copyFile (testes: um sistema sem hard link). */
  fs?: MediaFs;
}

/** O que a exportação lê do banco. */
export type ExportRead = Pick<
  Store,
  'getPost' | 'postByPk' | 'postsByShortcodes' | 'usersByUsername' | 'postsOfOwner' | 'jobPosts' | 'getUser' | 'getMedia' | 'latestCommentsOf' | 'jobsOfPosts' | 'getJob'
>;

/** Handle que pode virar nome de arquivo (o de IG_HANDLE_PATTERN, sem ser só pontos). */
const safeHandle = (h: string | null): h is string => h !== null && IG_HANDLE_PATTERN.test(h) && !/^\.+$/.test(h);
/** Shortcode que pode virar nome de pasta. */
const safeShortcode = (s: string | null): s is string => s !== null && IG_SHORTCODE_PATTERN.test(s);

/** Caminho dentro da raiz (confere que os nomes não saem dela). */
function inside(root: string, ...parts: string[]): string {
  const p = resolve(root, ...parts);
  const rel = relative(root, p);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error('caminho fora do video-script');
  return p;
}

let seq = 0;
/** Grava texto de forma atômica (temporário na mesma pasta + rename), com as permissões padrão (o video-script é do usuário). */
function writeAtomic(path: string, text: string): void {
  const tmp = join(path, '..', '.' + path.split('/').pop() + '.' + process.pid + '.' + ++seq + '.tmp');
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

type Source = { mode: VideoScriptSourceMode; query: string };
/** Prioridade da inferência: descoberta antes de releitura (posts > busca > perfil > post avulso). */
type Ranked = Source & { rank: number };

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** O modo do video-script que um job dá aos posts que viu; null = o job não diz nada (download, busca de contas...). */
function sourceOfJob(job: { type: string; params: unknown }, owner: string, sc: string): Ranked | null {
  const p = (typeof job.params === 'object' && job.params !== null ? job.params : {}) as Record<string, unknown>;
  switch (job.type) {
    case 'posts':
      return { mode: p['kind'] === 'reels' ? 'ig-reels' : 'ig-posts', query: str(p['handle']) ?? owner, rank: 0 };
    case 'search': {
      const q = str(p['query']) ?? '';
      if (p['type'] === 'hashtag') return { mode: 'ig-tag', query: q.replace(/^#/, ''), rank: 1 };
      if (p['type'] === 'keyword') return { mode: 'ig-search', query: q, rank: 1 };
      return null;
    }
    case 'profile':
    case 'profile_probe':
      return { mode: 'ig-profiles', query: owner, rank: 2 };
    case 'post':
    case 'media_probe':
      return { mode: 'ig-urls', query: postUrl(sc), rank: 3 };
    default:
      return null;
  }
}

/**
 * source.mode e source.query de um post. Sem override: o job do alvo (jobId) quando ele diz um modo; senão o melhor dos jobs que
 * viram o post (descoberta antes de releitura: um post achado por list_posts e relido por get_post não vira ig-urls, que o
 * score.py trata como fixado); nenhum = ig-posts com o handle do dono. Com override: o modo pedido, com a query do job de mesmo
 * modo quando há (senão a URL em ig-urls, vazia em ig-tag, o handle do dono nos outros).
 */
export function sourceOf(
  jobs: readonly { type: string; params: unknown }[], targetJob: { type: string; params: unknown } | null, owner: string, sc: string,
  override?: VideoScriptMode,
): Source {
  const fromTarget = targetJob !== null ? sourceOfJob(targetJob, owner, sc) : null;
  const ranked = jobs.map((j) => sourceOfJob(j, owner, sc)).filter((x): x is Ranked => x !== null);
  const best = fromTarget ?? ranked.reduce<Ranked | null>((a, x) => (a === null || x.rank < a.rank ? x : a), null);
  if (override === undefined) return best !== null ? { mode: best.mode, query: best.query } : { mode: 'ig-posts', query: owner };
  const same = [fromTarget, ...ranked].find((x) => x !== null && x.mode === override) ?? null;
  if (same !== null) return { mode: override, query: same.query };
  return { mode: override, query: override === 'ig-urls' ? postUrl(sc) : override === 'ig-tag' ? '' : owner };
}

/** Os ids da run e o novo total (como common.add_run_ids: a ordem antiga fica, sem repetir, um por linha e \n no fim). */
function addRunIds(root: string, run: string, ids: readonly string[]): number {
  const dir = inside(root, 'runs', run);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'reels.txt');
  let cur: string[] = [];
  try {
    cur = readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l !== '');
  } catch {
    cur = [];
  }
  const seen = new Set(cur);
  for (const id of ids) {
    if (!seen.has(id)) {
      cur.push(id);
      seen.add(id);
    }
  }
  writeAtomic(path, cur.join('\n') + '\n');
  return cur.length;
}

/** Ordem dos motivos de um post parcial (o primeiro é o code). */
const PARTIAL_ORDER = ['CHILDREN_MISSING', 'AUDIO_MISSING', 'CONVERT_FAILED', 'COPY_FAILED', 'NOT_DOWNLOADED'];

/**
 * Exporta os posts pedidos (posts, handle ou jobId) para o video-script. Erro de disco num post vira WRITE_ERROR dele; nunca
 * lança por um post.
 */
export async function exportToVideoScript(read: ExportRead, env: VideoScriptExportEnv, p: VideoScriptExportParams): Promise<VideoScriptExportResult> {
  const t = resolvePostTargets(read, p, VIDEO_SCRIPT_MAX_POSTS);
  const targetJob = p.jobId !== undefined ? read.getJob(p.jobId) : null;
  const rows = t.targets.flatMap((x) => (x.row !== null ? [x.row] : []));
  const jobsOf = read.jobsOfPosts(rows.map((r) => r.id));
  const reels = inside(env.root, 'library', 'reels');
  const accountsDir = inside(env.root, 'library', 'accounts');
  const counts: VideoScriptExportResult['counts'] = {
    posts: t.targets.length, exported: 0, partial: 0, failed: 0, metaKept: 0,
    files: { linked: 0, copied: 0, converted: 0, present: 0 }, accounts: { written: 0, kept: 0, failed: 0 }, codes: {},
  };
  const posts: VideoScriptExportPost[] = [];
  /** Donos com posts gravados (para os arquivos de conta). */
  const owners = new Map<string, UserRow>();
  const users = new Map<string, UserRow | null>();
  const userOf = (id: string | null): UserRow | null => {
    if (id === null) return null;
    if (!users.has(id)) users.set(id, read.getUser(id));
    return users.get(id) ?? null;
  };

  const failed = (x: { postId: string | null; shortcode: string | null; kind?: VideoScriptExportPost['kind'] }, c: string): VideoScriptExportPost => ({
    id: safeShortcode(x.shortcode) ? 'ig_' + x.shortcode : null, postId: x.postId, shortcode: x.shortcode, status: 'failed', code: c,
    kind: x.kind ?? null, mode: null, downloaded: false, dir: null, missing: [], metaKept: false,
  });

  for (const target of t.targets) {
    if (target.row === null) {
      posts.push(failed({ postId: target.id, shortcode: target.shortcode }, 'NOT_IN_DB'));
      continue;
    }
    const row: PostRow = target.row;
    const kind = rowType(row);
    const base = { postId: row.id, shortcode: row.shortcode, kind };
    if (!safeShortcode(row.shortcode)) {
      posts.push(failed(base, 'NO_SHORTCODE'));
      continue;
    }
    const owner = userOf(row.owner_id);
    if (owner === null || !safeHandle(owner.username)) {
      posts.push(failed(base, 'NO_OWNER'));
      continue;
    }
    const sc = row.shortcode;
    const handle = owner.username;
    const media = read.getMedia(row.id);
    const source = sourceOf(jobsOf.get(row.id) ?? [], targetJob, handle, sc, p.mode);
    let dir: string;
    let old: unknown;
    try {
      dir = inside(reels, 'ig_' + sc);
      mkdirSync(dir, { recursive: true });
      old = readJson(join(dir, 'meta.json'));
    } catch {
      posts.push(failed(base, 'WRITE_ERROR'));
      continue;
    }
    // account_followers: o banco; senão library/accounts/<handle>.json (como account_followers() do fetch.py); senão o meta antigo.
    let followers: number | null = owner.follower_count !== null && owner.follower_count >= 0 ? owner.follower_count : null;
    if (followers === null) {
      const acc = readJson(inside(accountsDir, handle + '.json')) as Record<string, unknown> | undefined;
      const f = acc?.['followers'];
      if (typeof f === 'number' && f >= 0) followers = f;
    }
    if (followers === null) {
      const f = (old as Record<string, unknown> | undefined)?.['account_followers'];
      if (typeof f === 'number' && f >= 0) followers = f;
    }
    const ours = buildMeta({ row, owner, media, comments: read.latestCommentsOf(row.id, 5), ownerId: owner.id, source, run: p.run, followers });
    // O meta que já estava é de uma leitura mais nova que a nossa: fica (só runs e downloaded mudam).
    const prev = isObj(old) ? old : null;
    const metaKept = prev !== null && fetchedAtMs(prev['fetched_at']) > fetchedAtMs(ours['fetched_at']);
    const meta: JsonObject = prev !== null && metaKept ? keepNewerMeta(prev, p.run, row.taken_at) : mergeMeta(ours, old);
    const prevSource = prev?.['source'];
    const keptSource = metaKept && isObj(prevSource) && typeof prevSource['mode'] === 'string' ? prevSource['mode'] : null;
    const m = await placeMedia(row, media, dir, { library: env.library, convert: env.convert, ...(env.fs ? { fs: env.fs } : {}) });
    counts.files.linked += m.linked;
    counts.files.copied += m.copied;
    counts.files.converted += m.converted;
    counts.files.present += m.present;
    const codes = [...m.codes];
    if (childrenMissing(row, media)) codes.unshift('CHILDREN_MISSING');
    const complete = m.complete && codes.length === 0;
    // Mídia incompleta: o downloaded antigo fica (false sem um), e o download.py baixa o que falta pelas URLs do meta.
    meta['downloaded'] = complete ? true : meta['downloaded'] === true;
    try {
      writeAtomic(join(dir, 'meta.json'), pyJson(meta));
    } catch {
      posts.push(failed(base, 'WRITE_ERROR'));
      continue;
    }
    owners.set(owner.id, owner);
    const code = complete ? null : PARTIAL_ORDER.find((c) => codes.includes(c)) ?? codes[0] ?? 'NOT_DOWNLOADED';
    posts.push({
      id: 'ig_' + sc, postId: row.id, shortcode: sc, status: complete ? 'exported' : 'partial', code, kind,
      mode: metaKept ? keptSource : source.mode, downloaded: meta['downloaded'] === true, dir, missing: m.missing, metaKept,
    });
    if (metaKept) counts.metaKept++;
  }

  // Contas (map_profile): só os donos com perfil lido. Arquivo com fetched_at igual ou mais novo, ou de outra plataforma
  // (LinkedIn e X usam a mesma pasta), fica.
  for (const u of owners.values()) {
    if (u.profile_read_at === null || !safeHandle(u.username)) continue;
    const acc = buildAccount({ ...u, profile_read_at: u.profile_read_at });
    try {
      mkdirSync(accountsDir, { recursive: true });
      const path = inside(accountsDir, u.username + '.json');
      const cur = readJson(path) as Record<string, unknown> | undefined;
      const curAt = typeof cur?.['fetched_at'] === 'string' ? Date.parse(cur['fetched_at']) : NaN;
      const otherPlatform = typeof cur?.['platform'] === 'string' && cur['platform'] !== 'instagram';
      if (otherPlatform || (Number.isFinite(curAt) && curAt >= u.profile_read_at - (u.profile_read_at % 1_000))) {
        counts.accounts.kept++;
        continue;
      }
      writeAtomic(path, pyJson(acc));
      counts.accounts.written++;
    } catch {
      // A conta não é o pedido: o post já foi gravado (account_followers vem do banco).
      counts.accounts.failed++;
    }
  }

  let runPosts: number | null = null;
  if (p.run !== undefined) {
    const ids = posts.filter((x) => x.status !== 'failed').map((x) => x.id!);
    try {
      runPosts = addRunIds(env.root, p.run, ids);
    } catch {
      runPosts = null;
      counts.codes['RUN_WRITE_ERROR'] = 1;
    }
  }
  for (const x of posts) {
    counts[x.status]++;
    if (x.code !== null) counts.codes[x.code] = (counts.codes[x.code] ?? 0) + 1;
  }
  return { root: env.root, library: env.library, run: p.run ?? null, runPosts, code: t.code, counts, posts };
}

// Tool get_post (sessão 2.3): posts e reels avulsos por URL ou shortcode. O que foi consultado há menos de 6 h vem do banco
// (post_get, sem tocar no Instagram); o resto é lido por um job 'post' (a aba abre /p/<shortcode>/, um page_view por post pelo
// governador; não precisa da aba visível: nada rola). A tool espera o job até wait_s e responde do banco; se ele não terminar
// a tempo, devolve o que já está fresco e o id do job. Resposta compacta (compact.ts): textos cortados, teto de caracteres e o
// aviso de não confiável. URLs de CDN nunca saem (download é o épico 3).
// Sessão 2.5: views: true manda ao job os reels sem views (ou, com refresh, com views velhas): o job visita a aba Reels de
// cada dono uma vez (rolagem: só com a aba visível). Sem a aba visível, só essa parte fica de fora (TAB_HIDDEN na dica).
import {
  COMPACT, ErrorCode, FINAL_JOB_STATUSES, JOB_WAIT_MAX_S, Method, POST_COMMENTS_DEFAULT, POST_COMMENTS_MAX, POST_MAX_URLS, POST_UNTRUSTED_NOTICE,
  POST_WAIT_DEFAULT_S, POST_WAIT_MAX_S, VIEWS_MAX_AGE_MS, igStatusResultSchema, jobGetResultSchema, jobListResultSchema, jobResultSchema, postGetResultSchema,
  postShortcodeFromInput,
} from '@insta/shared';
import type { IgStatusResult, JobView, PostDetail, PostEntry } from '@insta/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DaemonError } from './client';
import type { DaemonClient } from './client';
import { cutText, fitList } from './compact';
import { jobHint } from './job-tools';
import { HINTS, breakerOpenHint } from './tools';

const out = (text: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

function failure(code: string, message: string, hint: string | undefined = HINTS[code]): CallToolResult {
  return out(code + ': ' + message + (hint ? ' ' + hint : ''), true);
}
const badRequest = (message: string) => out(ErrorCode.BAD_REQUEST + ': ' + message, true);
const invalid = () => failure(ErrorCode.INVALID_RESPONSE, 'O daemon respondeu fora do formato.');
const iso = (t: number | null | undefined) => (typeof t === 'number' ? new Date(t).toISOString() : null);

/** Caracteres da legenda (um post avulso pede mais que a lista de list_posts). */
export const POST_CAPTION_CHARS = 500;
/** Caracteres do texto de cada comentário de amostra. */
export const POST_COMMENT_CHARS = 150;
/** Teto de caracteres da resposta de get_post (mais que COMPACT.maxChars: cada post traz legenda e comentários). */
export const POST_MAX_CHARS = 16_000;
/** Itens por lista de texto (hashtags, menções, coautores) e caracteres por item. */
const MAX_LIST_ITEMS = 30;
const LIST_ITEM_CHARS = 64;

/** Códigos por shortcode que vão em errors. */
const ERROR_HINTS: Record<string, string> = {
  [ErrorCode.NOT_FOUND]: 'NOT_FOUND: o Instagram mostrou "Esta página não está disponível" (o post foi apagado ou o shortcode está errado).',
  [ErrorCode.POST_UNAVAILABLE]: 'POST_UNAVAILABLE: ' + HINTS[ErrorCode.POST_UNAVAILABLE],
};
const REEL_VIEWS_HINT =
  'O post aberto não traz as views de um reel: elas vêm da aba Reels do dono. Para preencher, chame get_post de novo com views: true ' +
  '(uma visita à aba Reels de cada dono; precisa da aba do Instagram visível) ou, para muitos posts de um mesmo criador, list_posts ' +
  'com o handle dele e kind reels (ou all).';
const VIEWS_HIDDEN_HINT =
  'TAB_HIDDEN: as views dos reels pedidas com views: true precisam da aba do Instagram visível (a aba Reels do dono é rolada); o resto ' +
  'da resposta veio sem elas. Deixe a aba visível e chame get_post de novo com views: true.';
const VIEWS_NOT_FOUND_HINT =
  'A aba Reels do dono não trouxe as views destes reels (fora da aba, mais antigos que o teto de rolagens, ou a leitura parou: veja ' +
  'o resumo do job com get_job).';

export interface GetPostArgs {
  urls: string | string[];
  refresh?: boolean | undefined;
  comments?: number | undefined;
  wait_s?: number | undefined;
  views?: boolean | undefined;
}

type Checked =
  | { ok: true; shortcodes: string[]; refresh: boolean; comments: number; waitMs: number; views: boolean }
  | { ok: false; result: CallToolResult };

function check(args: GetPostArgs): Checked {
  const bad = (m: string): Checked => ({ ok: false, result: badRequest(m) });
  const list: unknown[] = typeof args.urls === 'string' ? [args.urls] : Array.isArray(args.urls) ? args.urls : [];
  if (list.length === 0 || list.length > POST_MAX_URLS) return bad('urls precisa ser uma URL (ou shortcode) ou uma lista de 1 a ' + POST_MAX_URLS + '.');
  const parsed = list.map((u) => (typeof u === 'string' ? postShortcodeFromInput(u) : null));
  const wrong = parsed.flatMap((s, i) => (s === null ? [i + 1] : []));
  if (wrong.length > 0) {
    const where = wrong.slice(0, 10).join(', ') + (wrong.length > 10 ? ' e mais ' + (wrong.length - 10) : '');
    return bad(
      (wrong.length === 1 ? 'Entrada inválida na posição ' : 'Entradas inválidas nas posições ') + where + ' de urls: use a URL do post ou reel ' +
        '(https://www.instagram.com/p/<shortcode>/, /reel/<shortcode>/, /reels/<shortcode>/) ou o shortcode.',
    );
  }
  if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return bad('refresh é true ou false.');
  if (args.views !== undefined && typeof args.views !== 'boolean') return bad('views é true ou false.');
  const comments = args.comments ?? POST_COMMENTS_DEFAULT;
  if (typeof comments !== 'number' || !Number.isInteger(comments) || comments < 0 || comments > POST_COMMENTS_MAX) {
    return bad('comments precisa ser um inteiro de 0 a ' + POST_COMMENTS_MAX + ' (padrão ' + POST_COMMENTS_DEFAULT + ').');
  }
  const w = args.wait_s ?? POST_WAIT_DEFAULT_S;
  if (typeof w !== 'number' || !(w >= 0 && w <= POST_WAIT_MAX_S)) return bad('wait_s vai de 0 a ' + POST_WAIT_MAX_S + ' segundos.');
  return {
    ok: true, shortcodes: [...new Set(parsed as string[])], refresh: args.refresh === true, comments, waitMs: Math.round(w * 1_000), views: args.views === true,
  };
}

async function postGet(client: DaemonClient, shortcodes: string[], comments: number): Promise<PostEntry[] | CallToolResult> {
  const r = await client.rpc(Method.post_get, { shortcodes, comments });
  if (!r.ok) return failure(r.error.code, r.error.message);
  const parsed = postGetResultSchema.safeParse(r.result);
  return parsed.success ? parsed.data.posts : invalid();
}

/**
 * Antes de ler: extensão, aba, login e disjuntor. Algo faltando = o erro (nada começa). A aba não precisa estar visível para
 * ler por /p/ (nada rola); quem quer views confere s.visible (a aba Reels é rolada).
 */
async function readyToRead(client: DaemonClient): Promise<{ error: CallToolResult } | { status: IgStatusResult }> {
  const r = await client.rpc(Method.ig_status);
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = igStatusResultSchema.safeParse(r.result);
  if (!parsed.success) return { error: invalid() };
  const s = parsed.data;
  if (s.breaker.open) return { error: failure(ErrorCode.BLOCKED, 'O disjuntor está aberto: nenhuma leitura começa.', breakerOpenHint(s.breaker)) };
  if (!s.extensionConnected) return { error: failure(ErrorCode.EXTENSION_NOT_CONNECTED, 'A extensão não está conectada ao daemon.') };
  if (!s.tabOpen) return { error: failure(ErrorCode.NO_IG_TAB, 'Nenhuma aba do Instagram aberta.') };
  if (!s.loggedIn) return { error: failure(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram não está logada.') };
  return { status: s };
}

const ACTIVE_STATUSES = ['queued', 'running', 'waiting', 'paused'] as const;

/**
 * Job 'post' ativo cujos shortcodes cobrem todos os que faltam ler e, quando há views a completar, cujas views cobrem as
 * pedidas (o pedido repetido enquanto a leitura anda não começa outro job nem repete visitas). Entre os que cobrem, um que não
 * está pausado vem antes; senão o mais novo.
 */
async function coveringJob(
  client: DaemonClient, toRead: readonly string[], views: readonly string[],
): Promise<{ job: JobView | null } | { error: CallToolResult }> {
  const r = await client.rpc(Method.job_list, { status: [...ACTIVE_STATUSES], fields: ['status', 'progress', 'params', 'times'], limit: COMPACT.maxLimit });
  if (!r.ok) return { error: failure(r.error.code, r.error.message) };
  const parsed = jobListResultSchema.safeParse(r.result);
  if (!parsed.success) return { error: invalid() };
  const covering = parsed.data.jobs.filter((j) => {
    if (j.type !== 'post') return false;
    const params = j.params as { shortcodes?: unknown; views?: unknown } | null | undefined;
    const scs = params?.shortcodes;
    const vs = params?.views;
    return Array.isArray(scs) && toRead.every((s) => scs.includes(s)) && (views.length === 0 || (Array.isArray(vs) && views.every((s) => vs.includes(s))));
  });
  return { job: covering.find((j) => j.status !== 'paused') ?? covering[0] ?? null };
}

const isJob = (x: JobView | CallToolResult): x is JobView => typeof (x as JobView).rev === 'number' && typeof (x as JobView).id === 'string';

/** Espera o job terminar (ou pausar, ou esperar o governador) até o prazo, em esperas de até JOB_WAIT_MAX_S. */
async function waitJob(client: DaemonClient, job: JobView, waitMs: number): Promise<JobView | CallToolResult> {
  const deadline = Date.now() + waitMs;
  let cur = job;
  for (;;) {
    if (FINAL_JOB_STATUSES.includes(cur.status) || cur.status === 'paused' || cur.status === 'waiting') return cur;
    const left = deadline - Date.now();
    if (left <= 0) return cur;
    const r = await client.rpc(Method.job_get, { id: cur.id, rev: cur.rev, wait_s: Math.min(JOB_WAIT_MAX_S, left / 1_000), fields: ['status', 'progress', 'times'] });
    if (!r.ok) return failure(r.error.code, r.error.message);
    const parsed = jobGetResultSchema.safeParse(r.result);
    if (!parsed.success) return invalid();
    cur = parsed.data.job;
  }
}

/** Um post para a resposta e quantos textos dele foram cortados. */
export function postOut(e: PostEntry, p: PostDetail, source: 'cache' | 'read'): { o: Record<string, unknown>; cut: number } {
  let cut = 0;
  const text = (s: string | null, max: number = COMPACT.textChars) => {
    if (s === null) return null;
    const c = cutText(s, max);
    if (c.cut) cut++;
    return c.text;
  };
  const list = (l: string[] | null) => {
    if (l === null) return null;
    if (l.length > MAX_LIST_ITEMS) cut++;
    return l.slice(0, MAX_LIST_ITEMS).map((s) => text(s, LIST_ITEM_CHARS));
  };
  const shortcode = p.shortcode ?? e.shortcode;
  const o: Record<string, unknown> = {
    shortcode,
    url: 'https://www.instagram.com/p/' + shortcode + '/',
    type: p.type,
    productType: p.productType,
    takenAt: p.takenAt === null ? null : iso(p.takenAt * 1_000),
    // Data estimada pelo id (reel sem taken_at no banco): marcada; a chave só aparece quando vale.
    ...(p.takenAtEstimated ? { takenAtEstimated: true } : {}),
    owner: { username: text(p.owner.username, LIST_ITEM_CHARS), fullName: text(p.owner.fullName, LIST_ITEM_CHARS), isVerified: p.owner.isVerified },
    caption: text(p.caption, POST_CAPTION_CHARS),
    hashtags: list(p.hashtags),
    mentions: list(p.mentions),
    duration: p.videoDuration,
    views: p.views,
    viewsReadAt: iso(p.viewsReadAt),
    likes: p.likes,
    comments: p.comments,
    shares: p.shares,
    music: p.music === null ? null : { title: text(p.music.title), artist: text(p.music.artist), original: p.music.original },
    paidPartnership: p.isPaidPartnership,
    pinned: p.isPinned,
  };
  if (p.coauthors.length > 0) o.coauthors = list(p.coauthors);
  if (p.location !== null) o.location = text(p.location);
  const media: Record<string, unknown> = { count: p.mediaCount, childrenMissing: p.childrenMissing };
  if (p.type === 'carousel') media.children = p.children.map((c) => ({ position: c.position, type: c.type, width: c.width, height: c.height }));
  o.media = media;
  // A primeira página de comentários não veio na última leitura: amostra vazia não quer dizer "sem comentários".
  if (!p.commentsRead && (p.comments ?? 0) > 0) o.commentsRead = false;
  o.commentSample = p.commentSample.map((c) => ({
    username: text(c.username, LIST_ITEM_CHARS),
    text: text(c.text, POST_COMMENT_CHARS),
    likes: c.likes,
    replies: c.replies,
    createdAt: c.createdAt === null ? null : iso(c.createdAt * 1_000),
    ...(c.byOwner ? { byOwner: true } : {}),
  }));
  o.readAt = iso(e.readAt);
  o.source = source;
  return { o, cut };
}

function jobOut(job: JobView, reused: boolean): Record<string, unknown> {
  const o: Record<string, unknown> = { id: job.id, status: job.status };
  if (reused) o.reused = true;
  if (job.pauseReason) o.pauseReason = job.pauseReason;
  if (job.errorCode) o.errorCode = job.errorCode;
  if (job.retryAt !== undefined && job.retryAt !== null) o.retryAt = iso(job.retryAt);
  if (job.progress) o.progress = job.progress;
  return o;
}

/** O que o pedido quis das views: wanted = views: true; sent = os shortcodes cujas views o job procura; hidden = ficaram de fora (TAB_HIDDEN). */
interface ViewsAsk {
  wanted: boolean;
  sent: readonly string[];
  hidden: boolean;
}
const NO_VIEWS: ViewsAsk = { wanted: false, sent: [], hidden: false };

/**
 * Monta a resposta. before: post_get antes de ler; toRead: os shortcodes mandados ao job (vazio = tudo do banco). Um shortcode
 * lido pelo job só conta quando a consulta dele é nova (readAt mudou); com refresh, o valor velho não é devolvido.
 */
function answer(
  after: PostEntry[], before: PostEntry[], toRead: readonly string[], job: JobView | null, reused = false, views: ViewsAsk = NO_VIEWS,
): CallToolResult {
  const prev = new Map(before.map((e) => [e.shortcode, e]));
  const reading = new Set(toRead);
  const posts: { o: Record<string, unknown>; cut: number; shortcode: string }[] = [];
  const errors: { shortcode: string; code: string }[] = [];
  const pending: string[] = [];
  const withoutViews: string[] = [];
  for (const e of after) {
    const old = prev.get(e.shortcode);
    // Lido nesta chamada: a consulta mudou, ou (job acompanhado que já leu este antes da chamada) é posterior ao início do job.
    const changed = e.readAt !== null && (e.readAt !== (old?.readAt ?? null) || (typeof job?.createdAt === 'number' && e.readAt >= job.createdAt));
    if (reading.has(e.shortcode) ? !changed : e.status !== 'fresh') {
      pending.push(e.shortcode);
      continue;
    }
    if (e.code !== null) errors.push({ shortcode: e.shortcode, code: e.code });
    else if (e.post === null) errors.push({ shortcode: e.shortcode, code: ErrorCode.POST_UNAVAILABLE });
    else {
      if (e.post.type === 'reel' && e.post.views === null) withoutViews.push(e.shortcode);
      posts.push({ ...postOut(e, e.post, reading.has(e.shortcode) ? 'read' : 'cache'), shortcode: e.shortcode });
    }
  }
  const hints: string[] = [];
  for (const code of new Set(errors.map((x) => x.code))) hints.push(ERROR_HINTS[code] ?? code + (HINTS[code] ? ': ' + HINTS[code] : ''));
  const jobGoing = job !== null && job.status !== 'done' && job.status !== 'failed' && job.status !== 'cancelled';
  if (!views.wanted) {
    if (withoutViews.length > 0) hints.push(REEL_VIEWS_HINT);
  } else {
    const searching = withoutViews.filter((s) => views.sent.includes(s));
    if (searching.length > 0 && job && jobGoing) {
      if (pending.length === 0) {
        const h = jobHint(job);
        if (h) hints.push(h);
      }
      hints.push(
        'As views de ' + searching.length + (searching.length === 1 ? ' reel' : ' reels') + ' continuam no job ' + job.id + ' (aba Reels do dono): ' +
          'acompanhe com get_job e, quando ele terminar, chame get_post de novo com as mesmas URLs (vêm do banco, sem nova visita).',
      );
    } else if (searching.length > 0) hints.push(VIEWS_NOT_FOUND_HINT);
    if (views.hidden) hints.push(VIEWS_HIDDEN_HINT);
  }
  if (job && pending.length > 0) {
    const h = jobHint(job);
    if (h) hints.push(h);
    if (reused) hints.push('Já havia um job lendo estes posts: get_post acompanhou esse job em vez de começar outro.');
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      hints.push(
        'A leitura de ' + pending.length + (pending.length === 1 ? ' post' : ' posts') + ' continua no job ' + job.id + ': acompanhe com get_job ' +
          '(wait_s espera mudar) e, quando ele terminar, chame get_post de novo com as mesmas URLs (os posts lidos vêm do banco, sem nova visita).',
      );
    }
  }
  const build = (n: number) => {
    const shown = posts.slice(0, n);
    const body: Record<string, unknown> = { posts: shown.map((p) => p.o) };
    if (errors.length > 0) body.errors = errors;
    if (pending.length > 0) body.pending = pending;
    if (job && (pending.length > 0 || job.status !== 'done')) body.job = jobOut(job, reused);
    const truncated: Record<string, unknown> = {};
    const texts = shown.reduce((s, p) => s + p.cut, 0);
    if (texts > 0) truncated.texts = texts;
    if (n < posts.length) {
      truncated.posts = { shown: n, of: posts.length };
      // Os que ficaram de fora (só os shortcodes): peça-os de novo, em menos por vez (vêm do banco, sem nova visita).
      truncated.omitted = posts.slice(n).map((p) => p.shortcode);
    }
    if (Object.keys(truncated).length > 0) body.truncated = truncated;
    if (n > 0) body.untrusted = POST_UNTRUSTED_NOTICE;
    if (hints.length > 0) body.hints = hints;
    return body;
  };
  return out(fitList(posts.length, build, POST_MAX_CHARS).text);
}

/**
 * Shortcodes cujas views o job deve procurar na aba Reels (views: true): os que vão ser lidos agora e não se sabe que não são
 * reel (o tipo só se sabe depois de ler: o job confere no banco) e os reels do banco sem views ou, com refresh, com views
 * lidas há mais de VIEWS_MAX_AGE_MS (ou sem data). Os conhecidos como não reel ficam de fora.
 */
function viewsToComplete(before: readonly PostEntry[], toRead: readonly string[], refresh: boolean): string[] {
  const reading = new Set(toRead);
  const now = Date.now();
  return before.flatMap((e) => {
    const p = e.post;
    if (p === null) return reading.has(e.shortcode) ? [e.shortcode] : [];
    if (p.type !== 'reel') return [];
    const old = refresh && (p.viewsReadAt === null || now - p.viewsReadAt > VIEWS_MAX_AGE_MS);
    return p.views === null || old ? [e.shortcode] : [];
  });
}

/** get_post: posts do banco (consultados há menos de 6 h) ou lidos agora por um job; em lote tende a devolver o id do job. */
export async function getPostHandler(client: DaemonClient, args: GetPostArgs): Promise<CallToolResult> {
  try {
    const c = check(args);
    if (!c.ok) return c.result;
    const before = await postGet(client, c.shortcodes, c.comments);
    if (!Array.isArray(before)) return before;
    const toRead = c.refresh ? c.shortcodes : before.filter((e) => e.status !== 'fresh').map((e) => e.shortcode);
    let views = c.views ? viewsToComplete(before, toRead, c.refresh) : [];
    if (toRead.length === 0 && views.length === 0) return answer(before, before, [], null, false, { wanted: c.views, sent: [], hidden: false });
    // Um job ativo que já cobre estes shortcodes (e as views) é acompanhado no lugar de um novo (pausado: volta na hora, com a dica).
    const follow = async (job: JobView, ask: ViewsAsk): Promise<CallToolResult> => {
      const waitedCover = await waitJob(client, job, c.waitMs);
      if (!isJob(waitedCover)) return waitedCover;
      const afterCover = await postGet(client, c.shortcodes, c.comments);
      if (!Array.isArray(afterCover)) return afterCover;
      return answer(afterCover, before, toRead, waitedCover, true, ask);
    };
    const cover = await coveringJob(client, toRead, views);
    if ('error' in cover) return cover.error;
    if (cover.job) return follow(cover.job, { wanted: c.views, sent: views, hidden: false });
    const ready = await readyToRead(client);
    if ('error' in ready) return ready.error;
    // As views rolam a aba Reels: sem a aba visível, só essa parte fica de fora (o resto da resposta vem).
    let hidden = false;
    if (views.length > 0 && ready.status.visible === false) {
      views = [];
      hidden = true;
      if (toRead.length === 0) return answer(before, before, [], null, false, { wanted: true, sent: [], hidden });
      const coverRead = await coveringJob(client, toRead, []);
      if ('error' in coverRead) return coverRead.error;
      if (coverRead.job) return follow(coverRead.job, { wanted: true, sent: [], hidden });
    }
    const params: Record<string, unknown> = { shortcodes: toRead };
    if (views.length > 0) {
      params.views = views;
      if (c.refresh) params.viewsMaxAgeMs = VIEWS_MAX_AGE_MS;
    }
    const ask: ViewsAsk = { wanted: c.views, sent: views, hidden };
    const started = await client.rpc(Method.job_start, { type: 'post', params });
    if (!started.ok) {
      const e = started.error;
      if (e.code === ErrorCode.BLOCKED) return failure(e.code, e.message, breakerOpenHint(e.retryAt !== undefined ? { closesAt: e.retryAt } : {}));
      return failure(e.code, e.message);
    }
    const job = jobResultSchema.safeParse(started.result);
    if (!job.success) return invalid();
    const waited = await waitJob(client, job.data.job, c.waitMs);
    if (!isJob(waited)) return waited;
    const after = await postGet(client, c.shortcodes, c.comments);
    if (!Array.isArray(after)) return after;
    return answer(after, before, toRead, waited, false, ask);
  } catch (err) {
    if (err instanceof DaemonError) return out(err.code + ': ' + err.message, true);
    return out('INTERNAL: erro inesperado no MCP (' + (err instanceof Error ? err.name : 'desconhecido') + ').', true);
  }
}

// Jobs 'followers' e 'following' (sessão 4.3, só leitura): quem segue uma conta e quem ela segue, até onde o Instagram mostra.
//
// 1º passo: carrega https://www.instagram.com/<handle>/ do zero (um page_view); a consulta do perfil diz o id, o total mostrado e se dá para
// ler (privado que a conta ativa não segue = PRIVATE, sem abrir nada). 2º: connections_open clica no contador, nunca num botão, e a
// página baixa a 1ª página da lista. Depois, uma rolagem do diálogo por passo: 12 pessoas por página, por cursor. Cada gesto é um
// connections_scroll, com o teto de pessoas do dia (people/connections-budget.ts): cheio, o job pausa com CONNECTIONS_DAY_LIMIT.
//
// De quem é a lista: o caminho do pedido traz o id da conta e o nome da lista (/api/v1/friendships/<id>/followers/); a de outra conta, ou a
// outra lista, nunca entra. As páginas entram em cadeia: cada uma só vale se foi pedida com o cursor da anterior, então nenhuma fica
// para trás. Retomar com a aba ainda na lista continua dali; com a página recarregada, a lista é aberta de novo e lida desde o topo, sem
// repetir quem já veio e sem pular ninguém.
//
// Itens: a conta, as pessoas e uma aresta 'follows' por pessoa (quem segue → quem é seguido), na ordem do Instagram. Resumo só com
// números e códigos.
import {
  CONNECTIONS_MAX_LIMIT, CONNECTIONS_PAGE, CONNECTIONS_STOPS, CONNECTION_KINDS, CONNECTION_TARGETS, ErrorCode, connectionsOpenResultSchema, igStatusResultSchema,
  profileHandle, sameDestination,
} from '@insta/shared';
import type { ConnectionKind, ConnectionsRead, ConnectionsStop, IgStatusResult, NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import type { FriendshipPage } from '@insta/shared/ig';
import { z } from 'zod';
import { USER_ID_PATTERN } from '../db/store';
import { bufferEnd, closedTo, findInPage, missingCode, navigateTo, profileOf, sameHandle } from './capture';
import { scrollList } from './posts';
import { PROFILE_QUERY_WAIT_MS } from './profile';
import { JobInterrupt } from './types';
import type { JobItem, JobType, StepContext, StepResult } from './types';

/** Espera pela 1ª página depois do clique. */
export const CONNECTIONS_WAIT_MS = 8_000;
/** Vezes que um job reabre a lista sem ler ninguém novo (a página mudou) antes de desistir (stalled); a lista que parou de carregar, uma. */
export const CONNECTIONS_MAX_REOPENS = 3;

/** Rolagens a cada vez que a lista é aberta: 2 por página esperada mais 6 de folga. */
export function defaultConnectionScrolls(limit: number): number {
  return Math.ceil(limit / CONNECTIONS_PAGE) * 2 + 6;
}

export const connectionsParamsSchema = z
  .object({
    /** Handle válido (como no job profile), gravado em minúsculas. */
    handle: z.string().max(30).refine((h) => profileHandle(h) !== null, 'handle inválido').transform((h) => profileHandle(h)!),
    /** Teto de pessoas. */
    limit: z.number().int().min(1).max(CONNECTIONS_MAX_LIMIT),
  })
  .strict();
export type ConnectionsParams = z.infer<typeof connectionsParamsSchema>;

const count = z.number().int().nonnegative();
const cursorSchema = z.object({
  /** null = o perfil ainda não abriu. */
  userId: z.string().max(32).nullable(),
  shown: count.nullable(),
  limited: z.boolean().nullable(),
  /** A conta ativa segue o perfil, na última carga dele. */
  following: z.boolean().nullable().default(null),
  /** Pessoas lidas, na ordem. */
  ids: z.array(z.string().max(32)).max(CONNECTIONS_MAX_LIMIT),
  /** A 1ª página desta abertura da lista já veio; next = o cursor que a próxima precisa ter no pedido. */
  listed: z.boolean(),
  next: z.string().max(4_096).nullable(),
  // ListState de scrollList; scrolls conta desde que a lista foi aberta.
  pageId: z.string().nullable(),
  afterSeq: count,
  empty: count,
  scrolls: count,
  wrongPage: count.optional(),
  /** Reaberturas desde a última pessoa nova, e no job inteiro. */
  reopens: count,
  allReopens: count,
  allScrolls: count,
  pages: count,
  /** Linhas que as páginas trouxeram, repetidas também. */
  rows: count,
  warnings: count,
  stop: z.enum(CONNECTIONS_STOPS).nullable(),
  code: z.string().max(64).nullable(),
});
type Cursor = z.infer<typeof cursorSchema>;

const START: Cursor = {
  userId: null, shown: null, limited: null, following: null, ids: [], listed: false, next: null, pageId: null, afterSeq: 0, empty: 0, scrolls: 0, reopens: 0, allReopens: 0, allScrolls: 0,
  pages: 0, rows: 0, warnings: 0, stop: null, code: null,
};

interface Run {
  ctx: StepContext;
  list: ConnectionKind;
  p: ConnectionsParams;
  s: Cursor;
  items: JobItem[];
}

const profileUrl = (handle: string) => 'https://www.instagram.com/' + handle + '/';
const listPath = (list: ConnectionKind, userId: string) => '/api/v1/friendships/' + userId + '/' + list + '/';

function stopAt(s: Cursor, stop: ConnectionsStop, code: string | null = null): void {
  s.stop = stop;
  s.code = code;
}

interface ListPage {
  seq: number;
  page: FriendshipPage;
  warnings: number;
}

/** A página da lista desta conta que continua a leitura (pedida com o cursor s.next; null = a primeira), ou null. */
function pageIn(r: Run, e: NetEntry): ListPage | null {
  const url = new URL(e.url);
  if (r.s.userId === null || url.pathname !== listPath(r.list, r.s.userId)) return null;
  // Uma busca dentro do diálogo (query) também usa este caminho: não é a lista.
  if ((url.searchParams.get('query') ?? '') !== '' || url.searchParams.get('max_id') !== r.s.next) return null;
  const p = parseNetEntry(e);
  if (p === null || p.kind !== r.list || p.result.value === null) return null;
  return { seq: e.seq, page: p.result.value, warnings: p.result.warnings.length };
}

/** A lista acabou: tudo o que o perfil mostra, ou o que o Instagram quis entregar. */
function finish(s: Cursor): void {
  if (s.shown !== null && s.ids.length >= s.shown) return stopAt(s, 'end');
  if (s.limited === true) return stopAt(s, 'limited');
  stopAt(s, s.shown === null ? 'no_total' : 'cut');
}

function consume(r: Run, { seq, page, warnings }: ListPage): void {
  const { s, p } = r;
  s.listed = true;
  s.afterSeq = Math.max(s.afterSeq, seq);
  s.next = page.nextCursor;
  s.limited = page.limited === true || s.limited === true;
  s.pages++;
  s.rows += page.items.length;
  s.warnings += warnings;
  const known = new Set(s.ids);
  for (const user of page.items) {
    const id = user.id;
    if (id === null || !USER_ID_PATTERN.test(id) || known.has(id)) continue;
    if (s.ids.length >= p.limit) return stopAt(s, 'limit');
    known.add(id);
    s.ids.push(id);
    s.reopens = 0;
    const [srcId, dstId] = r.list === 'followers' ? [id, s.userId!] : [s.userId!, id];
    r.items.push({ kind: 'user', user }, { kind: 'edge', edge: { kind: 'follows', srcId, dstId } });
  }
  if (page.hasMore === false || page.nextCursor === null) finish(s);
  else if (s.ids.length >= p.limit) stopAt(s, 'limit');
}

/** Carrega o perfil do zero: nenhuma lista em cache, e a leitura recomeça do topo. */
async function openProfile(r: Run, unanswered = false): Promise<void> {
  const { ctx, s, p } = r;
  const at = await navigateTo(ctx, profileUrl(p.handle), { load: true });
  Object.assign(s, { pageId: at.pageId, afterSeq: at.afterSeq, listed: false, next: null, empty: 0, scrolls: 0, wrongPage: 0 });
  const found = await findInPage(ctx, at, (e) => {
    const { user, warnings } = profileOf(e);
    return user !== null && sameHandle(user, p.handle) && user.id !== null && USER_ID_PATTERN.test(user.id) ? { user, id: user.id, warnings } : null;
  }, PROFILE_QUERY_WAIT_MS);
  // Outra conta com o mesmo handle no meio do job: não é mais a lista que ele lia.
  if (found === null || (s.userId !== null && s.userId !== found.id)) {
    const code = found === null ? await missingCode(ctx) : ErrorCode.PROFILE_UNAVAILABLE;
    return stopAt(s, code === ErrorCode.NOT_FOUND ? 'not_found' : 'unavailable', code);
  }
  s.userId = found.id;
  s.warnings += found.warnings;
  r.items.push({ kind: 'user', user: found.user });
  const total = r.list === 'followers' ? found.user.followerCount : found.user.followingCount;
  s.shown = total !== null && total >= 0 ? total : null;
  if (closedTo(found.user) && (await status(ctx)).account?.id !== found.id) return stopAt(s, 'private', ErrorCode.PRIVATE);
  const following = found.user.friendship?.following ?? null;
  // O clique ficou sem resposta (o diálogo não abriu): se a conta passou a seguir o perfil, ou deixou de, para tudo.
  if (unanswered && following !== s.following) throw new JobInterrupt(ErrorCode.FOLLOW_CHANGED);
  s.following = following;
  if (s.shown === 0) stopAt(s, 'end');
  // Sem o total não há como conferir o contador antes do clique.
  else if (s.shown === null) stopAt(s, 'no_list', ErrorCode.NO_LIST);
}

async function reopen(r: Run, unanswered = false): Promise<void> {
  const { s } = r;
  if (s.reopens >= CONNECTIONS_MAX_REOPENS) return stopAt(s, 'stalled');
  s.reopens++;
  s.allReopens++;
  await openProfile(r, unanswered);
}

async function status(ctx: StepContext): Promise<IgStatusResult> {
  const st = igStatusResultSchema.safeParse(await ctx.call('ig_status', {}));
  if (!st.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
  return st.data;
}

/** A aba está no perfil? Sem a URL (a extensão não a informou), supõe que sim: o gesto confere na página. */
async function onProfile(r: Run): Promise<boolean> {
  const { url } = await status(r.ctx);
  return url === null || sameDestination(url.toLowerCase(), profileUrl(r.p.handle));
}

/** Abre a lista: a 1ª página que já chegou, senão um clique no contador e a espera. */
async function openTheList(r: Run): Promise<void> {
  const { ctx, s } = r;
  // A página recarregou desde o último passo (job retomado): abrir a lista nela seria um clique perdido.
  if (!(await onProfile(r)) || (await bufferEnd(ctx)).pageId !== s.pageId) return reopen(r);
  const first = (waitMs: number) => findInPage(ctx, { pageId: s.pageId!, afterSeq: s.afterSeq }, (e) => pageIn(r, e), waitMs);
  let page = await first(0);
  if (page === null) {
    let raw: unknown;
    try {
      raw = await ctx.call('connections_open', { handle: r.p.handle, list: r.list, count: s.shown! });
    } catch (err) {
      if (!(err instanceof JobInterrupt)) throw err;
      // Um job que pausou logo depois do clique volta com o diálogo já aberto: uma página limpa antes de dizer que o contador não está lá.
      if (err.code === ErrorCode.NO_LIST) return s.reopens > 0 ? stopAt(s, 'no_list', err.code) : reopen(r);
      // TIMEOUT: o clique pode ter saído sem a lista abrir. Recarregar deixa a página limpa para outra tentativa.
      if (err.code === ErrorCode.WRONG_PAGE || err.code === ErrorCode.TIMEOUT) return reopen(r, err.code === ErrorCode.TIMEOUT);
      throw err;
    }
    const opened = connectionsOpenResultSchema.safeParse(raw);
    if (!opened.success) throw new JobInterrupt(ErrorCode.INVALID_RESPONSE);
    if (opened.data.pageId !== s.pageId) return reopen(r);
    page = await first(CONNECTIONS_WAIT_MS);
    if (page === null) {
      if (!opened.data.visible) throw new JobInterrupt(ErrorCode.TAB_HIDDEN);
      return reopen(r);
    }
  }
  consume(r, page);
}

async function scrollOnce(r: Run): Promise<void> {
  const { ctx, s, p } = r;
  if (!(await onProfile(r))) return reopen(r);
  const before = s.scrolls;
  const spec = { next: { path: listPath(r.list, s.userId!) }, target: CONNECTION_TARGETS[r.list], steps: 1 };
  const out = await scrollList(ctx, s, spec, (e) => pageIn(r, e) !== null, defaultConnectionScrolls(p.limit));
  s.allScrolls += s.scrolls - before;
  if (out.kind === 'page') return consume(r, pageIn(r, out.entry)!);
  if (out.kind === 'reenter') return reopen(r);
  if (out.kind === 'ceiling') return stopAt(s, 'budget');
  if (out.kind === 'budget') throw out.err;
  // Reler do topo gasta o teto do dia: a lista que parou ganha uma chance só.
  if (out.kind === 'stalled') return s.reopens > 0 ? stopAt(s, 'stalled') : reopen(r);
}

/** O que foi lido, no fio e no resumo. */
function readOf(s: Cursor): ConnectionsRead {
  const collected = s.ids.length;
  return {
    shown: s.shown, collected, truncated: s.shown !== null ? collected < s.shown : s.stop === 'limit' ? true : null, limited: s.limited, stop: s.stop, code: s.code,
  };
}

/** A leitura no cursor de um job 'followers' ou 'following' (para connections_list), ou null. */
export function connectionsReadOf(cursor: unknown): ConnectionsRead | null {
  const s = cursorSchema.safeParse(cursor).data;
  return s === undefined ? null : readOf(s);
}

export const isConnectionKind = (type: string): type is ConnectionKind => (CONNECTION_KINDS as readonly string[]).includes(type);

/** O tipo do job é o nome da lista. */
function connectionsJob(list: ConnectionKind): JobType<ConnectionsParams> {
  return {
    type: list,
    paramsSchema: connectionsParamsSchema,
    async step(ctx, job): Promise<StepResult> {
      const p = job.params;
      let s: Cursor = { ...START, ids: [] };
      if (job.cursor !== null && job.cursor !== undefined) {
        const saved = cursorSchema.safeParse(job.cursor);
        if (!saved.success) throw new JobInterrupt(ErrorCode.INTERNAL);
        s = saved.data;
      }
      const r: Run = { ctx, list, p, s, items: [] };
      if (s.userId === null) await openProfile(r);
      else if (!s.listed) await openTheList(r);
      else await scrollOnce(r);
      const { code, ...read } = readOf(s);
      return {
        cursor: s,
        progress: { done: s.ids.length, total: s.shown === null ? null : Math.min(s.shown, p.limit), unit: 'pessoas' },
        items: r.items,
        ...(s.stop !== null
          ? { done: { limit: p.limit, ...read, pages: s.pages, rows: s.rows, scrolls: s.allScrolls, reopens: s.allReopens, warnings: s.warnings, ...(code !== null ? { code } : {}) } }
          : {}),
      };
    },
  };
}

export const followersJob = connectionsJob('followers');
export const followingJob = connectionsJob('following');

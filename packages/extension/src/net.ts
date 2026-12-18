// Captura de rede no service worker, sem APIs do Chrome: pede ao content script da aba do Instagram as respostas que o hook
// capturou (net_responses) ou espera a primeira que case com um filtro (net_wait / waitForResponse).
import {
  ErrorCode, NET_BATCH_MAX_BYTES, PAGE_ID_PATTERN, NET_RESPONSES_DEFAULT_LIMIT, NET_WAIT_DEFAULT_TIMEOUT_MS, netEntrySchema,
  netResponsesParamsSchema, netResponsesResultSchema, netWaitParamsSchema,
} from '@insta/shared';
import type { NetEntry, NetFilter, NetResponsesResult, NetWaitResult } from '@insta/shared';
import { z } from 'zod';
import { NET_LIST, NET_WAIT } from './messages';
import { CONTENT_TIMEOUT_MS, IG_STATUS_BUDGET_MS, isInstagramTabUrl, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

export type NetOutcome<T> = { ok: true; result: T } | { ok: false; error: { code: string; message: string } };

const fail = (code: string, message: string): { ok: false; error: { code: string; message: string } } => ({ ok: false, error: { code, message } });

/** Folga além do prazo da espera para o content script responder (ele responde TIMEOUT sozinho no prazo). */
export const NET_WAIT_GRACE_MS = 2_000;
/** Depois de perder o content script (navegação completa), quanto esperar o da página nova antes de desistir. */
export const NET_RELOAD_GRACE_MS = 10_000;
/** Pausa entre tentativas enquanto a página nova carrega. */
export const NET_RETRY_DELAY_MS = 250;

const waitAnswerSchema = z.union([
  z.object({ ok: z.literal(true), pageId: z.string().regex(PAGE_ID_PATTERN), entry: netEntrySchema }),
  z.object({
    ok: z.literal(false),
    code: z.string().min(1).max(64),
    pageId: z.string().regex(PAGE_ID_PATTERN),
    lastSeq: z.number().int().nonnegative(),
  }),
]);

const unavailable = () =>
  fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');

/** net_responses: lote de respostas capturadas na aba do Instagram, depois do cursor. */
export async function netResponses(api: BrowserApi, params: unknown): Promise<NetOutcome<NetResponsesResult>> {
  const p = netResponsesParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos.');
  const sel = await selectIgTab(api);
  if (!sel.ok) return sel;
  let raw: unknown;
  try {
    raw = await withTimeout(
      api.sendMessage(sel.tab.tab.id, {
        type: NET_LIST,
        ...p.data,
        limit: p.data.limit ?? NET_RESPONSES_DEFAULT_LIMIT,
        maxBytes: p.data.maxBytes ?? NET_BATCH_MAX_BYTES,
      }),
      CONTENT_TIMEOUT_MS,
    );
  } catch {
    return unavailable();
  }
  const r = netResponsesResultSchema.safeParse(raw);
  if (!r.success) return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
  return { ok: true, result: r.data };
}

export interface WaitForResponseOptions {
  timeoutMs: number;
  /** Só entradas com seq > afterSeq. Sem afterSeq: só as que chegarem depois do início da espera. */
  afterSeq?: number;
  /** Página do cursor: se a aba estiver noutra página, o cursor zera. */
  pageId?: string;
  /** Predicado extra (mesmo contexto do service worker): se não casar, a espera continua depois dessa entrada. */
  predicate?: (entry: NetEntry) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  reloadGraceMs?: number;
}

/**
 * Espera, na aba tabId, a primeira resposta capturada que case com o filtro (e com o predicado). O prazo é total.
 * Navegação completa no meio (o content script da página antiga morre): espera o content script da página nova e continua
 * nela, com o cursor zerado (tudo da página nova chegou depois do início da espera). Erros: TIMEOUT no prazo; NO_IG_TAB se a
 * aba fechar ou sair do Instagram; CONTENT_SCRIPT_UNAVAILABLE se nenhum content script responder por reloadGraceMs.
 */
export async function waitForResponse(
  api: BrowserApi,
  tabId: number,
  filter: NetFilter,
  opts: WaitForResponseOptions,
): Promise<NetOutcome<NetWaitResult>> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const grace = opts.reloadGraceMs ?? NET_RELOAD_GRACE_MS;
  const deadline = now() + opts.timeoutMs;
  let afterSeq = opts.afterSeq;
  let pageId = opts.pageId;
  let lostSince: number | undefined;
  const timeout = () => fail(ErrorCode.TIMEOUT, 'Nenhuma resposta capturada casou com o filtro no prazo.');

  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return lostSince !== undefined ? unavailable() : timeout();
    let raw: unknown;
    let hung = false;
    try {
      const pending = api.sendMessage(tabId, {
        type: NET_WAIT,
        filter,
        timeoutMs: Math.max(1, Math.ceil(remaining)),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(pageId !== undefined ? { pageId } : {}),
      });
      raw = await withTimeout(pending, remaining + NET_WAIT_GRACE_MS).catch((err: unknown) => {
        if (err instanceof Error && err.message === 'timeout') hung = true;
        throw err;
      });
    } catch {
      // O content script não respondeu no prazo (travado): TIMEOUT.
      if (hung) return timeout();
      // Sem content script: aba fechada, fora do Instagram, ou página trocando (navegação completa).
      let tab;
      try {
        tab = await api.getTab(tabId);
      } catch {
        tab = undefined;
      }
      if (!tab) return fail(ErrorCode.NO_IG_TAB, 'A aba do Instagram foi fechada durante a espera.');
      if (!isInstagramTabUrl(tab.url)) return fail(ErrorCode.NO_IG_TAB, 'A aba saiu do Instagram durante a espera.');
      lostSince ??= now();
      if (now() - lostSince >= grace) return unavailable();
      // A página nova tem outro pageId: com o pageId da antiga o cursor zera lá. Sem pageId conhecido, desde o começo.
      if (pageId === undefined) afterSeq = 0;
      await sleep(Math.min(NET_RETRY_DELAY_MS, Math.max(0, deadline - now())));
      continue;
    }
    lostSince = undefined;
    const answer = waitAnswerSchema.safeParse(raw);
    if (!answer.success) return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
    const a = answer.data;
    if (!a.ok) {
      if (a.code !== ErrorCode.TIMEOUT) return fail(a.code, 'O content script recusou a espera.');
      // Prazo do content script: tudo até lastSeq já foi olhado; se ainda sobra tempo, continua dali.
      pageId = a.pageId;
      afterSeq = a.lastSeq;
      continue;
    }
    let accepted = true;
    if (opts.predicate) {
      try {
        accepted = opts.predicate(a.entry) === true;
      } catch {
        accepted = false;
      }
    }
    if (accepted) return { ok: true, result: { pageId: a.pageId, entry: a.entry } };
    pageId = a.pageId;
    afterSeq = a.entry.seq;
  }
}

/** net_wait: escolhe a aba (como o ig_status) e espera. timeoutMs conta a escolha da aba. */
export async function netWait(api: BrowserApi, params: unknown, now: () => number = Date.now): Promise<NetOutcome<NetWaitResult>> {
  const p = netWaitParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos.');
  const timeoutMs = p.data.timeoutMs ?? NET_WAIT_DEFAULT_TIMEOUT_MS;
  const start = now();
  const sel = await selectIgTab(api, { budgetMs: Math.min(IG_STATUS_BUDGET_MS, timeoutMs), now });
  if (!sel.ok) return sel;
  return waitForResponse(api, sel.tab.tab.id, p.data.filter, {
    timeoutMs: Math.max(1, timeoutMs - (now() - start)),
    now,
    ...(p.data.afterSeq !== undefined ? { afterSeq: p.data.afterSeq } : {}),
    ...(p.data.pageId !== undefined ? { pageId: p.data.pageId } : {}),
  });
}

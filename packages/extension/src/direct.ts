// Chamada direta no service worker (sessão 2.6), sem APIs do Chrome: os métodos direct_status e direct_call do daemon.
// A página refaz um pedido que ela mesma fez (o modelo, guardado só no hook do main world) com outro alvo; aqui só passa o
// resultado: status, caminho final, mesma origem, content-type e corpo. Toda resposta suspeita é sinal de bloqueio na hora
// (classifyDirectResponse; onSignal liga o bloqueio local e avisa o daemon), sem nova tentativa. Log só com códigos: nunca o
// alvo, a URL ou o corpo.
import {
  CAPTURE_MAX_BODY_CHARS, DIRECT_CALL_TIMEOUT_MS, ErrorCode, classifyDirectResponse, detectBlockInUrl, directCallParamsSchema, directCallResultSchema,
  directStatusResultSchema,
} from '@insta/shared';
import type { BlockCode, BlockSource, DirectAnswer, DirectCallResult, DirectStatusResult } from '@insta/shared';
import { z } from 'zod';
import { DIRECT_HOOK_GRACE_MS, DIRECT_PROBE_MS } from './content-direct';
import type { LocalGuard } from './local-guard';
import { DIRECT_GO, DIRECT_STATUS } from './messages';
import { DIRECT_CONTENT_TYPE_MAX, DIRECT_FINAL_PATH_MAX, DIRECT_REASONS } from './net-validate';
import type { DirectReason, DirectReasons } from './net-validate';
import { CONTENT_TIMEOUT_MS, selectIgTab, withTimeout } from './tabs';
import type { BrowserApi } from './tabs';

export type DirectOutcome<T> = { ok: true; result: T } | { ok: false; error: { code: string; message: string; retryAt?: number } };

const fail = (code: string, message: string, retryAt?: number): { ok: false; error: { code: string; message: string; retryAt?: number } } => ({
  ok: false,
  error: { code, message, ...(retryAt !== undefined ? { retryAt } : {}) },
});

/** Orçamento da escolha da aba (curto: o daemon espera DIRECT_CALL_TIMEOUT_MS + 2 * DIRECT_CALL_MARGIN_MS no total). */
export const DIRECT_SELECT_BUDGET_MS = CONTENT_TIMEOUT_MS;
/** Quanto esperar a resposta de DIRECT_STATUS do content script. */
export const DIRECT_STATUS_WAIT_MS = DIRECT_PROBE_MS + 500;
/** Quanto esperar a resposta de DIRECT_GO: o status de conferência, o prazo do hook, a folga do content script e mais um pouco. */
export const DIRECT_GO_WAIT_MS = DIRECT_PROBE_MS + DIRECT_CALL_TIMEOUT_MS + DIRECT_HOOK_GRACE_MS + 500;

const NOTHING_READY = { post_shortcode: false, media_comments: false };
const both = (r: DirectReason): DirectReasons => ({ post_shortcode: r, media_comments: r });

const reasonSchema = z.enum(DIRECT_REASONS as [DirectReason, ...DirectReason[]]);
const readySchema = z.object({
  ready: directStatusResultSchema.shape.ready,
  // Diagnóstico (só códigos); content script anterior a ele não manda.
  reasons: z.object({ post_shortcode: reasonSchema, media_comments: reasonSchema }).optional(),
});

/**
 * Resultado de direct_status: { ready } do contrato e, só como diagnóstico, reasons por kind (códigos). O schema do daemon
 * (directStatusResultSchema, z.object não estrito) descarta reasons.
 */
export type DirectStatusWithReasons = Omit<DirectStatusResult, 'reasons'> & { reasons: DirectReasons };
const pageFields = {
  status: z.number().int().min(0).max(999),
  finalPath: z.string().startsWith('/').max(DIRECT_FINAL_PATH_MAX).nullable(),
  sameOrigin: z.boolean(),
  contentType: z.string().max(DIRECT_CONTENT_TYPE_MAX).nullable(),
};
/** Resposta do content script a DIRECT_GO (o corpo, no máximo o teto da captura). */
const goAnswerSchema = z.union([
  z.object({ ...pageFields, body: z.string().max(CAPTURE_MAX_BODY_CHARS) }).strict(),
  z.object({ error: z.literal('TOO_LARGE'), ...pageFields }).strict(),
  z.object({ error: z.enum(['NO_TEMPLATE', 'BUSY', 'TIMEOUT', 'FAILED', 'BAD_REQUEST']) }).strict(),
]);

/** Pergunta à aba quais modelos estão vivos (e por quê); null = sem resposta (ou fora do formato). */
async function askReady(api: BrowserApi, tabId: number): Promise<{ ready: DirectStatusResult['ready']; reasons: DirectReasons } | null> {
  try {
    const r = readySchema.safeParse(await withTimeout(api.sendMessage(tabId, { type: DIRECT_STATUS }), DIRECT_STATUS_WAIT_MS));
    if (!r.success) return null;
    const { ready } = r.data;
    // Sem reasons (content script mais velho): deduz do ready.
    const reasons = r.data.reasons ?? { post_shortcode: ready.post_shortcode ? 'ok' : 'none', media_comments: ready.media_comments ? 'ok' : 'none' };
    return { ready, reasons };
  } catch {
    return null;
  }
}

const reasonsLog = (r: DirectReasons) => 'post_shortcode=' + r.post_shortcode + ' media_comments=' + r.media_comments;

export interface DirectOptions {
  /** Guarda local: confere antes de tudo e conta um direct_call logo antes de a página chamar. */
  guard?: LocalGuard;
  /** Sinal de bloqueio (resposta suspeita, aba em /challenge/). */
  onSignal?: (code: BlockCode, source: BlockSource) => void;
  now?: () => number;
}

/**
 * direct_status: { ready } da aba do Instagram. Aba deslogada ou com sinal de bloqueio: nada pronto (a chamada recusaria).
 * Content script sem resposta (ou anterior à 2.6): nada pronto. Não toca no Instagram nem gasta licença.
 */
export async function directStatus(api: BrowserApi, opts: DirectOptions = {}): Promise<DirectOutcome<DirectStatusWithReasons>> {
  const sel = await selectIgTab(api, { budgetMs: DIRECT_SELECT_BUDGET_MS, ...(opts.now ? { now: opts.now } : {}) });
  if (!sel.ok) return sel;
  let result: DirectStatusWithReasons;
  if (sel.status.block || detectBlockInUrl(sel.tab.tab.url)) result = { ready: { ...NOTHING_READY }, reasons: both('blocked') };
  else if (!sel.status.loggedIn) result = { ready: { ...NOTHING_READY }, reasons: both('not_logged_in') };
  else result = (await askReady(api, sel.tab.tab.id)) ?? { ready: { ...NOTHING_READY }, reasons: both('no_hook') };
  api.log?.('direct_status: ' + reasonsLog(result.reasons));
  return { ok: true, result };
}

/**
 * direct_call { kind, target }: a aba do Instagram (logada, sem sinal de bloqueio, fora de /challenge) refaz o modelo do
 * kind com o alvo. Ordem: params; guarda local (só confere); aba; modelo vivo (senão NO_TEMPLATE, nada contado); guarda local
 * (conta); a chamada. Resultado: ok (200 e o corpo JSON), blocked (o sinal, já repassado a onSignal) ou failed (motivo).
 * Erros antes de a página responder: BAD_REQUEST, BLOCKED, LOCAL_CAP, NOT_LOGGED_IN, NO_IG_TAB, NO_TEMPLATE, BUSY, TIMEOUT,
 * CONTENT_SCRIPT_UNAVAILABLE, INVALID_RESPONSE.
 */
export async function directCall(api: BrowserApi, params: unknown, opts: DirectOptions = {}): Promise<DirectOutcome<DirectCallResult>> {
  const p = directCallParamsSchema.safeParse(params ?? {});
  if (!p.success) return fail(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos (kind conhecido e alvo no formato do kind).');
  const { kind, target } = p.data;
  const guardSays = async (count: boolean): Promise<DirectOutcome<never> | null> => {
    if (!opts.guard) return null;
    let d;
    try {
      d = count ? await opts.guard.acquire('direct_call') : await opts.guard.check('direct_call');
    } catch {
      return fail(ErrorCode.INTERNAL, 'A guarda local da extensão não respondeu; nada foi chamado.');
    }
    return d.ok ? null : fail(d.code === 'BLOCKED' ? ErrorCode.BLOCKED : ErrorCode.LOCAL_CAP, d.message, d.retryAt);
  };
  // Rede de segurança: com o bloqueio local ligado ou o teto absoluto batido, nem pergunta à aba.
  const early = await guardSays(false);
  if (early) return early;

  const sel = await selectIgTab(api, { budgetMs: DIRECT_SELECT_BUDGET_MS, ...(opts.now ? { now: opts.now } : {}) });
  if (!sel.ok) return sel;
  const tabId = sel.tab.tab.id;
  // Sinal na aba (aviso na tela ou desafio de segurança): é bloqueio. Não chama, avisa e para.
  const block = sel.status.block ?? (detectBlockInUrl(sel.tab.tab.url) ? { code: 'CHALLENGE_URL' as const, source: 'url' as const } : undefined);
  if (block) {
    opts.onSignal?.(block.code, block.source);
    return fail(ErrorCode.BLOCKED, 'A aba do Instagram mostra um sinal de bloqueio: disjuntor aberto, nada foi chamado.');
  }
  if (!sel.status.loggedIn) return fail(ErrorCode.NOT_LOGGED_IN, 'A aba do Instagram não está logada: nada foi chamado.');

  // Sem modelo vivo: nada é chamado e nada é contado.
  const st = await askReady(api, tabId);
  if (!st || !st.ready[kind]) {
    const why = st ? st.reasons[kind] : 'no_hook';
    api.log?.('direct_call: ' + kind + ' NO_TEMPLATE ' + why);
    return fail(ErrorCode.NO_TEMPLATE, 'A página não tem um modelo vivo desse pedido (' + why + '): use a leitura pela tela.');
  }

  const counted = await guardSays(true);
  if (counted) return counted;

  let raw: unknown;
  try {
    raw = await withTimeout(api.sendMessage(tabId, { type: DIRECT_GO, kind, target }), DIRECT_GO_WAIT_MS);
  } catch (err) {
    if (err instanceof Error && err.message === 'timeout') return fail(ErrorCode.TIMEOUT, 'A chamada direta não respondeu no prazo.');
    return fail(ErrorCode.CONTENT_SCRIPT_UNAVAILABLE, 'O content script da aba do Instagram parou de responder; recarregue a página.');
  }
  const parsed = goAnswerSchema.safeParse(raw);
  if (!parsed.success) return fail(ErrorCode.INVALID_RESPONSE, 'O content script respondeu fora do formato.');
  const a = parsed.data;

  if ('error' in a && a.error !== 'TOO_LARGE') {
    if (a.error !== 'FAILED') api.log?.('direct_call: ' + kind + ' ' + a.error);
    switch (a.error) {
      case 'NO_TEMPLATE':
        return fail(ErrorCode.NO_TEMPLATE, 'O modelo da página venceu antes da chamada: use a leitura pela tela.');
      case 'BUSY':
        return fail(ErrorCode.BUSY, 'Já há uma chamada direta em andamento nesta aba.');
      case 'TIMEOUT':
        return fail(ErrorCode.TIMEOUT, 'A chamada direta não respondeu no prazo (a página abortou o pedido).');
      case 'BAD_REQUEST':
        return fail(ErrorCode.BAD_REQUEST, 'A página recusou o alvo (fora da forma do modelo).');
      default:
        // Erro de rede (status 0): inútil, sem sinal conhecido.
        return finish(api, { outcome: 'failed', kind, status: 0, reason: 'status' });
    }
  }

  const page: DirectAnswer = { status: a.status, finalPath: a.finalPath, sameOrigin: a.sameOrigin, contentType: a.contentType, body: 'body' in a ? a.body : '' };
  // Corpo grande demais: classifica pelo resto (status, caminho, origem, content-type) com um objeto vazio no lugar do corpo.
  const verdict = classifyDirectResponse('body' in a ? page : { ...page, body: '{}' });
  if (verdict.outcome === 'blocked') {
    opts.onSignal?.(verdict.block, 'network');
    return finish(api, { outcome: 'blocked', kind, status: a.status, block: verdict.block });
  }
  if (!('body' in a)) return finish(api, { outcome: 'failed', kind, status: a.status, reason: 'too_large' });
  if (verdict.outcome === 'failed') return finish(api, { outcome: 'failed', kind, status: a.status, reason: verdict.reason });
  return finish(api, { outcome: 'ok', kind, status: 200, body: a.body });
}

/** Confere o resultado contra o contrato e loga só kind, desfecho e código. */
function finish(api: BrowserApi, result: DirectCallResult): DirectOutcome<DirectCallResult> {
  const r = directCallResultSchema.safeParse(result);
  if (!r.success) return fail(ErrorCode.INVALID_RESPONSE, 'Resultado da chamada direta fora do formato.');
  const detail = r.data.outcome === 'blocked' ? ' ' + r.data.block : r.data.outcome === 'failed' ? ' ' + r.data.reason : '';
  api.log?.('direct_call: ' + r.data.kind + ' ' + r.data.outcome + detail + ' (' + r.data.status + ')');
  return { ok: true, result: r.data };
}

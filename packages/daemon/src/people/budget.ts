// O teto próprio do enriquecimento (sessão 4.5): páginas de perfil abertas por jobs 'profile' com params.enrich nas últimas 24 h. É um
// limite A MAIS, dentro do governador: a licença de page_view continua sendo pedida depois, com os tetos dela. O uso sai da auditoria no
// banco, então um reinício do daemon não o zera.
import { ErrorCode, rpcErr } from '@insta/shared';
import type { RpcResponse } from '@insta/shared';
import type { Store } from '../db/store';
import type { GovernorConfig } from '../governor/config';
import { DAY_MS } from '../governor/governor';

/** Nunca acima do orçamento de page_view da config. */
export const enrichCap = (config: GovernorConfig): number => Math.min(config.enrichPerDay, config.classes.page_view.perDay);

/** Quando a janela de 24 h volta a ter vaga, com taken = usadas + reservadas. null = há vaga, ou ela depende de quem está reservado. */
export function nextSlotAt(views: readonly number[], taken: number, cap: number): number | null {
  if (taken < cap) return null;
  const at = views[taken - cap];
  return at === undefined ? null : at + DAY_MS;
}

/** Recusa a página de um job de enriquecimento com o teto cheio: o job espera (waiting) até retry_at e volta sozinho. */
export function enrichDenial(store: Store, config: GovernorConfig, jobId: string | undefined): RpcResponse | null {
  if (jobId === undefined) return null;
  const job = store.getJob(jobId);
  if ((job?.params as { enrich?: unknown } | null | undefined)?.enrich !== true) return null;
  const cap = enrichCap(config);
  const views = store.enrichViewsSince(store.now() - DAY_MS);
  if (views.length < cap) return null;
  const at = nextSlotAt(views, views.length, cap);
  return rpcErr(
    ErrorCode.BUDGET_EXHAUSTED,
    'Teto diário do enriquecimento esgotado (' + views.length + '/' + cap + ')' + (at !== null ? ': tente de novo a partir de ' + new Date(at).toISOString() : '') + '.',
    at !== null ? { retryAt: at } : {},
  );
}

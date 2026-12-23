// A data de criação que o id de uma mídia do Instagram carrega: (pk >> 23) são os milissegundos desde IG_ID_EPOCH_MS. Serve só
// de estimativa para o reel visto na aba Reels, cuja resposta não traz taken_at (posts agendados podem errar por dias): quem usa
// marca a data como estimada e nunca a grava no banco. Puro, sem APIs do Node.

/** Unix ms do instante zero dos ids de mídia do Instagram. */
export const IG_ID_EPOCH_MS = 1314220021721;

const ID_PATTERN = /^\d{1,25}(_\d{1,25})?$/;

/**
 * taken_at estimado (segundos Unix) pelo id da mídia: o pk (a parte antes do "_<dono>" opcional) deslocado 23 bits são os ms desde
 * IG_ID_EPOCH_MS. null quando o id não é só dígitos (com o sufixo "_<dono>" opcional), quando o deslocado dá 0 ou quando o
 * resultado não é um número seguro.
 */
export function takenAtFromPostId(id: string | null | undefined): number | null {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  const shifted = BigInt(id.split('_')[0]!) >> 23n;
  if (shifted === 0n) return null;
  const ms = Number(shifted) + IG_ID_EPOCH_MS;
  if (!Number.isSafeInteger(ms)) return null;
  const s = Math.floor(ms / 1_000);
  return Number.isSafeInteger(s) ? s : null;
}

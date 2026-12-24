// Página de revisão (sessão 6.4): o endereço e o método que a mantém aberta. As rotas dela e o que elas devolvem ficam em packages/daemon/src/review/.
import { z } from 'zod';

/** O caminho da página no daemon. */
export const REVIEW_PATH = '/revisao';
/** Quanto uma abertura vale sem outro aviso, e de quanto em quanto tempo pnpm review avisa. */
export const REVIEW_HOLD_MS = 45_000;
export const REVIEW_HOLD_EVERY_MS = 15_000;

/** holder: quem avisa (um por processo, para fechar um não fechar o outro). on false = fechou. */
export const reviewHoldParamsSchema = z.object({ holder: z.string().regex(/^[0-9a-f]{16}$/), on: z.boolean() }).strict();
export const reviewHoldResultSchema = z.object({ path: z.literal(REVIEW_PATH), ready: z.boolean() });
export type ReviewHoldResult = z.infer<typeof reviewHoldResultSchema>;

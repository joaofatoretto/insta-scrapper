// Os pesos da audiência engajada (sessão 4.2): config.json, chave audience: { "weights": { "comment": 3, "like": 1 } }, parcial ou ausente =
// AUDIENCE_WEIGHTS. Lidos ao subir: fora do formato, ou like não menor que comment, o daemon não sobe (como governor e library).
import { audienceWeightsSchema } from '@insta/shared';
import type { AudienceWeights } from '@insta/shared';
import { z } from 'zod';
import { configPath } from '../governor/config';
import { configFileKey } from '../media/library';

export class AudienceConfigError extends Error {
  override name = 'AudienceConfigError';
}

const fail = (m: string) => new AudienceConfigError(m);
const audienceConfigSchema = z.object({ weights: audienceWeightsSchema.optional() }).strict();

export function loadAudienceWeights(configDir: string): AudienceWeights {
  const r = audienceConfigSchema.safeParse(configFileKey(configDir, 'audience', fail) ?? {});
  if (r.success) return r.data.weights ?? audienceWeightsSchema.parse({});
  throw fail(configPath(configDir) + ': ' + r.error.issues.slice(0, 5).map((i) => ['audience', ...i.path.map(String)].join('.') + ': ' + i.message).join('; '));
}

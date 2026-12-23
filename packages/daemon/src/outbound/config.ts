// Ritmo da digitação (sessão 6.1): config.json, chave outreach: { "typing": { "speed": 1, "typoChance": 0 } }. Lido a cada uso; fora do formato,
// nada é digitado.
import { TYPING_DEFAULTS, outreachConfigSchema } from '@insta/shared';
import type { Typing } from '@insta/shared';
import { configPath } from '../governor/config';
import { configFileKey } from '../media/library';

export class OutreachConfigError extends Error {
  override name = 'OutreachConfigError';
}

const fail = (m: string) => new OutreachConfigError(m);

export function loadTyping(configDir: string): Typing {
  const r = outreachConfigSchema.safeParse(configFileKey(configDir, 'outreach', fail) ?? {});
  if (!r.success) throw fail(configPath(configDir) + ': ' + r.error.issues.slice(0, 5).map((i) => ['outreach', ...i.path.map(String)].join('.') + ': ' + i.message).join('; '));
  return { speed: r.data.typing?.speed ?? TYPING_DEFAULTS.speed, typoChance: r.data.typing?.typoChance ?? TYPING_DEFAULTS.typoChance };
}

// Prazo dos leads frios (sessão 5.1): config.json, chave leads: { "retentionDays": 90 }. Lido a cada uso, então o que vale é sempre o que
// está no arquivo; fora do formato, a retenção não roda.
import { LEAD_RETENTION_DEFAULT_DAYS, leadsConfigSchema } from '@insta/shared';
import { configPath } from '../governor/config';
import { configFileKey } from '../media/library';

export class LeadsConfigError extends Error {
  override name = 'LeadsConfigError';
}

const fail = (m: string) => new LeadsConfigError(m);

export function loadLeadRetentionDays(configDir: string): number {
  const r = leadsConfigSchema.safeParse(configFileKey(configDir, 'leads', fail) ?? {});
  if (r.success) return r.data.retentionDays ?? LEAD_RETENTION_DEFAULT_DAYS;
  throw fail(configPath(configDir) + ': ' + r.error.issues.slice(0, 5).map((i) => ['leads', ...i.path.map(String)].join('.') + ': ' + i.message).join('; '));
}

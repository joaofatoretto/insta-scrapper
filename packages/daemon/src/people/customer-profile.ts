// O perfil de cliente ideal (sessão 4.5): config.json, chave customerProfile, fora do repositório. É lido a cada filtro, então mudar os
// pesos não pede reinício; fora do formato, só a nota deixa de sair (CUSTOMER_PROFILE_INVALID, com o campo e nunca o valor).
import { customerProfileSchema } from '@insta/shared';
import type { CustomerProfile } from '@insta/shared';
import { configPath } from '../governor/config';
import { configFileKey } from '../media/library';

export class CustomerProfileError extends Error {
  override name = 'CustomerProfileError';
}

/** null = não configurado. */
export function loadCustomerProfile(configDir: string): CustomerProfile | null {
  const v = configFileKey(configDir, 'customerProfile', (m) => new CustomerProfileError(m));
  if (v === undefined) return null;
  const r = customerProfileSchema.safeParse(v);
  if (r.success) return r.data;
  const where = r.error.issues.slice(0, 5).map((i) => ['customerProfile', ...i.path.map(String)].join('.') + ' (' + i.code + ')').join('; ');
  throw new CustomerProfileError(configPath(configDir) + ': fora do formato em ' + where);
}

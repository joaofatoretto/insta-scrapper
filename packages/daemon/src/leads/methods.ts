// Método leads_retention do /rpc (sessão 5.1): a retenção dos leads frios, ou a prévia dela. Só contagens na resposta.
import { ErrorCode, LEAD_RETENTION_DEFAULT_DAYS, Method, leadsRetentionParamsSchema, rpcErr, rpcOk } from '@insta/shared';
import { parseParams } from '../methods';
import type { MethodHandler, MethodRegistry } from '../methods';
import { LeadsConfigError } from './config';
import { runRetention } from './retention';

const leadsRetention: MethodHandler = (params, ctx) => {
  const p = parseParams(leadsRetentionParamsSchema, params);
  if (!p.ok) return p.error;
  let days: number;
  try {
    days = ctx.leadRetentionDays?.() ?? LEAD_RETENTION_DEFAULT_DAYS;
  } catch (err) {
    if (err instanceof LeadsConfigError) return rpcErr(ErrorCode.BAD_REQUEST, err.message);
    throw err;
  }
  return rpcOk(runRetention(ctx.store, days, p.data.apply === true));
};

export function registerLeadMethods(registry: MethodRegistry): MethodRegistry {
  return registry.register(Method.leads_retention, leadsRetention);
}

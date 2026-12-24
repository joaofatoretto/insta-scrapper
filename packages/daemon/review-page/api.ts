// Os pedidos da página de revisão ao daemon. O token da sessão fica só aqui, na memória: recarregar a página pede outro.
import type { ReviewOp, ReviewOps } from '../src/review/types';

/** O daemon não respondeu: não se sabe se o pedido chegou a valer. */
export class Offline extends Error {}
/** O daemon está no ar, mas ninguém está com a revisão aberta (o card do Jarvis, ou pnpm review). */
export class Closed extends Error {}

export type Answer<T> = { ok: true; result: T } | { ok: false; code: string; message: string };

const TIMEOUT_MS = 20_000;
let token: string | null = null;

async function post(name: string, body: unknown): Promise<{ status: number; json: any }> {
  try {
    const res = await fetch('/revisao/api/' + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token !== null ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body), credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: res.status, json: await res.json() };
  } catch {
    throw new Offline();
  }
}

async function start(): Promise<void> {
  const { json } = await post('session', {});
  if (json?.ok !== true || typeof json.result?.token !== 'string') throw json?.error?.code === 'REVIEW_CLOSED' ? new Closed() : new Offline();
  token = json.result.token;
}

export async function call<K extends ReviewOp>(op: K, body: ReviewOps[K]['in']): Promise<Answer<ReviewOps[K]['out']>> {
  for (let again = true; ; again = false) {
    if (token === null) await start();
    const { status, json } = await post(op, body);
    // A sessão caiu antes de a operação rodar: outra sessão, e o mesmo pedido uma vez.
    if (status === 401) {
      token = null;
      if (again) continue;
    }
    if (json?.ok === true) return { ok: true, result: json.result };
    if (json?.error?.code === 'REVIEW_CLOSED') {
      token = null;
      throw new Closed();
    }
    return { ok: false, code: json?.error?.code ?? 'INTERNAL', message: json?.error?.message ?? 'O daemon respondeu fora do formato.' };
  }
}

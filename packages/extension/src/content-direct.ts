// Chamada direta no content script (sessão 2.6), sem APIs do Chrome: repassa DIRECT_STATUS e DIRECT_GO do service worker
// ao hook do main world (pelo canal com nonce, net-channel.ts) e devolve a resposta dele, já validada (validateDirectReply).
// Sem resposta do hook (página sem hook, init forjado, hook que não carregou) = nenhum modelo: NO_TEMPLATE, nada é chamado.
// O que volta ao service worker é só o que a página recebeu (status, caminho final, mesma origem, content-type e corpo):
// nunca a URL, cabeçalhos ou o corpo do pedido (eles nem saem do main world). Nada aqui vai para log.
import { DIRECT_CALL_TIMEOUT_MS } from '@insta/shared/constants';
import type { DirectCallKind } from '@insta/shared/constants';
import { DIRECT_GO, DIRECT_STATUS, parseDirectGoRequest } from './messages';
import type { DirectReady, DirectReasons, DirectReply, DirectReplyError, DirectRequest } from './net-validate';

/** Quanto esperar o hook responder um status (ele responde na hora, dentro do mesmo dispatch; sem hook, isto é o custo). */
export const DIRECT_PROBE_MS = 1_500;
/** Folga além do prazo do hook (DIRECT_CALL_TIMEOUT_MS: ele aborta e responde TIMEOUT) para a resposta chegar. */
export const DIRECT_HOOK_GRACE_MS = 1_500;

/** Resposta a DIRECT_STATUS: quais kinds estão prontos e, só como diagnóstico, o motivo de cada um (códigos, nunca valores). */
export interface DirectStatusAnswer {
  ready: DirectReady;
  reasons: DirectReasons;
}

/** Resposta a DIRECT_GO: o que a página recebeu, ou o motivo de não ter (TOO_LARGE vem com status e companhia, sem corpo). */
export type DirectGoAnswer =
  | { status: number; finalPath: string | null; sameOrigin: boolean; contentType: string | null; body: string }
  | { error: 'TOO_LARGE'; status: number; finalPath: string | null; sameOrigin: boolean; contentType: string | null }
  | { error: Exclude<DirectReplyError, 'TOO_LARGE'> | 'BAD_REQUEST' };

const NO_HOOK: DirectStatusAnswer = {
  ready: { post_shortcode: false, media_comments: false },
  reasons: { post_shortcode: 'no_hook', media_comments: 'no_hook' },
};

interface Pending {
  op: DirectRequest['op'];
  resolve: (r: DirectReply | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DirectClientOptions {
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (h: ReturnType<typeof setTimeout>) => void;
}

/** Pedidos ao hook com id e prazo; a resposta (onReply) resolve o pedido do mesmo id e da mesma operação. */
export class DirectClient {
  readonly #send: (req: DirectRequest) => void;
  readonly #pending = new Map<string, Pending>();
  readonly #setTimeout: NonNullable<DirectClientOptions['setTimeout']>;
  readonly #clearTimeout: NonNullable<DirectClientOptions['clearTimeout']>;
  #seq = 0;

  constructor(send: (req: DirectRequest) => void, opts: DirectClientOptions = {}) {
    this.#send = send;
    this.#setTimeout = opts.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimeout = opts.clearTimeout ?? ((h) => clearTimeout(h));
  }

  /** Pedidos esperando resposta (testes e diagnóstico). */
  get pending(): number {
    return this.#pending.size;
  }

  /** Uma resposta do hook (já validada pelo canal). Id desconhecido ou forma que não é da operação pedida: ignorada. */
  onReply(r: DirectReply): void {
    const p = this.#pending.get(r.id);
    if (!p) return;
    if ((p.op === 'status') !== (r.ready !== undefined)) return;
    this.#pending.delete(r.id);
    this.#clearTimeout(p.timer);
    p.resolve(r);
  }

  #request(req: Omit<DirectRequest, 'id'>, timeoutMs: number): Promise<DirectReply | null> {
    const id = 'd' + (++this.#seq).toString(36);
    return new Promise((resolve) => {
      const timer = this.#setTimeout(() => {
        this.#pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.#pending.set(id, { op: req.op, resolve, timer });
      try {
        this.#send({ ...req, id });
      } catch {
        this.#pending.delete(id);
        this.#clearTimeout(timer);
        resolve(null);
      }
    });
  }

  /** Quais modelos estão vivos e por quê; null = o hook não respondeu. */
  async status(): Promise<DirectStatusAnswer | null> {
    const r = await this.#request({ op: 'status' }, DIRECT_PROBE_MS);
    return r?.ready && r.reasons ? { ready: r.ready, reasons: r.reasons } : null;
  }

  /**
   * Refaz o modelo do kind com o alvo. Confere antes (status) que há modelo vivo: sem hook ou sem modelo, NO_TEMPLATE sem
   * pedir nada. Sem resposta no prazo do hook mais a folga: TIMEOUT.
   */
  async go(kind: DirectCallKind, target: string): Promise<DirectGoAnswer> {
    const s = await this.status();
    if (!s || !s.ready[kind]) return { error: 'NO_TEMPLATE' };
    const r = await this.#request({ op: 'call', kind, target }, DIRECT_CALL_TIMEOUT_MS + DIRECT_HOOK_GRACE_MS);
    if (!r) return { error: 'TIMEOUT' };
    if (r.status !== undefined && r.finalPath !== undefined && r.sameOrigin !== undefined && r.contentType !== undefined) {
      const page = { status: r.status, finalPath: r.finalPath, sameOrigin: r.sameOrigin, contentType: r.contentType };
      if (r.error === 'TOO_LARGE') return { error: 'TOO_LARGE', ...page };
      if (r.error === undefined && r.body !== undefined) return { ...page, body: r.body };
    }
    if (r.error !== undefined && r.error !== 'TOO_LARGE') return { error: r.error };
    return { error: 'FAILED' };
  }
}

const structuredCopy = (a: DirectStatusAnswer): DirectStatusAnswer => ({ ready: { ...a.ready }, reasons: { ...a.reasons } });

/**
 * Responde DIRECT_STATUS e DIRECT_GO. undefined = não é mensagem da chamada direta (o content script segue com as outras);
 * senão uma Promise com a resposta (o listener devolve true e chama sendResponse quando ela resolver).
 */
export function answerDirect(client: DirectClient, message: unknown): Promise<DirectStatusAnswer | DirectGoAnswer> | undefined {
  const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
  if (type === DIRECT_STATUS) {
    return client.status().then((s) => s ?? structuredCopy(NO_HOOK));
  }
  if (type === DIRECT_GO) {
    const req = parseDirectGoRequest(message);
    if (!req) return Promise.resolve({ error: 'BAD_REQUEST' });
    return client.go(req.kind, req.target);
  }
  return undefined;
}

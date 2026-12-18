// Respostas do content script às mensagens de captura (NET_LIST, NET_WAIT), sem APIs do Chrome: testável direto.
import type { ErrorCodeValue, NetEntry, NetResponsesResult } from '@insta/shared';
import { NetWaitError } from './capture-buffer';
import type { CaptureBuffer } from './capture-buffer';
import { NET_LIST, NET_WAIT, parseNetListRequest, parseNetWaitRequest } from './messages';

const BAD_REQUEST = 'BAD_REQUEST' satisfies ErrorCodeValue;
const INTERNAL = 'INTERNAL' satisfies ErrorCodeValue;

/** Resposta a NET_WAIT. Sem sucesso, lastSeq diz até onde a página já foi olhada (o próximo cursor). */
export type NetWaitAnswer =
  | { ok: true; pageId: string; entry: NetEntry }
  | { ok: false; code: string; pageId: string; lastSeq: number };

/** Resposta a NET_LIST: o lote, ou erro de formato. */
export type NetListAnswer = NetResponsesResult | { ok: false; code: string };

/**
 * Responde uma mensagem de captura. undefined = não é mensagem de captura (o content script segue com as outras);
 * uma Promise = resposta assíncrona (o listener devolve true e chama sendResponse quando ela resolver).
 */
export function answerNet(buffer: CaptureBuffer, message: unknown): NetListAnswer | Promise<NetWaitAnswer> | undefined {
  const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
  if (type === NET_LIST) {
    const req = parseNetListRequest(message);
    if (!req) return { ok: false, code: BAD_REQUEST };
    return buffer.list(req);
  }
  if (type === NET_WAIT) {
    const req = parseNetWaitRequest(message);
    const fail = (code: string): NetWaitAnswer => ({ ok: false, code, pageId: buffer.pageId, lastSeq: buffer.lastSeq });
    if (!req) return Promise.resolve(fail(BAD_REQUEST));
    return buffer
      .waitFor(req.filter, {
        timeoutMs: req.timeoutMs,
        ...(req.afterSeq !== undefined ? { afterSeq: req.afterSeq } : {}),
        ...(req.pageId !== undefined ? { pageId: req.pageId } : {}),
      })
      .then(
        (entry): NetWaitAnswer => ({ ok: true, pageId: buffer.pageId, entry }),
        (err: unknown) => fail(err instanceof NetWaitError ? err.code : INTERNAL),
      );
  }
  return undefined;
}

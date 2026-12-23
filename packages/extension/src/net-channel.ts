// Canal entre o hook do main world e o content script (mundo isolado), por CustomEvent no document.
// Só strings atravessam os mundos: o detail é sempre texto (o nonce, ou JSON { nonce, entry } / { nonce, skipped } /
// { nonce, direct }, e os pedidos de chamada direta).
//
// Aperto de mão (cobre as duas ordens de injeção):
// - o hook, ao instalar, despacha HOOK_HELLO_EVENT e passa a escutar HOOK_INIT_EVENT;
// - o content script despacha HOOK_INIT_EVENT com o nonce logo ao iniciar e de novo a cada HOOK_HELLO_EVENT.
// Depois do init, cada captura vai num evento cujo NOME deriva do nonce; o content script só aceita esse nome, com o
// nonce certo e uma entrada que passe no validador estrito. Antes do init, o hook guarda poucas capturas e entrega no init.
//
// Um init posterior substitui o anterior: um content script reinjetado depois de recarregar a extensão volta a receber.
// Trade-off: um script da página que despachasse um init próprio redirecionaria a captura para ele (a página leria as
// próprias respostas, que já são dela), mas não injeta nada no buffer sem o nonce do content script.
// O nonce não vaza para a página:
// - os ouvintes ficam no window, em captura, registrados em document_start (antes dos scripts da página) e param a
//   propagação: ouvintes da página registrados depois não veem hello, init nem capturas (uma página que despache hello
//   faz o content script reenviar o init, que só o hook recebe);
// - o lado do hook não chama nada que a página possa trocar: o nonce é conferido com RegExp.prototype.exec capturado
//   (intrinsics.ts), o init dos eventos tem protótipo nulo (getters de bubbles/detail em Object.prototype não o veem), o
//   JSON das mensagens é montado por concatenação (nada de toJSON) e a fila antes do init não usa métodos de Array.
// Resta um caso: um content script reinjetado tarde (depois de um reload da extensão) despacha o init com a página já
// rodando; aí um ouvinte da página registrado antes dele poderia ler o nonce. O dano possível é a página pôr dados falsos
// no buffer, e ela já é a fonte dos dados (conteúdo não confiável de todo jeito).
//
// Chamada direta (sessão 2.6): o content script manda pedidos ao hook num evento cujo nome deriva do nonce (callEventName),
// que o hook só passa a escutar depois do init (antes dele o nome não existe; a página não o conhece); o hook responde no
// evento de dados, { nonce, direct }. Os dois lados validam estrito: parseDirectRequest no hook (só intrínsecos, chaves
// conhecidas, propriedades de dados), validateDirectReply no content script. A resposta é montada campo a campo (directJson)
// e nunca leva URL, cabeçalhos nem o corpo do pedido; uma grande demais para o canal vira TOO_LARGE sem corpo. Um init novo
// troca o nonce e só o nonce em vigor é atendido (um content script órfão não chama nada).
// Trade-off: um init forjado pela página faria o hook atender pedidos dela; ela só refaria pedidos que ela mesma fez (com os
// próprios tokens) e leria respostas que já pode buscar sozinha. O nosso content script, sem resposta, cai em NO_TEMPLATE.
import { CAPTURE_MAX_ENTRY_BYTES } from '@insta/shared/constants';
import type { NetRequestNames } from '@insta/shared';
import {
  apply, createNull, getOwnPropertyDescriptor, hasOwn, isArray, jsonParse, jsonStringify, objectKeys, reTest,
} from './intrinsics';
import type { DirectHandler } from './net-hook';
import { DIRECT_ID_PATTERN, validateCapturedResponse, validateDirectReply } from './net-validate';
import type { CapturedResponse, DirectReply, DirectRequest } from './net-validate';

export const HOOK_HELLO_EVENT = 'insta-hook-hello';
export const HOOK_INIT_EVENT = 'insta-hook-init';
/** Nonce: 128 bits em hex. */
export const NONCE_PATTERN = /^[0-9a-f]{32}$/;
/** Nome do evento das capturas, derivado do nonce. */
export function dataEventName(nonce: string): string {
  return 'insta-' + nonce;
}
/** Nome do evento dos pedidos de chamada direta (content script -> hook), derivado do nonce (sessão 2.6). */
export function callEventName(nonce: string): string {
  return 'insta-call-' + nonce;
}
/** Tamanho máximo de um pedido de chamada direta (o hook nem lê um maior). */
export const DIRECT_REQUEST_MAX_CHARS = 512;
/** Capturas guardadas pelo hook antes do init (quantidade e caracteres). */
export const PENDING_MAX_ENTRIES = 20;
export const PENDING_MAX_CHARS = 8 * 1024 * 1024;

/** O pedaço do window que o canal usa (o do main world no hook; o do mundo isolado no content script). */
export interface ChannelWindow {
  document: object;
  EventTarget: { prototype: object };
  CustomEvent: new (type: string, init?: { detail?: unknown }) => object;
  Event: { prototype: object };
}

type AnyFn = (...args: unknown[]) => unknown;

function own(proto: object, key: string): AnyFn {
  for (let o: object | null = proto; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return (d.get ?? d.value) as AnyFn;
  }
  throw new Error('sem ' + key);
}

/** Funções do DOM capturadas na criação do canal (no hook, antes de qualquer script da página poder trocá-las). */
function domNatives(win: ChannelWindow) {
  return {
    addEventListener: own(win.EventTarget.prototype, 'addEventListener'),
    dispatchEvent: own(win.EventTarget.prototype, 'dispatchEvent'),
    stopImmediatePropagation: own(win.Event.prototype, 'stopImmediatePropagation'),
    detail: own(win.CustomEvent.prototype, 'detail'),
    CustomEvent: win.CustomEvent,
  };
}

/** Init de evento com protótipo nulo: a conversão do dicionário não passa por getters da página em Object.prototype. */
function eventInit(detail: string): { detail: string } {
  const init = createNull<{ detail: string }>();
  init.detail = detail;
  return init;
}

const str = (s: string): string => jsonStringify(s);

/** JSON de uma lista de nomes, por índice (nada do iterador nem de métodos de Array da página). */
function namesJson(a: readonly string[]): string {
  let s = '[';
  for (let i = 0; i < a.length; i++) s += (i > 0 ? ',' : '') + str(a[i]!);
  return s + ']';
}

/** JSON dos nomes do pedido (sessão 2.6). */
function requestJson(r: NetRequestNames): string {
  return (
    '{"headers":' + namesJson(r.headers) +
    (r.fields !== undefined ? ',"fields":' + namesJson(r.fields) : '') +
    (r.variables !== undefined ? ',"variables":' + namesJson(r.variables) : '') +
    '}'
  );
}

/**
 * JSON de uma captura, montado campo a campo (nada de JSON.stringify em objeto: ele procuraria toJSON, inclusive em
 * Object.prototype). Só strings passam por JSON.stringify (strings não têm toJSON).
 */
export function entryJson(r: CapturedResponse): string {
  return (
    '{"kind":' + str(r.kind) +
    ',"method":' + str(r.method) +
    ',"url":' + str(r.url) +
    ',"status":' + r.status +
    (typeof r.docId === 'string' ? ',"docId":' + str(r.docId) : '') +
    (typeof r.friendlyName === 'string' ? ',"friendlyName":' + str(r.friendlyName) : '') +
    ',"startedAt":' + r.startedAt +
    ',"endedAt":' + r.endedAt +
    ',"body":' + str(r.body) +
    (typeof r.targetId === 'string' ? ',"targetId":' + str(r.targetId) : '') +
    (r.request !== undefined && r.request !== null ? ',"request":' + requestJson(r.request) : '') +
    '}'
  );
}

/** JSON de uma resposta do hook à chamada direta, campo a campo como entryJson (booleanos e números viram texto direto). */
export function directJson(r: DirectReply): string {
  let s = '{"id":' + str(r.id);
  const ready = r.ready;
  if (ready !== undefined) {
    s += ',"ready":{"post_shortcode":' + (ready.post_shortcode === true) + ',"media_comments":' + (ready.media_comments === true) + '}';
  }
  const reasons = r.reasons;
  if (reasons !== undefined) {
    s += ',"reasons":{"post_shortcode":' + str(reasons.post_shortcode) + ',"media_comments":' + str(reasons.media_comments) + '}';
  }
  if (r.error !== undefined) s += ',"error":' + str(r.error);
  if (typeof r.status === 'number') {
    s +=
      ',"status":' + r.status +
      ',"finalPath":' + (typeof r.finalPath === 'string' ? str(r.finalPath) : 'null') +
      ',"sameOrigin":' + (r.sameOrigin === true) +
      ',"contentType":' + (typeof r.contentType === 'string' ? str(r.contentType) : 'null');
  }
  if (r.body !== undefined) s += ',"body":' + str(r.body);
  return s + '}';
}

/** Lê uma propriedade própria de dados (sem getters da página nem Object.prototype). */
function ownData(obj: object, key: string): unknown {
  const d = getOwnPropertyDescriptor(obj, key);
  return d && hasOwn(d, 'value') ? d.value : undefined;
}

/**
 * Pedido de chamada direta recebido pelo hook: JSON { nonce, op: 'status', id } ou { nonce, op: 'call', id, kind, target },
 * só essas chaves, com o nonce deste canal. Usa só intrínsecos (roda no main world). Devolve um objeto de protótipo nulo, ou null.
 */
export function parseDirectRequest(detail: unknown, nonce: string): DirectRequest | null {
  if (typeof detail !== 'string' || detail.length > DIRECT_REQUEST_MAX_CHARS) return null;
  let m: unknown;
  try {
    m = jsonParse(detail);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null || isArray(m)) return null;
  const keys = objectKeys(m);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k !== 'nonce' && k !== 'op' && k !== 'id' && k !== 'kind' && k !== 'target') return null;
  }
  if (ownData(m, 'nonce') !== nonce) return null;
  const id = ownData(m, 'id');
  if (typeof id !== 'string' || !reTest(DIRECT_ID_PATTERN, id)) return null;
  const op = ownData(m, 'op');
  const req = createNull<DirectRequest>();
  req.id = id;
  if (op === 'status' && keys.length === 3) {
    req.op = 'status';
    return req;
  }
  const kind = ownData(m, 'kind');
  const target = ownData(m, 'target');
  if (op === 'call' && keys.length === 5 && (kind === 'post_shortcode' || kind === 'media_comments') && typeof target === 'string' && target.length <= 80) {
    req.op = 'call';
    req.kind = kind;
    req.target = target;
    return req;
  }
  return null;
}

interface QueueNode {
  json: string;
  next: QueueNode | null;
}

export interface HookChannel {
  /** Manda uma captura (ou guarda até o init). */
  send(response: CapturedResponse): void;
  /** Avisa que o hook pulou uma resposta. */
  skipped(): void;
  /** Liga os pedidos de chamada direta (sessão 2.6) ao hook. Sem isto, os pedidos ficam sem resposta. */
  setDirect(handler: DirectHandler): void;
}

/** Lado do hook (main world). Nada aqui chama métodos que a página possa trocar (ver o cabeçalho). */
export function startHookChannel(win: ChannelWindow): HookChannel {
  const n = domNatives(win);
  const doc = win.document;
  let nonce: string | null = null;
  // Fila antes do init: lista ligada de nós sem protótipo (Array.prototype.push/shift/iterador da página não entram).
  let head: QueueNode | null = null;
  let tail: QueueNode | null = null;
  let pendingCount = 0;
  let pendingChars = 0;
  let pendingSkipped = 0;
  let direct: DirectHandler | null = null;
  /** Nonces com ouvinte de pedidos já registrado (um init repetido com o mesmo nonce não registra de novo). */
  const listening = createNull<Record<string, true>>();

  const dispatch = (type: string, detail: string) => {
    apply(n.dispatchEvent, doc, [new n.CustomEvent(type, eventInit(detail))]);
  };
  const emitEntry = (json: string) => {
    if (nonce !== null) dispatch(dataEventName(nonce), '{"nonce":"' + nonce + '","entry":' + json + '}');
  };
  const emitSkipped = (count: number) => {
    if (nonce !== null) dispatch(dataEventName(nonce), '{"nonce":"' + nonce + '","skipped":' + count + '}');
  };
  const flush = () => {
    let node = head;
    head = tail = null;
    pendingCount = pendingChars = 0;
    for (; node !== null; node = node.next) emitEntry(node.json);
    if (pendingSkipped > 0) emitSkipped(pendingSkipped);
    pendingSkipped = 0;
  };

  /** Resposta à chamada direta: no evento de dados do nonce do pedido; grande demais para o canal vira TOO_LARGE sem corpo. */
  const replyDirect = (forNonce: string, r: DirectReply) => {
    let json = directJson(r);
    if (json.length > CAPTURE_MAX_ENTRY_BYTES && r.body !== undefined) {
      const small = createNull<DirectReply>();
      small.id = r.id;
      small.error = 'TOO_LARGE';
      small.status = r.status;
      small.finalPath = r.finalPath;
      small.sameOrigin = r.sameOrigin;
      small.contentType = r.contentType;
      json = directJson(small);
    }
    dispatch(dataEventName(forNonce), '{"nonce":"' + forNonce + '","direct":' + json + '}');
  };
  /**
   * Pedidos de chamada direta: um ouvinte por nonce, registrado só depois do init (o nome do evento deriva do nonce, que a
   * página não conhece); só o nonce em vigor é atendido (um content script órfão não chama nada).
   */
  const listenCalls = (forNonce: string) => {
    if (hasOwn(listening, forNonce)) return;
    listening[forNonce] = true;
    apply(n.addEventListener, win, [
      callEventName(forNonce),
      (ev: object) => {
        try {
          apply(n.stopImmediatePropagation, ev, []);
          if (forNonce !== nonce || direct === null) return;
          const req = parseDirectRequest(apply(n.detail, ev, []), forNonce);
          if (req === null) return;
          direct(req, (r) => {
            try {
              replyDirect(forNonce, r);
            } catch {
              // Nunca quebra a página.
            }
          });
        } catch {
          // Nunca quebra a página.
        }
      },
      true,
    ]);
  };

  apply(n.addEventListener, win, [
    HOOK_INIT_EVENT,
    (ev: object) => {
      try {
        apply(n.stopImmediatePropagation, ev, []);
        const detail = apply(n.detail, ev, []);
        if (typeof detail !== 'string' || !reTest(NONCE_PATTERN, detail)) return;
        nonce = detail;
        listenCalls(detail);
        flush();
      } catch {
        // Nunca quebra a página.
      }
    },
    true,
  ]);
  dispatch(HOOK_HELLO_EVENT, '');

  return {
    send(response) {
      const json = entryJson(response);
      if (nonce !== null) return emitEntry(json);
      const node = createNull<QueueNode>();
      node.json = json;
      node.next = null;
      if (tail) tail.next = node;
      else head = node;
      tail = node;
      pendingCount++;
      pendingChars += json.length;
      while (head !== null && (pendingCount > PENDING_MAX_ENTRIES || pendingChars > PENDING_MAX_CHARS)) {
        pendingChars -= head.json.length;
        pendingCount--;
        pendingSkipped++;
        head = head.next;
        if (head === null) tail = null;
      }
    },
    skipped() {
      if (nonce !== null) emitSkipped(1);
      else pendingSkipped++;
    },
    setDirect(handler) {
      direct = handler;
    },
  };
}

export interface ContentChannelOptions {
  nonce: string;
  /** Origem aceita nas URLs das capturas (https://www.instagram.com). */
  origin: string;
  onResponse(response: CapturedResponse): void;
  onSkipped(count: number): void;
  onInvalid(): void;
  /** Mensagem grande demais (nem chega a ser lida). */
  onTooLarge(): void;
  /** Tamanho máximo do detail aceito, em caracteres. */
  maxDetailChars?: number;
  /** Resposta do hook a um pedido de chamada direta (sessão 2.6), já validada. */
  onDirect?(reply: DirectReply): void;
}

export interface ContentChannel {
  sendInit(): void;
  /** Manda um pedido de chamada direta ao hook (sessão 2.6); a resposta chega em onDirect. */
  sendDirect(req: DirectRequest): void;
}

/** Lado do content script (mundo isolado, document_start). Devolve sendInit (o canal já mandou o primeiro) e sendDirect. */
export function startContentChannel(win: ChannelWindow, opts: ContentChannelOptions): ContentChannel {
  if (!NONCE_PATTERN.test(opts.nonce)) throw new Error('nonce inválido');
  const n = domNatives(win);
  const maxDetail = opts.maxDetailChars ?? CAPTURE_MAX_ENTRY_BYTES + 1024;
  const sendInit = () => {
    apply(n.dispatchEvent, win.document, [new n.CustomEvent(HOOK_INIT_EVENT, eventInit(opts.nonce))]);
  };
  apply(n.addEventListener, win, [
    HOOK_HELLO_EVENT,
    (ev: object) => {
      apply(n.stopImmediatePropagation, ev, []);
      sendInit();
    },
    true,
  ]);
  apply(n.addEventListener, win, [
    dataEventName(opts.nonce),
    (ev: object) => {
      apply(n.stopImmediatePropagation, ev, []);
      const detail = apply(n.detail, ev, []);
      if (typeof detail !== 'string') return opts.onInvalid();
      if (detail.length > maxDetail) return opts.onTooLarge();
      let msg: unknown;
      try {
        msg = JSON.parse(detail);
      } catch {
        return opts.onInvalid();
      }
      if (typeof msg !== 'object' || msg === null || (msg as { nonce?: unknown }).nonce !== opts.nonce) return opts.onInvalid();
      const m = msg as { entry?: unknown; skipped?: unknown; direct?: unknown };
      const has = (k: string) => Object.hasOwn(m, k);
      if (has('entry') && !has('skipped') && !has('direct')) {
        const r = validateCapturedResponse(m.entry, opts.origin);
        return r ? opts.onResponse(r) : opts.onInvalid();
      }
      if (has('skipped') && !has('entry') && !has('direct') && typeof m.skipped === 'number' && Number.isInteger(m.skipped) && m.skipped > 0 && m.skipped <= 1_000_000) {
        return opts.onSkipped(m.skipped);
      }
      if (has('direct') && !has('entry') && !has('skipped') && opts.onDirect) {
        const r = validateDirectReply(m.direct);
        return r ? opts.onDirect(r) : opts.onInvalid();
      }
      return opts.onInvalid();
    },
    true,
  ]);
  const sendDirect = (req: DirectRequest) => {
    const msg = req.op === 'call' ? { nonce: opts.nonce, op: 'call', id: req.id, kind: req.kind, target: req.target } : { nonce: opts.nonce, op: 'status', id: req.id };
    apply(n.dispatchEvent, win.document, [new n.CustomEvent(callEventName(opts.nonce), eventInit(JSON.stringify(msg)))]);
  };
  sendInit();
  return { sendInit, sendDirect };
}

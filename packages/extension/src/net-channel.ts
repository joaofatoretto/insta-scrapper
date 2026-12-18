// Canal entre o hook do main world e o content script (mundo isolado), por CustomEvent no document.
// Só strings atravessam os mundos: o detail é sempre texto (o nonce, ou JSON { nonce, entry } / { nonce, skipped }).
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
import { CAPTURE_MAX_ENTRY_BYTES } from '@insta/shared/constants';
import { apply, createNull, jsonStringify, reTest } from './intrinsics';
import { validateCapturedResponse } from './net-validate';
import type { CapturedResponse } from './net-validate';

export const HOOK_HELLO_EVENT = 'insta-hook-hello';
export const HOOK_INIT_EVENT = 'insta-hook-init';
/** Nonce: 128 bits em hex. */
export const NONCE_PATTERN = /^[0-9a-f]{32}$/;
/** Nome do evento das capturas, derivado do nonce. */
export function dataEventName(nonce: string): string {
  return 'insta-' + nonce;
}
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
    '}'
  );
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

  apply(n.addEventListener, win, [
    HOOK_INIT_EVENT,
    (ev: object) => {
      try {
        apply(n.stopImmediatePropagation, ev, []);
        const detail = apply(n.detail, ev, []);
        if (typeof detail !== 'string' || !reTest(NONCE_PATTERN, detail)) return;
        nonce = detail;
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
}

/** Lado do content script (mundo isolado, document_start). Devolve sendInit (o canal já mandou o primeiro). */
export function startContentChannel(win: ChannelWindow, opts: ContentChannelOptions): { sendInit(): void } {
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
      const m = msg as { entry?: unknown; skipped?: unknown };
      if ('entry' in m && !('skipped' in m)) {
        const r = validateCapturedResponse(m.entry, opts.origin);
        return r ? opts.onResponse(r) : opts.onInvalid();
      }
      if ('skipped' in m && !('entry' in m) && typeof m.skipped === 'number' && Number.isInteger(m.skipped) && m.skipped > 0 && m.skipped <= 1_000_000) {
        return opts.onSkipped(m.skipped);
      }
      return opts.onInvalid();
    },
    true,
  ]);
  sendInit();
  return { sendInit };
}

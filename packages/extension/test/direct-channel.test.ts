// Canal da chamada direta (sessão 2.6): pedidos content script -> hook num evento derivado do nonce, respostas no evento de
// dados; validação estrita dos dois lados; JSON montado campo a campo. jsdom; dados inventados.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { CAPTURE_MAX_ENTRY_BYTES } from '@insta/shared/constants';
import { CaptureBuffer } from '../src/capture-buffer';
import {
  HOOK_INIT_EVENT, callEventName, dataEventName, directJson, entryJson, parseDirectRequest, startContentChannel, startHookChannel,
} from '../src/net-channel';
import type { ChannelWindow } from '../src/net-channel';
import type { DirectReply, DirectRequest } from '../src/net-validate';

const ORIGIN = 'https://www.instagram.com';
const NONCE = '0123456789abcdef0123456789abcdef';
const NONCE2 = 'fedcba9876543210fedcba9876543210';

function page() {
  return new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: ORIGIN + '/' }).window as unknown as Window & typeof globalThis;
}

function content(win: ChannelWindow, nonce = NONCE) {
  const buffer = new CaptureBuffer({ pageId: 'c'.repeat(32) });
  const replies: DirectReply[] = [];
  const ch = startContentChannel(win, {
    nonce,
    origin: ORIGIN,
    onResponse: (r) => void buffer.push(r),
    onSkipped: (k) => buffer.noteSkipped(k),
    onInvalid: () => buffer.noteInvalid(),
    onTooLarge: () => buffer.noteRejected(),
    onDirect: (r) => replies.push(r),
    maxDetailChars: CAPTURE_MAX_ENTRY_BYTES + 1024,
  });
  return { buffer, replies, ch };
}

/** Hook com um handler que registra os pedidos e responde com o que reply devolver. */
function hook(win: ChannelWindow, reply: (req: DirectRequest) => DirectReply = (req) => ({ id: req.id, ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'none' } })) {
  const ch = startHookChannel(win);
  const got: DirectRequest[] = [];
  ch.setDirect((req, send) => {
    got.push(req);
    send(reply(req));
  });
  return { ch, got };
}

describe('pedidos e respostas da chamada direta pelo canal', () => {
  it('status e call vão e voltam (content script primeiro ou hook primeiro); o pedido chega com protótipo nulo', () => {
    for (const hookFirst of [false, true]) {
      const win = page();
      let h!: ReturnType<typeof hook>;
      if (hookFirst) h = hook(win);
      const c = content(win);
      if (!hookFirst) h = hook(win);
      c.ch.sendDirect({ op: 'status', id: 'd1' });
      c.ch.sendDirect({ op: 'call', id: 'd2', kind: 'media_comments', target: '1_2' });
      expect(h.got).toEqual([{ op: 'status', id: 'd1' }, { op: 'call', id: 'd2', kind: 'media_comments', target: '1_2' }]);
      expect(Object.getPrototypeOf(h.got[0])).toBeNull();
      expect(c.replies).toEqual([
        { id: 'd1', ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'none' } },
        { id: 'd2', ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'none' } },
      ]);
      expect(c.buffer.list().entries).toEqual([]);
    }
  });

  it('sem setDirect no hook: o pedido fica sem resposta (o content script cai no prazo)', () => {
    const win = page();
    const c = content(win);
    startHookChannel(win);
    c.ch.sendDirect({ op: 'status', id: 'd1' });
    expect(c.replies).toEqual([]);
  });

  it('nonce antigo (content script órfão depois de um init novo) não chama nada; o novo chama', () => {
    const win = page();
    const old = content(win, NONCE);
    const h = hook(win);
    const fresh = content(win, NONCE2);
    old.ch.sendDirect({ op: 'status', id: 'd1' });
    expect(h.got).toEqual([]);
    fresh.ch.sendDirect({ op: 'status', id: 'd2' });
    expect(h.got.map((r) => r.id)).toEqual(['d2']);
    expect(fresh.replies.map((r) => r.id)).toEqual(['d2']);
    expect(old.replies).toEqual([]);
  });

  it('init repetido com o mesmo nonce não duplica o atendimento', () => {
    const win = page();
    const c = content(win);
    const h = hook(win);
    c.ch.sendInit();
    c.ch.sendInit();
    c.ch.sendDirect({ op: 'status', id: 'd1' });
    expect(h.got).toHaveLength(1);
    expect(c.replies).toHaveLength(1);
  });

  it('pedidos forjados ou fora do formato no evento certo não chegam ao handler', () => {
    const win = page();
    content(win);
    const h = hook(win);
    const fire = (detail: unknown, name = callEventName(NONCE)) => win.document.dispatchEvent(new win.CustomEvent(name, { detail }));
    fire(JSON.stringify({ nonce: NONCE2, op: 'status', id: 'd1' }));
    fire(JSON.stringify({ op: 'status', id: 'd1' }));
    fire(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd1', extra: 1 }));
    fire(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd-1' }));
    fire(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd1', kind: 'post_shortcode' }));
    fire(JSON.stringify({ nonce: NONCE, op: 'call', id: 'd1', kind: 'media_info', target: '1' }));
    fire(JSON.stringify({ nonce: NONCE, op: 'call', id: 'd1', kind: 'post_shortcode' }));
    fire(JSON.stringify({ nonce: NONCE, op: 'call', id: 'd1', kind: 'post_shortcode', target: 'x'.repeat(81) }));
    fire(JSON.stringify({ nonce: NONCE, op: 'apagar', id: 'd1' }));
    fire({ nonce: NONCE, op: 'status', id: 'd1' });
    fire('{nao json');
    fire(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd1' }) + ' '.repeat(600));
    fire(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd1' }), callEventName(NONCE2));
    expect(h.got).toEqual([]);
    fire(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd1' }));
    expect(h.got).toHaveLength(1);
  });

  it('parseDirectRequest ignora getters em Object.prototype e chaves herdadas', () => {
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, 'target', { configurable: true, get: () => 'HERDADO' });
    try {
      expect(parseDirectRequest(JSON.stringify({ nonce: NONCE, op: 'call', id: 'd1', kind: 'post_shortcode' }), NONCE)).toBeNull();
      expect(parseDirectRequest(JSON.stringify({ nonce: NONCE, op: 'status', id: 'd1' }), NONCE)).toEqual({ op: 'status', id: 'd1' });
    } finally {
      delete proto.target;
    }
  });

  it('ouvintes da página (registrados depois) não veem os pedidos nem as respostas', () => {
    const win = page();
    const c = content(win);
    hook(win);
    const seen: string[] = [];
    for (const target of [win, win.document]) {
      for (const type of [callEventName(NONCE), dataEventName(NONCE), HOOK_INIT_EVENT]) {
        target.addEventListener(type, () => seen.push(type), true);
        target.addEventListener(type, () => seen.push(type), false);
      }
    }
    c.ch.sendDirect({ op: 'call', id: 'd1', kind: 'post_shortcode', target: 'EXEMPLO01' });
    expect(c.replies).toHaveLength(1);
    expect(seen).toEqual([]);
  });

  it('resposta fora do formato conta como inválida e não chega a onDirect', () => {
    const win = page();
    const c = content(win);
    const fire = (direct: unknown) =>
      win.document.dispatchEvent(new win.CustomEvent(dataEventName(NONCE), { detail: JSON.stringify({ nonce: NONCE, direct }) }));
    fire({ id: 'd1', ready: { post_shortcode: true } });
    fire({ id: 'd1', ready: { post_shortcode: true, media_comments: 'sim' } });
    fire({ id: 'd1', error: 'INVENTADO' });
    fire({ id: 'd1', status: 200, finalPath: '/x', sameOrigin: true, contentType: null });
    fire({ id: 'd1', status: 200, finalPath: '/x', sameOrigin: true, contentType: null, body: '{}', url: ORIGIN + '/x' });
    fire({ id: 'd1', status: 200, finalPath: '/x', sameOrigin: true, contentType: null, body: '{}', headers: ['x'] });
    fire({ id: 'd1', error: 'TOO_LARGE', status: 200, finalPath: '/x', sameOrigin: true, contentType: null, body: '{}' });
    fire({ id: 'd 1', ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'ok' } });
    fire({ id: 'd1', ready: { post_shortcode: true, media_comments: true } });
    fire({ id: 'd1', ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'outro' } });
    fire({ id: 'd1', ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'nonce_varies' } });
    win.document.dispatchEvent(new win.CustomEvent(dataEventName(NONCE), {
      detail: JSON.stringify({ nonce: NONCE, direct: { id: 'd1', error: 'BUSY' }, skipped: 1 }),
    }));
    expect(c.replies).toEqual([]);
    expect(c.buffer.stats().invalid).toBe(12);
    fire({ id: 'd1', error: 'BUSY' });
    expect(c.replies).toEqual([{ id: 'd1', error: 'BUSY' }]);
  });

  it('resposta grande demais para o canal vira TOO_LARGE sem corpo (com status e companhia)', () => {
    const win = page();
    const c = content(win);
    hook(win, (req) => ({ id: req.id, status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json', body: '"'.repeat(CAPTURE_MAX_ENTRY_BYTES / 2 + 10) }));
    c.ch.sendDirect({ op: 'call', id: 'd1', kind: 'post_shortcode', target: 'EXEMPLO01' });
    expect(c.replies).toEqual([{ id: 'd1', error: 'TOO_LARGE', status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json' }]);
  });
});

describe('JSON montado campo a campo', () => {
  it('directJson = JSON.stringify para cada forma de resposta (aspas, barras, Unicode, null)', () => {
    const shapes: DirectReply[] = [
      { id: 'd1', ready: { post_shortcode: false, media_comments: true }, reasons: { post_shortcode: 'nonce_unseen', media_comments: 'ok' } },
      { id: 'd2', error: 'NO_TEMPLATE' },
      { id: 'd3', error: 'TOO_LARGE', status: 200, finalPath: null, sameOrigin: false, contentType: null },
      { id: 'd4', status: 403, finalPath: '/api/graphql', sameOrigin: true, contentType: 'text/html', body: 'a"b' + String.fromCharCode(92) + 'ç😀' + String.fromCharCode(10) },
    ];
    for (const r of shapes) {
      expect(JSON.parse(directJson(r))).toEqual(r);
      expect(JSON.parse(directJson(Object.assign(Object.create(null), r) as DirectReply))).toEqual(r);
    }
  });

  it('entryJson leva os nomes do pedido (e só eles) como JSON.stringify', () => {
    const base = { kind: 'xhr' as const, method: 'POST', url: ORIGIN + '/api/graphql', status: 200, startedAt: 1, endedAt: 2, body: '{}' };
    const withNames = { ...base, request: { headers: ['content-type', 'x-csrftoken'], fields: ['av', 'variables'], variables: ['shortcode'] } };
    const headersOnly = { ...base, request: { headers: [] } };
    for (const r of [base, withNames, headersOnly]) expect(JSON.parse(entryJson(r))).toEqual(r);
  });
});

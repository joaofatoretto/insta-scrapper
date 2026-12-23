import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { CaptureBuffer } from '../src/capture-buffer';
import {
  entryJson,
  HOOK_HELLO_EVENT, HOOK_INIT_EVENT, PENDING_MAX_ENTRIES, dataEventName, startContentChannel, startHookChannel,
} from '../src/net-channel';
import type { ChannelWindow } from '../src/net-channel';
import type { CapturedResponse } from '../src/net-validate';

const ORIGIN = 'https://www.instagram.com';
const NONCE = '0123456789abcdef0123456789abcdef';
const NONCE2 = 'fedcba9876543210fedcba9876543210';

function page() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: ORIGIN + '/' });
  return dom.window as unknown as Window & typeof globalThis;
}

// Respostas inventadas.
let n = 0;
const resp = (path = '/api/v1/a/'): CapturedResponse => ({
  kind: 'fetch', method: 'GET', url: ORIGIN + path, status: 200, startedAt: ++n, endedAt: n + 1, body: '{"n":' + n + '}',
});

function content(win: ChannelWindow, nonce = NONCE) {
  const buffer = new CaptureBuffer({ pageId: 'c'.repeat(32) });
  const counts = { tooLarge: 0 };
  const ch = startContentChannel(win, {
    nonce,
    origin: ORIGIN,
    onResponse: (r) => void buffer.push(r),
    onSkipped: (k) => buffer.noteSkipped(k),
    onInvalid: () => buffer.noteInvalid(),
    onTooLarge: () => counts.tooLarge++,
    maxDetailChars: 50_000,
  });
  return { buffer, counts, ch };
}

const bodies = (b: CaptureBuffer) => b.list().entries.map((e) => e.body);

describe('canal main world -> content script', () => {
  it('aperto de mão com o content script primeiro (init ao iniciar)', () => {
    const win = page();
    const c = content(win);
    const hook = startHookChannel(win);
    const r = resp();
    hook.send(r);
    expect(bodies(c.buffer)).toEqual([r.body]);
  });

  it('targetId (sessão 4.4) atravessa o canal; ausente não aparece', () => {
    const win = page();
    const c = content(win);
    const hook = startHookChannel(win);
    hook.send({ ...resp(), targetId: '1000000001' });
    hook.send(resp());
    expect(c.buffer.list().entries.map((e) => e.targetId)).toEqual(['1000000001', undefined]);
  });

  it('aperto de mão com o hook primeiro (hello sem ninguém ouvindo; o init do content script entrega o que ficou guardado)', () => {
    const win = page();
    const hook = startHookChannel(win);
    const early = [resp(), resp()];
    for (const r of early) hook.send(r);
    hook.skipped();
    const c = content(win);
    expect(bodies(c.buffer)).toEqual(early.map((r) => r.body));
    expect(c.buffer.stats().skipped).toBe(1);
    const later = resp();
    hook.send(later);
    expect(bodies(c.buffer)).toEqual([...early, later].map((r) => r.body));
  });

  it('hello do hook faz o content script mandar o init de novo', () => {
    const win = page();
    const c = content(win);
    const inits: string[] = [];
    // Ouvinte de teste registrado antes de tudo (fica antes do hook na ordem).
    const w2 = page();
    w2.addEventListener(HOOK_INIT_EVENT, (e) => inits.push((e as CustomEvent).detail), true);
    content(w2);
    expect(inits).toEqual([NONCE]);
    w2.document.dispatchEvent(new w2.CustomEvent(HOOK_HELLO_EVENT));
    expect(inits).toEqual([NONCE, NONCE]);
    expect(c.buffer.list().entries).toEqual([]);
  });

  it('buffer antes do init tem teto (os mais antigos saem e contam como skipped)', () => {
    const win = page();
    const hook = startHookChannel(win);
    const all = Array.from({ length: PENDING_MAX_ENTRIES + 3 }, () => resp());
    for (const r of all) hook.send(r);
    const c = content(win);
    expect(bodies(c.buffer)).toEqual(all.slice(3).map((r) => r.body));
    expect(c.buffer.stats().skipped).toBe(3);
  });

  it('nonce errado ou ausente, nome de evento errado e entrada malformada são recusados', () => {
    const win = page();
    const c = content(win);
    const fire = (type: string, detail: unknown) => win.document.dispatchEvent(new win.CustomEvent(type, { detail }));
    const ok = resp();
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE2, entry: ok }));
    fire(dataEventName(NONCE), JSON.stringify({ entry: ok }));
    fire(dataEventName(NONCE2), JSON.stringify({ nonce: NONCE, entry: ok }));
    fire('insta-qualquer', JSON.stringify({ nonce: NONCE, entry: ok }));
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE, entry: { ...ok, url: 'https://evil.example/api/v1/a/' } }));
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE, entry: { ...ok, extra: 1 } }));
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE, entry: ok, skipped: 1 }));
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE, skipped: -1 }));
    fire(dataEventName(NONCE), '{nao json');
    fire(dataEventName(NONCE), { nonce: NONCE, entry: ok }); // objeto (não atravessa mundos): recusado
    fire(dataEventName(NONCE), 'x'.repeat(60_000));
    expect(c.buffer.list().entries).toEqual([]);
    // 8 eventos no nome certo com conteúdo errado; os 2 de nome errado nem chegam ao content script.
    expect(c.buffer.stats().invalid).toBe(8);
    expect(c.counts.tooLarge).toBe(1);
    // O certo passa.
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE, entry: ok }));
    fire(dataEventName(NONCE), JSON.stringify({ nonce: NONCE, skipped: 2 }));
    expect(bodies(c.buffer)).toEqual([ok.body]);
    expect(c.buffer.stats().skipped).toBe(2);
  });

  it('init posterior substitui o anterior (content script reinjetado depois de recarregar a extensão)', () => {
    const win = page();
    const old = content(win, NONCE);
    const hook = startHookChannel(win);
    const a = resp();
    hook.send(a);
    const fresh = content(win, NONCE2);
    const b = resp();
    hook.send(b);
    expect(bodies(old.buffer)).toEqual([a.body]);
    expect(bodies(fresh.buffer)).toEqual([b.body]);
  });

  it('init com nonce fora do formato é ignorado pelo hook', () => {
    const win = page();
    const c = content(win);
    const hook = startHookChannel(win);
    win.document.dispatchEvent(new win.CustomEvent(HOOK_INIT_EVENT, { detail: 'nao-hex' }));
    win.document.dispatchEvent(new win.CustomEvent(HOOK_INIT_EVENT, { detail: { nonce: NONCE2 } }));
    hook.send(resp());
    expect(c.buffer.list().entries).toHaveLength(1);
  });

  it('ouvintes da página registrados depois (no window ou no document) não veem hello, init nem capturas', () => {
    const win = page();
    content(win);
    startHookChannel(win);
    const seen: string[] = [];
    for (const target of [win, win.document]) {
      for (const type of [HOOK_HELLO_EVENT, HOOK_INIT_EVENT, dataEventName(NONCE)]) {
        target.addEventListener(type, () => seen.push(type), true);
        target.addEventListener(type, () => seen.push(type), false);
      }
    }
    const hook2 = startHookChannel(win); // dispara hello -> o content script responde init
    hook2.send(resp());
    expect(seen).toEqual([]);
  });

  it('nada fica em window ou document', () => {
    const win = page();
    const before = { w: Object.keys(win).sort(), d: Object.keys(win.document).sort() };
    content(win);
    startHookChannel(win).send(resp());
    expect({ w: Object.keys(win).sort(), d: Object.keys(win.document).sort() }).toEqual(before);
  });

  it('o content script recusa nonce fora do formato', () => {
    expect(() => content(page(), 'curto')).toThrow();
  });

  it('entryJson monta o mesmo JSON que JSON.stringify (campos opcionais, aspas, barras e Unicode), sem procurar toJSON', () => {
    const base = resp();
    const full = { ...base, docId: '123', friendlyName: 'Q', body: 'a"b' + String.fromCharCode(92) + 'c' + String.fromCharCode(10) + 'ç😀' };
    for (const r of [base, full]) expect(JSON.parse(entryJson(r))).toEqual(r);
    const nullProto = Object.assign(Object.create(null), full) as CapturedResponse;
    expect(JSON.parse(entryJson(nullProto))).toEqual(full);
    const withToJson = { ...base, toJSON: () => ({ forjado: true }) } as CapturedResponse;
    expect(JSON.parse(entryJson(withToJson))).toEqual(base);
  });
});

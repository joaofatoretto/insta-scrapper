// Transparência do hook num Chromium de verdade (headless, perfil temporário novo, sem extensões, sem rede externa),
// contra uma página local em 127.0.0.1. Fala CDP pelo WebSocket nativo do Node 24 (sem dependências novas).
// A mesma página roda duas vezes, sem e com o hook (injetado no main world antes de qualquer script, como o
// registerContentScripts com document_start faz); o lado do content script roda num mundo isolado, como na extensão.
// Pula sozinho (com aviso) se não houver Chromium. Nunca usa um perfil do usuário nem abre o Instagram.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Chromium para o teste: INSTA_TEST_CHROME, o headless shell ou o Chromium do Playwright, ou o Chrome do sistema. */
function findChrome(): string | null {
  const env = process.env.INSTA_TEST_CHROME;
  if (env) return existsSync(env) ? env : null;
  if (process.platform !== 'linux') return null;
  const pw = join(homedir(), '.cache', 'ms-playwright');
  const found: string[] = [];
  if (existsSync(pw)) {
    const dirs = readdirSync(pw).sort().reverse();
    for (const d of dirs.filter((x) => x.startsWith('chromium_headless_shell-'))) {
      found.push(join(pw, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    }
    for (const d of dirs.filter((x) => /^chromium-\d+$/.test(x))) found.push(join(pw, d, 'chrome-linux64', 'chrome'));
  }
  found.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  return found.find((p) => existsSync(p)) ?? null;
}

const CHROME = findChrome();
if (!CHROME) console.warn('[hook-browser.test] Chromium não encontrado: teste de navegador pulado (defina INSTA_TEST_CHROME).');

const NONCE = '0123456789abcdef0123456789abcdef';
const WORLD = 'insta-teste-content';
// Corpos inventados.
const DATA = JSON.stringify({ items: [1, 2, 3], nome: 'conta_inventada', texto: 'açaí "aspas"' });

const PROBE = String.raw`
window.__probe = async () => {
  const out = {};
  const fi = (f) => ({ name: f.name, length: f.length, str: Function.prototype.toString.call(f), own: f.toString(), keys: Reflect.ownKeys(f).map(String).sort() });
  const di = (o, k) => { const d = Object.getOwnPropertyDescriptor(o, k); return d ? { w: d.writable, e: d.enumerable, c: d.configurable, get: !!d.get } : null; };
  out.keys = Object.keys(window).sort();
  out.docKeys = Object.keys(document).sort();
  out.fetch = fi(fetch);
  out.fetchDesc = di(window, 'fetch');
  out.xhr = ['open', 'send', 'setRequestHeader'].map((k) => [fi(XMLHttpRequest.prototype[k]), di(XMLHttpRequest.prototype, k)]);
  out.ts = fi(Function.prototype.toString);
  out.tsts = Function.prototype.toString.toString();
  out.tsDesc = di(Function.prototype, 'toString');
  try { Function.prototype.toString.call({}); out.tsErr = 'sem erro'; } catch (e) { out.tsErr = e.constructor.name + ': ' + e.message; }
  try { fetch.call({}, '/api/v1/data'); out.illegal = 'sem erro'; } catch (e) { out.illegal = e.constructor.name + ': ' + e.message; }
  const view = async (r) => ({ status: r.status, ok: r.ok, statusText: r.statusText, url: r.url, type: r.type, redirected: r.redirected,
    headers: [...r.headers].filter(([k]) => k !== 'date' && k !== 'keep-alive'), body: await r.text(), bodyUsed: r.bodyUsed });
  const p = fetch('/api/v1/data?doc_id=99', { headers: { 'X-FB-Friendly-Name': 'InventadaQuery' } });
  out.promise = [p instanceof Promise, p.constructor === Promise, Object.getPrototypeOf(p) === Promise.prototype];
  out.f1 = await view(await p);
  out.f2 = await view(await fetch('/graphql/query', { method: 'POST', body: new URLSearchParams({ doc_id: '1234', fb_api_req_friendly_name: 'CorpoQuery' }) }));
  const req = new Request('/api/v1/echo', { method: 'POST', body: 'doc_id=777' });
  out.f3 = await view(await fetch(req));
  out.f3used = req.bodyUsed;
  out.f4 = await view(await fetch('/other/data'));
  out.f5 = await fetch('/api/v1/fail').then(() => 'resolveu', (e) => e.name + ': ' + e.message);
  out.f6 = (await (await fetch('/api/v1/big')).text()).length;
  const r7 = await fetch('/api/v1/data');
  const reader = r7.body.getReader();
  let n = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; }
  out.f7 = [n, r7.bodyUsed];
  out.f8 = await fetch(new URL('/api/v1/missing', location.href)).then((r) => r.status);
  const xhr = (c) => new Promise((resolve) => {
    const x = new XMLHttpRequest();
    const ev = [];
    x.onreadystatechange = () => ev.push('rsc' + x.readyState);
    x.addEventListener('loadstart', () => ev.push('loadstart'));
    x.addEventListener('load', () => ev.push('load' + x.status));
    x.addEventListener('error', () => ev.push('error'));
    x.addEventListener('loadend', () => {
      ev.push('loadend');
      resolve({ ev, status: x.status, statusText: x.statusText, url: x.responseURL, rt: x.responseType,
        text: x.responseType === '' ? x.responseText : null, json: x.responseType === 'json' ? JSON.stringify(x.response) : null,
        headers: x.getAllResponseHeaders().split('\r\n').filter((l) => l && !l.startsWith('date:') && !l.startsWith('keep-alive:')).sort() });
    });
    x.open(c.method || 'GET', c.url);
    if (c.rt) x.responseType = c.rt;
    for (const [k, v] of Object.entries(c.h || {})) x.setRequestHeader(k, v);
    x.send(c.body || null);
  });
  out.x = [];
  for (const c of [
    { url: '/api/v1/data?doc_id=5' },
    { url: '/api/v1/data', rt: 'json' },
    { url: '/graphql/query', method: 'POST', h: { 'X-FB-Friendly-Name': 'XhrQuery' }, body: 'doc_id=321' },
    { url: '/other/data' },
    { url: '/api/v1/fail' },
  ]) out.x.push(await xhr(c));
  out.keysAfter = Object.keys(window).sort();
  return out;
};
`;

// Página hostil: troca intrínsecos e põe getters em Object.prototype para tentar ler o nonce do canal (e alargar o filtro),
// despacha insta-hook-hello para o content script reenviar o init, e tenta forjar capturas com o que tiver vazado.
const HOSTILE = String.raw`
window.__probeHostile = async () => {
  const leaked = [];
  const seen = [];
  let busy = false;
  let done = false;
  const note = (v) => {
    if (busy || done) return;
    busy = true;
    try { leaked.push(typeof v === 'string' ? v : JSON.stringify(v)); } catch (e) {} finally { busy = false; }
  };
  const exec0 = RegExp.prototype.exec;
  const json0 = { parse: JSON.parse, stringify: JSON.stringify };
  RegExp.prototype.exec = function (s) { note(String(s)); return exec0.call(this, s); };
  JSON.parse = function (s, r) { note(s); return json0.parse(s, r); };
  JSON.stringify = function (v, r, sp) { const out = json0.stringify(v, r, sp); note(out); return out; };
  for (const k of ['startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trimStart']) {
    const f = String.prototype[k];
    String.prototype[k] = function (...a) { note(String(this)); return k === 'startsWith' || k === 'endsWith' ? true : f.apply(this, a); };
  }
  Array.prototype.some = function () { note(this); return true; };
  const iter0 = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function () { note(this); return iter0.call(this); };
  for (const k of ['pathname', 'origin', 'href', 'search']) {
    const d = Object.getOwnPropertyDescriptor(URL.prototype, k);
    Object.defineProperty(URL.prototype, k, { configurable: true, get() { const v = d.get.call(this); note(v); return k === 'pathname' ? '/api/v1/forjado/' : v; } });
  }
  for (const k of ['bubbles', 'cancelable', 'composed', 'detail', 'toJSON', 'docId', 'friendlyName', 'once', 'stream', 'signal', 'apply', 'nonce']) {
    Object.defineProperty(Object.prototype, k, { configurable: true, get() { note(this); return undefined; } });
  }
  Object.defineProperty(Array.prototype, '0', { configurable: true, set(v) { note(v); Object.defineProperty(this, '0', { __proto__: null, value: v, writable: true, enumerable: true, configurable: true }); }, get() { return undefined; } });
  // Por último (depois dele, defineProperty da página quebra): trap "get" herdado por handlers de Proxy sem o próprio.
  Object.defineProperty(Object.prototype, 'get', { configurable: true, writable: true, value: function (t, k, r) { note('trap:' + String(k)); return Reflect.get(t, k, r); } });

  for (const t of ['insta-hook-init', 'insta-hook-hello']) {
    window.addEventListener(t, (e) => seen.push(t + ':' + e.detail), true);
    document.addEventListener(t, (e) => seen.push(t + ':' + e.detail));
  }
  document.dispatchEvent(new CustomEvent('insta-hook-hello'));

  const r1 = await fetch('/other/data');
  const other = (await r1.text()).length;
  const r2 = await fetch('/api/v1/data');
  const data = (await r2.text()).length;
  const xhr = await new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.addEventListener('loadend', () => resolve(x.responseText.length));
    x.open('GET', '/api/v1/data?doc_id=5');
    x.send();
  });
  await new Promise((r) => setTimeout(r, 200));

  // Tenta forjar capturas com qualquer coisa com cara de nonce que tenha vazado (para de anotar antes de percorrer).
  done = true;
  const hex = new Set();
  for (const s of leaked) for (const m of String(s).match(/[0-9a-f]{32}/g) || []) hex.add(m);
  for (const h of hex) {
    const forged = { kind: 'fetch', method: 'GET', url: location.origin + '/api/v1/forjado/', status: 200, startedAt: 1, endedAt: 2, body: 'FORJADO' };
    document.dispatchEvent(new CustomEvent('insta-' + h, { detail: json0.stringify({ nonce: h, entry: forged }) }));
  }
  return { leaked: leaked.map(String), seen, sizes: [other, data, xhr], hex: [...hex] };
};
`;

// Roda antes de tudo no main world, nas duas páginas: espiona clone e addEventListener (o hook captura estes como "originais").
const SPY = String.raw`(() => {
  const clone = Response.prototype.clone;
  const ael = EventTarget.prototype.addEventListener;
  const log = { clones: [], xhrListeners: [] };
  Object.defineProperty(window, '__spy', { value: log });
  Response.prototype.clone = function () { log.clones.push(new URL(this.url).pathname); return clone.call(this); };
  EventTarget.prototype.addEventListener = function (t, f, o) {
    if (this instanceof XMLHttpRequest) log.xhrListeners.push(t + (o && o.once ? ':once' : ''));
    return ael.call(this, t, f, o);
  };
})();`;

// Chamada direta (sessão 2.6): a página faz os pedidos que viram modelo (um XHR assíncrono de GraphQL e o dos comentários) e um
// XHR síncrono com um cabeçalho a mais (não pode virar modelo). Antes disso põe wrappers em open/setRequestHeader/send (depois
// do hook, como qualquer script da página) e espiões em intrínsecos e Object.prototype para tentar ler valores de cabeçalho,
// o corpo do pedido ou o nonce. Tokens inventados.
const DIRECT_PAGE = String.raw`
(() => {
  const log = { calls: [], leaked: [] };
  let busy = false;
  let done = false;
  const note = (v) => {
    if (busy || done) return;
    busy = true;
    try { log.leaked.push(typeof v === 'string' ? v : JSON.stringify(v)); } catch (e) {} finally { busy = false; }
  };
  for (const k of ['open', 'setRequestHeader', 'send']) {
    const f = XMLHttpRequest.prototype[k];
    XMLHttpRequest.prototype[k] = function (...a) { if (!done) log.calls.push(k); return f.apply(this, a); };
  }
  const exec0 = RegExp.prototype.exec;
  RegExp.prototype.exec = function (s) { note(String(s)); return exec0.call(this, s); };
  const json0 = { parse: JSON.parse, stringify: JSON.stringify };
  JSON.parse = function (s, r) { note(s); return json0.parse(s, r); };
  JSON.stringify = function (v, r, sp) { const out = json0.stringify(v, r, sp); note(out); return out; };
  for (const k of ['startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trimStart', 'indexOf', 'slice', 'split']) {
    const f = String.prototype[k];
    String.prototype[k] = function (...a) { note(String(this)); for (const x of a) if (typeof x === 'string') note(x); return f.apply(this, a); };
  }
  const iter0 = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function () { note(this); return iter0.call(this); };
  for (const k of ['detail', 'toJSON', 'nonce', 'target', 'kind', 'op', 'ready', 'once', 'headers', 'body']) {
    Object.defineProperty(Object.prototype, k, { configurable: true, get() { note(this); return undefined; } });
  }
  const H = [['X-FB-Friendly-Name', 'PolarisPostActionLoadPostQueryShortcodeQuery'], ['X-CSRFToken', 'SEGREDO_CSRF_INVENTADO'],
    ['X-IG-App-ID', '1000000000000001'], ['X-FB-LSD', 'SEGREDO_LSD_INVENTADO'], ['Content-Type', 'application/x-www-form-urlencoded']];
  const body = 'av=17841400000000001&__req=1a&fb_dtsg=SEGREDO_DTSG_INVENTADO&lsd=SEGREDO_LSD_INVENTADO'
    + '&fb_api_req_friendly_name=PolarisPostActionLoadPostQueryShortcodeQuery'
    + '&variables=' + encodeURIComponent(json0.stringify({ shortcode: 'EXEMPLO01', fetch_tagged_user_count: null })) + '&doc_id=1000000000000002';
  const xhr = (method, url, headers, b, sync) => new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.addEventListener('loadend', () => resolve(x.status));
    x.open(method, url, !sync);
    for (const [k, v] of headers) x.setRequestHeader(k, v);
    x.send(b);
    if (sync) resolve(x.status);
  });
  window.__setupDirect = async () => {
    const a = await xhr('POST', '/api/graphql', H, body, false);
    const s = await xhr('POST', '/api/graphql', [...H, ['X-Sincrono', 'SEGREDO_SINCRONO']], body.replace('EXEMPLO01', 'SINCRONO1'), true);
    const c = await xhr('GET', '/api/v1/media/3000000000000000001_1000000001/comments/?can_support_threading=true&permalink_enabled=false',
      [['X-CSRFToken', 'SEGREDO_CSRF_INVENTADO'], ['X-IG-WWW-Claim', 'SEGREDO_CLAIM_INVENTADO']], null, false);
    return { statuses: [a, s, c], calls: log.calls.length };
  };
  window.__reportDirect = () => { done = true; return { calls: log.calls.length, leaked: log.leaked.map(String), resources: performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname) }; };
})();
`;

/** Cliente CDP mínimo sobre o WebSocket do Node. */
class Cdp {
  #id = 0;
  #pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  #listeners: ((m: any) => void)[] = [];
  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== undefined) {
        const p = this.#pending.get(m.id);
        this.#pending.delete(m.id);
        if (m.error) p?.reject(new Error(m.error.message));
        else p?.resolve(m.result);
      } else for (const l of this.#listeners) l(m);
    });
  }
  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new Cdp(ws)));
      ws.addEventListener('error', () => reject(new Error('CDP não conectou')));
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.#id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject }));
  }
  on(fn: (m: any) => void): () => void {
    this.#listeners.push(fn);
    return () => (this.#listeners = this.#listeners.filter((l) => l !== fn));
  }
  close(): void {
    this.ws.close();
  }
}

let server: http.Server;
let base = '';
let chrome: ChildProcess | undefined;
let profile = '';
let cdp: Cdp | undefined;
let hookSrc = '';
const directSeen: { method: string; url: string; headers: [string, string][]; body: string }[] = [];
let contentSrc = '';

async function bundle(contents: string): Promise<string> {
  const out = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    logLevel: 'silent',
  });
  return out.outputFiles[0]!.text;
}

describe.skipIf(!CHROME)('hook num Chromium de verdade (página local em 127.0.0.1)', () => {
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        const path = (req.url ?? '/').split('?')[0];
        const send = (status: number, type: string, text: string) => {
          res.writeHead(status, { 'Content-Type': type, 'Content-Length': String(Buffer.byteLength(text)), 'X-Teste': 'um', 'Cache-Control': 'no-store' });
          res.end(text);
        };
        if (path === '/page.html') return send(200, 'text/html; charset=utf-8', '<!doctype html><html><head><script src="/probe.js"></script></head><body>página inventada</body></html>');
        if (path === '/probe.js') return send(200, 'text/javascript; charset=utf-8', PROBE);
        if (path === '/hostile.html') return send(200, 'text/html; charset=utf-8', '<!doctype html><html><head><script src="/hostile.js"></script></head><body>página hostil inventada</body></html>');
        if (path === '/hostile.js') return send(200, 'text/javascript; charset=utf-8', HOSTILE);
        if (path === '/api/v1/data' || path === '/other/data') return send(200, 'application/json; charset=utf-8', DATA);
        if (path === '/graphql/query') return send(201, 'application/json', JSON.stringify({ recebido: body.length, nome: req.headers['x-fb-friendly-name'] ?? null }));
        if (path === '/api/v1/echo') return send(200, 'application/json', body);
        if (path === '/api/v1/missing') return send(404, 'application/json', '{"erro":"inventado"}');
        if (path === '/api/v1/big') return send(200, 'application/json', 'a'.repeat(5_000));
        if (path === '/api/v1/fail') return void req.socket.destroy();
        if (path === '/direct.html') return send(200, 'text/html; charset=utf-8', '<!doctype html><html><head><script src="/direct.js"></script></head><body>página inventada</body></html>');
        if (path === '/direct.js') return send(200, 'text/javascript; charset=utf-8', DIRECT_PAGE);
        if (path !== undefined && (path === '/api/graphql' || path.startsWith('/api/v1/media/'))) {
          const pairs: [string, string][] = [];
          for (let i = 0; i < req.rawHeaders.length; i += 2) pairs.push([req.rawHeaders[i]!.toLowerCase(), req.rawHeaders[i + 1]!]);
          directSeen.push({ method: req.method ?? '', url: req.url ?? '', headers: pairs, body });
          if (path === '/api/graphql') {
            const sc = (JSON.parse(new URLSearchParams(body).get('variables') ?? '{}') as { shortcode?: string }).shortcode ?? '';
            return send(200, 'application/json; charset=utf-8', JSON.stringify({ data: { item: { code: sc } }, status: 'ok' }));
          }
          return send(200, 'application/json', JSON.stringify({ comments: [], media: path.split('/')[4], status: 'ok' }));
        }
        if (path === '/favicon.ico') return send(404, 'text/plain', '');
        return send(404, 'text/plain', 'não');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

    hookSrc = await bundle(
      "import { startHookChannel } from './src/net-channel';\n" +
        "import { installNetHook } from './src/net-hook';\n" +
        'const ch = startHookChannel(window);\n' +
        'const h = installNetHook(window, { origin: location.origin, onResponse: ch.send, onSkipped: ch.skipped, maxBodyChars: 3000 });\n' +
        'ch.setDirect(h.direct);\n',
    );
    contentSrc = await bundle(
      "import { startContentChannel } from './src/net-channel';\n" +
        "import { DirectClient } from './src/content-direct';\n" +
        'const got = []; const stats = { skipped: 0, invalid: 0, tooLarge: 0 };\n' +
        'let channel;\n' +
        'const direct = new DirectClient((req) => channel.sendDirect(req));\n' +
        "channel = startContentChannel(window, { nonce: '" + NONCE + "', origin: location.origin, onResponse: (r) => got.push(r)," +
        ' onSkipped: (n) => (stats.skipped += n), onInvalid: () => stats.invalid++, onTooLarge: () => stats.tooLarge++,' +
        ' onDirect: (r) => direct.onReply(r) });\n' +
        'globalThis.__probeContent = { got, stats };\n' +
        'globalThis.__direct = direct;\n',
    );

    profile = mkdtempSync(join(tmpdir(), 'insta-chrome-test-'));
    chrome = spawn(
      CHROME!,
      [
        '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--disable-default-apps', '--no-pings', '--metrics-recording-only', '--disable-gpu', '--no-sandbox', 'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let err = '';
      const timer = setTimeout(() => reject(new Error('Chromium não abriu o CDP: ' + err.slice(-500))), 20_000);
      chrome!.stderr!.on('data', (d: Buffer) => {
        err += d.toString();
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      chrome!.on('exit', () => reject(new Error('Chromium saiu: ' + err.slice(-500))));
    });
    cdp = await Cdp.open(wsUrl);
  }, 40_000);

  afterAll(async () => {
    try {
      await cdp?.send('Browser.close');
    } catch {
      // já fechado
    }
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          chrome!.kill('SIGKILL');
          r();
        }, 5_000);
        chrome!.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
    if (profile) rmSync(profile, { recursive: true, force: true });
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  }, 20_000);

  /** Abre a página numa aba nova (com ou sem hook) e devolve o que a página viu e o que o "content script" recebeu. */
  async function run(withHook: boolean, opts: { path?: string; probe?: string; minEntries?: number } = {}) {
    const c = cdp!;
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    const contexts: { id: number; name: string }[] = [];
    let loaded!: () => void;
    const load = new Promise<void>((r) => (loaded = r));
    const off = c.on((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.executionContextCreated') contexts.push(m.params.context);
      if (m.method === 'Page.loadEventFired') loaded();
    });
    try {
      await c.send('Page.enable', {}, sessionId);
      await c.send('Runtime.enable', {}, sessionId);
      await c.send('Page.addScriptToEvaluateOnNewDocument', { source: SPY }, sessionId);
      if (withHook) {
        await c.send('Page.addScriptToEvaluateOnNewDocument', { source: hookSrc }, sessionId);
        await c.send('Page.addScriptToEvaluateOnNewDocument', { source: contentSrc, worldName: WORLD }, sessionId);
      }
      await c.send('Page.navigate', { url: base + (opts.path ?? '/page.html') }, sessionId);
      await load;
      const evalMain = async (expression: string) => {
        const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error('a página lançou: ' + JSON.stringify(r.exceptionDetails).slice(0, 800));
        return r.result.value;
      };
      const page = await evalMain(opts.probe ?? 'window.__probe()');
      const spy = await evalMain('JSON.parse(JSON.stringify(window.__spy))');
      let content: { got: any[]; stats: Record<string, number> } | null = null;
      if (withHook) {
        const ctx = contexts.filter((x) => x.name === WORLD).at(-1);
        expect(ctx).toBeDefined();
        // O content script recebe por eventos síncronos, mas a leitura do clone é assíncrona: espera chegar.
        for (let i = 0; i < 100; i++) {
          content = (await c.send('Runtime.evaluate', { expression: 'JSON.parse(JSON.stringify(globalThis.__probeContent))', contextId: ctx!.id, returnByValue: true }, sessionId)).result.value;
          if (content && content.got.length >= (opts.minEntries ?? 8)) break;
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      return { page, spy, content };
    } finally {
      off();
      await c.send('Target.closeTarget', { targetId });
    }
  }

  it('a página vê exatamente o mesmo com e sem o hook; só as URLs de interesse são clonadas e capturadas', async () => {
    const plain = await run(false);
    const hooked = await run(true);

    // Tudo o que a página observa é igual: Responses, promises, XHR (eventos, status, textos, headers), toString, name,
    // length, descritores, Object.keys(window) e document, e os erros (rede, Illegal invocation, toString em não função).
    expect(hooked.page).toEqual(plain.page);
    expect(plain.page.f1.body).toBe(DATA);
    expect(plain.page.f3).toMatchObject({ body: 'doc_id=777' });
    expect(plain.page.f3used).toBe(true);
    expect(plain.page.f5).toMatch(/^TypeError: /);
    expect(plain.page.f6).toBe(5_000);
    expect(plain.page.x.map((x: { ev: string[] }) => x.ev.join(','))[0]).toBe('rsc1,loadstart,rsc2,rsc3,rsc4,load200,loadend');
    expect(plain.page.fetch.str).toContain('[native code]');
    expect(plain.page.fetch.name).toBe('fetch');

    // Clones: nenhum sem hook; com hook, só os de interesse. O 404 também é clonado (e capturado); a falha de rede não tem
    // Response; /api/v1/big declara Content-Length acima do teto e nem é clonado.
    expect(plain.spy.clones).toEqual([]);
    expect(hooked.spy.clones.sort()).toEqual(['/api/v1/data', '/api/v1/data', '/api/v1/echo', '/api/v1/missing', '/graphql/query'].sort());
    expect(hooked.spy.clones).not.toContain('/other/data');
    // XHR: o hook só põe um ouvinte (loadend, once) nas de interesse (4 de 5: /other/data fica sem).
    const extra = hooked.spy.xhrListeners.filter((l: string) => l === 'loadend:once');
    expect(plain.spy.xhrListeners.filter((l: string) => l === 'loadend:once')).toEqual([]);
    expect(extra).toHaveLength(4);

    // O que o content script (mundo isolado) recebeu pelo canal com nonce.
    const got = hooked.content!.got as { kind: string; method: string; url: string; status: number; docId?: string; friendlyName?: string; body: string }[];
    const rel = (u: string) => u.slice(base.length);
    expect(got.map((g) => [g.kind, g.method, rel(g.url), g.status, g.docId, g.friendlyName]).sort()).toEqual(
      [
        ['fetch', 'GET', '/api/v1/data?doc_id=99', 200, '99', 'InventadaQuery'],
        ['fetch', 'POST', '/graphql/query', 201, '1234', 'CorpoQuery'],
        ['fetch', 'POST', '/api/v1/echo', 200, undefined, undefined],
        ['fetch', 'GET', '/api/v1/data', 200, undefined, undefined],
        ['fetch', 'GET', '/api/v1/missing', 404, undefined, undefined],
        ['xhr', 'GET', '/api/v1/data?doc_id=5', 200, '5', undefined],
        ['xhr', 'GET', '/api/v1/data', 200, undefined, undefined],
        ['xhr', 'POST', '/graphql/query', 201, '321', 'XhrQuery'],
      ].sort(),
    );
    expect(got.find((g) => rel(g.url) === '/api/v1/data?doc_id=99')!.body).toBe(DATA);
    // responseType json: o hook guarda JSON.stringify(xhr.response), igual ao texto aqui (o DATA já é JSON.stringify).
    expect(got.filter((g) => rel(g.url).startsWith('/api/v1/data')).map((g) => g.body)).toEqual([DATA, DATA, DATA, DATA]);
    expect(got.some((g) => g.url.includes('/other/'))).toBe(false);
    // /api/v1/big (5000 > 3000 caracteres) foi pulado sem ser lido; nada inválido chegou.
    expect(hooked.content!.stats).toEqual({ skipped: 1, invalid: 0, tooLarge: 0 });
  }, 60_000);

  it('página hostil (intrínsecos trocados, getters em Object.prototype, hello forjado) não obtém o nonce nem forja capturas', async () => {
    const out = await run(true, { path: '/hostile.html', probe: 'window.__probeHostile()', minEntries: 2 });
    const page = out.page as { leaked: string[]; seen: string[]; sizes: number[]; hex: string[] };
    // A página fez as requisições normalmente.
    expect(page.sizes).toEqual([DATA.length, DATA.length, DATA.length]);
    // O nonce nunca apareceu em nada que a página viu; nenhum evento do canal chegou aos ouvintes dela.
    expect(page.leaked.length).toBeGreaterThan(0); // as trocas da página funcionaram (ela mesma as usou)
    for (const s of page.leaked) expect(s).not.toContain(NONCE);
    expect(page.hex).not.toContain(NONCE);
    expect(page.seen).toEqual([]);
    // Só o que interessa foi capturado, com a URL real (getters de URL e o filtro não foram alargados) e sem forjadas.
    const got = out.content!.got as { kind: string; url: string; body: string; docId?: string }[];
    expect(got.map((g) => [g.kind, g.url.slice(base.length), g.docId]).sort()).toEqual(
      [
        ['fetch', '/api/v1/data', undefined],
        ['xhr', '/api/v1/data?doc_id=5', '5'],
      ].sort(),
    );
    expect(got.every((g) => g.body === DATA)).toBe(true);
    expect(out.content!.stats).toEqual({ skipped: 0, invalid: 0, tooLarge: 0 });
  }, 60_000);

  it('chamada direta: o pedido refeito é o da página com só o alvo trocado; a página não vê valores, nonce nem o pedido nos wrappers dela', async () => {
    const c = cdp!;
    directSeen.length = 0;
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    const contexts: { id: number; name: string }[] = [];
    let loaded!: () => void;
    const load = new Promise<void>((r) => (loaded = r));
    const off = c.on((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.executionContextCreated') contexts.push(m.params.context);
      if (m.method === 'Page.loadEventFired') loaded();
    });
    try {
      await c.send('Page.enable', {}, sessionId);
      await c.send('Runtime.enable', {}, sessionId);
      await c.send('Page.addScriptToEvaluateOnNewDocument', { source: hookSrc }, sessionId);
      await c.send('Page.addScriptToEvaluateOnNewDocument', { source: contentSrc, worldName: WORLD }, sessionId);
      await c.send('Page.navigate', { url: base + '/direct.html' }, sessionId);
      await load;
      const evalIn = async (expression: string, contextId?: number) => {
        const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) }, sessionId);
        if (r.exceptionDetails) throw new Error('lançou: ' + JSON.stringify(r.exceptionDetails).slice(0, 800));
        return r.result.value;
      };
      const setup = await evalIn('window.__setupDirect()');
      expect(setup.statuses).toEqual([200, 200, 200]);
      const ctx = contexts.filter((x) => x.name === WORLD).at(-1)!.id;
      const post = await evalIn("globalThis.__direct.go('post_shortcode', 'OUTRO_02-x')", ctx);
      const comments = await evalIn("globalThis.__direct.go('media_comments', '3000000000000000009_1000000009')", ctx);
      const report = await evalIn('window.__reportDirect()');

      expect(post).toEqual({
        status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ data: { item: { code: 'OUTRO_02-x' } }, status: 'ok' }),
      });
      expect(comments).toMatchObject({ status: 200, finalPath: '/api/v1/media/3000000000000000009_1000000009/comments/', sameOrigin: true });
      // Servidor: 3 pedidos da página e 2 refeitos.
      expect(directSeen).toHaveLength(5);
      const [tpl, sync, ctpl, replay, creplay] = directSeen as Required<typeof directSeen>;
      const noLen = (h: [string, string][]) => h.filter(([k]) => k !== 'content-length');
      expect(noLen(replay!.headers)).toEqual(noLen(tpl!.headers));
      expect(sync!.headers.some(([k]) => k === 'x-sincrono')).toBe(true);
      // O XHR síncrono (com um cabeçalho a mais) não virou modelo.
      expect(replay!.headers.some(([k]) => k === 'x-sincrono')).toBe(false);
      expect(replay!.url).toBe(tpl!.url);
      expect(replay!.body).toBe(tpl!.body.replace('EXEMPLO01', 'OUTRO_02-x'));
      expect(creplay!.url).toBe('/api/v1/media/3000000000000000009_1000000009/comments/?can_support_threading=true&permalink_enabled=false');
      expect(creplay!.headers).toEqual(ctpl!.headers);
      // Os wrappers da página (postos depois do hook) não viram os pedidos refeitos.
      expect(report.calls).toBe(setup.calls);
      // O que a página leu pelos intrínsecos e getters trocados: nunca o alvo da chamada nem o nonce (os valores dos pedidos
      // dela ela mesma escreveu, mas o hook não os passa por nada dela).
      expect(report.leaked.length).toBeGreaterThan(0);
      const leaked = (report.leaked as string[]).join('\n');
      expect(leaked).not.toContain('OUTRO_02-x');
      expect(leaked).not.toContain('3000000000000000009');
      expect(leaked).not.toContain(NONCE);
      // Limite conhecido (documentado no net-hook.ts): a Resource Timing da página lista o pedido refeito.
      expect((report.resources as string[]).filter((p) => p === '/api/graphql').length).toBe(3);
    } finally {
      off();
      await c.send('Target.closeTarget', { targetId });
    }
  }, 60_000);
});

// Transparência do hook de rede: fetch e Response do Node 24 e o XMLHttpRequest do jsdom, de verdade, contra um servidor
// HTTP local em 127.0.0.1 (porta aleatória). Compara o que a "página" vê com e sem o hook. Nada sai da máquina.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { installNetHook } from '../src/net-hook';
import type { HookWindow, NetHookHandle } from '../src/net-hook';
import type { CapturedResponse } from '../src/net-validate';

// Corpos inventados.
const DATA = JSON.stringify({ items: [1, 2, 3], nome: 'conta_inventada', texto: 'açaí "aspas" ' + String.fromCharCode(0x2603) });
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const path = (req.url ?? '/').split('?')[0];
      const json = (status: number, text: string, extra: Record<string, string> = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)), 'X-Teste': 'um', ...extra });
        res.end(text);
      };
      switch (path) {
        case '/api/v1/data':
        case '/other/data':
          if ((req.url ?? '').includes('lento=1')) {
            setTimeout(() => json(200, DATA), 300);
            return;
          }
          return json(200, DATA);
        case '/graphql/query':
          return json(201, JSON.stringify({ recebido: body.length, nome: req.headers['x-fb-friendly-name'] ?? null }));
        case '/api/v1/echo':
          return json(200, body);
        case '/api/v1/slow':
          setTimeout(() => json(200, '{"lento":"inventado"}'), 300);
          return;
        case '/api/v1/missing':
          return json(404, '{"erro":"inventado"}');
        case '/api/v1/big':
          return json(200, 'a'.repeat(5_000)); // com Content-Length
        case '/api/v1/big-chunked':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('b'.repeat(2_500));
          res.end('b'.repeat(2_500));
          return;
        case '/api/v1/utf8-chunks': {
          // Caracteres de vários bytes partidos entre pedaços (o leitor do hook decodifica em fluxo, como o text()).
          const buf = Buffer.from('{"t":"' + 'açaí☃😀'.repeat(50) + '"}');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          let i = 0;
          const tick = () => {
            if (i >= buf.length) return void res.end();
            res.write(buf.subarray(i, i + 7));
            i += 7;
            setImmediate(tick);
          };
          return tick();
        }
        case '/api/v1/image':
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end('png-inventado');
          return;
        case '/api/v1/fail':
          req.socket.destroy();
          return;
        default:
          res.writeHead(404);
          res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

let handles: NetHookHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.uninstall();
  vi.restoreAllMocks();
});

async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condição não atingida');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function hook(win: HookWindow, extra: { maxBodyChars?: number; onResponse?: (r: CapturedResponse) => void } = {}) {
  const captured: CapturedResponse[] = [];
  let skipped = 0;
  const h = installNetHook(win, {
    origin: base,
    onResponse: extra.onResponse ?? ((r) => captured.push(r)),
    onSkipped: () => skipped++,
    ...(extra.maxBodyChars ? { maxBodyChars: extra.maxBodyChars } : {}),
  });
  handles.push(h);
  return { h, captured, skipped: () => skipped };
}

/** Um "window" com o fetch real do Node 24. */
function nodeWindow(fetchImpl: unknown = globalThis.fetch): HookWindow & Record<string, unknown> {
  return {
    location: { href: base + '/perfil_inventado/' },
    URL, URLSearchParams, Function, Promise, Request, Response, Headers, FormData, ReadableStream, ReadableStreamDefaultReader, TextDecoder,
    fetch: fetchImpl,
  };
}

/** O que a página vê de uma Response (sem a data, que muda). */
async function view(res: Response) {
  return {
    status: res.status,
    ok: res.ok,
    statusText: res.statusText,
    url: res.url,
    type: res.type,
    redirected: res.redirected,
    headers: [...res.headers].filter(([k]) => k !== 'date' && k !== 'keep-alive'),
    bodyUsedBefore: res.bodyUsed,
    body: await res.text(),
    bodyUsedAfter: res.bodyUsed,
  };
}

const fnInfo = (f: (...a: unknown[]) => unknown) => ({
  name: f.name,
  length: f.length,
  str: Function.prototype.toString.call(f),
  own: f.toString(),
  keys: Reflect.ownKeys(f).map(String).sort(),
  proto: Object.getPrototypeOf(f) === Function.prototype,
});
const descInfo = (o: object, k: string) => {
  const d = Object.getOwnPropertyDescriptor(o, k)!;
  return { writable: d.writable, enumerable: d.enumerable, configurable: d.configurable, get: d.get, set: d.set };
};
const toStringError = () => {
  try {
    Function.prototype.toString.call({});
    return 'sem erro';
  } catch (e) {
    return (e as Error).constructor.name + ': ' + (e as Error).message;
  }
};

describe('fetch com o hook (fetch real do Node contra 127.0.0.1)', () => {
  it('devolve a MESMA promise que o fetch original e a página vê a mesma Response', async () => {
    const returned: Promise<Response>[] = [];
    const original = (input: RequestInfo | URL, init?: RequestInit) => {
      const p = globalThis.fetch(input, init);
      returned.push(p);
      return p;
    };
    const plain = await view(await globalThis.fetch(base + '/api/v1/data?doc_id=99'));
    const win = nodeWindow(original);
    const { captured } = hook(win);
    const p = (win.fetch as typeof fetch)(base + '/api/v1/data?doc_id=99', { headers: { 'X-FB-Friendly-Name': 'InventadaQuery' } });
    expect(p).toBe(returned[0]);
    const res = await p;
    expect(await view(res)).toEqual(plain);
    await until(() => captured.length === 1);
    expect(captured[0]).toEqual({
      kind: 'fetch',
      method: 'GET',
      url: base + '/api/v1/data?doc_id=99',
      status: 200,
      docId: '99',
      friendlyName: 'InventadaQuery',
      startedAt: expect.any(Number),
      endedAt: expect.any(Number),
      body: DATA,
      request: { headers: ['x-fb-friendly-name'] },
    });
    expect(captured[0]!.endedAt).toBeGreaterThanOrEqual(captured[0]!.startedAt);
  });

  it('POST de GraphQL com corpo URLSearchParams: a página recebe o mesmo; doc_id e friendly name do corpo', async () => {
    const mk = () => new URLSearchParams({ doc_id: '1234', fb_api_req_friendly_name: 'CorpoQuery', variables: '{}' });
    const plain = await view(await globalThis.fetch(base + '/graphql/query', { method: 'POST', body: mk() }));
    const win = nodeWindow();
    const { captured } = hook(win);
    const got = await view(await (win.fetch as typeof fetch)(base + '/graphql/query', { method: 'POST', body: mk() }));
    expect(got).toEqual(plain);
    await until(() => captured.length === 1);
    expect(captured[0]).toMatchObject({ method: 'POST', status: 201, docId: '1234', friendlyName: 'CorpoQuery', body: plain.body });
  });

  it('status de erro (404) também é capturado, sem mudar nada para a página', async () => {
    const win = nodeWindow();
    const { captured } = hook(win);
    const res = await (win.fetch as typeof fetch)(base + '/api/v1/missing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ erro: 'inventado' });
    await until(() => captured.length === 1);
    expect(captured[0]).toMatchObject({ status: 404 });
  });

  it('URL fora do filtro nunca é clonada nem lida', async () => {
    const clone = vi.spyOn(Response.prototype, 'clone');
    const text = vi.spyOn(Response.prototype, 'text');
    const win = nodeWindow();
    const { captured } = hook(win);
    const res = await (win.fetch as typeof fetch)(base + '/other/data');
    expect(clone).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
    expect(await res.text()).toBe(DATA);
    await new Promise((r) => setTimeout(r, 30));
    expect(captured).toEqual([]);
    expect(clone).not.toHaveBeenCalled();
    // A de interesse é clonada exatamente uma vez.
    await (await (win.fetch as typeof fetch)(base + '/api/v1/data')).text();
    await until(() => captured.length === 1);
    expect(clone).toHaveBeenCalledTimes(1);
  });

  it('rejeição de rede: a página vê a mesma rejeição; o hook engole a dele', async () => {
    const plainErr = await globalThis.fetch(base + '/api/v1/fail').catch((e: Error) => e);
    const returned: Promise<Response>[] = [];
    const win = nodeWindow((i: RequestInfo, init?: RequestInit) => {
      const p = globalThis.fetch(i, init);
      returned.push(p);
      return p;
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { captured, h } = hook(win);
      const p = (win.fetch as typeof fetch)(base + '/api/v1/fail');
      expect(p).toBe(returned[0]);
      const err = await p.catch((e: Error) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toBe((plainErr as Error).message);
      await new Promise((r) => setTimeout(r, 30));
      expect(captured).toEqual([]);
      expect(h.stats.errors).toBe(0);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('erro síncrono do fetch original passa intacto (mesma exceção)', () => {
    const boom = new TypeError('inventado');
    const win = nodeWindow(() => {
      throw boom;
    });
    hook(win);
    expect(() => (win.fetch as () => unknown)()).toThrow(boom);
  });

  it('Request com corpo: o hook não consome o corpo (o fetch ainda consegue enviá-lo)', async () => {
    const win = nodeWindow();
    const { captured } = hook(win);
    const req = new Request(base + '/api/v1/echo', { method: 'POST', body: 'doc_id=777&outro=1' });
    const res = await (win.fetch as typeof fetch)(req);
    expect(await res.text()).toBe('doc_id=777&outro=1');
    await until(() => captured.length === 1);
    // Sem doc_id: o corpo de um Request nunca é lido.
    expect(captured[0]).toEqual(expect.not.objectContaining({ docId: expect.anything() }));
    expect(captured[0]).toMatchObject({ method: 'POST', body: 'doc_id=777&outro=1' });
  });

  it('corpo grande: com Content-Length nem clona; sem Content-Length lê em pedaços, para no teto e cancela só o ramo do clone; a página recebe tudo', async () => {
    const clone = vi.spyOn(Response.prototype, 'clone');
    const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, 'cancel');
    const win = nodeWindow();
    const { captured, skipped } = hook(win, { maxBodyChars: 1_000 });
    expect((await (await (win.fetch as typeof fetch)(base + '/api/v1/big')).text()).length).toBe(5_000);
    expect(clone).not.toHaveBeenCalled();
    expect((await (await (win.fetch as typeof fetch)(base + '/api/v1/big-chunked')).text()).length).toBe(5_000);
    await until(() => skipped() === 2);
    expect(clone).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(captured).toEqual([]);
    // A página lê a mesma resposta inteira mesmo lendo devagar, depois de o hook já ter desistido.
    const res = await (win.fetch as typeof fetch)(base + '/api/v1/big-chunked');
    await until(() => skipped() === 3);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await res.text()).toBe('b'.repeat(5_000));
  });

  it('leitura em pedaços decodifica UTF-8 partido entre pedaços igual ao text()', async () => {
    const plain = await (await globalThis.fetch(base + '/api/v1/utf8-chunks')).text();
    const win = nodeWindow();
    const { captured } = hook(win);
    expect(await (await (win.fetch as typeof fetch)(base + '/api/v1/utf8-chunks')).text()).toBe(plain);
    await until(() => captured.length === 1);
    expect(captured[0]!.body).toBe(plain);
  });

  it('corpo já consumido antes do hook ver (não acontece na prática): conta como skipped', async () => {
    const win = nodeWindow((i: RequestInfo, init?: RequestInit) =>
      globalThis.fetch(i, init).then(async (r) => {
        await r.text();
        return r;
      }),
    );
    const { captured, skipped } = hook(win);
    await (win.fetch as typeof fetch)(base + '/api/v1/data');
    await until(() => skipped() === 1);
    expect(captured).toEqual([]);
  });

  it('tipos binários (image/*) não são lidos', async () => {
    const win = nodeWindow();
    const { captured, skipped } = hook(win);
    expect(await (await (win.fetch as typeof fetch)(base + '/api/v1/image')).text()).toBe('png-inventado');
    await new Promise((r) => setTimeout(r, 30));
    expect(captured).toEqual([]);
    expect(skipped()).toBe(0);
  });

  it('uma exceção dentro do hook (no consumidor ou no clone) não afeta a página', async () => {
    const win = nodeWindow();
    const thrower = hook(win, { onResponse: () => { throw new Error('bug no consumidor'); } });
    const r1 = await (win.fetch as typeof fetch)(base + '/api/v1/data');
    expect(await r1.text()).toBe(DATA);
    await until(() => thrower.h.stats.errors === 1);
    thrower.h.uninstall();
    vi.spyOn(Response.prototype, 'clone').mockImplementation(() => {
      throw new Error('bug no clone');
    });
    const win2 = nodeWindow();
    const h2 = hook(win2);
    const r2 = await (win2.fetch as typeof fetch)(base + '/api/v1/data');
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe(DATA);
    await until(() => h2.h.stats.errors === 1);
    expect(h2.captured).toEqual([]);
  });

  it('fetch.name/length/toString, Function.prototype.toString, descritor e Object.keys iguais aos de antes', () => {
    const win = nodeWindow();
    const fetchBefore = fnInfo(win.fetch as never);
    const desc = descInfo(win, 'fetch');
    const keys = Object.keys(win);
    const tsBefore = fnInfo(Function.prototype.toString as never);
    const tsDesc = descInfo(Function.prototype, 'toString');
    const errBefore = toStringError();
    const original = win.fetch;
    const originalToString = Function.prototype.toString;
    const { h } = hook(win);
    expect(win.fetch).not.toBe(original);
    expect(fnInfo(win.fetch as never)).toEqual(fetchBefore);
    expect(descInfo(win, 'fetch')).toEqual(desc);
    expect(Object.keys(win)).toEqual(keys);
    expect(Function.prototype.toString).not.toBe(originalToString);
    expect(fnInfo(Function.prototype.toString as never)).toEqual(tsBefore);
    expect(Function.prototype.toString.toString()).toBe(originalToString.call(originalToString));
    expect(descInfo(Function.prototype, 'toString')).toEqual(tsDesc);
    expect(toStringError()).toBe(errBefore);
    // Funções comuns continuam com o próprio texto.
    function inventada(a: number) {
      return a + 1;
    }
    expect(Function.prototype.toString.call(inventada)).toBe(originalToString.call(inventada));
    h.uninstall();
    expect(win.fetch).toBe(original);
    expect(Function.prototype.toString).toBe(originalToString);
  });
});

describe('XMLHttpRequest com o hook (XHR real do jsdom contra 127.0.0.1)', () => {
  type Win = Window & typeof globalThis;
  const newWindow = () => new JSDOM('<!doctype html><html><body></body></html>', { url: base + '/perfil_inventado/' }).window as unknown as Win;

  interface XhrRun {
    method?: string;
    url: string;
    responseType?: XMLHttpRequestResponseType;
    headers?: Record<string, string>;
    body?: unknown;
  }
  function runXhr(win: Win, o: XhrRun) {
    return new Promise<Record<string, unknown>>((resolve) => {
      const x = new win.XMLHttpRequest();
      const events: string[] = [];
      x.onreadystatechange = () => events.push('readystatechange:' + x.readyState);
      x.addEventListener('loadstart', () => events.push('loadstart'));
      x.addEventListener('progress', () => events.push('progress'));
      x.addEventListener('load', () => events.push('load:' + x.status));
      x.addEventListener('error', () => events.push('error'));
      x.addEventListener('loadend', () => {
        events.push('loadend');
        const rt = x.responseType;
        resolve({
          events: events.filter((e) => e !== 'progress'),
          status: x.status,
          statusText: x.statusText,
          responseType: rt,
          responseURL: x.responseURL,
          text: rt === '' || rt === 'text' ? x.responseText : null,
          response: rt === 'json' ? JSON.stringify(x.response) : rt === '' || rt === 'text' ? x.response : null,
          headers: x.getAllResponseHeaders().split('\r\n').filter((l) => l && !l.startsWith('date:') && !l.startsWith('keep-alive:')).sort(),
        });
      });
      x.open(o.method ?? 'GET', o.url);
      if (o.responseType) x.responseType = o.responseType;
      for (const [k, v] of Object.entries(o.headers ?? {})) x.setRequestHeader(k, v);
      x.send((o.body ?? null) as never);
    });
  }

  const jsdomHook = (win: Win) => hook(win as unknown as HookWindow);

  it('mesma ordem de eventos, status, responseText e headers com e sem hook; captura só as de interesse', async () => {
    const cases: XhrRun[] = [
      { url: '/api/v1/data?doc_id=5' },
      { url: '/api/v1/data', responseType: 'json' },
      { url: '/api/v1/data', responseType: 'text' },
      { url: '/graphql/query', method: 'post', headers: { 'X-FB-Friendly-Name': 'XhrQuery' }, body: 'doc_id=321&fb_api_req_friendly_name=Outro' },
      { url: '/api/v1/missing' },
      { url: '/other/data' },
      { url: '/api/v1/image' },
    ];
    const plainWin = newWindow();
    const plain = [];
    for (const c of cases) plain.push(await runXhr(plainWin, c));
    const win = newWindow();
    const { captured } = jsdomHook(win);
    const hooked = [];
    for (const c of cases) hooked.push(await runXhr(win, c));
    expect(hooked).toEqual(plain);
    expect(captured.map((c) => [c.kind, c.method, c.url.slice(base.length), c.status, c.docId, c.friendlyName])).toEqual([
      ['xhr', 'GET', '/api/v1/data?doc_id=5', 200, '5', undefined],
      ['xhr', 'GET', '/api/v1/data', 200, undefined, undefined],
      ['xhr', 'GET', '/api/v1/data', 200, undefined, undefined],
      ['xhr', 'POST', '/graphql/query', 201, '321', 'XhrQuery'],
      ['xhr', 'GET', '/api/v1/missing', 404, undefined, undefined],
    ]);
    expect(captured[0]!.body).toBe(DATA);
    expect(captured[1]!.body).toBe(JSON.stringify(JSON.parse(DATA)));
    expect(captured[3]!.body).toBe(plain[3]!.text);
  });

  it('só o XHR de interesse ganha um ouvinte (loadend, once); os outros, nenhum', async () => {
    const win = newWindow();
    const spy = vi.spyOn(win.EventTarget.prototype, 'addEventListener');
    jsdomHook(win);
    const hookCalls = () => spy.mock.calls.filter((c) => typeof c[2] === 'object' && c[2] !== null && (c[2] as AddEventListenerOptions).once === true);
    await runXhr(win, { url: '/other/data' });
    expect(hookCalls()).toHaveLength(0);
    await runXhr(win, { url: '/api/v1/data' });
    expect(hookCalls()).toHaveLength(1);
    expect(hookCalls()[0]![0]).toBe('loadend');
  });

  it('erro de rede e abort: a página vê o mesmo; nada é capturado', async () => {
    const plain = await runXhr(newWindow(), { url: '/api/v1/fail' });
    const win = newWindow();
    const { captured, h } = jsdomHook(win);
    expect(await runXhr(win, { url: '/api/v1/fail' })).toEqual(plain);
    const aborted = await new Promise<string[]>((resolve) => {
      const x = new win.XMLHttpRequest();
      const ev: string[] = [];
      x.addEventListener('abort', () => ev.push('abort'));
      x.addEventListener('loadend', () => resolve([...ev, 'loadend:' + x.status]));
      x.open('GET', '/api/v1/data');
      x.send();
      x.abort();
    });
    expect(aborted).toEqual(['abort', 'loadend:0']);
    expect(captured).toEqual([]);
    expect(h.stats.errors).toBe(0);
  });

  it('XHR reaproveitado: open de novo com um send de interesse em andamento não atribui o corpo seguinte à URL antiga', async () => {
    const reuse = (win: Win, first: string, second: string) =>
      new Promise<{ events: string[]; text: string; url: string }>((resolve) => {
        const x = new win.XMLHttpRequest();
        const events: string[] = [];
        x.addEventListener('abort', () => events.push('abort'));
        x.addEventListener('load', () => events.push('load'));
        x.addEventListener('loadend', () => {
          events.push('loadend');
          if (x.responseURL.endsWith(second)) resolve({ events, text: x.responseText, url: x.responseURL.slice(base.length) });
        });
        x.open('GET', first);
        x.send();
        // A primeira ainda está no servidor (/api/v1/slow responde em 300 ms): a página reabre o mesmo objeto.
        setTimeout(() => {
          x.open('GET', second);
          x.send();
        }, 30);
      });
    const plain = await reuse(newWindow(), '/api/v1/slow', '/other/data');
    const win = newWindow();
    const { captured, h } = jsdomHook(win);
    expect(await reuse(win, '/api/v1/slow', '/other/data')).toEqual(plain);
    await new Promise((r) => setTimeout(r, 400));
    // Nada capturado: a de interesse foi abortada e a segunda está fora do filtro.
    expect(captured).toEqual([]);
    expect(h.stats.errors).toBe(0);
    // Ao contrário (fora do filtro em andamento, depois de interesse): captura a segunda com o corpo dela.
    expect((await reuse(win, '/other/data?lento=1', '/api/v1/data')).text).toBe(DATA);
    await until(() => captured.length === 1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ url: base + '/api/v1/data', body: DATA });
    // Duas de interesse seguidas no mesmo objeto: só a segunda, com o próprio corpo.
    captured.length = 0;
    expect((await reuse(win, '/api/v1/slow', '/api/v1/data?doc_id=7')).text).toBe(DATA);
    await new Promise((r) => setTimeout(r, 400));
    expect(captured.map((c) => [c.url.slice(base.length), c.docId, c.body])).toEqual([['/api/v1/data?doc_id=7', '7', DATA]]);
  });

  it('send duplo (o segundo lança InvalidStateError) não estraga o ouvinte pendente nem atribui o corpo de outra URL', async () => {
    const win = newWindow();
    const { captured } = jsdomHook(win);
    // open(A), send(), send() (lança), open(B fora do filtro), send(): nada capturado.
    const x = new win.XMLHttpRequest();
    x.open('GET', '/api/v1/slow');
    x.send();
    expect(() => x.send()).toThrow();
    await new Promise((r) => setTimeout(r, 30));
    const second = new Promise<string>((r) => x.addEventListener('loadend', () => r(x.responseText)));
    x.open('GET', '/other/data');
    x.send();
    expect(await second).toBe(DATA);
    await new Promise((r) => setTimeout(r, 400));
    expect(captured).toEqual([]);
    // open(A), send(), send() (lança) e A termina: A capturada uma vez, com o próprio corpo.
    const y = new win.XMLHttpRequest();
    const done = new Promise<void>((r) => y.addEventListener('loadend', () => r()));
    y.open('GET', '/api/v1/slow');
    y.send();
    expect(() => y.send()).toThrow();
    await done;
    await until(() => captured.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(captured.map((c) => [c.url.slice(base.length), c.body])).toEqual([['/api/v1/slow', '{"lento":"inventado"}']]);
  });

  it('open recusado (método inválido) num XHR em andamento: mesma exceção, e a captura da requisição em curso continua', async () => {
    const win = newWindow();
    const { captured } = jsdomHook(win);
    const x = new win.XMLHttpRequest();
    const done = new Promise<void>((r) => x.addEventListener('loadend', () => r()));
    x.open('GET', '/api/v1/data');
    x.send();
    let plainErr = '';
    try {
      new win.XMLHttpRequest().open('MÉTODO INVÁLIDO', '/x');
    } catch (e) {
      plainErr = (e as Error).name;
    }
    expect(() => x.open('MÉTODO INVÁLIDO', '/x')).toThrow();
    try {
      x.open('MÉTODO INVÁLIDO', '/x');
    } catch (e) {
      expect((e as Error).name).toBe(plainErr);
    }
    await done;
    await until(() => captured.length === 1);
    expect(captured[0]).toMatchObject({ url: base + '/api/v1/data', body: DATA });
  });

  it('send que lança (open não chamado): mesma exceção, e o ouvinte do hook sai', () => {
    const win = newWindow();
    const plainErr = (() => {
      try {
        new win.XMLHttpRequest().send();
      } catch (e) {
        return (e as Error).name + ': ' + (e as Error).message;
      }
      return 'sem erro';
    })();
    jsdomHook(win);
    const x = new win.XMLHttpRequest();
    expect(() => x.send()).toThrow();
    try {
      x.send();
    } catch (e) {
      expect((e as Error).name + ': ' + (e as Error).message).toBe(plainErr);
    }
  });

  it('open/send/setRequestHeader: name, length, toString e descritores iguais; Object.keys(window) igual', () => {
    const win = newWindow();
    const proto = win.XMLHttpRequest.prototype as unknown as Record<string, never>;
    const names = ['open', 'send', 'setRequestHeader'];
    const before = names.map((k) => [fnInfo(proto[k] as never), descInfo(proto, k)]);
    const keys = Object.keys(win);
    const docKeys = Object.keys(win.document);
    const { h } = jsdomHook(win);
    expect(names.map((k) => [fnInfo(proto[k] as never), descInfo(proto, k)])).toEqual(before);
    expect(Object.keys(win)).toEqual(keys);
    expect(Object.keys(win.document)).toEqual(docKeys);
    h.uninstall();
  });

  it('uma exceção dentro do hook não afeta o XHR da página', async () => {
    const plain = await runXhr(newWindow(), { url: '/api/v1/data' });
    const win = newWindow();
    const t = hook(win as unknown as HookWindow, { onResponse: () => { throw new Error('bug'); } });
    expect(await runXhr(win, { url: '/api/v1/data' })).toEqual(plain);
    expect(t.h.stats.errors).toBe(1);
  });
});

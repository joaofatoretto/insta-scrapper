// JSON embutido no HTML, lado do content script (sessão 1.6). Páginas e blocos inventados: a estrutura require/__bbox
// observada em volta das fixtures embedded-post e embedded-reels do pacote shared (forma real, valores inventados).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { netEntrySchema, netResponsesResultSchema } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { parseNetEntry } from '@insta/shared/ig';
import { CaptureBuffer } from '../src/capture-buffer';
import { answerNet } from '../src/content-net';
import { collectEmbedded, embeddedPageUrl, navigationEntryUrl, startEmbeddedRead } from '../src/embedded-page';
import type { EmbeddedItem, LoadTiming } from '../src/embedded-page';
import { NET_LIST, NET_WAIT } from '../src/messages';
import type { NetWaitAnswer } from '../src/content-net';

const FIXTURES = join(import.meta.dirname, '..', '..', 'shared', 'test', 'fixtures', 'ig');
const fx = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FIXTURES, name + '.json'), 'utf8')) as Record<string, unknown>;
const PAGE_ID = 'cccccccccccccccccccccccccccccccc';
const POST_URL = 'https://www.instagram.com/p/EXEMPLO05/';

function preloader(data: unknown, query: string): unknown[] {
  return ['RelayPrefetchedStreamCache', 'next', [], ['adp_' + query + 'RelayPreloader_9z8y', { __bbox: { complete: true, result: { data, extensions: {} } } }]];
}
function block(...preloaders: unknown[][]): string {
  return JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: preloaders } }]]] });
}
const POST_BLOCK = block(preloader(fx('embedded-post'), 'PolarisPostRootQuery'));
const REELS_BLOCK = block(preloader(fx('embedded-reels'), 'PolarisClipsTabDesktopContainerQuery'));
const NOISE = ['{"require":[["Bootloader","handlePayload",[],[{"x":1}]]]}', '{"define":[["Config",[],{"a":1},2]]}'];

/** Documento inventado com os blocos (textContent posto pelo DOM, sem passar pelo parser de HTML). */
function pageWith(blocks: { text: string; type?: string }[], url = POST_URL): Document {
  const doc = new JSDOM('<!doctype html><head></head><body><main>Post inventado</main></body>', { url }).window.document;
  for (const b of blocks) {
    const s = doc.createElement('script');
    s.setAttribute('type', b.type ?? 'application/json');
    s.setAttribute('data-sjs', '');
    s.textContent = b.text;
    doc.body.appendChild(s);
  }
  return doc;
}

/** document em carga: readyState 'loading' até disparar o DOMContentLoaded (o content script começa em document_start). */
function loading(doc: Document): Document & LoadTiming & { fire(): void; state: string } {
  const listeners: (() => void)[] = [];
  const fake = {
    state: 'loading',
    get readyState() {
      return fake.state;
    },
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'DOMContentLoaded') listeners.push(fn);
    },
    querySelectorAll: (sel: string) => doc.querySelectorAll(sel),
    fire() {
      fake.state = 'interactive';
      for (const fn of listeners) fn();
    },
  };
  return fake as unknown as Document & LoadTiming & { fire(): void; state: string };
}

describe('embutido: leitura dos blocos (collectEmbedded)', () => {
  it('embutido: só blocos application/json com dado reconhecível viram entradas kind embedded', () => {
    const doc = pageWith([
      { text: NOISE[0]! },
      { text: POST_BLOCK },
      { text: NOISE[1]! },
      { text: POST_BLOCK, type: 'text/javascript' },
      { text: REELS_BLOCK },
    ]);
    const got = collectEmbedded(doc, POST_URL, 5_000);
    expect(got.skipped).toBe(0);
    expect(got.rejected).toBe(0);
    expect(got.items.map((i) => i.response.friendlyName)).toEqual(['PolarisPostRootQuery', 'PolarisClipsTabDesktopContainerQuery']);
    const r = got.items[0]!.response;
    expect(r).toEqual({
      kind: 'embedded',
      method: 'GET',
      url: POST_URL,
      status: 200,
      friendlyName: 'PolarisPostRootQuery',
      startedAt: 5_000,
      endedAt: 5_000,
      body: JSON.stringify({ data: fx('embedded-post') }),
    });
    expect(netEntrySchema.safeParse({ seq: 1, ...r }).success).toBe(true);
    expect(got.items[0]!.data).toEqual(fx('embedded-post'));
  });

  it('embutido: tetos por bloco, por página (caracteres e entradas) e por corpo', () => {
    const doc = pageWith([{ text: POST_BLOCK }, { text: REELS_BLOCK }, { text: POST_BLOCK }]);
    expect(collectEmbedded(doc, POST_URL, 1).items).toHaveLength(3);
    expect(collectEmbedded(doc, POST_URL, 1, { maxPageEntries: 2 }).items).toHaveLength(2);
    // Bloco acima do teto: pulado (contado), os outros seguem.
    const small = collectEmbedded(doc, POST_URL, 1, { maxBlockChars: REELS_BLOCK.length });
    expect(REELS_BLOCK.length).toBeLessThan(POST_BLOCK.length);
    expect(small.items.map((i) => i.response.friendlyName)).toEqual(['PolarisClipsTabDesktopContainerQuery']);
    expect(small.skipped).toBe(2);
    // Teto da página: o primeiro cabe, o resto não.
    const page = collectEmbedded(doc, POST_URL, 1, { maxPageChars: POST_BLOCK.length + 10 });
    expect(page.items).toHaveLength(1);
    expect(page.skipped).toBe(2);
  });

  it('embutido: URL da página só com origem e caminho; fora do Instagram não serve', () => {
    expect(embeddedPageUrl(POST_URL + '?igsh=abc#x')).toBe(POST_URL);
    expect(embeddedPageUrl('https://www.instagram.com/reels/EXEMPLO09/')).toBe('https://www.instagram.com/reels/EXEMPLO09/');
    for (const bad of ['https://evil.example/p/x/', 'https://www.instagram.com.evil.example/', '', undefined, null]) expect(embeddedPageUrl(bad)).toBeNull();
    expect(embeddedPageUrl('https://www.instagram.com/' + 'a'.repeat(20_000))).toBeNull();
    expect(navigationEntryUrl({ getEntriesByType: () => [{ name: POST_URL }] })).toBe(POST_URL);
    expect(navigationEntryUrl({ getEntriesByType: () => [] })).toBeUndefined();
    expect(navigationEntryUrl({ getEntriesByType: () => { throw new Error('x'); } })).toBeUndefined();
    expect(navigationEntryUrl(undefined)).toBeUndefined();
  });

  it('embutido: ler os blocos não muda a página', () => {
    const doc = pageWith([{ text: POST_BLOCK }, { text: NOISE[0]! }]);
    const before = doc.documentElement.outerHTML;
    const keys = Object.keys(doc.defaultView!).length;
    collectEmbedded(doc, POST_URL, 1);
    expect(doc.documentElement.outerHTML).toBe(before);
    expect(Object.keys(doc.defaultView!).length).toBe(keys);
  });
});

describe('embutido: uma vez por carga, no buffer da captura', () => {
  function rig(doc: Document & LoadTiming, opts: { href?: string; nav?: string } = {}) {
    const buffer = new CaptureBuffer({ pageId: PAGE_ID });
    const datas: EmbeddedItem['data'][] = [];
    const outcome = startEmbeddedRead({
      doc,
      href: () => opts.href ?? POST_URL,
      navigationUrl: () => opts.nav,
      now: () => 7_000,
      onItem: (item) => {
        buffer.push(item.response);
        datas.push(item.data);
      },
      onSkipped: (n) => buffer.noteSkipped(n),
    });
    return { buffer, datas, outcome };
  }

  it('embutido: no DOMContentLoaded põe as entradas no buffer uma vez só, e net_wait { kind: embedded } as acha', async () => {
    const doc = loading(pageWith([{ text: NOISE[0]! }, { text: POST_BLOCK }, { text: REELS_BLOCK }]));
    const { buffer, outcome } = rig(doc);
    expect(outcome).toBe('scheduled');
    expect(buffer.lastSeq).toBe(0);
    // Uma espera feita antes da carga terminar recebe a primeira entrada embedded.
    const early = answerNet(buffer, { type: NET_WAIT, filter: { kind: 'embedded' }, timeoutMs: 1_000 }) as Promise<NetWaitAnswer>;
    doc.fire();
    doc.fire();
    expect(buffer.stats().count).toBe(2);
    const first = await early;
    expect(first).toMatchObject({ ok: true, pageId: PAGE_ID, entry: { seq: 1, kind: 'embedded', friendlyName: 'PolarisPostRootQuery', url: POST_URL } });

    // Depois: net_wait com cursor 0 e net_responses veem as duas; o parser lê o post sem aviso de formato.
    const wait = (await answerNet(buffer, { type: NET_WAIT, filter: { kind: 'embedded', friendlyName: 'PolarisClipsTabDesktopContainerQuery' }, timeoutMs: 100, afterSeq: 0, pageId: PAGE_ID })) as NetWaitAnswer;
    expect(wait.ok).toBe(true);
    const list = answerNet(buffer, { type: NET_LIST, afterSeq: 0, pageId: PAGE_ID });
    const parsedList = netResponsesResultSchema.parse(list);
    expect(parsedList.entries.map((e) => e.kind)).toEqual(['embedded', 'embedded']);
    const post = parseNetEntry(parsedList.entries[0] as NetEntry);
    expect(post).toMatchObject({ kind: 'mediaInfo', result: { warnings: [], value: { shortcode: 'EXEMPLO05' } } });
    const reels = parseNetEntry(parsedList.entries[1] as NetEntry);
    expect(reels).toMatchObject({ kind: 'clipsFeed', result: { warnings: [] } });
    // Um filtro de rede (fetch/xhr) não casa com embedded.
    const net = (await answerNet(buffer, { type: NET_WAIT, filter: { kind: 'xhr' }, timeoutMs: 20, afterSeq: 0 })) as NetWaitAnswer;
    expect(net).toMatchObject({ ok: false, code: 'TIMEOUT' });
  });

  it('embutido: reinjetado depois da carga, lê na hora com a URL da navegação; sem essa URL, não lê', () => {
    const doc = pageWith([{ text: POST_BLOCK }]) as Document & LoadTiming;
    expect(doc.readyState).not.toBe('loading');
    const late = rig(doc, { href: 'https://www.instagram.com/explore/', nav: POST_URL + '?x=1' });
    expect(late.outcome).toBe('read');
    expect(late.buffer.list().entries.map((e) => e.url)).toEqual([POST_URL]);
    const none = rig(doc, { nav: undefined });
    expect(none.outcome).toBe('skipped');
    expect(none.buffer.lastSeq).toBe(0);
    const foreign = rig(doc, { nav: 'https://evil.example/p/x/' });
    expect(foreign.outcome).toBe('skipped');
  });

  it('embutido: página sem nada embutido (perfil) não põe nada; o dado vai junto para a conferência do viewer', () => {
    const empty = loading(pageWith([{ text: NOISE[0]! }, { text: NOISE[1]! }], 'https://www.instagram.com/perfil_inventado/'));
    const a = rig(empty);
    empty.fire();
    expect(a.buffer.lastSeq).toBe(0);
    const doc = loading(pageWith([{ text: POST_BLOCK }]));
    const b = rig(doc);
    doc.fire();
    expect(b.datas).toEqual([fx('embedded-post')]);
  });
});

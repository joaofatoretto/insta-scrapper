import { afterEach, describe, expect, it, vi } from 'vitest';
import { NET_BATCH_MAX_BYTES, NET_RESPONSES_MAX_LIMIT, netResponsesResultSchema } from '@insta/shared';
import type { NetEntry } from '@insta/shared';
import { CaptureBuffer, NetWaitError, entryBytes, randomHex128, utf8Length } from '../src/capture-buffer';
import { answerNet } from '../src/content-net';
import { NET_LIST, NET_WAIT } from '../src/messages';
import type { CapturedResponse } from '../src/net-validate';

// Respostas inventadas: nenhum dado real do Instagram.
const PAGE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_PAGE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
let clock = 1_000;
function resp(path: string, extra: Partial<CapturedResponse> = {}): CapturedResponse {
  clock += 10;
  return { kind: 'fetch', method: 'GET', url: 'https://www.instagram.com' + path, status: 200, startedAt: clock, endedAt: clock + 5, body: '{"ok":true}', ...extra };
}
const seqs = (entries: NetEntry[]) => entries.map((e) => e.seq);

afterEach(() => {
  vi.useRealTimers();
});

describe('utf8Length e entryBytes', () => {
  it('conta bytes UTF-8 como o TextEncoder (ASCII, acentos, BMP, emoji e surrogate solto)', () => {
    const hi = String.fromCharCode(0xd800);
    const lo = String.fromCharCode(0xdc00);
    for (const s of ['', 'abc', 'ação', '日本', 'a😀b', hi + 'x', 'x' + lo, hi]) {
      expect(utf8Length(s)).toBe(new TextEncoder().encode(s).length);
    }
  });
  it('o tamanho de uma entrada é o do JSON dela no fio', () => {
    const e = { seq: 1, ...resp('/api/v1/x/', { body: 'é"' + String.fromCharCode(92) + String.fromCharCode(1) }) };
    expect(entryBytes(e)).toBe(new TextEncoder().encode(JSON.stringify(e)).length);
  });
});

describe('randomHex128', () => {
  it('128 bits em hex, diferentes a cada chamada', () => {
    const a = randomHex128(crypto);
    const b = randomHex128(crypto);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('CaptureBuffer: tetos e cursores', () => {
  it('numera com seq crescente e guarda o pageId', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    expect(b.push(resp('/api/v1/a/'))?.seq).toBe(1);
    expect(b.push(resp('/api/v1/b/'))?.seq).toBe(2);
    expect(b.lastSeq).toBe(2);
    expect(b.list()).toMatchObject({ pageId: PAGE, nextSeq: 2, truncated: false, missed: 0 });
  });

  it('teto por quantidade: descarta os mais antigos e conta em dropped', () => {
    const b = new CaptureBuffer({ pageId: PAGE, maxEntries: 3 });
    for (let i = 0; i < 5; i++) b.push(resp('/api/v1/n' + i + '/'));
    const l = b.list();
    expect(seqs(l.entries)).toEqual([3, 4, 5]);
    expect(l.stats).toMatchObject({ count: 3, dropped: 2 });
    // Cursor antigo: avisa quantas se perderam entre ele e a primeira disponível.
    expect(b.list({ afterSeq: 0 }).missed).toBe(2);
    expect(b.list({ afterSeq: 1 }).missed).toBe(1);
    expect(b.list({ afterSeq: 2 }).missed).toBe(0);
  });

  it('teto por bytes: descarta os mais antigos até caber; bytes = soma do JSON das entradas', () => {
    const body = 'x'.repeat(1_000);
    const one = entryBytes({ seq: 1, ...resp('/api/v1/a/', { body }) });
    const b = new CaptureBuffer({ pageId: PAGE, maxBytes: one * 2 + 10 });
    b.push(resp('/api/v1/a/', { body }));
    b.push(resp('/api/v1/b/', { body }));
    b.push(resp('/api/v1/c/', { body }));
    const s = b.stats();
    expect(s.count).toBe(2);
    expect(s.dropped).toBe(1);
    expect(s.bytes).toBeLessThanOrEqual(one * 2 + 10);
    expect(s.bytes).toBe(b.list().entries.reduce((n, e) => n + entryBytes(e), 0));
    expect(seqs(b.list().entries)).toEqual([2, 3]);
  });

  it('entrada maior que o teto de uma entrada é recusada (rejected), sem consumir seq nem despejar as outras', () => {
    const b = new CaptureBuffer({ pageId: PAGE, maxEntryBytes: 500 });
    b.push(resp('/api/v1/a/'));
    expect(b.push(resp('/api/v1/grande/', { body: 'y'.repeat(600) }))).toBeNull();
    expect(b.push(resp('/api/v1/b/'))?.seq).toBe(2);
    expect(b.stats()).toMatchObject({ count: 2, rejected: 1, dropped: 0 });
  });

  it('contadores de skipped, invalid e rejected', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    b.noteSkipped();
    b.noteSkipped(3);
    b.noteSkipped(0);
    b.noteSkipped(-1);
    b.noteInvalid();
    b.noteRejected();
    expect(b.stats()).toEqual({ count: 0, bytes: 0, dropped: 0, rejected: 1, skipped: 4, invalid: 1 });
  });

  it('lotes com limite de quantidade e de bytes; nextSeq continua de onde parou; truncated avisa que há mais', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    for (let i = 0; i < 5; i++) b.push(resp('/api/v1/n' + i + '/', { body: 'z'.repeat(200) }));
    const size = entryBytes(b.list().entries[0]!);
    const a = b.list({ limit: 2 });
    expect(seqs(a.entries)).toEqual([1, 2]);
    expect(a).toMatchObject({ nextSeq: 2, truncated: true });
    const c = b.list({ afterSeq: a.nextSeq, maxBytes: size * 2 + 5 });
    expect(seqs(c.entries)).toEqual([3, 4]);
    expect(c.truncated).toBe(true);
    const d = b.list({ afterSeq: c.nextSeq });
    expect(seqs(d.entries)).toEqual([5]);
    expect(d).toMatchObject({ nextSeq: 5, truncated: false });
    // Nada novo: lote vazio, cursor parado.
    expect(b.list({ afterSeq: 5 })).toMatchObject({ entries: [], nextSeq: 5, truncated: false });
    // A primeira entrada sempre vai, mesmo maior que maxBytes (o buffer garante que ela cabe no fio).
    expect(seqs(b.list({ maxBytes: 1 }).entries)).toEqual([1]);
    // Tetos do protocolo valem mesmo com pedido maior.
    expect(b.list({ limit: 10_000 }).entries.length).toBeLessThanOrEqual(NET_RESPONSES_MAX_LIMIT);
    expect(b.list({ maxBytes: 10 * NET_BATCH_MAX_BYTES }).entries).toHaveLength(5);
  });

  it('pageId de outra página zera o cursor; cursor além do fim vira o fim', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    for (let i = 0; i < 3; i++) b.push(resp('/api/v1/n' + i + '/'));
    expect(seqs(b.list({ afterSeq: 2, pageId: OTHER_PAGE }).entries)).toEqual([1, 2, 3]);
    expect(seqs(b.list({ afterSeq: 2, pageId: PAGE }).entries)).toEqual([3]);
    expect(b.list({ afterSeq: 99 })).toMatchObject({ entries: [], nextSeq: 3 });
  });

  it('o lote passa no schema do protocolo (o que o service worker e o daemon conferem)', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    b.push(resp('/graphql/query', { method: 'POST', docId: '123', friendlyName: 'InventadaQuery' }));
    b.push(resp('/api/v1/x/', { kind: 'xhr' }));
    expect(netResponsesResultSchema.safeParse(b.list()).success).toBe(true);
  });
});

describe('CaptureBuffer.waitFor', () => {
  it('casa por caminho (prefixo), regex, docId, friendlyName, método e tipo', async () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    const w = {
      path: b.waitFor({ path: '/api/v1/users/' }, { timeoutMs: 1_000 }),
      regex: b.waitFor({ pathRegex: '^/api/v1/media/[0-9]+/comments/$' }, { timeoutMs: 1_000 }),
      doc: b.waitFor({ docId: '42' }, { timeoutMs: 1_000 }),
      name: b.waitFor({ friendlyName: 'AlvoQuery', method: 'POST', kind: 'xhr' }, { timeoutMs: 1_000 }),
    };
    expect(b.pendingWaits).toBe(4);
    b.push(resp('/api/v1/outra/'));
    b.push(resp('/api/v1/users/web_profile_info/'));
    b.push(resp('/api/v1/media/123/comments/'));
    b.push(resp('/graphql/query', { method: 'POST', docId: '42', friendlyName: 'AlvoQuery' })); // fetch: não casa com kind xhr
    b.push(resp('/graphql/query', { kind: 'xhr', method: 'POST', friendlyName: 'AlvoQuery' }));
    expect((await w.path).seq).toBe(2);
    expect((await w.regex).seq).toBe(3);
    expect((await w.doc).seq).toBe(4);
    expect((await w.name).seq).toBe(5);
    expect(b.pendingWaits).toBe(0);
  });

  it('sem afterSeq, só o que chegar depois do início da espera; com afterSeq, olha as já guardadas', async () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    b.push(resp('/api/v1/a/'));
    b.push(resp('/api/v1/a/'));
    const later = b.waitFor({ path: '/api/v1/a/' }, { timeoutMs: 1_000 });
    expect(await b.waitFor({ path: '/api/v1/a/' }, { timeoutMs: 1_000, afterSeq: 0 })).toMatchObject({ seq: 1 });
    expect(await b.waitFor({ path: '/api/v1/a/' }, { timeoutMs: 1_000, afterSeq: 1 })).toMatchObject({ seq: 2 });
    // pageId de outra página: cursor zera.
    expect(await b.waitFor({ path: '/api/v1/a/' }, { timeoutMs: 1_000, afterSeq: 2, pageId: OTHER_PAGE })).toMatchObject({ seq: 1 });
    b.push(resp('/api/v1/a/'));
    expect(await later).toMatchObject({ seq: 3 });
  });

  it('predicado: só casa quando ele aceita; exceção no predicado conta como não', async () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    const w = b.waitFor({ path: '/api/v1/' }, { timeoutMs: 1_000, predicate: (e) => e.body.includes('"alvo"') });
    const boom = b.waitFor({}, { timeoutMs: 50, predicate: () => { throw new Error('x'); } });
    b.push(resp('/api/v1/x/', { body: '{"outro":1}' }));
    b.push(resp('/api/v1/x/', { body: '{"alvo":1}' }));
    expect(await w).toMatchObject({ seq: 2 });
    await expect(boom).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('TIMEOUT com timers falsos, e os timers são limpos', async () => {
    vi.useFakeTimers();
    const b = new CaptureBuffer({ pageId: PAGE });
    const w = b.waitFor({ docId: '1' }, { timeoutMs: 5_000 });
    const ok = b.waitFor({ docId: '2' }, { timeoutMs: 5_000 });
    const caught = w.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(b.pendingWaits).toBe(2);
    b.push(resp('/graphql/query', { docId: '2' }));
    await expect(ok).resolves.toMatchObject({ seq: 1 });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;
    expect(err).toBeInstanceOf(NetWaitError);
    expect((err as NetWaitError).code).toBe('TIMEOUT');
    expect(b.pendingWaits).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('várias esperas simultâneas pelo mesmo filtro resolvem com a mesma entrada; teto de esperas: BUSY', async () => {
    const b = new CaptureBuffer({ pageId: PAGE, maxWaiters: 3 });
    const ws = [1, 2, 3].map(() => b.waitFor({ friendlyName: 'Q' }, { timeoutMs: 1_000 }));
    await expect(b.waitFor({}, { timeoutMs: 1_000 })).rejects.toMatchObject({ code: 'BUSY' });
    b.push(resp('/graphql/query', { friendlyName: 'Q' }));
    expect((await Promise.all(ws)).map((e) => e.seq)).toEqual([1, 1, 1]);
  });
});

describe('answerNet (content script)', () => {
  it('NET_LIST devolve o lote; pedido fora do formato: BAD_REQUEST', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    b.push(resp('/api/v1/a/'));
    expect(answerNet(b, { type: NET_LIST, afterSeq: 0, limit: 10, maxBytes: 1_000 })).toMatchObject({ pageId: PAGE, entries: [{ seq: 1 }] });
    for (const bad of [{ type: NET_LIST, limit: 0 }, { type: NET_LIST, afterSeq: -1 }, { type: NET_LIST, pageId: 'x' }, { type: NET_LIST, maxBytes: 10 ** 9 }]) {
      expect(answerNet(b, bad)).toEqual({ ok: false, code: 'BAD_REQUEST' });
    }
  });

  it('NET_WAIT resolve com a entrada ou com o código e o cursor (lastSeq)', async () => {
    vi.useFakeTimers();
    const b = new CaptureBuffer({ pageId: PAGE });
    b.push(resp('/api/v1/a/'));
    const hit = answerNet(b, { type: NET_WAIT, filter: { path: '/api/v1/a/' }, timeoutMs: 1_000, afterSeq: 0 });
    await expect(hit).resolves.toMatchObject({ ok: true, pageId: PAGE, entry: { seq: 1 } });
    const miss = answerNet(b, { type: NET_WAIT, filter: { path: '/api/v1/z/' }, timeoutMs: 1_000 });
    b.push(resp('/api/v1/b/'));
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(miss).resolves.toEqual({ ok: false, code: 'TIMEOUT', pageId: PAGE, lastSeq: 2 });
    await expect(answerNet(b, { type: NET_WAIT, filter: { x: 1 }, timeoutMs: 1_000 })).resolves.toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    await expect(answerNet(b, { type: NET_WAIT, filter: {}, timeoutMs: 10 ** 7 })).resolves.toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('outras mensagens: undefined (o content script segue com as dele)', () => {
    const b = new CaptureBuffer({ pageId: PAGE });
    expect(answerNet(b, { type: 'insta:status' })).toBeUndefined();
    expect(answerNet(b, null)).toBeUndefined();
  });
});

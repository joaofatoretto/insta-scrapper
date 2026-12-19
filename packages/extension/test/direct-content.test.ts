// Chamada direta no content script (sessão 2.6): DirectClient e answerDirect com um hook simulado (o mesmo contrato de
// respostas do canal). Dados inventados.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_CALL_TIMEOUT_MS } from '@insta/shared/constants';
import { DIRECT_HOOK_GRACE_MS, DIRECT_PROBE_MS, DirectClient, answerDirect } from '../src/content-direct';
import { DIRECT_GO, DIRECT_STATUS, parseDirectGoRequest } from '../src/messages';
import type { DirectReply, DirectRequest } from '../src/net-validate';

afterEach(() => {
  vi.useRealTimers();
});

const PAGE = { status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json' };

/** Hook simulado: responde na hora (como o canal real, dentro do dispatch) conforme o comportamento pedido. */
type Ready = { post_shortcode: boolean; media_comments: boolean };
const why = (r: Ready) => ({ post_shortcode: r.post_shortcode ? 'ok' as const : 'none' as const, media_comments: r.media_comments ? 'ok' as const : 'none' as const });
function fakeHook(behavior: { ready?: Ready | null; call?: (req: DirectRequest) => Omit<DirectReply, 'id'> | null }) {
  const sent: DirectRequest[] = [];
  const client: DirectClient = new DirectClient((req) => {
    sent.push(req);
    if (req.op === 'status') {
      if (behavior.ready === null) return;
      const ready = behavior.ready ?? { post_shortcode: true, media_comments: true };
      client.onReply({ id: req.id, ready, reasons: why(ready) });
      return;
    }
    const r = behavior.call ? behavior.call(req) : { ...PAGE, body: '{"status":"ok"}' };
    if (r) client.onReply({ id: req.id, ...r });
  });
  return { client, sent };
}

describe('DirectClient e answerDirect', () => {
  it('DIRECT_STATUS: o ready do hook; sem hook, tudo falso depois do prazo curto', async () => {
    const { client } = fakeHook({ ready: { post_shortcode: true, media_comments: false } });
    expect(await answerDirect(client, { type: DIRECT_STATUS })).toEqual({ ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'none' } });
    vi.useFakeTimers();
    const none = fakeHook({ ready: null });
    const p = answerDirect(none.client, { type: DIRECT_STATUS });
    await vi.advanceTimersByTimeAsync(DIRECT_PROBE_MS);
    expect(await p).toEqual({ ready: { post_shortcode: false, media_comments: false }, reasons: { post_shortcode: 'no_hook', media_comments: 'no_hook' } });
    expect(none.client.pending).toBe(0);
  });

  it('DIRECT_GO: confere o status antes; sem modelo do kind (ou sem hook), NO_TEMPLATE sem pedir a chamada', async () => {
    const off = fakeHook({ ready: { post_shortcode: false, media_comments: true } });
    expect(await answerDirect(off.client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO01' })).toEqual({ error: 'NO_TEMPLATE' });
    expect(off.sent.map((r) => r.op)).toEqual(['status']);
    vi.useFakeTimers();
    const none = fakeHook({ ready: null });
    const p = answerDirect(none.client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO01' });
    await vi.advanceTimersByTimeAsync(DIRECT_PROBE_MS);
    expect(await p).toEqual({ error: 'NO_TEMPLATE' });
    expect(none.sent.map((r) => r.op)).toEqual(['status']);
  });

  it('DIRECT_GO: a resposta da página sem o id; o pedido leva só kind e alvo', async () => {
    const { client, sent } = fakeHook({});
    expect(await answerDirect(client, { type: DIRECT_GO, kind: 'media_comments', target: '3000000000000000001_1000000001' })).toEqual({ ...PAGE, body: '{"status":"ok"}' });
    expect(sent[1]).toEqual({ op: 'call', id: expect.stringMatching(/^[A-Za-z0-9]+$/), kind: 'media_comments', target: '3000000000000000001_1000000001' });
    expect(sent[0]!.id).not.toBe(sent[1]!.id);
  });

  it('DIRECT_GO: TOO_LARGE com status e companhia; erros do hook passam como estão', async () => {
    const big = fakeHook({ call: () => ({ error: 'TOO_LARGE', ...PAGE }) });
    expect(await answerDirect(big.client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO01' })).toEqual({ error: 'TOO_LARGE', ...PAGE });
    for (const error of ['BUSY', 'NO_TEMPLATE', 'TIMEOUT', 'FAILED', 'BAD_REQUEST'] as const) {
      const h = fakeHook({ call: () => ({ error }) });
      expect(await answerDirect(h.client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO01' })).toEqual({ error });
    }
  });

  it('DIRECT_GO: o hook não responde a chamada no prazo dele mais a folga: TIMEOUT', async () => {
    vi.useFakeTimers();
    const { client } = fakeHook({ call: () => null });
    const p = answerDirect(client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO01' });
    await vi.advanceTimersByTimeAsync(DIRECT_CALL_TIMEOUT_MS + DIRECT_HOOK_GRACE_MS - 1);
    expect(client.pending).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ error: 'TIMEOUT' });
    expect(client.pending).toBe(0);
  });

  it('resposta de id desconhecido, ou de outra forma que a da operação, é ignorada', async () => {
    vi.useFakeTimers();
    const sent: DirectRequest[] = [];
    const client = new DirectClient((req) => sent.push(req));
    const p = client.status();
    client.onReply({ id: 'zz', ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'ok' } });
    client.onReply({ id: sent[0]!.id, error: 'BUSY' });
    expect(client.pending).toBe(1);
    client.onReply({ id: sent[0]!.id, ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'ok' } });
    expect(await p).toEqual({ ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'ok' } });
  });

  it('send que lança (canal ainda não criado): sem resposta, nada pendurado', async () => {
    const client = new DirectClient(() => {
      throw new Error('sem canal');
    });
    expect(await client.status()).toBeNull();
    expect(client.pending).toBe(0);
  });

  it('mensagens que não são da chamada direta: undefined; DIRECT_GO fora do formato: BAD_REQUEST sem falar com o hook', async () => {
    const { client, sent } = fakeHook({});
    expect(answerDirect(client, { type: 'insta:netList' })).toBeUndefined();
    expect(answerDirect(client, null)).toBeUndefined();
    expect(await answerDirect(client, { type: DIRECT_GO, kind: 'post_shortcode', target: 'com espaço' })).toEqual({ error: 'BAD_REQUEST' });
    expect(sent).toEqual([]);
  });
});

describe('parseDirectGoRequest', () => {
  it('só type, kind e alvo no formato do kind', () => {
    expect(parseDirectGoRequest({ type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO_01-a' })).toEqual({ type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO_01-a' });
    expect(parseDirectGoRequest({ type: DIRECT_GO, kind: 'media_comments', target: '1_2' })).toEqual({ type: DIRECT_GO, kind: 'media_comments', target: '1_2' });
    for (const bad of [
      { type: DIRECT_GO, kind: 'media_comments', target: 'EXEMPLO01' },
      { type: DIRECT_GO, kind: 'post_shortcode', target: 'a/b' },
      { type: DIRECT_GO, kind: 'media_info', target: '1' },
      { type: DIRECT_GO, kind: 'post_shortcode', target: 'EXEMPLO01', url: 'https://www.instagram.com/' },
      { type: DIRECT_GO, kind: 'post_shortcode' },
      { type: DIRECT_STATUS, kind: 'post_shortcode', target: 'EXEMPLO01' },
      [DIRECT_GO],
      null,
    ]) expect(parseDirectGoRequest(bad)).toBeNull();
  });
});

// Chamada direta no service worker (sessão 2.6): direct_status e direct_call com um navegador simulado cujo content script
// responde DIRECT_STATUS e DIRECT_GO com respostas simuladas da página. Guarda local real (storage em memória). Dados inventados.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_HARD_CAPS } from '@insta/shared';
import type { BlockCode, BlockSource } from '@insta/shared';
import { DIRECT_GO_WAIT_MS, directCall, directStatus } from '../src/direct';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { handleRequest } from '../src/logic';
import { CONTENT_STATUS, DIRECT_GO, DIRECT_STATUS } from '../src/messages';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const OK_BODY = JSON.stringify({ data: { xdt_api__v1__media__shortcode__web_info: { items: [{ code: 'OUTRO02' }] } }, status: 'ok' });
const PAGE = { status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json; charset=utf-8' };

afterEach(() => {
  vi.useRealTimers();
});

interface Behavior {
  loggedIn?: boolean;
  block?: { code: BlockCode; source: BlockSource };
  ready?: unknown;
  /** Resposta a DIRECT_GO (padrão: 200 com OK_BODY); 'hang' = nunca responde; 'gone' = content script sumiu. */
  go?: unknown;
}

class FakeTab implements BrowserApi {
  tab: TabInfo & { id: number } = { id: 9, windowId: 1, url: IG + '/perfil_inventado/', active: true, status: 'complete' };
  sent: { type: string }[] = [];
  logs: string[] = [];
  constructor(private readonly b: Behavior = {}) {}
  async queryTabs() {
    return [this.tab];
  }
  async getWindow() {
    return { state: 'normal', type: 'normal', focused: true };
  }
  async getTab() {
    return { ...this.tab };
  }
  sendMessage(_tabId: number, message: unknown): Promise<unknown> {
    const m = message as { type: string };
    this.sent.push(m);
    if (m.type === CONTENT_STATUS) {
      return Promise.resolve({ loggedIn: this.b.loggedIn ?? true, visibility: 'visible', ...(this.b.block ? { block: this.b.block } : {}) });
    }
    if (m.type === DIRECT_STATUS) return Promise.resolve(this.b.ready ?? { ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'ok' } });
    if (m.type === DIRECT_GO) {
      if (this.b.go === 'hang') return new Promise(() => {});
      if (this.b.go === 'gone') return Promise.reject(new Error('Receiving end does not exist.'));
      return Promise.resolve(this.b.go ?? { ...PAGE, body: OK_BODY });
    }
    return Promise.reject(new Error('mensagem inesperada'));
  }
  async injectContentScript() {
    throw new Error('não injeta');
  }
  scheduleReload() {}
  log(m: string) {
    this.logs.push(m);
  }
  goes() {
    return this.sent.filter((m) => m.type === DIRECT_GO);
  }
}

function storage(): GuardStorage {
  const data: Record<string, unknown> = {};
  return { get: async (k) => data[k], set: async (k, v) => void (data[k] = JSON.parse(JSON.stringify(v))) };
}

/** Guarda local e onSignal ligados como no background.ts (o sinal liga o bloqueio local). */
function ctx(now?: () => number) {
  const guard = new LocalGuard({ storage: storage(), ...(now ? { now } : {}) });
  const signals: string[] = [];
  const onSignal = (code: BlockCode, source: BlockSource) => {
    signals.push(code + '/' + source);
    void guard.block(code, source);
  };
  return { guard, signals, onSignal };
}

const post = { kind: 'post_shortcode', target: 'OUTRO02' };

describe('direct_call: recusas antes de a página chamar', () => {
  it('parâmetros inválidos: BAD_REQUEST sem tocar nas abas', async () => {
    for (const params of [undefined, {}, { kind: 'post_shortcode', target: 'com espaço' }, { kind: 'media_comments', target: 'EXEMPLO01' },
      { kind: 'media_info', target: '1' }, { ...post, extra: 1 }]) {
      const b = new FakeTab();
      expect(await directCall(b, params)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
      expect(b.sent).toEqual([]);
    }
  });

  it('bloqueio local ligado: BLOCKED com retryAt, sem perguntar à aba', async () => {
    const c = ctx();
    await c.guard.block('FEEDBACK_REQUIRED', 'network');
    const b = new FakeTab();
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'BLOCKED', retryAt: expect.any(Number) } });
    expect(b.sent).toEqual([]);
  });

  it('teto absoluto de direct_call: LOCAL_CAP sem chamar; cada chamada feita conta um', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const c = ctx(() => now);
    const b = new FakeTab();
    for (let i = 0; i < LOCAL_HARD_CAPS.direct_call.perHour; i++) {
      now += 1_000;
      expect((await directCall(b, post, c)).ok).toBe(true);
    }
    const before = b.goes().length;
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP', retryAt: expect.any(Number) } });
    expect(b.goes().length).toBe(before);
  });

  it('aba em /challenge/: sinal CHALLENGE_URL e BLOCKED, nada chamado nem contado', async () => {
    const c = ctx();
    const b = new FakeTab();
    b.tab.url = IG + '/challenge/1/abc/';
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(c.signals).toEqual(['CHALLENGE_URL/url']);
    expect(b.goes()).toEqual([]);
  });

  it('aviso de bloqueio na tela: o sinal do content script e BLOCKED', async () => {
    const c = ctx();
    const b = new FakeTab({ block: { code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen' } });
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(c.signals).toEqual(['SCREEN_TRY_AGAIN_LATER/screen']);
    expect(b.goes()).toEqual([]);
  });

  it('aba deslogada: NOT_LOGGED_IN sem chamar', async () => {
    const c = ctx();
    const b = new FakeTab({ loggedIn: false });
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'NOT_LOGGED_IN' } });
    expect(b.goes()).toEqual([]);
    expect(c.signals).toEqual([]);
  });

  it('sem modelo vivo (ou content script anterior à 2.6, ou resposta fora do formato): NO_TEMPLATE sem chamar e sem contar', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const c = ctx(() => now);
    for (const ready of [{ ready: { post_shortcode: false, media_comments: true } }, { error: 'INVENTADO' }, { ready: { post_shortcode: 'sim' } }]) {
      const b = new FakeTab({ ready });
      expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'NO_TEMPLATE' } });
      expect(b.goes()).toEqual([]);
    }
    // Nada foi contado: cabem todas as chamadas da hora.
    const b = new FakeTab();
    for (let i = 0; i < LOCAL_HARD_CAPS.direct_call.perHour; i++) {
      now += 1_000;
      expect((await directCall(b, post, c)).ok).toBe(true);
    }
  });

  it('sem aba do Instagram: NO_IG_TAB', async () => {
    const b = new FakeTab();
    b.queryTabs = async () => [];
    expect(await directCall(b, post)).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
  });
});

describe('direct_call: a resposta da página', () => {
  it('ok: 200 com objeto JSON passa o corpo; o pedido ao content script leva só kind e alvo; log sem alvo nem corpo', async () => {
    const c = ctx();
    const b = new FakeTab();
    expect(await directCall(b, post, c)).toEqual({ ok: true, result: { outcome: 'ok', kind: 'post_shortcode', status: 200, body: OK_BODY } });
    expect(b.goes()).toEqual([{ type: DIRECT_GO, kind: 'post_shortcode', target: 'OUTRO02' }]);
    expect(c.signals).toEqual([]);
    expect(b.logs).toEqual(['direct_call: post_shortcode ok (200)']);
    expect(b.logs.join()).not.toContain('OUTRO02');
  });

  const blocked: [string, Record<string, unknown>, BlockCode][] = [
    ['401', { ...PAGE, status: 401, body: '' }, 'HTTP_401'],
    ['403', { ...PAGE, status: 403, body: '{"status":"ok"}' }, 'HTTP_403'],
    ['429', { ...PAGE, status: 429, contentType: 'text/html', body: '<html>inventado</html>' }, 'HTTP_429'],
    ['HTML no lugar de JSON', { ...PAGE, contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html></html>' }, 'NOT_JSON'],
    ['corpo vazio', { ...PAGE, body: '' }, 'NOT_JSON'],
    ['500 em HTML', { ...PAGE, status: 500, contentType: 'text/html', body: '<html>erro</html>' }, 'NOT_JSON'],
    ['mensagem de espera (status fail)', { ...PAGE, status: 400, body: JSON.stringify({ status: 'fail', message: 'Please wait a few minutes before you try again.' }) }, 'HTTP_429'],
    ['outra origem', { ...PAGE, sameOrigin: false, finalPath: '/x', body: '{}' }, 'NOT_JSON'],
    ['redirecionado para o login', { ...PAGE, finalPath: '/accounts/login/', contentType: 'text/html', body: '<html></html>' }, 'LOGIN_REQUIRED'],
    ['login_required', { ...PAGE, status: 400, body: JSON.stringify({ message: 'login_required', status: 'fail' }) }, 'LOGIN_REQUIRED'],
    ['require_login', { ...PAGE, body: JSON.stringify({ require_login: true }) }, 'LOGIN_REQUIRED'],
    ['terminou em /challenge/', { ...PAGE, finalPath: '/challenge/abc/', body: '{}' }, 'CHALLENGE_URL'],
    ['checkpoint_required', { ...PAGE, status: 400, body: JSON.stringify({ message: 'checkpoint_required', checkpoint_url: '/challenge/x/' }) }, 'CHECKPOINT_REQUIRED'],
    ['feedback_required', { ...PAGE, status: 400, body: JSON.stringify({ message: 'feedback_required', spam: true, status: 'fail' }) }, 'FEEDBACK_REQUIRED'],
    ['challenge_required', { ...PAGE, body: JSON.stringify({ message: 'challenge_required', challenge: { url: '/x' } }) }, 'CHALLENGE_REQUIRED'],
    ['403 grande demais', { error: 'TOO_LARGE', ...PAGE, status: 403 }, 'HTTP_403'],
    ['HTML grande demais', { error: 'TOO_LARGE', ...PAGE, contentType: 'text/html' }, 'NOT_JSON'],
  ];
  it.each(blocked)('%s: blocked com o código, onSignal(código, network) e o bloqueio local ligado', async (_name, go, code) => {
    const c = ctx();
    const b = new FakeTab({ go });
    const out = await directCall(b, post, c);
    expect(out).toEqual({ ok: true, result: { outcome: 'blocked', kind: 'post_shortcode', status: go.status, block: code } });
    expect(c.signals).toEqual([code + '/network']);
    expect(b.logs.at(-1)).toBe('direct_call: post_shortcode blocked ' + code + ' (' + go.status + ')');
    // Depois do sinal, nada mais passa: a guarda local recusa antes de perguntar à aba.
    await new Promise((r) => setTimeout(r, 0));
    const n = b.sent.length;
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(b.sent.length).toBe(n);
  });

  it.each([
    ['404', { ...PAGE, status: 404, body: JSON.stringify({ message: 'Media not found (inventado)', status: 'fail' }) }, 404, 'status'],
    ['500 com JSON de erro', { ...PAGE, status: 500, body: JSON.stringify({ status: 'fail', message: 'inventado' }) }, 500, 'status'],
    ['200 com status fail', { ...PAGE, body: JSON.stringify({ status: 'fail', message: 'inventado' }) }, 200, 'shape'],
    ['200 com errors[]', { ...PAGE, body: JSON.stringify({ errors: [{ message: 'inventado' }], data: null }) }, 200, 'shape'],
    ['200 grande demais', { error: 'TOO_LARGE', ...PAGE }, 200, 'too_large'],
    ['erro de rede', { error: 'FAILED' }, 0, 'status'],
  ])('%s: failed com o motivo, sem sinal', async (_name, go, status, reason) => {
    const c = ctx();
    const b = new FakeTab({ go });
    expect(await directCall(b, post, c)).toEqual({ ok: true, result: { outcome: 'failed', kind: 'post_shortcode', status, reason } });
    expect(c.signals).toEqual([]);
  });

  it.each([
    ['NO_TEMPLATE', 'NO_TEMPLATE'],
    ['BUSY', 'BUSY'],
    ['TIMEOUT', 'TIMEOUT'],
    ['BAD_REQUEST', 'BAD_REQUEST'],
  ])('recusa do hook %s vira o erro %s, sem sinal', async (error, code) => {
    const c = ctx();
    const b = new FakeTab({ go: { error } });
    expect(await directCall(b, post, c)).toMatchObject({ ok: false, error: { code } });
    expect(c.signals).toEqual([]);
  });

  it('resposta fora do formato (com URL, cabeçalhos ou corpo grande): INVALID_RESPONSE, sem sinal', async () => {
    for (const go of [
      { ...PAGE, body: '{}', url: IG + '/api/graphql' },
      { ...PAGE, body: '{}', headers: { 'x-csrftoken': 'x' } },
      { ...PAGE, body: 'x'.repeat(2 * 1024 * 1024 + 1) },
      { ...PAGE, status: '200', body: '{}' },
      { error: 'INVENTADO' },
      42,
    ]) {
      const c = ctx();
      expect(await directCall(new FakeTab({ go }), post, c)).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
      expect(c.signals).toEqual([]);
    }
  });

  it('content script some no meio: CONTENT_SCRIPT_UNAVAILABLE; não responde no prazo: TIMEOUT', async () => {
    expect(await directCall(new FakeTab({ go: 'gone' }), post)).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
    vi.useFakeTimers();
    const p = directCall(new FakeTab({ go: 'hang' }), post);
    await vi.advanceTimersByTimeAsync(DIRECT_GO_WAIT_MS);
    expect(await p).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });

  it('o prazo total cabe no do daemon (DIRECT_CALL_TIMEOUT_MS + 2 * DIRECT_CALL_MARGIN_MS)', async () => {
    const { DIRECT_CALL_MARGIN_MS, DIRECT_CALL_TIMEOUT_MS } = await import('@insta/shared');
    const { DIRECT_SELECT_BUDGET_MS, DIRECT_STATUS_WAIT_MS } = await import('../src/direct');
    expect(DIRECT_SELECT_BUDGET_MS + DIRECT_STATUS_WAIT_MS + DIRECT_GO_WAIT_MS).toBeLessThan(DIRECT_CALL_TIMEOUT_MS + 2 * DIRECT_CALL_MARGIN_MS);
  });
});

describe('direct_status', () => {
  it('o ready da aba; sem resposta do content script (ou fora do formato): tudo falso', async () => {
    const b = new FakeTab({ ready: { ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'rejected_header' } } });
    expect(await directStatus(b)).toEqual({
      ok: true, result: { ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'rejected_header' } },
    });
    // Só códigos no log do service worker.
    expect(b.logs).toEqual(['direct_status: post_shortcode=ok media_comments=rejected_header']);
    // O contrato do daemon (directStatusResultSchema) leva ready e os motivos (só códigos, para diagnóstico).
    const { directStatusResultSchema } = await import('@insta/shared');
    const out = await directStatus(b);
    expect(out.ok && directStatusResultSchema.parse(out.result)).toEqual({
      ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'rejected_header' },
    });
    // Content script anterior ao diagnóstico (só ready): motivo deduzido.
    expect(await directStatus(new FakeTab({ ready: { ready: { post_shortcode: true, media_comments: false } } }))).toEqual({
      ok: true, result: { ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'ok', media_comments: 'none' } },
    });
    expect(await directStatus(new FakeTab({ ready: { nada: 1 } }))).toEqual({
      ok: true, result: { ready: { post_shortcode: false, media_comments: false }, reasons: { post_shortcode: 'no_hook', media_comments: 'no_hook' } },
    });
    // ready e motivo desencontrados: fora do formato.
    expect(await directStatus(new FakeTab({ ready: { ready: { post_shortcode: true, media_comments: false }, reasons: { post_shortcode: 'x', media_comments: 'none' } } }))).toMatchObject({
      ok: true, result: { reasons: { post_shortcode: 'no_hook' } },
    });
  });

  it('aba deslogada, em /challenge/ ou com aviso: tudo falso sem perguntar os modelos', async () => {
    const tabs = [new FakeTab({ loggedIn: false }), new FakeTab({ block: { code: 'SCREEN_RESTRICTED', source: 'screen' } }), new FakeTab()];
    tabs[2]!.tab.url = IG + '/challenge/1/';
    for (const b of tabs) {
      expect(await directStatus(b)).toMatchObject({ ok: true, result: { ready: { post_shortcode: false, media_comments: false } } });
      expect(b.sent.some((m) => m.type === DIRECT_STATUS)).toBe(false);
    }
  });

  it('sem aba: NO_IG_TAB', async () => {
    const b = new FakeTab();
    b.queryTabs = async () => [];
    expect(await directStatus(b)).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
  });
});

describe('pelo handleRequest (o que o daemon chama)', () => {
  it('direct_status e direct_call roteados, com a guarda local e onSignal do contexto', async () => {
    const c = ctx();
    const b = new FakeTab();
    expect(await handleRequest({ type: 'request', id: 'r1', method: 'direct_status' }, b, c)).toEqual({
      type: 'response', id: 'r1', ok: true, result: { ready: { post_shortcode: true, media_comments: true }, reasons: { post_shortcode: 'ok', media_comments: 'ok' } },
    });
    expect(await handleRequest({ type: 'request', id: 'r2', method: 'direct_call', params: post }, b, c)).toEqual({
      type: 'response', id: 'r2', ok: true, result: { outcome: 'ok', kind: 'post_shortcode', status: 200, body: OK_BODY },
    });
    const blockedTab = new FakeTab({ go: { ...PAGE, status: 429, body: '' } });
    expect(await handleRequest({ type: 'request', id: 'r3', method: 'direct_call', params: post }, blockedTab, c)).toMatchObject({
      ok: true, result: { outcome: 'blocked', block: 'HTTP_429' },
    });
    expect(c.signals).toEqual(['HTTP_429/network']);
    await new Promise((r) => setTimeout(r, 0));
    expect(await handleRequest({ type: 'request', id: 'r4', method: 'direct_call', params: post }, b, c)).toMatchObject({
      ok: false, error: { code: 'BLOCKED', retryAt: expect.any(Number) },
    });
    expect(await handleRequest({ type: 'request', id: 'r5', method: 'direct_call', params: { kind: 'x' } }, b, c)).toMatchObject({
      ok: false, error: { code: 'BAD_REQUEST' },
    });
  });
});

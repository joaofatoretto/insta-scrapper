// Chamada direta (sessão 2.6): classificação das respostas e contratos do protocolo. Respostas simuladas e dados inventados.
import { describe, expect, it } from 'vitest';
import { classifyDirectResponse } from '../src/block';
import type { DirectAnswer } from '../src/block';
import { DIRECT_COMMENTS_PATH, DIRECT_MEDIA_ID_PATTERN } from '../src/constants';
import { GOVERNOR_CLASS_DEFAULTS, LOCAL_HARD_CAPS, SHARED_BUDGETS } from '../src/limits';
import { directCallParamsSchema, directCallResultSchema, directStatusResultSchema, netEntrySchema } from '../src/methods';

const ok = (over: Partial<DirectAnswer> = {}): DirectAnswer => ({
  status: 200, finalPath: '/api/graphql', sameOrigin: true, contentType: 'application/json; charset=utf-8',
  body: JSON.stringify({ data: { item: { id: '1' } }, status: 'ok' }), ...over,
});

describe('classifyDirectResponse', () => {
  it('200 com objeto JSON: ok', () => {
    expect(classifyDirectResponse(ok())).toEqual({ outcome: 'ok' });
    expect(classifyDirectResponse(ok({ body: 'for (;;);' + JSON.stringify({ status: 'ok' }) }))).toEqual({ outcome: 'ok' });
  });
  it('401, 403 e 429: sinal, qualquer corpo', () => {
    expect(classifyDirectResponse(ok({ status: 401, body: '' }))).toEqual({ outcome: 'blocked', block: 'HTTP_401' });
    expect(classifyDirectResponse(ok({ status: 403, body: '{"status":"ok"}' }))).toEqual({ outcome: 'blocked', block: 'HTTP_403' });
    expect(classifyDirectResponse(ok({ status: 429, body: '<html></html>' }))).toEqual({ outcome: 'blocked', block: 'HTTP_429' });
  });
  it('checkpoint, feedback, challenge e spam no primeiro nível: o código da captura', () => {
    expect(classifyDirectResponse(ok({ status: 400, body: JSON.stringify({ message: 'checkpoint_required', checkpoint_url: '/challenge/x/' }) })))
      .toEqual({ outcome: 'blocked', block: 'CHECKPOINT_REQUIRED' });
    expect(classifyDirectResponse(ok({ status: 400, body: JSON.stringify({ message: 'feedback_required', spam: true, status: 'fail' }) })))
      .toEqual({ outcome: 'blocked', block: 'FEEDBACK_REQUIRED' });
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ message: 'challenge_required', challenge: { url: '/x' } }) })))
      .toEqual({ outcome: 'blocked', block: 'CHALLENGE_REQUIRED' });
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ spam: true }) }))).toEqual({ outcome: 'blocked', block: 'SPAM' });
  });
  it('login_required, require_login e a tela de login: LOGIN_REQUIRED', () => {
    expect(classifyDirectResponse(ok({ status: 400, body: JSON.stringify({ message: 'login_required', status: 'fail' }) })))
      .toEqual({ outcome: 'blocked', block: 'LOGIN_REQUIRED' });
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ require_login: true }) }))).toEqual({ outcome: 'blocked', block: 'LOGIN_REQUIRED' });
    expect(classifyDirectResponse(ok({ finalPath: '/accounts/login/', contentType: 'text/html', body: '<html></html>' })))
      .toEqual({ outcome: 'blocked', block: 'LOGIN_REQUIRED' });
  });
  it('terminou em /challenge/: CHALLENGE_URL; fora da origem: NOT_JSON', () => {
    expect(classifyDirectResponse(ok({ finalPath: '/challenge/abc/' }))).toEqual({ outcome: 'blocked', block: 'CHALLENGE_URL' });
    expect(classifyDirectResponse(ok({ sameOrigin: false }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
  });
  it('200 com HTML, vazio, lista ou texto: NOT_JSON', () => {
    expect(classifyDirectResponse(ok({ contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html></html>' })))
      .toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
    expect(classifyDirectResponse(ok({ body: '' }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
    expect(classifyDirectResponse(ok({ body: '[]' }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
    expect(classifyDirectResponse(ok({ contentType: 'text/html', body: '{"status":"ok"}' }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
  });
  it('400, 404 e 5xx com JSON sem sinal: failed (status), nunca abre o disjuntor', () => {
    expect(classifyDirectResponse(ok({ status: 404, body: JSON.stringify({ message: 'Media not found or unavailable', status: 'fail' }) })))
      .toEqual({ outcome: 'failed', reason: 'status' });
    expect(classifyDirectResponse(ok({ status: 500, body: JSON.stringify({ status: 'fail', message: 'erro inventado' }) }))).toEqual({ outcome: 'failed', reason: 'status' });
  });
  it('HTML ou corpo que não é JSON em qualquer status: NOT_JSON', () => {
    expect(classifyDirectResponse(ok({ status: 500, contentType: 'text/html', body: '<html>erro</html>' }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
    expect(classifyDirectResponse(ok({ status: 400, body: '' }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
    expect(classifyDirectResponse(ok({ status: 404, contentType: 'text/html', body: '{"status":"ok"}' }))).toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
  });
  it('mensagem de espera do Instagram com status fail: HTTP_429, em qualquer status', () => {
    expect(classifyDirectResponse(ok({ status: 400, body: JSON.stringify({ message: 'Please wait a few minutes before you try again.', status: 'fail' }) })))
      .toEqual({ outcome: 'blocked', block: 'HTTP_429' });
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ message: 'Tente novamente mais tarde', status: 'fail' }) })))
      .toEqual({ outcome: 'blocked', block: 'HTTP_429' });
    // Só no primeiro nível de um status fail: a mesma frase numa legenda não conta.
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ data: { caption: 'Please wait a few minutes' }, status: 'ok' }) }))).toEqual({ outcome: 'ok' });
  });
  it('200 com status fail ou errors[] sem código conhecido: failed (shape)', () => {
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ status: 'fail', message: 'algo inventado' }) }))).toEqual({ outcome: 'failed', reason: 'shape' });
    expect(classifyDirectResponse(ok({ body: JSON.stringify({ errors: [{ message: 'doc expirado (inventado)' }], data: null }) })))
      .toEqual({ outcome: 'failed', reason: 'shape' });
  });
  it('as palavras aninhadas (legenda, comentário) nunca disparam', () => {
    const body = JSON.stringify({ data: { item: { caption: { text: 'login_required feedback_required checkpoint_required' }, require_login: true } } });
    expect(classifyDirectResponse(ok({ body }))).toEqual({ outcome: 'ok' });
  });
  it('nunca lança', () => {
    expect(classifyDirectResponse({ status: 200, finalPath: null, sameOrigin: true, contentType: null, body: undefined as unknown as string }))
      .toEqual({ outcome: 'blocked', block: 'NOT_JSON' });
  });
});

describe('contratos de direct_call', () => {
  it('alvo conforme o kind', () => {
    expect(directCallParamsSchema.safeParse({ kind: 'post_shortcode', target: 'EXEMPLO_01-a' }).success).toBe(true);
    expect(directCallParamsSchema.safeParse({ kind: 'post_shortcode', target: 'com espaço' }).success).toBe(false);
    expect(directCallParamsSchema.safeParse({ kind: 'media_comments', target: '3000000000000000001_1000000001' }).success).toBe(true);
    expect(directCallParamsSchema.safeParse({ kind: 'media_comments', target: '3000000000000000001' }).success).toBe(true);
    expect(directCallParamsSchema.safeParse({ kind: 'media_comments', target: 'EXEMPLO01' }).success).toBe(false);
    expect(directCallParamsSchema.safeParse({ kind: 'media_info', target: '1' }).success).toBe(false);
    expect(directCallParamsSchema.safeParse({ kind: 'post_shortcode', target: 'X', extra: 1 }).success).toBe(false);
  });
  it('resultado: ok só com 200 e corpo; blocked com código conhecido; failed com motivo', () => {
    expect(directCallResultSchema.safeParse({ outcome: 'ok', kind: 'post_shortcode', status: 200, body: '{}' }).success).toBe(true);
    expect(directCallResultSchema.safeParse({ outcome: 'ok', kind: 'post_shortcode', status: 404, body: '{}' }).success).toBe(false);
    expect(directCallResultSchema.safeParse({ outcome: 'blocked', kind: 'media_comments', status: 403, block: 'HTTP_403' }).success).toBe(true);
    expect(directCallResultSchema.safeParse({ outcome: 'blocked', kind: 'media_comments', status: 403, block: 'INVENTADO' }).success).toBe(false);
    expect(directCallResultSchema.safeParse({ outcome: 'failed', kind: 'media_comments', status: 404, reason: 'status' }).success).toBe(true);
    expect(directCallResultSchema.safeParse({ outcome: 'failed', kind: 'media_comments', status: 404, reason: 'status', body: '{}' }).success).toBe(false);
    expect(directStatusResultSchema.safeParse({ ready: { post_shortcode: true, media_comments: false } }).success).toBe(true);
    expect(directStatusResultSchema.safeParse({ ready: { post_shortcode: true } }).success).toBe(false);
  });
  it('caminho do modelo de comentários e id de mídia', () => {
    expect(DIRECT_COMMENTS_PATH.exec('/api/v1/media/3000000000000000001/comments/')?.[1]).toBe('3000000000000000001');
    expect(DIRECT_COMMENTS_PATH.exec('/api/v1/media/3000000000000000001_1000000001/comments/')?.[1]).toBe('3000000000000000001_1000000001');
    expect(DIRECT_COMMENTS_PATH.test('/api/v1/media/3000000000000000001/comments/1/child_comments/')).toBe(false);
    expect(DIRECT_COMMENTS_PATH.test('/api/v1/media/3000000000000000001/info/')).toBe(false);
    expect(DIRECT_MEDIA_ID_PATTERN.test('1_2')).toBe(true);
    expect(DIRECT_MEDIA_ID_PATTERN.test('1_')).toBe(false);
  });
  it('nomes do pedido numa entrada: só nomes no formato', () => {
    const base = { seq: 1, kind: 'xhr', method: 'POST', url: 'https://www.instagram.com/api/graphql', status: 200, startedAt: 1, endedAt: 2, body: '{}' };
    expect(netEntrySchema.safeParse({ ...base, request: { headers: ['content-type', 'x-csrftoken'], fields: ['av', '__req'], variables: ['shortcode'] } }).success).toBe(true);
    expect(netEntrySchema.safeParse({ ...base, request: { headers: ['X-Upper'] } }).success).toBe(false);
    expect(netEntrySchema.safeParse({ ...base, request: { headers: ['content-type: abc'] } }).success).toBe(false);
    expect(netEntrySchema.safeParse({ ...base, request: { headers: [], values: ['x'] } }).success).toBe(false);
    expect(netEntrySchema.safeParse(base).success).toBe(true);
  });
});

describe('limites da chamada direta (teto mínimo da rampa)', () => {
  it('poucas por hora e por dia, abaixo dos tetos absolutos, pausa mais longa que a de página', () => {
    const d = GOVERNOR_CLASS_DEFAULTS.direct_call;
    expect(d.perDay).toBeLessThanOrEqual(20);
    expect(d.perHour).toBeLessThanOrEqual(5);
    expect(d.perDay).toBeLessThanOrEqual(LOCAL_HARD_CAPS.direct_call.perDay);
    expect(d.pause.medianMs).toBeGreaterThan(GOVERNOR_CLASS_DEFAULTS.page_view.pause.medianMs);
  });
  it('page_view e direct_call somam no orçamento de page_view', () => {
    expect(SHARED_BUDGETS).toContainEqual({ classes: ['page_view', 'direct_call'], capsOf: 'page_view' });
  });
});

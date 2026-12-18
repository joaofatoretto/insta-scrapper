// Detector de sinais de bloqueio: corpos simulados (inventados), nunca respostas reais.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BLOCK_CODES, BLOCK_SCAN_MAX_CHARS, detectBlockInPath, detectBlockInResponse, detectBlockInUrl, isBlockCode, isBlockSource,
} from '../src/block';

const API = 'https://www.instagram.com/api/v1/web/likes/123/like/';
const res = (body: unknown, status = 400, url = API) => ({ status, url, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('detectBlockInResponse: cada código', () => {
  it('HTTP 429, qualquer corpo', () => {
    expect(detectBlockInResponse(res('', 429))).toBe('HTTP_429');
    expect(detectBlockInResponse(res('<html>muitos pedidos</html>', 429))).toBe('HTTP_429');
  });
  it('message feedback_required (com spam e status fail): FEEDBACK_REQUIRED', () => {
    expect(detectBlockInResponse(res({ message: 'feedback_required', spam: true, status: 'fail' }))).toBe('FEEDBACK_REQUIRED');
    expect(detectBlockInResponse(res({ message: 'feedback_required' }, 200))).toBe('FEEDBACK_REQUIRED');
  });
  it('spam: true no primeiro nível: SPAM', () => {
    expect(detectBlockInResponse(res({ spam: true, status: 'fail', message: 'Tente novamente mais tarde' }))).toBe('SPAM');
  });
  it('checkpoint_required (message ou checkpoint_url): CHECKPOINT_REQUIRED', () => {
    expect(detectBlockInResponse(res({ message: 'checkpoint_required', status: 'fail' }))).toBe('CHECKPOINT_REQUIRED');
    expect(detectBlockInResponse(res({ checkpoint_url: '/challenge/123/abc/', status: 'fail' }))).toBe('CHECKPOINT_REQUIRED');
  });
  it('challenge_required (message ou objeto challenge): CHALLENGE_REQUIRED', () => {
    expect(detectBlockInResponse(res({ message: 'challenge_required', status: 'fail' }))).toBe('CHALLENGE_REQUIRED');
    expect(detectBlockInResponse(res({ challenge: { url: 'x', lock: true }, status: 'fail' }))).toBe('CHALLENGE_REQUIRED');
  });
  it('status fail com error_type conhecido', () => {
    expect(detectBlockInResponse(res({ status: 'fail', error_type: 'feedback_required' }))).toBe('FEEDBACK_REQUIRED');
    expect(detectBlockInResponse(res({ status: 'fail', error_type: 'checkpoint_challenge_required' }))).toBe('CHECKPOINT_REQUIRED');
    expect(detectBlockInResponse(res({ status: 'fail', error_type: 'rate_limit_error' }))).toBe('HTTP_429');
    // error_type desconhecido ou sem status fail: nada.
    expect(detectBlockInResponse(res({ status: 'fail', error_type: 'invalid_user' }))).toBeNull();
    expect(detectBlockInResponse(res({ status: 'ok', error_type: 'feedback_required' }, 200))).toBeNull();
  });
  it('GraphQL: errors[] no primeiro nível com message conhecida', () => {
    expect(detectBlockInResponse(res({ data: null, errors: [{ message: 'feedback_required', severity: 'CRITICAL' }] }, 200))).toBe('FEEDBACK_REQUIRED');
    expect(detectBlockInResponse(res({ data: null, errors: [{ message: 'algo deu errado' }] }, 200))).toBeNull();
  });
  it('URL da resposta em /challenge/: CHALLENGE_URL', () => {
    expect(detectBlockInResponse(res('', 200, 'https://www.instagram.com/challenge/123/abc/'))).toBe('CHALLENGE_URL');
    expect(detectBlockInResponse(res('', 200, 'https://www.instagram.com/api/v1/challenge/web/'))).toBeNull();
  });
  it('prefixo for (;;); é tirado antes de parsear', () => {
    expect(detectBlockInResponse(res('for (;;);' + JSON.stringify({ message: 'checkpoint_required', status: 'fail' })))).toBe('CHECKPOINT_REQUIRED');
  });
  it('respostas normais: nada', () => {
    expect(detectBlockInResponse(res({ status: 'ok', users: [] }, 200))).toBeNull();
    expect(detectBlockInResponse(res({ data: { user: { id: '1' } }, extensions: { is_final: true } }, 200))).toBeNull();
    expect(detectBlockInResponse(res({ spam: false, status: 'ok' }, 200))).toBeNull();
  });
});

describe('detectBlockInResponse: conteúdo aninhado nunca dispara', () => {
  it('comentário, legenda ou bio com as palavras, em qualquer profundidade', () => {
    const nested = [
      { status: 'ok', comments: [{ text: 'feedback_required', user: { username: 'inventado' } }] },
      { data: { user: { biography: 'checkpoint_required challenge_required spam' } } },
      { data: { media: { caption: { text: '{"message":"feedback_required"}' } } } },
      { status: 'ok', items: [{ spam: true, message: 'feedback_required', checkpoint_url: '/challenge/1/' }] },
      { data: { node: { challenge: { id: 1 } } }, extensions: {} },
      { status: 'ok', message: 'Feedback_Required' },
      { data: null, errors: [{ extensions: { message: 'feedback_required' } }] },
    ];
    for (const body of nested) expect(detectBlockInResponse(res(body, 200))).toBeNull();
  });
});

describe('detectBlockInResponse: robustez', () => {
  it('corpo acima de BLOCK_SCAN_MAX_CHARS não é examinado (mas 429 ainda vale)', () => {
    const big = JSON.stringify({ message: 'feedback_required', pad: 'x'.repeat(BLOCK_SCAN_MAX_CHARS) });
    expect(detectBlockInResponse(res(big))).toBeNull();
    expect(detectBlockInResponse(res(big, 429))).toBe('HTTP_429');
  });
  it('nunca lança: lixo, JSON truncado, tipos errados', () => {
    const garbage: unknown[] = [
      { status: 400, url: API, body: '{"message":"feedback_required"' },
      { status: 400, url: API, body: 'feedback_required' },
      { status: 400, url: API, body: '["feedback_required"]' },
      { status: 400, url: API, body: 'null' },
      { status: 400, url: 'não é url', body: '"spam"' },
      { status: 400, url: API, body: undefined },
      { status: 400, url: API, body: 12 },
      { status: 400 },
      null,
      undefined,
      'texto',
    ];
    for (const g of garbage) expect(() => detectBlockInResponse(g as never)).not.toThrow();
    expect(detectBlockInResponse(garbage[0] as never)).toBeNull();
  });
});

describe('caminhos de desafio', () => {
  it('/challenge e /challenge/... (decodificado, sem diferença de maiúsculas); outros não', () => {
    for (const p of ['/challenge', '/challenge/', '/challenge/123/abc/', '/Challenge/x', '/%63hallenge/', '//challenge/x', '/x/../challenge/']) {
      expect(detectBlockInPath(p)).toBe(true);
    }
    for (const p of ['/', '/challenges/', '/explore/', '/api/v1/challenge/', '/perfil_challenge/']) expect(detectBlockInPath(p)).toBe(false);
    expect(detectBlockInUrl('https://www.instagram.com/challenge/?next=/')).toBe(true);
    expect(detectBlockInUrl('lixo')).toBe(false);
  });
});

describe('códigos e módulo', () => {
  it('códigos e origens conhecidos', () => {
    expect(BLOCK_CODES).toContain('FEEDBACK_REQUIRED');
    expect(isBlockCode('SPAM')).toBe(true);
    expect(isBlockCode('NOPE')).toBe(false);
    expect(isBlockSource('screen')).toBe(true);
    expect(isBlockSource('dom')).toBe(false);
  });
  it('block.ts não importa o zod (o content script usa)', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'block.ts'), 'utf8');
    expect(src).not.toMatch(/from 'zod'/);
    expect([...src.matchAll(/^import .* from '(.*)';$/gm)].map((m) => m[1])).toEqual(['./navigation']);
  });
});

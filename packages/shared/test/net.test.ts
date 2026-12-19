import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as constants from '../src/constants';
import {
  CAPTURE_BUFFER_MAX_BYTES, CAPTURE_MAX_BODY_CHARS, CAPTURE_MAX_ENTRY_BYTES, INSTAGRAM_URL_REGEX, MAX_WS_PAYLOAD_BYTES, Method,
  NET_BATCH_MAX_BYTES, NET_WAIT_DAEMON_MARGIN_MS, NET_WAIT_MAX_TIMEOUT_MS, REQUEST_TIMEOUT_MS, isMethodName, netEntrySchema,
  netFilterSchema, netResponsesParamsSchema, netWaitParamsSchema, netWaitResultSchema,
} from '../src/index';

// Entrada inventada.
const ENTRY = {
  seq: 1, kind: 'xhr', method: 'GET', url: 'https://www.instagram.com/api/v1/x/', status: 200, startedAt: 1, endedAt: 2, body: '{}',
};

describe('captura de rede: constantes e schemas', () => {
  it('os tetos cabem uns nos outros (uma entrada cabe num lote, que cabe numa mensagem do WebSocket)', () => {
    expect(CAPTURE_MAX_ENTRY_BYTES).toBeLessThanOrEqual(NET_BATCH_MAX_BYTES);
    expect(NET_BATCH_MAX_BYTES + 64 * 1024).toBeLessThan(MAX_WS_PAYLOAD_BYTES);
    expect(CAPTURE_MAX_ENTRY_BYTES).toBeLessThan(CAPTURE_BUFFER_MAX_BYTES);
    expect(CAPTURE_MAX_BODY_CHARS).toBeLessThanOrEqual(CAPTURE_MAX_ENTRY_BYTES);
    // O daemon espera net_wait por mais que o teto do prazo: a extensão sempre responde antes.
    expect(NET_WAIT_DAEMON_MARGIN_MS).toBeGreaterThan(0);
    expect(NET_WAIT_MAX_TIMEOUT_MS + NET_WAIT_DAEMON_MARGIN_MS).toBeGreaterThan(REQUEST_TIMEOUT_MS);
  });

  it('constants.ts não importa nada e navigation.ts só importa constants (o hook e o content script importam daqui sem levar o zod)', () => {
    const src = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8');
    expect(src('constants.ts')).not.toMatch(/^\s*import\s/m);
    expect(src('navigation.ts').match(/^import .*$/gm)).toEqual(["import { IG_HANDLE_PATTERN, IG_SHORTCODE_PATTERN, INSTAGRAM_ORIGIN, NAVIGATE_BLOCKED_PATHS, PROFILE_RESERVED_SEGMENTS } from './constants';"]);
    expect(Object.keys(constants).length).toBeGreaterThan(10);
  });

  it('net_responses e net_wait estão no registro de métodos', () => {
    expect(Method.net_responses).toBe('net_responses');
    expect(Method.net_wait).toBe('net_wait');
    expect(isMethodName('net_wait')).toBe(true);
  });

  it('INSTAGRAM_URL_REGEX só aceita instagram.com em https', () => {
    expect(INSTAGRAM_URL_REGEX.test('https://www.instagram.com/x')).toBe(true);
    expect(INSTAGRAM_URL_REGEX.test('https://instagram.com')).toBe(true);
    expect(INSTAGRAM_URL_REGEX.test('http://www.instagram.com/x')).toBe(false);
    expect(INSTAGRAM_URL_REGEX.test('https://www.instagram.com.evil.example/x')).toBe(false);
  });

  it('netEntrySchema: aceita a entrada, recusa fora do formato e descarta campos desconhecidos', () => {
    expect(netEntrySchema.parse({ ...ENTRY, extra: 'x' })).toEqual(ENTRY);
    for (const bad of [{ seq: 0 }, { url: 'https://evil.example/api/v1/x/' }, { status: 1000 }, { method: 'get' }, { endedAt: 0 }, { body: 'x'.repeat(CAPTURE_MAX_BODY_CHARS + 1) }]) {
      expect(netEntrySchema.safeParse({ ...ENTRY, ...bad }).success).toBe(false);
    }
    expect(netWaitResultSchema.safeParse({ pageId: 'a'.repeat(32), entry: ENTRY }).success).toBe(true);
    expect(netWaitResultSchema.safeParse({ pageId: 'A'.repeat(32), entry: ENTRY }).success).toBe(false);
  });

  it('params: estritos, com tetos', () => {
    expect(netResponsesParamsSchema.safeParse({}).success).toBe(true);
    expect(netResponsesParamsSchema.safeParse({ afterSeq: 3, pageId: 'f'.repeat(32), limit: 200, maxBytes: NET_BATCH_MAX_BYTES }).success).toBe(true);
    expect(netResponsesParamsSchema.safeParse({ maxBytes: NET_BATCH_MAX_BYTES + 1 }).success).toBe(false);
    expect(netWaitParamsSchema.parse({ filter: { method: 'get' } })).toEqual({ filter: { method: 'GET' } });
    expect(netWaitParamsSchema.safeParse({ filter: {}, timeoutMs: NET_WAIT_MAX_TIMEOUT_MS + 1 }).success).toBe(false);
    expect(netFilterSchema.safeParse({ pathRegex: '[' }).success).toBe(false);
  });
});

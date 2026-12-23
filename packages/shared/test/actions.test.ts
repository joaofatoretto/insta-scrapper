import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACTION_CLASSES, ErrorCode, LOCAL_HARD_CAPS, isActionClass, pageRouteOf, randomDelay, rpcErr, rpcResponseSchema,
} from '../src/index';

describe('classes de ação e tetos absolutos', () => {
  it('as nove classes da arquitetura, cada uma com teto por hora e por dia (hora <= dia)', () => {
    expect([...ACTION_CLASSES]).toEqual(['page_view', 'list_scroll', 'connections_scroll', 'direct_call', 'follow', 'like', 'comment', 'dm_new', 'dm_reply']);
    for (const cls of ACTION_CLASSES) {
      expect(isActionClass(cls)).toBe(true);
      const cap = LOCAL_HARD_CAPS[cls];
      expect(cap.perHour).toBeGreaterThan(0);
      expect(cap.perHour).toBeLessThanOrEqual(cap.perDay);
    }
    expect(isActionClass('scrape')).toBe(false);
    expect(isActionClass(1)).toBe(false);
  });

  it('actions.ts e pause.ts não importam nada (a extensão e o hook usam sem levar o zod)', () => {
    for (const f of ['actions.ts', 'pause.ts']) {
      expect(readFileSync(join(__dirname, '..', 'src', f), 'utf8')).not.toMatch(/^\s*import /m);
    }
  });

  it('randomDelay: rng que sorteia a mediana dá a mediana', () => {
    // u1 = 1 - 0 = 1: z = 0.
    expect(randomDelay({ medianMs: 1_000, sigma: 0.5, minMs: 100, maxMs: 5_000 }, () => 0)).toBe(1_000);
  });
});

describe('erros do governador', () => {
  it('códigos novos e retryAt opcional no erro do /rpc', () => {
    for (const c of ['BUDGET_EXHAUSTED', 'OUTSIDE_ACTIVE_HOURS', 'RESTING', 'PACING', 'BLOCKED']) expect(ErrorCode).toHaveProperty(c, c);
    const e = rpcErr(ErrorCode.RESTING, 'Descanso até 2026-01-15T12:00:00.000Z.', { retryAt: 1_768_478_400_000 });
    expect(e).toEqual({ ok: false, error: { code: 'RESTING', message: 'Descanso até 2026-01-15T12:00:00.000Z.', retryAt: 1_768_478_400_000 } });
    expect(rpcResponseSchema.parse(e)).toEqual(e);
    expect(rpcErr(ErrorCode.TIMEOUT, 'x')).toEqual({ ok: false, error: { code: 'TIMEOUT', message: 'x' } });
  });
});

describe('pageRouteOf (alvo de um page_view, sem handle)', () => {
  const IG = 'https://www.instagram.com';
  it.each([
    [IG + '/', 'home'],
    [IG + '/perfil_inventado/', 'profile'],
    [IG + '/perfil.inventado/tagged/', 'profile'],
    [IG + '/perfil_inventado/followers/', 'profile'],
    [IG + '/p/ABC123xyz/', 'post'],
    [IG + '/perfil_inventado/p/ABC123xyz/', 'post'],
    [IG + '/reel/ABC123xyz/', 'reel'],
    [IG + '/reels/', 'reels'],
    [IG + '/explore/', 'explore'],
    [IG + '/explore/tags/receitas/', 'tag'],
    [IG + '/explore/locations/123/lugar/', 'location'],
    [IG + '/explore/search/', 'search'],
    [IG + '/direct/inbox/', 'direct'],
    [IG + '/stories/perfil_inventado/123/', 'stories'],
    [IG + '/accounts/edit/', 'accounts'],
    [IG + '/perfil_inventado/algo/mais/', 'other'],
    ['não é url', 'other'],
  ])('%s -> %s', (url, route) => {
    expect(pageRouteOf(url)).toBe(route);
  });
});

// Guarda local da extensão: tetos absolutos e bloqueio próprio, com storage em memória e relógio falso.
import { describe, expect, it } from 'vitest';
import { LOCAL_HARD_CAPS } from '@insta/shared';
import { LOCAL_BLOCK_MS, LOCAL_GUARD_KEY, LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';

const HOUR = 3_600_000;
const DAY = 86_400_000;

export function memoryStorage(init: Record<string, unknown> = {}): GuardStorage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...init };
  return {
    data,
    async get(k) {
      return data[k] === undefined ? undefined : JSON.parse(JSON.stringify(data[k]));
    },
    async set(k, v) {
      data[k] = JSON.parse(JSON.stringify(v));
    },
  };
}

function rig(t0 = Date.UTC(2026, 0, 15, 12)) {
  let now = t0;
  const storage = memoryStorage();
  const make = () => new LocalGuard({ storage, now: () => now });
  return { guard: make(), make, storage, at: (t: number) => (now = t), t0 };
}

describe('guarda local (rede de segurança da extensão)', () => {
  it('LOCAL_CAP passado o teto absoluto por hora, com retryAt; outra classe segue livre', async () => {
    const { guard, at, t0 } = rig();
    const cap = LOCAL_HARD_CAPS.page_view.perHour;
    for (let i = 0; i < cap; i++) {
      at(t0 + i * 1_000);
      expect(await guard.acquire('page_view')).toEqual({ ok: true });
    }
    const d = await guard.acquire('page_view');
    expect(d).toMatchObject({ ok: false, code: 'LOCAL_CAP', retryAt: t0 + HOUR });
    expect((await guard.acquire('like')).ok).toBe(true);
    at(t0 + HOUR);
    expect((await guard.acquire('page_view')).ok).toBe(true);
  });

  it('LOCAL_CAP passado o teto absoluto por dia', async () => {
    const { guard, at, t0 } = rig();
    const cap = LOCAL_HARD_CAPS.comment;
    for (let i = 0; i < cap.perDay; i++) {
      at(t0 + Math.floor(i / cap.perHour) * HOUR + i);
      expect((await guard.acquire('comment')).ok).toBe(true);
    }
    at(t0 + 20 * HOUR);
    expect(await guard.acquire('comment')).toMatchObject({ ok: false, code: 'LOCAL_CAP', retryAt: t0 + DAY });
  });

  it('um sinal liga o bloqueio local por 24 h: tudo recusado com BLOCKED; check não conta', async () => {
    const { guard, at, t0 } = rig();
    const b = await guard.block('FEEDBACK_REQUIRED', 'network');
    expect(b).toEqual({ code: 'FEEDBACK_REQUIRED', source: 'network', at: t0, until: t0 + LOCAL_BLOCK_MS });
    for (const cls of ['page_view', 'like', 'dm_new'] as const) {
      expect(await guard.acquire(cls)).toMatchObject({ ok: false, code: 'BLOCKED', retryAt: t0 + DAY });
    }
    expect((await guard.check('like')).ok).toBe(false);
    at(t0 + DAY);
    expect(await guard.acquire('like')).toEqual({ ok: true });
  });

  it('local_guard_reset (reset) limpa o bloqueio antes do prazo; as contagens ficam', async () => {
    const { guard, t0 } = rig();
    await guard.acquire('follow');
    await guard.block('HTTP_429', 'network');
    expect(await guard.reset()).toEqual({ wasBlocked: true });
    expect(await guard.current()).toBeNull();
    expect((await guard.acquire('follow')).ok).toBe(true);
    expect(await guard.reset()).toEqual({ wasBlocked: false });
    expect(t0).toBeGreaterThan(0);
  });

  it('o estado sobrevive a uma nova instância no mesmo storage (o service worker reinicia)', async () => {
    const r = rig();
    await r.guard.block('CHALLENGE_URL', 'url');
    await r.guard.acquire('like');
    const again = r.make();
    expect(await again.current()).toMatchObject({ code: 'CHALLENGE_URL' });
    expect((r.storage.data[LOCAL_GUARD_KEY] as { grants: { like: number[] } }).grants.like).toHaveLength(0);
  });

  it('relógio voltando 1 h não devolve o teto: as ações "do futuro" continuam contando e ficam no storage', async () => {
    const { guard, at, t0, storage } = rig();
    const cap = LOCAL_HARD_CAPS.comment.perHour;
    for (let i = 0; i < cap; i++) {
      at(t0 + i);
      expect((await guard.acquire('comment')).ok).toBe(true);
    }
    at(t0 - HOUR);
    expect(await guard.acquire('comment')).toMatchObject({ ok: false, code: 'LOCAL_CAP' });
    expect((storage.data[LOCAL_GUARD_KEY] as { grants: { comment: number[] } }).grants.comment).toHaveLength(cap);
  });

  it('pedidos simultâneos passam um de cada vez (nunca passam do teto juntos)', async () => {
    const { guard } = rig();
    const cap = LOCAL_HARD_CAPS.dm_new.perHour;
    const out = await Promise.all(Array.from({ length: cap + 5 }, () => guard.acquire('dm_new')));
    expect(out.filter((d) => d.ok)).toHaveLength(cap);
  });

  it('storage com lixo vira estado vazio; storage que falha recusa (rejeita)', async () => {
    const storage = memoryStorage({ [LOCAL_GUARD_KEY]: { grants: { like: ['x', -1, 5] }, block: { code: 'NADA' } } });
    const g = new LocalGuard({ storage, now: () => 10 });
    expect((await g.acquire('like')).ok).toBe(true);
    const broken = new LocalGuard({ storage: { get: async () => { throw new Error('storage'); }, set: async () => {} } });
    await expect(broken.acquire('like')).rejects.toThrow('storage');
  });
});

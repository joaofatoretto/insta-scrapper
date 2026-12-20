import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method } from '@insta/shared';
import type { Post, User } from '@insta/shared/ig';
import { JobInterrupt } from '../src/index';
import type { JobType } from '../src/index';
import { TEST_ACCOUNT, connectFakeExtension, fakeTabStatus, rpcCall, startTestDaemon } from '../src/testing';
import type { TestDaemon } from '../src/testing';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MISSING = '00000000-0000-4000-8000-000000000000';

function user(id: string, username: string): User {
  return {
    id, username, fullName: 'Nome Inventado ' + id, isPrivate: false, isVerified: null, isBusiness: null, accountType: null, category: null,
    biography: 'Bio inventada ' + id, externalUrl: null, bioLinks: null, followerCount: 10, followingCount: 2, mediaCount: 3, clipsCount: null,
    mutualFollowersCount: null, profilePicUrl: null, hdProfilePicUrl: null, friendship: null,
  };
}
function post(n: number, owner: User): Post {
  return {
    id: '30000000000000000' + n + '_' + owner.id, shortcode: 'INVENT' + n, owner, productType: 'feed', takenAt: 1_700_000_000, caption: 'Legenda inventada ' + n,
    likeCount: 5, commentCount: 1, playCount: null, viewCount: null, videoDuration: null,
    media: { id: null, kind: 'image', width: 1, height: 1, imageUrl: null, videoUrl: null, dashVideoUrl: null, dashAudioUrl: null, children: [] },
  } as unknown as Post;
}

/** Tipo de teste: passo 0 grava 1 usuário e 2 posts; passos seguintes esperam o portão (ou pausam com NO_IG_TAB). */
function seedType(state: { release?: () => void; pause?: boolean }): JobType<{ steps: number }> {
  return {
    type: 'semente',
    paramsSchema: { safeParse: (v: unknown) => ({ success: true as const, data: v as { steps: number } }) } as never,
    async step(ctx, job) {
      const i = (job.cursor as { i: number } | null)?.i ?? 0;
      if (i > 0) {
        if (state.pause) throw new JobInterrupt(ErrorCode.NO_IG_TAB);
        await new Promise<void>((resolve, reject) => {
          state.release = resolve;
          ctx.signal.addEventListener('abort', () => reject(new JobInterrupt('ABORTED')), { once: true });
        });
      }
      const u = user('2000000001', 'perfil_inventado');
      const steps = job.params.steps ?? 2;
      return {
        cursor: { i: i + 1 },
        progress: { done: i + 1, total: steps, unit: 'passos' },
        items: i === 0 ? [{ kind: 'user', user: u }, { kind: 'post', post: post(1, u) }, { kind: 'post', post: post(2, u) }] : [],
        ...(i + 1 >= steps ? { done: { passos: i + 1 } } : {}),
      };
    },
  };
}

let td: TestDaemon | undefined;

/** Daemon de teste com a extensão simulada respondendo ig_status (a fila confere a conta antes e depois de cada passo). */
async function startWithTab(state: { release?: () => void; pause?: boolean }): Promise<TestDaemon> {
  const t = await startTestDaemon({ jobTypes: [seedType(state)] });
  await connectFakeExtension(t.port, { token: t.token, handlers: { ig_status: () => fakeTabStatus() } });
  return t;
}
afterEach(async () => {
  await td?.close();
  td = undefined;
});

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await sleep(5);
  }
  throw new Error('condição não atingida');
}

describe('job_* pelo /rpc', () => {
  it('job_start: cria o job; tipo desconhecido ou params inválidos do profile_probe = 400', async () => {
    const state: { release?: () => void } = {};
    td = await startWithTab(state);
    const ok = await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 2 } });
    expect(ok.status).toBe(200);
    expect(ok.json.result.job).toMatchObject({ type: 'semente', status: expect.stringMatching(/queued|running/), rev: expect.any(Number) });
    expect(ok.json.result.job.id).toMatch(/^[0-9a-f-]{36}$/);
    for (const params of [
      { type: 'nao_existe' },
      { type: 'profile_probe', params: { url: 'https://www.instagram.com/p/INVENT1/' } },
      { type: 'profile_probe', params: { url: 'https://www.instagram.com/perfil_inventado/', extra: 1 } },
      { type: 'Maiúsculo' },
      {},
    ]) {
      const r = await rpcCall(td.port, td.token, Method.job_start, params);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
  });

  it('job_get: status, progresso, resumo, contagens e amostra curta; legenda e bio só com fields; NOT_FOUND e id inválido', async () => {
    const state: { release?: () => void } = {};
    td = await startWithTab(state);
    const id = (await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 1 } })).json.result.job.id;
    await until(() => td!.daemon.jobs.get(id)?.status === 'done');
    const r = await rpcCall(td.port, td.token, Method.job_get, { id });
    expect(r.json.result.job).toMatchObject({
      id, status: 'done', pauseReason: null, errorCode: null, retryAt: null, progress: { done: 1, total: 1, unit: 'passos' },
      summary: { passos: 1, items: { users: 1, posts: 2, edges: 0 } }, counts: { users: 1, posts: 2, edges: 0 },
    });
    expect(r.json.result.job.resultPath).toContain(id + '.jsonl');
    expect(r.json.result.sampleOf).toBe(3);
    expect(r.json.result.sample[0]).toEqual({
      kind: 'user', id: '2000000001', username: 'perfil_inventado', fullName: 'Nome Inventado 2000000001', followerCount: 10, followingCount: 2,
      mediaCount: 3, isPrivate: false, isVerified: null,
    });
    expect(r.json.result.sample[1]).not.toHaveProperty('caption');
    const withText = await rpcCall(td.port, td.token, Method.job_get, { id, fields: ['sample', 'caption', 'biography'], limit: 2 });
    expect(withText.json.result.sample).toHaveLength(2);
    expect(withText.json.result.sample[0].biography).toBe('Bio inventada 2000000001');
    expect(withText.json.result.sample[1].caption).toBe('Legenda inventada 1');
    expect(withText.json.result.job).toEqual({ id, type: 'semente', status: 'done', rev: expect.any(Number) });
    const missing = await rpcCall(td.port, td.token, Method.job_get, { id: MISSING });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe(ErrorCode.NOT_FOUND);
    for (const params of [{ id: 'x' }, { id, fields: ['desconhecido'] }, { id, limit: 101 }, { id, limit: 0 }, { id, wait_s: 21 }, { id, wait_s: -1 }]) {
      expect((await rpcCall(td.port, td.token, Method.job_get, params)).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
    // O daemon nunca loga os textos.
    expect(td.logs.join('\n')).not.toMatch(/perfil_inventado|Legenda inventada|Bio inventada/);
  });

  it('job_get com wait_s volta cedo quando o job muda', async () => {
    const state: { release?: () => void } = {};
    td = await startWithTab(state);
    const id = (await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 2 } })).json.result.job.id;
    await until(() => state.release !== undefined);
    const before = td.daemon.jobs.get(id)!;
    const t0 = Date.now();
    const pending = rpcCall(td.port, td.token, Method.job_get, { id, wait_s: 15 });
    await sleep(100);
    state.release!();
    const r = await pending;
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.json.result.changed).toBe(true);
    expect(r.json.result.job.rev).toBeGreaterThan(before.rev);
  });

  it('job_get com wait_s volta no prazo sem mudança; rev antigo ou job terminado voltam na hora', async () => {
    const state: { release?: () => void; pause?: boolean } = { pause: true };
    td = await startWithTab(state);
    const id = (await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 3 } })).json.result.job.id;
    await until(() => td!.daemon.jobs.get(id)?.status === 'paused');
    const rev = td.daemon.jobs.get(id)!.rev;
    let t0 = Date.now();
    const timed = await rpcCall(td.port, td.token, Method.job_get, { id, wait_s: 0.4 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
    expect(timed.json.result).toMatchObject({ changed: false, job: { status: 'paused', pauseReason: ErrorCode.NO_IG_TAB, rev } });
    t0 = Date.now();
    const old = await rpcCall(td.port, td.token, Method.job_get, { id, wait_s: 20, rev: 0 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(old.json.result.changed).toBe(true);
    expect((await rpcCall(td.port, td.token, Method.job_cancel, { id })).json.result.job.status).toBe('cancelled');
    t0 = Date.now();
    const final = await rpcCall(td.port, td.token, Method.job_get, { id, wait_s: 20 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(final.json.result).toMatchObject({ changed: false, job: { status: 'cancelled' } });
  });

  it('job_list: mais novos primeiro, filtro por status, limit com more e fields', async () => {
    const state: { release?: () => void; pause?: boolean } = { pause: true };
    td = await startWithTab(state);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 1 } })).json.result.job.id);
      await until(() => td!.daemon.jobs.get(ids[i]!)?.status === 'done');
    }
    await rpcCall(td.port, td.token, Method.job_cancel, { id: ids[0] });
    const all = await rpcCall(td.port, td.token, Method.job_list, {});
    expect(all.json.result.more).toBe(false);
    expect(all.json.result.jobs.map((j: { id: string }) => j.id)).toEqual([...ids].reverse());
    expect(all.json.result.jobs[0]).toEqual({
      id: ids[2], type: 'semente', status: 'done', rev: expect.any(Number), pauseReason: null, errorCode: null, retryAt: null,
      account: { id: TEST_ACCOUNT.id, handle: TEST_ACCOUNT.handle }, progress: { done: 1, total: 1, unit: 'passos' },
    });    const two = await rpcCall(td.port, td.token, Method.job_list, { limit: 2, fields: ['counts', 'times'] });
    expect(two.json.result.more).toBe(true);
    expect(two.json.result.jobs).toHaveLength(2);
    expect(two.json.result.jobs[0]).toMatchObject({ counts: { users: 1, posts: 2 }, createdAt: expect.any(Number) });
    expect(two.json.result.jobs[0]).not.toHaveProperty('progress');
    const done = await rpcCall(td.port, td.token, Method.job_list, { status: 'done' });
    expect(done.json.result.jobs).toHaveLength(3);
    for (const params of [{ status: 'x' }, { limit: 101 }, { fields: ['sample'] }]) {
      expect((await rpcCall(td.port, td.token, Method.job_list, params)).json.error.code).toBe(ErrorCode.BAD_REQUEST);
    }
  });

  it('job_cancel e job_resume: NOT_FOUND, BAD_REQUEST fora do status e BLOCKED com o disjuntor aberto (com retryAt)', async () => {
    const state: { release?: () => void; pause?: boolean } = { pause: true };
    td = await startWithTab(state);
    for (const m of [Method.job_cancel, Method.job_resume]) {
      expect((await rpcCall(td.port, td.token, m, { id: MISSING })).json.error.code).toBe(ErrorCode.NOT_FOUND);
      expect((await rpcCall(td.port, td.token, m, { id: 'x' })).status).toBe(400);
    }
    const id = (await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 2 } })).json.result.job.id;
    await until(() => td!.daemon.jobs.get(id)?.status === 'paused');
    const { closesAt } = td.daemon.breaker.trip({ code: 'HTTP_429', source: 'network' });
    const blocked = await rpcCall(td.port, td.token, Method.job_resume, { id });
    expect(blocked.json.error).toMatchObject({ code: ErrorCode.BLOCKED, retryAt: closesAt });
    expect((await rpcCall(td.port, td.token, Method.job_start, { type: 'semente', params: { steps: 1 } })).json.error.code).toBe(ErrorCode.BLOCKED);
    td.daemon.breaker.reset();
    state.pause = false;
    const resumed = await rpcCall(td.port, td.token, Method.job_resume, { id });
    expect(resumed.json.result.job.status).toMatch(/queued|running/);
    await until(() => state.release !== undefined);
    expect((await rpcCall(td.port, td.token, Method.job_cancel, { id })).json.result.job.status).toBe('cancelled');
    expect((await rpcCall(td.port, td.token, Method.job_resume, { id })).json.error.code).toBe(ErrorCode.BAD_REQUEST);
  });
});

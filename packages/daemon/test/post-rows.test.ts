// Leituras de post do banco (sessão 3.5): a data estimada pelo id do reel sem taken_at, marcada, sem tocar no banco.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store, openDatabase } from '../src/index';
import { postDetail, postListItem } from '../src/post-rows';
import { FakeClock } from '../src/testing';
import { OWNER, cdn, media, post, sc, user } from './ig-builders';

const dirs: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function store(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'insta-post-rows-test-'));
  dirs.push(dir);
  const db = openDatabase(join(dir, 'data'));
  cleanups.push(() => db.close());
  return new Store(db, new FakeClock());
}

const IG_EPOCH_MS = 1_314_220_021_721;
/** Id inventado de mídia criada em ms (Unix): (ms - época) << 23, mais bits de fragmento. */
const idAt = (ms: number): string => ((BigInt(ms - IG_EPOCH_MS) << 23n) | 99n).toString();
const T_MS = Date.UTC(2026, 10, 18, 14, 29, 43, 567);
const T_SEC = Math.floor(T_MS / 1_000);

const reel = (takenAt: number | null) =>
  post(1, media('video', { imageUrl: cdn('a.jpg'), videoUrl: cdn('a.mp4') }), { id: idAt(T_MS) + '_' + OWNER, pk: idAt(T_MS), productType: 'clips', takenAt });

describe('postListItem: data estimada pelo id', () => {
  it('reel sem taken_at: takenAt vem do id, marcado; o banco continua sem data', () => {
    const s = store();
    s.upsertPost(reel(null));
    const row = s.getPost(idAt(T_MS) + '_' + OWNER)!;
    expect(row.taken_at).toBeNull();
    expect(postListItem(row, 'conta_exemplo', [])).toMatchObject({ type: 'reel', takenAt: T_SEC, takenAtEstimated: true });
    expect(s.getPost(row.id)!.taken_at).toBeNull();
  });

  it('reel com taken_at: a data do banco, sem marca', () => {
    const s = store();
    s.upsertPost(reel(1_763_476_183));
    const row = s.getPost(idAt(T_MS) + '_' + OWNER)!;
    expect(postListItem(row, null, [])).toMatchObject({ takenAt: 1_763_476_183, takenAtEstimated: false });
  });

  it('carrossel e imagem sem taken_at: takenAt null, sem marca', () => {
    const s = store();
    s.upsertPost({ ...post(2, media('carousel', { imageUrl: cdn('c.jpg'), children: [media('image', { imageUrl: cdn('c0.jpg') })] }), { carouselCount: 1 }), takenAt: null });
    s.upsertPost({ ...post(3, media('image', { imageUrl: cdn('i.jpg') })), takenAt: null });
    for (const n of [2, 3]) {
      const row = s.getPost(post(n, media('image')).id!)!;
      expect(postListItem(row, null, [])).toMatchObject({ takenAt: null, takenAtEstimated: false });
    }
  });

  it('anyType (resultado de get_tagged, sessão 4.4): imagem e carrossel sem taken_at também ganham a data estimada, marcada', () => {
    const s = store();
    const id = idAt(T_MS) + '_' + OWNER;
    s.upsertPost({ ...post(3, media('image', { imageUrl: cdn('i.jpg') })), id, pk: idAt(T_MS), takenAt: null });
    expect(postListItem(s.getPost(id)!, null, [], { anyType: true })).toMatchObject({ type: 'image', takenAt: T_SEC, takenAtEstimated: true });
    s.upsertPost({ ...post(3, media('image', { imageUrl: cdn('i.jpg') })), id, pk: idAt(T_MS), takenAt: 1_763_476_183 });
    expect(postListItem(s.getPost(id)!, null, [], { anyType: true })).toMatchObject({ takenAt: 1_763_476_183, takenAtEstimated: false });
  });

  it('id que não é número (linha antiga ou estranha): sem estimativa', () => {
    const s = store();
    s.upsertPost(reel(null));
    const row = { ...s.getPost(idAt(T_MS) + '_' + OWNER)!, id: 'sem-numero' };
    expect(postListItem(row, null, [])).toMatchObject({ type: 'reel', takenAt: null, takenAtEstimated: false });
  });

  it('postDetail (get_post) herda a data estimada e a marca', () => {
    const s = store();
    s.upsertUser(user(OWNER, 'conta_exemplo'));
    s.upsertPost(reel(null));
    const row = s.getPost(idAt(T_MS) + '_' + OWNER)!;
    expect(row.shortcode).toBe(sc(1));
    expect(postDetail(row, null, [], [], [], false)).toMatchObject({ takenAt: T_SEC, takenAtEstimated: true });
  });
});

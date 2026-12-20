// Download de mídia (sessão 3.1): a migração 8 (media.dash_video_url, media.dash_audio_url, posts.has_audio) e o Store
// gravando e lendo os campos novos (COALESCE como as outras colunas). Ids, handles e URLs inventados.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseUserTimeline } from '@insta/shared/ig';
import type { Post } from '@insta/shared/ig';
import { MIGRATIONS, SCHEMA_VERSION, Store, openDatabase } from '../src/index';
import type { Db } from '../src/index';
import { FakeClock } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name + '.json', FIXTURES), 'utf8'));
const timeline = (): Post[] => parseUserTimeline(fixture('user-timeline')).value!.items;

const dirs: string[] = [];
const dbs: Db[] = [];
function open(migrations?: readonly (typeof MIGRATIONS)[number][], dir?: string): { db: Db; dir: string } {
  const d = dir ?? mkdtempSync(join(tmpdir(), 'insta-media-db-'));
  if (dir === undefined) dirs.push(d);
  const db = openDatabase(d, migrations ? { migrations } : {});
  dbs.push(db);
  return { db, dir: d };
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const DV = 'https://instagram.fxyz1-1.fna.fbcdn.net/o1/v/t2/f2/m86/dash-video.mp4?oe=6A000000';
const DA = 'https://instagram.fxyz1-1.fna.fbcdn.net/o1/v/t2/f2/m86/dash-audio.mp4?oe=6A000000';

describe('banco: migração 8 (download de mídia)', () => {
  it('um banco v7 com dados sobe para a v8: colunas novas com null nas linhas de antes, nada perdido', () => {
    const { db: v7, dir } = open(MIGRATIONS.slice(0, 7));
    expect(v7.version).toBe(7);
    v7.sql.exec(`
      INSERT INTO users (id, username, first_seen_at, updated_at) VALUES ('1000000081', 'conta_inventada_v7', 1, 1);
      INSERT INTO posts (id, shortcode, owner_id, media_type, play_count, first_seen_at, updated_at, views_read_at)
        VALUES ('3000000000000000081_1000000081', 'EXEMPLOV7', '1000000081', 'video', 800, 1, 1, 5);
      INSERT INTO media (post_id, position, media_type, video_url, width, height) VALUES ('3000000000000000081_1000000081', 0, 'video', 'https://cdn.example/v7.mp4', 720, 1280);
    `);
    v7.close();
    const { db: v8 } = open(undefined, dir);
    expect(v8.version).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    const s = new Store(v8, new FakeClock());
    const id = '3000000000000000081_1000000081';
    expect(s.getPost(id)).toMatchObject({ shortcode: 'EXEMPLOV7', play_count: 800, views_read_at: 5, has_audio: null });
    expect(s.getMedia(id)).toEqual([expect.objectContaining({ video_url: 'https://cdn.example/v7.mp4', dash_video_url: null, dash_audio_url: null })]);
    const cols = (t: string) => (v8.sql.prepare('PRAGMA table_info(' + t + ')').all() as { name: string }[]).map((c) => c.name);
    expect(cols('media')).toEqual(expect.arrayContaining(['dash_video_url', 'dash_audio_url']));
    expect(cols('posts')).toContain('has_audio');
  });
});

describe('Store: URLs DASH e has_audio', () => {
  function store(): Store {
    return new Store(open().db, new FakeClock());
  }

  it('grava has_audio (0/1) e as URLs DASH do vídeo; null depois não apaga; valor novo substitui', () => {
    const s = store();
    const reel = timeline().find((p) => p.media.kind === 'video')!;
    const id = reel.id!;
    s.upsertPost({ ...reel, hasAudio: true, media: { ...reel.media, dashVideoUrl: DV, dashAudioUrl: DA } });
    expect(s.getPost(id)!.has_audio).toBe(1);
    expect(s.getMedia(id)[0]).toMatchObject({ position: 0, video_url: reel.media.videoUrl, dash_video_url: DV, dash_audio_url: DA });
    // Uma forma sem manifesto e sem has_audio (aba de reels): nada se perde.
    s.upsertPost({ ...reel, hasAudio: null, media: { ...reel.media, videoUrl: null, dashVideoUrl: null, dashAudioUrl: null } });
    expect(s.getPost(id)!.has_audio).toBe(1);
    expect(s.getMedia(id)[0]).toMatchObject({ video_url: reel.media.videoUrl, dash_video_url: DV, dash_audio_url: DA });
    // false é valor; URL nova substitui.
    s.upsertPost({ ...reel, hasAudio: false, media: { ...reel.media, dashVideoUrl: DV + '&novo=1', dashAudioUrl: null } });
    expect(s.getPost(id)!.has_audio).toBe(0);
    expect(s.getMedia(id)[0]).toMatchObject({ dash_video_url: DV + '&novo=1', dash_audio_url: DA });
  });

  it('carrossel: as URLs DASH de cada filho na sua posição', () => {
    const s = store();
    const car = timeline().find((p) => p.media.kind === 'carousel')!;
    const children = car.media.children.map((c, i) => (c.kind === 'video' ? { ...c, dashVideoUrl: DV + '&f=' + i, dashAudioUrl: DA + '&f=' + i } : c));
    s.upsertPost({ ...car, media: { ...car.media, children } });
    const rows = s.getMedia(car.id!);
    expect(rows).toHaveLength(car.media.children.length);
    for (const r of rows) {
      const kid = children[r.position]!;
      expect(r).toMatchObject({ media_type: kid.kind, dash_video_url: kid.dashVideoUrl, dash_audio_url: kid.dashAudioUrl });
    }
    expect(rows.some((r) => r.dash_video_url !== null)).toBe(true);
  });
});

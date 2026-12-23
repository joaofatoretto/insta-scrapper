import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { parseProfilePage, parseUserClips, parseUserTimeline } from '@insta/shared/ig';
import type { Post, User } from '@insta/shared/ig';
import {
  AuditLog, DatabaseError, MIGRATIONS, SCHEMA_VERSION, Store, auditPath, auditRecordSchema, createDaemon, dbPath, openDatabase, userVersion,
} from '../src/index';
import type { Db, Migration } from '../src/index';
import { FakeClock, TEST_EXTENSION_ID, startTestDaemon, testGovernorConfig } from '../src/testing';

const FIXTURES = new URL('../../shared/test/fixtures/ig/', import.meta.url);
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name + '.json', FIXTURES), 'utf8'));

const dirs: string[] = [];
const dbs: Db[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-db-test-'));
  dirs.push(d);
  return d;
}
function open(dir: string, migrations?: readonly Migration[]): Db {
  const db = openDatabase(dir, migrations ? { migrations } : {});
  dbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function user(id: string, extra: Partial<User> = {}): User {
  return {
    id, username: null, fullName: null, isPrivate: null, isVerified: null, isBusiness: null, accountType: null, category: null,
    biography: null, externalUrl: null, bioLinks: null, followerCount: null, followingCount: null, mediaCount: null, clipsCount: null,
    mutualFollowersCount: null, profilePicUrl: null, hdProfilePicUrl: null, friendship: null, ...extra,
  };
}

const timeline = (): Post[] => parseUserTimeline(fixture('user-timeline')).value!.items;

describe('banco: migrações', () => {
  it('banco novo chega na última versão, com WAL e chaves estrangeiras; arquivo 600 na pasta de dados', () => {
    const dir = tempDir();
    const db = open(join(dir, 'dados'));
    expect(db.version).toBe(SCHEMA_VERSION);
    expect(userVersion(db.sql)).toBe(MIGRATIONS.length);
    expect(db.path).toBe(dbPath(join(dir, 'dados')));
    expect(db.path.endsWith('/insta.db')).toBe(true);
    expect((db.sql.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
    expect((db.sql.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
    const tables = (db.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['audit', 'edges', 'job_items', 'jobs', 'media', 'posts', 'users']));
    expect(statSync(db.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'dados')).mode & 0o777).toBe(0o700);
  });

  it('reabrir não reaplica as migrações', () => {
    const dir = tempDir();
    let runs = 0;
    const migs: Migration[] = [{ version: 1, name: 'um', up: (sql) => { runs++; sql.exec('CREATE TABLE t (x INTEGER)'); } }];
    open(dir, migs).close();
    const again = open(dir, migs);
    expect(runs).toBe(1);
    expect(again.version).toBe(1);
  });

  it('banco de versão futura é recusado com DatabaseError (o daemon não sobe)', () => {
    const dir = tempDir();
    const db = open(dir);
    db.sql.exec('PRAGMA user_version = ' + (SCHEMA_VERSION + 1));
    db.close();
    expect(() => openDatabase(dir)).toThrow(DatabaseError);
    expect(() => openDatabase(dir)).toThrow(/mais nova/);
    const configDir = tempDir();
    expect(() => createDaemon({ port: 0, configDir, dataDir: dir, extensionId: TEST_EXTENSION_ID, governorConfig: testGovernorConfig() })).toThrow(DatabaseError);
  });

  it('migração que falha faz rollback: a versão e as tabelas ficam como antes', () => {
    const dir = tempDir();
    const one: Migration = { version: 1, name: 'um', up: (sql) => sql.exec('CREATE TABLE a (x INTEGER)') };
    const bad: Migration = {
      version: 2,
      name: 'quebrada',
      up: (sql) => {
        sql.exec('CREATE TABLE b (x INTEGER)');
        sql.exec('INSERT INTO tabela_que_nao_existe VALUES (1)');
      },
    };
    expect(() => openDatabase(dir, { migrations: [one, bad] })).toThrow(DatabaseError);
    const raw = new DatabaseSync(dbPath(dir));
    try {
      expect(userVersion(raw)).toBe(1);
      const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      expect(names).toContain('a');
      expect(names).not.toContain('b');
    } finally {
      raw.close();
    }
    expect(open(dir, [one]).version).toBe(1);
  });

  it('migração 9: edges ganha suggested, tagged e position; as arestas de antes ficam', () => {
    const dir = tempDir();
    const v8 = open(dir, MIGRATIONS.slice(0, 8));
    const post = '3000000000000000050_1000000050';
    v8.sql.exec(`
      INSERT INTO accounts (id, username, first_seen_at, last_seen_at) VALUES ('9000000001', 'conta_teste_a', 1, 1);
      INSERT INTO edges (kind, src_id, dst_id, first_seen_at, last_seen_at, source_job_id, read_by) VALUES
        ('liked', '1000000050', '${post}', 1, 2, 'job-inventado', '9000000001'), ('follows', '1000000050', '1000000051', 3, 4, NULL, NULL);
    `);
    expect(() => v8.sql.exec("INSERT INTO edges (kind, src_id, dst_id, first_seen_at, last_seen_at) VALUES ('suggested', '1', '2', 1, 1)")).toThrow();
    v8.close();
    const clock = new FakeClock();
    const v9 = open(dir);
    const s = new Store(v9, clock);
    expect(s.edges('liked', post)).toEqual([
      { kind: 'liked', src_id: '1000000050', dst_id: post, first_seen_at: 1, last_seen_at: 2, source_job_id: 'job-inventado', read_by: '9000000001', position: null },
    ]);
    expect(s.edges('follows', '1000000051')).toHaveLength(1);
    expect((v9.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'edges_dst'").all())).toHaveLength(1);
    // As novas: sugerida é usuário → usuário (com a posição, que a leitura seguinte atualiza), marcado é usuário → post.
    expect(s.addEdge('suggested', '1000000050', '1000000052', null, null, 7)).toBe(true);
    expect(s.addEdge('suggested', '1000000050', '1000000052', null, null, 3)).toBe(true);
    expect(s.addEdge('suggested', '1000000050', '1000000052')).toBe(true);
    expect(s.edges('suggested', '1000000052')).toEqual([expect.objectContaining({ src_id: '1000000050', position: 3 })]);
    expect(s.addEdge('tagged', '1000000050', post)).toBe(true);
    expect(s.addEdge('suggested', '1000000050', post)).toBe(false);
    expect(s.addEdge('tagged', 'conta_inventada', post)).toBe(false);
    expect(s.counts().edges).toBe(4);
  });

  it('migração 2: um banco v1 com dados sobe para a v2 sem perder nada (accounts, jobs.account_id, read_by)', () => {
    const dir = tempDir();
    const clock = new FakeClock();
    // Banco da sessão 1.5 (só a migração 1), com um usuário, um post com mídia, uma aresta e um job.
    const v1 = open(dir, MIGRATIONS.slice(0, 1));
    expect(v1.version).toBe(1);
    // SQL cru: o Store de agora já escreve as colunas da v2.
    const post = { id: '3000000000000000050_1000000050', shortcode: 'EXEMPLOV1' };
    v1.sql.exec(`
      INSERT INTO users (id, username, follower_count, first_seen_at, updated_at) VALUES ('1000000050', 'conta_inventada_v1', 7, 1, 1);
      INSERT INTO posts (id, shortcode, owner_id, media_type, first_seen_at, updated_at)
        VALUES ('3000000000000000050_1000000050', 'EXEMPLOV1', '1000000050', 'image', 1, 1);
      INSERT INTO media (post_id, position, media_type, width, height) VALUES ('3000000000000000050_1000000050', 0, 'image', 1, 1);
      INSERT INTO edges (kind, src_id, dst_id, first_seen_at, last_seen_at) VALUES ('liked', '1000000050', '3000000000000000050_1000000050', 1, 1);
      INSERT INTO jobs (id, type, status, params, rev, created_at, updated_at)
        VALUES ('00000000-0000-4000-8000-000000000001', 'profile_probe', 'done', '{}', 3, 1, 2);
    `);
    v1.close();
    const v2 = open(dir, MIGRATIONS.slice(0, 2));
    expect(v2.version).toBe(2);
    const s = new Store(v2, clock);
    // Os dados de antes ficam, com read_by e account_id null.
    expect(s.getUser('1000000050')).toMatchObject({ username: 'conta_inventada_v1', follower_count: 7, read_by: null });
    expect(s.getPost(post.id!)).toMatchObject({ shortcode: post.shortcode, read_by: null });
    expect(s.getMedia(post.id!).length).toBeGreaterThan(0);
    expect(s.edges('liked', post.id!)).toEqual([expect.objectContaining({ src_id: '1000000050', read_by: null })]);
    expect(s.getJob('00000000-0000-4000-8000-000000000001')).toMatchObject({ status: 'done', rev: 3, accountId: null });
    const cols = (t: string) => (v2.sql.prepare('PRAGMA table_info(' + t + ')').all() as { name: string }[]).map((c) => c.name);
    expect(cols('accounts')).toEqual(['id', 'username', 'first_seen_at', 'last_seen_at']);
    expect(cols('jobs')).toContain('account_id');
    for (const t of ['users', 'posts', 'edges']) expect(cols(t)).toContain('read_by');
    // Contas e proveniência novas funcionam sobre o banco migrado.
    expect(s.upsertAccount('9000000001', 'conta_teste_a')).toBe('9000000001');
    clock.setNow(clock.now() + 1_000);
    expect(s.upsertAccount('9000000001', null)).toBe('9000000001');
    expect(s.getAccount('9000000001')).toMatchObject({ username: 'conta_teste_a', last_seen_at: clock.now() });
    expect(s.upsertAccount('não é id', null)).toBeNull();
    expect(s.upsertAccount('9000000002', 'handle com espaço')).toBeNull();
    // Reabrir não reaplica.
    v2.close();
    const again = open(dir, MIGRATIONS.slice(0, 2));
    expect(again.version).toBe(2);
    again.close();
    // upsertUser grava colunas de migrações depois desta: a proveniência é conferida no banco na versão atual.
    const now = new Store(open(dir), clock);
    now.upsertUser(user('1000000050'), '9000000001');
    expect(now.getUser('1000000050')).toMatchObject({ username: 'conta_inventada_v1', read_by: '9000000001' });
    // read_by sem a conta gravada antes: a chave estrangeira recusa.
    expect(() => now.upsertUser(user('1000000051'), '9000000099')).toThrow();
  });

  it('migração 3: um banco v2 com dados sobe para a v3 sem perder nada (users.profile_read_at, profile_lookups)', () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const v2 = open(dir, MIGRATIONS.slice(0, 2));
    expect(v2.version).toBe(2);
    v2.sql.exec(`
      INSERT INTO accounts (id, username, first_seen_at, last_seen_at) VALUES ('9000000001', 'conta_teste_a', 1, 1);
      INSERT INTO users (id, username, follower_count, first_seen_at, updated_at, read_by) VALUES ('1000000060', 'conta_inventada_v2', 9, 1, 1, '9000000001');
      INSERT INTO posts (id, shortcode, owner_id, media_type, taken_at, first_seen_at, updated_at)
        VALUES ('3000000000000000060_1000000060', 'EXEMPLOV2', '1000000060', 'image', 5, 1, 1);
    `);
    v2.close();
    const v3 = open(dir, MIGRATIONS.slice(0, 3));
    expect(v3.version).toBe(3);
    const s = new Store(v3, clock);
    expect(s.getUser('1000000060')).toMatchObject({ username: 'conta_inventada_v2', follower_count: 9, read_by: '9000000001', profile_read_at: null });
    expect(s.latestPostsOf('1000000060').map((p) => p.shortcode)).toEqual(['EXEMPLOV2']);
    const cols = (t: string) => (v3.sql.prepare('PRAGMA table_info(' + t + ')').all() as { name: string }[]).map((c) => c.name);
    expect(cols('profile_lookups')).toEqual(['handle', 'user_id', 'code', 'read_at', 'job_id', 'read_by']);
    expect(cols('users')).toContain('profile_read_at');
    // A consulta grava (minúsculas), substitui a anterior e marca a data da coleta no usuário.
    s.recordProfileLookup({ handle: 'Conta_Inventada_V2', userId: '1000000060', code: null, jobId: 'j1', readBy: '9000000001' });
    expect(s.getUser('1000000060')!.profile_read_at).toBe(clock.now());
    clock.setNow(clock.now() + 1_000);
    s.recordProfileLookup({ handle: 'conta_inventada_v2', userId: null, code: 'NOT_FOUND', jobId: 'j2', readBy: null });
    expect(s.profileLookups(['conta_inventada_v2', 'outra'])).toEqual([
      { handle: 'conta_inventada_v2', user_id: null, code: 'NOT_FOUND', read_at: clock.now(), job_id: 'j2', read_by: null },
    ]);
    // Usuário inexistente na consulta = chave estrangeira recusa.
    expect(() => s.recordProfileLookup({ handle: 'x', userId: '1999999999', code: null, jobId: null, readBy: null })).toThrow();
  });

  it('migração 4: um banco v3 com dados sobe para a v4 sem perder nada (campos novos de posts, null nas linhas antigas)', () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const v3 = open(dir, MIGRATIONS.slice(0, 3));
    expect(v3.version).toBe(3);
    v3.sql.exec(`
      INSERT INTO accounts (id, username, first_seen_at, last_seen_at) VALUES ('9000000001', 'conta_teste_a', 1, 1);
      INSERT INTO users (id, username, first_seen_at, updated_at, read_by, profile_read_at) VALUES ('1000000070', 'conta_inventada_v3', 1, 1, '9000000001', 3);
      INSERT INTO posts (id, shortcode, owner_id, media_type, product_type, caption, taken_at, like_count, comment_count, play_count, first_seen_at, updated_at, read_by)
        VALUES ('3000000000000000070_1000000070', 'EXEMPLOV3', '1000000070', 'video', 'clips', 'legenda inventada #tag_v3', 5, 10, 2, 900, 1, 1, '9000000001');
      INSERT INTO media (post_id, position, media_type, video_url, width, height, duration_s) VALUES ('3000000000000000070_1000000070', 0, 'video', 'https://cdn.example/v3.mp4', 1, 1, 12.5);
      INSERT INTO profile_lookups (handle, user_id, code, read_at) VALUES ('conta_inventada_v3', '1000000070', NULL, 3);
    `);
    v3.close();
    // Sobe até a última versão (a 4 e as seguintes): o que a 4 trouxe continua lá.
    const v4 = open(dir);
    expect(v4.version).toBe(SCHEMA_VERSION);
    const s = new Store(v4, clock);
    const id = '3000000000000000070_1000000070';
    expect(s.getPost(id)).toMatchObject({
      shortcode: 'EXEMPLOV3', caption: 'legenda inventada #tag_v3', like_count: 10, play_count: 900, read_by: '9000000001',
      hashtags: null, mentions: null, video_duration: null, music: null, is_pinned: null, is_paid_partnership: null,
      combined_view_count: null, reshare_count: null, carousel_count: null,
    });
    expect(s.getMedia(id)).toEqual([expect.objectContaining({ video_url: 'https://cdn.example/v3.mp4', duration_s: 12.5 })]);
    expect(s.getUser('1000000070')).toMatchObject({ username: 'conta_inventada_v3', profile_read_at: 3 });
    expect(s.profileLookups(['conta_inventada_v3'])).toHaveLength(1);
    const cols = (v4.sql.prepare('PRAGMA table_info(posts)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining([
      'hashtags', 'mentions', 'video_duration', 'music', 'is_pinned', 'is_paid_partnership', 'combined_view_count', 'reshare_count', 'carousel_count',
    ]));
    // A linha antiga recebe os campos novos sem perder os de antes.
    const reel = timeline().find((p) => p.media.kind === 'video')!;
    s.upsertPost({ ...reel, id, shortcode: 'EXEMPLOV3', caption: null, likeCount: null });
    expect(s.getPost(id)).toMatchObject({
      caption: 'legenda inventada #tag_v3', like_count: 10, hashtags: null, video_duration: reel.videoDuration,
      combined_view_count: reel.combinedViewCount, reshare_count: reel.reshareCount,
    });
    v4.close();
    expect(open(dir).version).toBe(SCHEMA_VERSION);
  });

  it('arquivo que não é um banco SQLite: DatabaseError, sem recomeçar o banco', () => {
    const dir = tempDir();
    writeFileSync(dbPath(dir), 'isto não é um banco '.repeat(100));
    expect(() => openDatabase(dir)).toThrow(DatabaseError);
    expect(readFileSync(dbPath(dir), 'utf8')).toContain('isto não é um banco');
  });
});

describe('banco: repositório', () => {
  function store(): { s: Store; clock: FakeClock; db: Db } {
    const clock = new FakeClock();
    const db = open(tempDir());
    return { s: new Store(db, clock), clock, db };
  }

  it('usuário: chave pelo id; o handle muda; campo null não apaga o que já se sabia', () => {
    const { s, clock } = store();
    const prof = parseProfilePage(fixture('profile-page')).value!;
    expect(s.upsertUser(prof)).toBe('1000000001');
    const first = s.getUser('1000000001')!;
    expect(first).toMatchObject({ username: 'conta_exemplo', follower_count: 12345, is_business: prof.isBusiness ? 1 : 0 });
    clock.setNow(clock.now() + 60_000);
    // Uma lista traz só id, handle (novo) e pouco mais: as contagens ficam.
    s.upsertUser(user('1000000001', { username: 'conta_exemplo_novo', isVerified: true }));
    const after = s.getUser('1000000001')!;
    expect(after).toMatchObject({ username: 'conta_exemplo_novo', follower_count: 12345, biography: first.biography, is_verified: 1 });
    expect(after.first_seen_at).toBe(first.first_seen_at);
    expect(after.updated_at).toBe(first.updated_at + 60_000);
    // Handle reaproveitado por outra conta: os dois ficam (índice não único).
    s.upsertUser(user('1000000099', { username: 'conta_exemplo_novo' }));
    expect(s.usersByUsername('conta_exemplo_novo').map((u) => u.id).sort()).toEqual(['1000000001', '1000000099']);
    // Sem id válido não grava.
    expect(s.upsertUser(user(null as unknown as string))).toBeNull();
    expect(s.upsertUser(user('abc'))).toBeNull();
    expect(s.counts().users).toBe(2);
  });

  it('post: grava o dono (stub), as mídias do carrossel e atualiza sem apagar', () => {
    const { s } = store();
    const posts = timeline();
    for (const p of posts) expect(s.upsertPost(p)).toBe(p.id);
    // O dono e o coautor do reel (colaboração, sessão 2.3).
    expect(s.counts()).toMatchObject({ users: 2, posts: 3 });
    // Dono desconhecido vira um usuário só com o que veio no post.
    expect(s.getUser('1000000001')).toMatchObject({ username: 'conta_exemplo', follower_count: null });
    const carousel = posts.find((p) => p.media.kind === 'carousel')!;
    expect(s.getMedia(carousel.id!)).toHaveLength(2);
    const video = posts.find((p) => p.media.kind === 'video')!;
    const vm = s.getMedia(video.id!);
    expect(vm).toHaveLength(1);
    expect(vm[0]!.video_url).toBe(video.media.videoUrl);
    expect(s.getPost(video.id!)).toMatchObject({ shortcode: video.shortcode, owner_id: '1000000001', media_type: 'video' });
    // A aba de reels traz menos campos (sem legenda, sem vídeo): o que já se sabia fica.
    const before = s.getPost(posts[0]!.id!)!;
    s.upsertPost({ ...posts[0]!, caption: null, likeCount: null, playCount: 77, media: { ...posts[0]!.media, imageUrl: null } });
    expect(s.getPost(posts[0]!.id!)).toMatchObject({ caption: before.caption, like_count: before.like_count, play_count: 77 });
    expect(s.getMedia(posts[0]!.id!)[0]!.image_url).toBe(posts[0]!.media.imageUrl);
    // Reels do mesmo dono.
    for (const p of parseUserClips(fixture('user-clips')).value!.items) s.upsertPost(p);
    expect(s.counts()).toMatchObject({ users: 2, posts: 5 });
  });

  it('post: campos da sessão 2.2 (hashtags, menções, duração, música, fixado, parceria, contagens, carrossel)', () => {
    const { s } = store();
    const posts = timeline();
    for (const p of posts) s.upsertPost(p);
    const reel = posts.find((p) => p.media.kind === 'video')!;
    const row = s.getPost(reel.id!)!;
    expect(row).toMatchObject({
      video_duration: reel.videoDuration, is_paid_partnership: reel.isPaidPartnership ? 1 : 0, combined_view_count: reel.combinedViewCount,
      reshare_count: reel.reshareCount, is_pinned: reel.isPinned ? 1 : 0, carousel_count: null,
    });
    expect(JSON.parse(row.hashtags!)).toEqual(reel.hashtags);
    expect(JSON.parse(row.mentions!)).toEqual(reel.mentions);
    expect(row.music === null ? null : JSON.parse(row.music)).toEqual(reel.music);
    const carousel = posts.find((p) => p.media.kind === 'carousel')!;
    expect(s.getPost(carousel.id!)!.carousel_count).toBe(carousel.carouselCount);
    const pinned = posts.find((p) => p.isPinned === true)!;
    expect(s.getPost(pinned.id!)!.is_pinned).toBe(1);
  });

  it('post: campos novos seguem o COALESCE; hashtags e menções só mudam quando a legenda vem', () => {
    const { s } = store();
    const base = timeline().find((p) => p.media.kind === 'video')!;
    const id = base.id!;
    const music = { title: 'Música inventada', artist: 'conta_exemplo', audioId: '1000000123', original: true };
    s.upsertPost({
      ...base, caption: 'legenda #tag_um com @conta_exemplo_2', hashtags: ['tag_um'], mentions: ['conta_exemplo_2'], videoDuration: 30.5,
      music, isPinned: true, isPaidPartnership: true, combinedViewCount: 100, reshareCount: 4, carouselCount: null,
    });
    // Uma resposta enxuta (aba de reels: sem legenda, sem música, sem duração): nada apaga o que se sabia.
    s.upsertPost({
      ...base, caption: null, hashtags: [], mentions: [], videoDuration: null, music: null, isPinned: null, isPaidPartnership: null,
      combinedViewCount: null, reshareCount: null, playCount: 9_000,
    });
    const kept = s.getPost(id)!;
    expect(kept).toMatchObject({
      caption: 'legenda #tag_um com @conta_exemplo_2', video_duration: 30.5, is_pinned: 1, is_paid_partnership: 1, combined_view_count: 100,
      reshare_count: 4, play_count: 9_000,
    });
    expect(JSON.parse(kept.hashtags!)).toEqual(['tag_um']);
    expect(JSON.parse(kept.mentions!)).toEqual(['conta_exemplo_2']);
    expect(JSON.parse(kept.music!)).toEqual(music);
    // Valor novo substitui (false também é valor); legenda nova sem tags zera as listas.
    s.upsertPost({ ...base, caption: 'legenda nova sem tags', hashtags: [], mentions: [], isPinned: false, reshareCount: 6, combinedViewCount: 150 });
    expect(s.getPost(id)).toMatchObject({ hashtags: '[]', mentions: '[]', is_pinned: 0, reshare_count: 6, combined_view_count: 150 });
  });

  it('postsByIds na ordem pedida; jobPosts na ordem em que apareceram no job (distintos, paginável)', () => {
    const { s } = store();
    const posts = timeline();
    for (const p of posts) s.upsertPost(p);
    const [a, b, c] = posts.map((p) => p.id!) as [string, string, string];
    expect(s.postsByIds([c, 'inexistente', a, c]).map((r) => r.id)).toEqual([c, a]);
    expect(s.postsByIds([])).toEqual([]);
    const job = s.insertJob('00000000-0000-4000-8000-0000000000aa', 'teste', {});
    s.addJobItems(job.id, [{ kind: 'post', refId: b }, { kind: 'user', refId: '1000000001' }, { kind: 'post', refId: a }, { kind: 'post', refId: b }]);
    s.addJobItems(job.id, [{ kind: 'post', refId: c }, { kind: 'post', refId: '3000000000000000999_1000000001' }]);
    const rows = s.jobPosts(job.id);
    expect(rows.map((r) => [r.seq, r.id])).toEqual([[1, b], [3, a], [5, c]]);
    expect(rows[0]).toMatchObject({ shortcode: posts[1]!.shortcode, owner_id: '1000000001' });
    expect(s.jobPosts(job.id, { afterSeq: 1, limit: 1 }).map((r) => r.id)).toEqual([a]);
    expect(s.jobPosts('00000000-0000-4000-8000-0000000000bb')).toEqual([]);
  });

  it('post: carrossel que encolhe apaga as posições a mais; resposta sem os filhos mantém as que existiam', () => {
    const { s } = store();
    const carousel = timeline().find((p) => p.media.kind === 'carousel')!;
    expect(carousel.media.children).toHaveLength(2);
    s.upsertPost(carousel);
    expect(s.getMedia(carousel.id!)).toHaveLength(2);
    s.upsertPost({ ...carousel, media: { ...carousel.media, children: [carousel.media.children[0]!] } });
    expect(s.getMedia(carousel.id!).map((m) => m.position)).toEqual([0]);
    // Forma sem carousel_media (só a capa): não é o dono tirando itens, as linhas ficam.
    s.upsertPost({ ...carousel, media: { ...carousel.media, children: [] } });
    expect(s.getMedia(carousel.id!)).toHaveLength(1);
  });

  it('post: shortcode que muda de id passa para o novo; id inválido não grava', () => {
    const { s } = store();
    const p = timeline()[0]!;
    s.upsertPost(p);
    s.upsertPost({ ...p, id: '3000000000000000999_1000000001' });
    expect(s.getPost(p.id!)!.shortcode).toBeNull();
    expect(s.getPost('3000000000000000999_1000000001')!.shortcode).toBe(p.shortcode);
    expect(s.upsertPost({ ...p, id: 'x' })).toBeNull();
  });

  it('arestas: curtiu/comentou (usuário → post) e segue (usuário → usuário); repetida só atualiza last_seen_at', () => {
    const { s, clock } = store();
    expect(s.addEdge('liked', '1000000002', '3000000000000000001_1000000001', null)).toBe(true);
    clock.setNow(clock.now() + 1_000);
    expect(s.addEdge('liked', '1000000002', '3000000000000000001_1000000001', null)).toBe(true);
    expect(s.addEdge('follows', '1000000002', '1000000001')).toBe(true);
    const liked = s.edges('liked', '3000000000000000001_1000000001');
    expect(liked).toHaveLength(1);
    expect(liked[0]!.last_seen_at - liked[0]!.first_seen_at).toBe(1_000);
    expect(s.addEdge('follows', '1000000002', 'conta_exemplo')).toBe(false);
    expect(s.addEdge('blocked' as 'liked', '1', '2')).toBe(false);
    expect(s.counts().edges).toBe(2);
  });

  it('transação aninhada: erro interno desfaz só o savepoint; erro externo desfaz tudo', () => {
    const { s, db } = store();
    db.transaction(() => {
      s.upsertUser(user('1'));
      expect(() => db.transaction(() => {
        s.upsertUser(user('2'));
        throw new Error('x');
      })).toThrow('x');
    });
    expect(s.counts().users).toBe(1);
    expect(() => db.transaction(() => {
      s.upsertUser(user('3'));
      throw new Error('y');
    })).toThrow('y');
    expect(s.counts().users).toBe(1);
  });
});

describe('banco: espelho da auditoria', () => {
  it('a tabela audit recebe a mesma linha do JSONL (lista branca), com o job', () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const s = new Store(open(dir), clock);
    const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => s.insertAudit(r) });
    const job = '11111111-2222-4333-8444-555555555555';
    audit.write({ event: 'job_waiting', job, code: 'OUTSIDE_ACTIVE_HOURS', retryAt: clock.now() + 1_000 });
    audit.write({ event: 'action_denied', class: 'page_view', target: 'https://www.instagram.com/conta_exemplo/', code: 'PACING', retryAt: 5 });
    const lines = readFileSync(auditPath(dir, '2026-01-15'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(s.auditOfJob(job)).toEqual([lines[0]]);
    const rows = s.db.sql.prepare('SELECT * FROM audit ORDER BY id').all() as Record<string, unknown>[];
    expect(rows[1]).toMatchObject({ event: 'action_denied', class: 'page_view', target: null, code: 'PACING', job_id: null });
    for (const l of lines) expect(auditRecordSchema.safeParse(l).success).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('conta_exemplo');
  });

  it('falha do espelho não quebra o JSONL; falha do JSONL não impede o espelho', () => {
    const dir = tempDir();
    const logs: string[] = [];
    const clock = new FakeClock();
    const s = new Store(open(dir), clock);
    const broken = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, log: (m) => logs.push(m), sink: () => { throw new Error('disco'); } });
    expect(broken.write({ event: 'breaker_reset' })).toBe(true);
    expect(logs.some((l) => l.includes('falha ao gravar no banco'))).toBe(true);
    // Pasta de dados que é um arquivo: o JSONL falha, o espelho grava.
    const file = join(tempDir(), 'arquivo');
    writeFileSync(file, '');
    const noJsonl = new AuditLog({ dataDir: file, timeZone: 'UTC', clock, sink: (r) => s.insertAudit(r) });
    expect(noJsonl.write({ event: 'breaker_reset' })).toBe(false);
    expect((s.db.sql.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n).toBe(1);
  });

  it('o daemon abre <dataDir>/insta.db e espelha a auditoria do governador', async () => {
    const td = await startTestDaemon();
    try {
      expect(td.daemon.db.path).toBe(dbPath(td.dataDir));
      expect(statSync(dbPath(td.dataDir)).mode & 0o777).toBe(0o600);
      await td.daemon.governor.acquire('page_view', { target: 'profile' });
      const rows = td.daemon.db.sql.prepare('SELECT event, class, target FROM audit').all();
      expect(rows).toEqual([{ event: 'action_granted', class: 'page_view', target: 'profile' }]);
    } finally {
      await td.close();
    }
  });
});

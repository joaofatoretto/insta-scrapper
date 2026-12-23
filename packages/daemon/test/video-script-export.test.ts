// Exportação para o video-script (sessão 3.2): o meta.json no formato do map_ig do fetch.py (reel, carrossel com filho de vídeo,
// imagem), o JSON como o json.dumps(indent=1, ensure_ascii=False) do Python, a inferência do source.mode, a mescla com o meta que
// já estava (save_meta), as contas (map_profile), runs/<run>/reels.txt (add_run_ids), a mídia ligada da biblioteca da 3.1 com os
// nomes do download.py, a segurança dos caminhos e a config da pasta. Tudo com dados inventados e pastas temporárias; nada lê
// o Instagram nem o CDN.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, Method, VIDEO_SCRIPT_DIR_ENV, videoScriptExportParamsSchema } from '@insta/shared';
import type { VideoScriptExportParams } from '@insta/shared';
import {
  Store, VideoScriptConfigError, buildMeta, exportToVideoScript, loadGovernorConfig, openDatabase, pyJson, resolveVideoScriptDir, sourceOf,
  writeMeta,
} from '../src/index';
import type { ImageConverter, MediaFs, MetaFile } from '../src/index';
import { FakeClock, TEST_EPOCH, rpcCall, startTestDaemon } from '../src/testing';
import { FAN, HANDLE, OWNER, cdn, comment, media, pk, post, sc, user } from './ig-builders';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-video-script-test-'));
  dirs.push(d);
  return d;
}

const reelPost = () =>
  post(1, media('video', { imageUrl: cdn('r1.jpg'), videoUrl: cdn('r1.mp4'), dashAudioUrl: cdn('r1a.mp4') }), {
    productType: 'clips', caption: 'Legenda inventada com ação 🎬 #exemplo @outra_conta', hashtags: ['exemplo'], mentions: ['outra_conta'],
    likeCount: 120, commentCount: 7, playCount: 5_000, viewCount: 4_000, reshareCount: 3, videoDuration: 11.5, hasAudio: true,
    music: { title: 'Áudio original', artist: HANDLE, audioId: '555', original: true }, isPaidPartnership: false, isPinned: false,
  });
const carouselPost = () =>
  post(2, media('carousel', {
    imageUrl: cdn('c.jpg'),
    children: [media('image', { imageUrl: cdn('c0.jpg') }), media('video', { imageUrl: cdn('c1.jpg'), videoUrl: cdn('c1.mp4') })],
  }), { productType: 'carousel_container', caption: 'Carrossel inventado', likeCount: 40, commentCount: -1, carouselCount: 2, isPinned: true, combinedViewCount: 900 });
const imagePost = () => post(3, media('image', { imageUrl: cdn('i.jpg') }), { productType: 'feed', caption: null, likeCount: 10, commentCount: 0 });

interface Rig {
  store: Store;
  clock: FakeClock;
  root: string;
  library: string;
  run(p: Record<string, unknown>, convert?: ImageConverter | null, fs?: MediaFs): ReturnType<typeof exportToVideoScript>;
}

/** Banco, biblioteca da 3.1 e uma raiz de video-script falsa (scripts/fetch.py e common.py vazios). */
function rig(): Rig {
  const dir = tempDir();
  const clock = new FakeClock();
  const db = openDatabase(join(dir, 'data'));
  cleanups.push(() => db.close());
  const store = new Store(db, clock);
  const root = join(dir, 'video-script');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'fetch.py'), '');
  writeFileSync(join(root, 'scripts', 'common.py'), '');
  const library = join(dir, 'biblioteca');
  return {
    store, clock, root, library,
    run: (p, convert = null, fs) => exportToVideoScript(store, { root, library, convert, ...(fs ? { fs } : {}) }, videoScriptExportParamsSchema.parse(p) as VideoScriptExportParams),
  };
}

/** Grava na biblioteca da 3.1 os arquivos de um post (bytes inventados) e o meta.json dela. */
function libraryFiles(library: string, code: string, files: { name: string; kind: MetaFile['kind']; position: number; audio?: MetaFile['audio'] }[]): void {
  const d = join(library, code);
  mkdirSync(d, { recursive: true });
  const metaFiles: MetaFile[] = files.map((f, i) => {
    const bytes = Buffer.from('arquivo inventado ' + f.name + ' ' + i);
    writeFileSync(join(d, f.name), bytes);
    return { name: f.name, kind: f.kind, position: f.position, bytes: bytes.length, width: null, height: null, audio: f.audio !== undefined ? f.audio : f.kind === 'video' ? 'ok' : null };
  });
  writeMeta(d, { postId: 'x', shortcode: code, ownerId: OWNER, type: 'reel', takenAt: null, downloadedAt: 1, files: metaFiles, ffmpeg: 'ok' });
}

const metaPath = (r: Rig, code: string) => join(r.root, 'library', 'reels', 'ig_' + code, 'meta.json');
const readMetaJson = (r: Rig, code: string) => JSON.parse(readFileSync(metaPath(r, code), 'utf8'));
const FETCHED = '2026-01-15T12:00:00Z';

function newJob(store: Store, type: string, params: unknown, posts: string[]): string {
  const id = randomUUID();
  store.insertJob(id, type, params);
  store.addJobItems(id, posts.map((refId) => ({ kind: 'post' as const, refId })));
  return id;
}

describe('meta.json: os campos do map_ig', () => {
  it('reel: todos os campos na ordem do map_ig, comentários recentes com by_creator, runs e account_followers', async () => {
    const r = rig();
    r.store.upsertUser(user(OWNER, HANDLE, { fullName: 'Conta Exemplo', followerCount: 1_234 }));
    r.store.upsertPost(reelPost());
    const id = pk(1) + '_' + OWNER;
    const fan = user(FAN, 'fa_exemplo');
    r.store.upsertComment(id, comment('900001', 'Comentário antigo', fan, 1_763_480_000));
    r.store.upsertComment(id, comment('900002', 'x'.repeat(250), user(OWNER, HANDLE), 1_763_490_000));
    const out = await r.run({ posts: [sc(1)], run: 'teste-run' });
    expect(out.posts).toEqual([
      {
        id: 'ig_' + sc(1), postId: id, shortcode: sc(1), status: 'partial', code: 'NOT_DOWNLOADED', kind: 'reel', mode: 'ig-posts', downloaded: false,
        dir: join(r.root, 'library', 'reels', 'ig_' + sc(1)), missing: ['video.mp4', 'thumb.jpg'], metaKept: false,
      },
    ]);
    const expected = {
      id: 'ig_' + sc(1), platform: 'instagram', kind: 'reel', url: 'https://www.instagram.com/p/' + sc(1) + '/', account: HANDLE, account_name: 'Conta Exemplo',
      posted_at: '2025-11-18T14:29:43.000Z', caption: 'Legenda inventada com ação 🎬 #exemplo @outra_conta', hashtags: ['exemplo'], mentions: ['outra_conta'],
      first_comment: null,
      latest_comments: [{ text: 'x'.repeat(200), by_creator: true }, { text: 'Comentário antigo', by_creator: false }],
      product_type: 'clips', duration_s: 11.5,
      metrics: { views: 5_000, likes: 120, comments: 7, shares: 3 },
      music: { title: 'Áudio original', artist: HANDLE, original: true, audio_id: '555' },
      media: { video_url: cdn('r1.mp4'), audio_url: cdn('r1a.mp4'), thumb_url: cdn('r1.jpg'), images: [] },
      paid_partnership: false, pinned_post: false,
      source: { mode: 'ig-posts', query: HANDLE, via: 'insta-scrapper' }, fetched_at: FETCHED,
      runs: ['teste-run'], account_followers: 1_234, downloaded: false,
    };
    // Mesmo texto = mesmas chaves, na mesma ordem, com os mesmos valores.
    expect(readFileSync(metaPath(r, sc(1)), 'utf8')).toBe(pyJson(expected));
  });

  it('carrossel com filho de vídeo e imagem: images por filho, views null, negativos null, fixado', async () => {
    const r = rig();
    r.store.upsertPost(carouselPost());
    r.store.upsertPost(imagePost());
    await r.run({ posts: [sc(2), sc(3)] });
    const car = readMetaJson(r, sc(2));
    expect(Object.keys(car)).toEqual([
      'id', 'platform', 'kind', 'url', 'account', 'account_name', 'posted_at', 'caption', 'hashtags', 'mentions', 'first_comment', 'latest_comments',
      'product_type', 'duration_s', 'metrics', 'music', 'media', 'paid_partnership', 'pinned_post', 'source', 'fetched_at', 'downloaded',
    ]);
    expect(car).toMatchObject({
      kind: 'carousel', product_type: 'carousel_container', duration_s: null, caption: 'Carrossel inventado', hashtags: [], mentions: [],
      latest_comments: [], metrics: { views: null, likes: 40, comments: null, shares: null }, music: null, paid_partnership: null, pinned_post: true,
      media: {
        video_url: null, audio_url: null, thumb_url: cdn('c0.jpg'),
        images: [{ url: cdn('c0.jpg'), type: 'Image', video_url: null }, { url: cdn('c1.jpg'), type: 'Video', video_url: cdn('c1.mp4') }],
      },
    });
    const img = readMetaJson(r, sc(3));
    expect(img).toMatchObject({
      kind: 'image', caption: '', product_type: 'feed', metrics: { views: null, likes: 10, comments: 0, shares: null },
      media: { video_url: null, audio_url: null, thumb_url: cdn('i.jpg'), images: [{ url: cdn('i.jpg'), type: 'Image' }] },
    });
    expect(img.media.images[0]).not.toHaveProperty('video_url');
  });

  it('formato: json.dumps(indent=1, ensure_ascii=False) do Python, sem \\n no fim', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    await r.run({ posts: [sc(1)] });
    const text = readFileSync(metaPath(r, sc(1)), 'utf8');
    expect(text.startsWith('{\n "id": "ig_' + sc(1) + '",\n "platform": "instagram",')).toBe(true);
    expect(text.endsWith('}')).toBe(true);
    expect(text).toContain('ação 🎬');
    let py: string;
    try {
      py = execFileSync('python3', ['-I', '-c', 'import json,sys; sys.stdout.write(json.dumps(json.load(open(sys.argv[1], encoding="utf-8")), indent=1, ensure_ascii=False))', metaPath(r, sc(1))], { encoding: 'utf8' });
    } catch {
      return; // sem python3: a comparação acima basta
    }
    expect(text).toBe(py);
  });
});

describe('source.mode', () => {
  const owner = HANDLE;
  it('descoberta antes de releitura; busca; perfil; post avulso; nenhum job = ig-posts', () => {
    const posts = { type: 'posts', params: { handle: 'conta_exemplo', kind: 'reels', limit: 30 } };
    const grid = { type: 'posts', params: { handle: 'conta_exemplo', kind: 'all', limit: 30 } };
    const single = { type: 'post', params: { shortcodes: [sc(1)] } };
    const tag = { type: 'search', params: { type: 'hashtag', query: 'tagexemplo', kind: 'reels', limit: 40 } };
    const kw = { type: 'search', params: { type: 'keyword', query: 'palavras de exemplo', kind: 'posts', limit: 40 } };
    const profile = { type: 'profile', params: { handles: ['conta_exemplo'] } };
    expect(sourceOf([single, posts], null, owner, sc(1))).toEqual({ mode: 'ig-reels', query: 'conta_exemplo' });
    expect(sourceOf([grid], null, owner, sc(1))).toEqual({ mode: 'ig-posts', query: 'conta_exemplo' });
    expect(sourceOf([single], null, owner, sc(1))).toEqual({ mode: 'ig-urls', query: 'https://www.instagram.com/p/' + sc(1) + '/' });
    expect(sourceOf([single, tag], null, owner, sc(1))).toEqual({ mode: 'ig-tag', query: 'tagexemplo' });
    expect(sourceOf([kw, profile], null, owner, sc(1))).toEqual({ mode: 'ig-search', query: 'palavras de exemplo' });
    expect(sourceOf([profile, single], null, owner, sc(1))).toEqual({ mode: 'ig-profiles', query: owner });
    expect(sourceOf([{ type: 'download', params: {} }], null, owner, sc(1))).toEqual({ mode: 'ig-posts', query: owner });
    expect(sourceOf([], null, owner, sc(1))).toEqual({ mode: 'ig-posts', query: owner });
    // O job do alvo decide.
    expect(sourceOf([posts, single], single, owner, sc(1))).toEqual({ mode: 'ig-urls', query: 'https://www.instagram.com/p/' + sc(1) + '/' });
    expect(sourceOf([posts], { type: 'download', params: {} }, owner, sc(1))).toEqual({ mode: 'ig-reels', query: 'conta_exemplo' });
    // Override: a query do job de mesmo modo, senão a padrão do modo.
    expect(sourceOf([posts, tag], null, owner, sc(1), 'ig-tag')).toEqual({ mode: 'ig-tag', query: 'tagexemplo' });
    expect(sourceOf([posts], null, owner, sc(1), 'ig-urls')).toEqual({ mode: 'ig-urls', query: 'https://www.instagram.com/p/' + sc(1) + '/' });
    expect(sourceOf([], null, owner, sc(1), 'ig-tag')).toEqual({ mode: 'ig-tag', query: '' });
    expect(sourceOf([single], null, owner, sc(1), 'ig-profiles')).toEqual({ mode: 'ig-profiles', query: owner });
  });

  it('pelos jobs do banco: lido por list_posts e relido por get_post continua ig-reels; job_id do get_post decide', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    r.store.upsertPost(imagePost());
    const id1 = pk(1) + '_' + OWNER;
    const id3 = pk(3) + '_' + OWNER;
    newJob(r.store, 'posts', { handle: HANDLE, kind: 'reels', limit: 30 }, [id1]);
    r.clock.setNow(TEST_EPOCH + 60_000);
    const single = newJob(r.store, 'post', { shortcodes: [sc(1), sc(3)] }, [id1, id3]);
    const out = await r.run({ posts: [sc(1), sc(3)] });
    expect(out.posts.map((p) => p.mode)).toEqual(['ig-reels', 'ig-urls']);
    expect(readMetaJson(r, sc(1)).source).toEqual({ mode: 'ig-reels', query: HANDLE, via: 'insta-scrapper' });
    const byJob = await r.run({ jobId: single });
    expect(byJob.posts.map((p) => [p.shortcode, p.mode])).toEqual([[sc(1), 'ig-urls'], [sc(3), 'ig-urls']]);
    const forced = await r.run({ handle: '@' + HANDLE, mode: 'ig-posts' });
    expect(forced.posts.map((p) => p.mode)).toEqual(['ig-posts', 'ig-posts']);
  });
});

describe('mescla com o meta.json que já estava (save_meta)', () => {
  it('metrics_history com o fetched_at antigo, runs unidos, downloaded/files/first_comment antigos; exportar de novo não muda nada', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(1));
    mkdirSync(d, { recursive: true });
    const old = {
      id: 'ig_' + sc(1), platform: 'instagram', kind: 'reel', first_comment: 'Primeiro comentário inventado',
      latest_comments: [{ text: 'Comentário inventado do Apify', by_creator: false }],
      metrics: { views: 100, likes: 5, comments: 1, shares: null }, fetched_at: '2025-12-01T10:00:00Z', runs: ['run-antiga'],
      metrics_history: [{ at: '2025-11-30T10:00:00Z', views: 50, likes: 2, comments: 0, shares: null }], downloaded: true, files: ['video.mp4'],
    };
    writeFileSync(join(d, 'meta.json'), JSON.stringify(old, null, 1));
    await r.run({ posts: [sc(1)], run: 'run-nova' });
    const m = readMetaJson(r, sc(1));
    expect(m.metrics_history).toEqual([
      { at: '2025-11-30T10:00:00Z', views: 50, likes: 2, comments: 0, shares: null },
      { at: '2025-12-01T10:00:00Z', views: 100, likes: 5, comments: 1, shares: null },
    ]);
    expect(m.runs).toEqual(['run-antiga', 'run-nova']);
    expect(m.downloaded).toBe(true);
    expect(m.files).toEqual(['video.mp4']);
    expect(m.first_comment).toBe('Primeiro comentário inventado');
    expect(m.latest_comments).toEqual(old.latest_comments);
    expect(m.metrics).toEqual({ views: 5_000, likes: 120, comments: 7, shares: 3 });
    expect(Object.keys(m).slice(-6)).toEqual(['source', 'fetched_at', 'runs', 'metrics_history', 'downloaded', 'files']);
    const first = readFileSync(metaPath(r, sc(1)), 'utf8');
    await r.run({ posts: [sc(1)], run: 'run-nova' });
    expect(readFileSync(metaPath(r, sc(1)), 'utf8')).toBe(first);
    // Sem meta antigo: exportar duas vezes dá o mesmo arquivo (sem metrics_history).
    r.store.upsertPost(imagePost());
    await r.run({ posts: [sc(3)] });
    const once = readFileSync(metaPath(r, sc(3)), 'utf8');
    await r.run({ posts: [sc(3)] });
    expect(readFileSync(metaPath(r, sc(3)), 'utf8')).toBe(once);
    expect(JSON.parse(once)).not.toHaveProperty('metrics_history');
    // Lido de novo depois: o meta anterior vira histórico.
    r.clock.setNow(TEST_EPOCH + 3_600_000);
    r.store.upsertPost(imagePost());
    await r.run({ posts: [sc(3)] });
    expect(readMetaJson(r, sc(3)).metrics_history).toEqual([{ at: FETCHED, views: null, likes: 10, comments: 0, shares: null }]);
    expect(readMetaJson(r, sc(3)).fetched_at).toBe('2026-01-15T13:00:00Z');
  });
});

describe('contas e run', () => {
  it('library/accounts/<handle>.json do perfil lido (map_profile); mais novo e de outra plataforma ficam', async () => {
    const r = rig();
    r.store.upsertUser(user(OWNER, HANDLE, {
      fullName: 'Conta Exemplo', followerCount: 1_234, followingCount: 56, mediaCount: 78, isVerified: true, category: 'Criador de conteúdo',
      isBusiness: false, isPrivate: false, externalUrl: 'https://exemplo.invalid/',
    }));
    r.store.recordProfileLookup({ handle: HANDLE, userId: OWNER, code: null, jobId: null, readBy: null });
    r.store.upsertPost(reelPost());
    const out = await r.run({ posts: [sc(1)] });
    expect(out.counts.accounts).toEqual({ written: 1, kept: 0, failed: 0 });
    const path = join(r.root, 'library', 'accounts', HANDLE + '.json');
    expect(readFileSync(path, 'utf8')).toBe(pyJson({
      handle: HANDLE, full_name: 'Conta Exemplo', followers: 1_234, following: 56, posts_count: 78, verified: true,
      business_category: 'Criador de conteúdo', is_business: false, private: false, external_url: 'https://exemplo.invalid/', fetched_at: FETCHED,
    }));
    // Mais novo no video-script: fica.
    writeFileSync(path, JSON.stringify({ handle: HANDLE, followers: 9, fetched_at: '2026-02-01T00:00:00Z' }));
    expect((await r.run({ posts: [sc(1)] })).counts.accounts).toEqual({ written: 0, kept: 1, failed: 0 });
    expect(JSON.parse(readFileSync(path, 'utf8')).followers).toBe(9);
    // Mais velho: trocado.
    writeFileSync(path, JSON.stringify({ handle: HANDLE, followers: 9, fetched_at: '2025-02-01T00:00:00Z' }));
    expect((await r.run({ posts: [sc(1)] })).counts.accounts).toEqual({ written: 1, kept: 0, failed: 0 });
    expect(JSON.parse(readFileSync(path, 'utf8')).followers).toBe(1_234);
    // De outra plataforma (LinkedIn e X usam a mesma pasta): fica.
    writeFileSync(path, JSON.stringify({ platform: 'linkedin', handle: HANDLE, fetched_at: '2020-01-01T00:00:00Z' }));
    expect((await r.run({ posts: [sc(1)] })).counts.accounts).toEqual({ written: 0, kept: 1, failed: 0 });
  });

  it('dono sem perfil lido: sem arquivo de conta; account_followers do arquivo de conta do video-script', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    mkdirSync(join(r.root, 'library', 'accounts'), { recursive: true });
    writeFileSync(join(r.root, 'library', 'accounts', HANDLE + '.json'), JSON.stringify({ handle: HANDLE, followers: 777 }));
    const out = await r.run({ posts: [sc(1)] });
    expect(out.counts.accounts).toEqual({ written: 0, kept: 0, failed: 0 });
    expect(readMetaJson(r, sc(1)).account_followers).toBe(777);
  });

  it('runs/<run>/reels.txt como add_run_ids: ordem antiga, sem repetir, \\n no fim; falhos fora', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    r.store.upsertPost(imagePost());
    mkdirSync(join(r.root, 'runs', 'teste'), { recursive: true });
    writeFileSync(join(r.root, 'runs', 'teste', 'reels.txt'), 'ig_ANTIGO1\n\nig_' + sc(3) + '\n');
    const out = await r.run({ posts: [sc(1), sc(3), 'NAOEXISTE1'], run: 'teste' });
    expect(out.runPosts).toBe(3);
    expect(readFileSync(join(r.root, 'runs', 'teste', 'reels.txt'), 'utf8')).toBe('ig_ANTIGO1\nig_' + sc(3) + '\nig_' + sc(1) + '\n');
    expect(out.counts).toMatchObject({ posts: 3, exported: 0, partial: 2, failed: 1, codes: { NOT_DOWNLOADED: 2, NOT_IN_DB: 1 } });
    // Run nova: a pasta é criada.
    await r.run({ posts: [sc(3)], run: 'nova.run_1' });
    expect(readFileSync(join(r.root, 'runs', 'nova.run_1', 'reels.txt'), 'utf8')).toBe('ig_' + sc(3) + '\n');
  });
});

describe('mídia da biblioteca nos nomes do download.py', () => {
  it('carrossel com vídeo: slide_NN.jpg, slide_NN.mp4 e thumb.jpg por hard link; downloaded true', async () => {
    const r = rig();
    r.store.upsertPost(carouselPost());
    libraryFiles(r.library, sc(2), [
      { name: '01.jpg', kind: 'image', position: 0 }, { name: '02.jpg', kind: 'image', position: 1 }, { name: '02.mp4', kind: 'video', position: 1 },
      { name: 'thumb.jpg', kind: 'thumb', position: 0 },
    ]);
    const out = await r.run({ posts: [sc(2)] });
    expect(out.posts[0]).toMatchObject({ status: 'exported', code: null, downloaded: true, missing: [] });
    expect(out.counts.files).toEqual({ linked: 4, copied: 0, converted: 0, present: 0 });
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(2));
    expect(readdirSync(d).sort()).toEqual(['meta.json', 'slide_01.jpg', 'slide_02.jpg', 'slide_02.mp4', 'thumb.jpg']);
    expect(statSync(join(d, 'slide_02.mp4')).ino).toBe(statSync(join(r.library, sc(2), '02.mp4')).ino);
    expect(readFileSync(join(d, 'slide_01.jpg'))).toEqual(readFileSync(join(r.library, sc(2), '01.jpg')));
    expect(readMetaJson(r, sc(2)).downloaded).toBe(true);
    // De novo: tudo já está lá.
    const again = await r.run({ posts: [sc(2)] });
    expect(again.counts.files).toEqual({ linked: 0, copied: 0, converted: 0, present: 4 });
  });

  it('reel: video.mp4 que já estava na pasta não é trocado; sem o vídeo na biblioteca = partial NOT_DOWNLOADED', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    libraryFiles(r.library, sc(1), [{ name: 'video.mp4', kind: 'video', position: 0 }, { name: 'thumb.jpg', kind: 'thumb', position: 0 }]);
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(1));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'video.mp4'), 'video que já estava');
    const out = await r.run({ posts: [sc(1)] });
    expect(out.posts[0]).toMatchObject({ status: 'exported', downloaded: true });
    expect(out.counts.files).toEqual({ linked: 1, copied: 0, converted: 0, present: 1 });
    expect(readFileSync(join(d, 'video.mp4'), 'utf8')).toBe('video que já estava');
    // Só a capa na biblioteca: o vídeo falta.
    r.store.upsertPost(post(4, media('video', { imageUrl: cdn('r4.jpg'), videoUrl: cdn('r4.mp4') })));
    libraryFiles(r.library, sc(4), [{ name: 'thumb.jpg', kind: 'thumb', position: 0 }]);
    const p = await r.run({ posts: [sc(4)] });
    expect(p.posts[0]).toMatchObject({ status: 'partial', code: 'NOT_DOWNLOADED', downloaded: false, missing: ['video.mp4'] });
  });

  it('imagem em webp: vira slide_01.jpg pelo conversor; sem conversor, a capa jpg serve; sem nenhuma = CONVERT_FAILED', async () => {
    const r = rig();
    r.store.upsertPost(imagePost());
    libraryFiles(r.library, sc(3), [{ name: 'image.webp', kind: 'image', position: 0 }, { name: 'thumb.webp', kind: 'thumb', position: 0 }]);
    const calls: string[] = [];
    const convert: ImageConverter = async (input, out) => {
      calls.push(input.split('/').pop()!);
      writeFileSync(out, 'jpg de ' + input.split('/').pop());
    };
    const out = await r.run({ posts: [sc(3)] }, convert);
    expect(out.posts[0]).toMatchObject({ status: 'exported', downloaded: true });
    expect(out.counts.files).toEqual({ linked: 0, copied: 0, converted: 2, present: 0 });
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(3));
    expect(readFileSync(join(d, 'slide_01.jpg'), 'utf8')).toBe('jpg de image.webp');
    expect(readFileSync(join(d, 'thumb.jpg'), 'utf8')).toBe('jpg de thumb.webp');
    expect(readdirSync(d).filter((f) => f.startsWith('.'))).toEqual([]);
    // Sem conversor: webp não serve.
    r.store.upsertPost(post(5, media('image', { imageUrl: cdn('i5.jpg') })));
    libraryFiles(r.library, sc(5), [{ name: 'image.webp', kind: 'image', position: 0 }]);
    expect((await r.run({ posts: [sc(5)] }, null)).posts[0]).toMatchObject({ status: 'partial', code: 'CONVERT_FAILED', downloaded: false });
    // Conversor que falha: idem.
    r.store.upsertPost(post(6, media('image', { imageUrl: cdn('i6.jpg') })));
    libraryFiles(r.library, sc(6), [{ name: 'image.png', kind: 'image', position: 0 }]);
    const broken: ImageConverter = async () => {
      throw new Error('falhou');
    };
    expect((await r.run({ posts: [sc(6)] }, broken)).posts[0]).toMatchObject({ status: 'partial', code: 'CONVERT_FAILED' });
    // Imagem em webp e capa em jpg, sem conversor: a capa vira o slide_01.jpg.
    r.store.upsertPost(post(7, media('image', { imageUrl: cdn('i7.jpg') })));
    libraryFiles(r.library, sc(7), [{ name: 'image.webp', kind: 'image', position: 0 }, { name: 'thumb.jpg', kind: 'thumb', position: 0 }]);
    expect((await r.run({ posts: [sc(7)] }, null)).posts[0]).toMatchObject({ status: 'exported', downloaded: true });
  });

  it('carrossel sem os filhos no banco: partial CHILDREN_MISSING, nunca downloaded', async () => {
    const r = rig();
    r.store.upsertPost(post(8, media('carousel', { imageUrl: cdn('c8.jpg') }), { carouselCount: 3 }));
    libraryFiles(r.library, sc(8), [{ name: 'thumb.jpg', kind: 'thumb', position: 0 }]);
    const out = await r.run({ posts: [sc(8)] });
    expect(out.posts[0]).toMatchObject({ status: 'partial', code: 'CHILDREN_MISSING', downloaded: false });
    expect(readMetaJson(r, sc(8)).media.images).toEqual([]);
    expect(readMetaJson(r, sc(8)).downloaded).toBe(false);
  });
});

describe('segurança e alvos', () => {
  it('sem shortcode, dono sem handle ou handle que não é nome de arquivo: failed, nada fora da raiz', async () => {
    const r = rig();
    r.store.upsertPost(post(9, media('image', { imageUrl: cdn('i9.jpg') }), { shortcode: null }));
    r.store.upsertPost(post(10, media('image', { imageUrl: cdn('i10.jpg') }), { owner: user('1000000003', null), id: pk(10) + '_1000000003' }));
    r.store.upsertPost(post(11, media('image', { imageUrl: cdn('i11.jpg') }), { owner: user('1000000004', '../../fora'), id: pk(11) + '_1000000004' }));
    r.store.recordProfileLookup({ handle: 'fora', userId: '1000000004', code: null, jobId: null, readBy: null });
    const out = await r.run({ posts: [pk(9) + '_' + OWNER, sc(10), sc(11)], run: 'seguranca' });
    expect(out.posts.map((p) => [p.status, p.code])).toEqual([['failed', 'NO_SHORTCODE'], ['failed', 'NO_OWNER'], ['failed', 'NO_OWNER']]);
    expect(existsSync(join(r.root, 'library', 'reels'))).toBe(false);
    expect(existsSync(join(r.root, '..', 'fora.json'))).toBe(false);
    expect(readFileSync(join(r.root, 'runs', 'seguranca', 'reels.txt'), 'utf8')).toBe('\n');
  });

  it('params: run e shortcode fora do formato são recusados; URL de post e pk viram alvos; handle e job_id', () => {
    const bad = (p: unknown) => videoScriptExportParamsSchema.safeParse(p).success;
    expect(bad({ posts: [sc(1)], run: '../fora' })).toBe(false);
    expect(bad({ posts: [sc(1)], run: 'Maiuscula' })).toBe(false);
    expect(bad({ posts: [sc(1)], run: '.oculta' })).toBe(false);
    expect(bad({ posts: ['../x'] })).toBe(false);
    expect(bad({ posts: [sc(1)], dir: '/tmp' })).toBe(false);
    expect(bad({ posts: [sc(1)], limit: 3 })).toBe(false);
    expect(bad({ handle: HANDLE, posts: [sc(1)] })).toBe(false);
    expect(bad({ handle: HANDLE, mode: 'ig-search' })).toBe(false);
    expect(videoScriptExportParamsSchema.parse({ posts: ['https://www.instagram.com/reel/' + sc(1) + '/?x=1', pk(1), sc(2)] }).posts).toEqual([sc(1), pk(1), sc(2)]);
    expect(videoScriptExportParamsSchema.parse({ handle: 'https://www.instagram.com/Conta_Exemplo/', limit: 5 })).toEqual({ handle: HANDLE, limit: 5 });
  });

  it('handle e job_id: NOT_IN_DB quando não há posts', async () => {
    const r = rig();
    expect(await r.run({ handle: 'ninguem_aqui' })).toMatchObject({ code: 'NOT_IN_DB', counts: { posts: 0 }, posts: [] });
    expect(await r.run({ jobId: randomUUID() })).toMatchObject({ code: 'NOT_IN_DB', posts: [] });
  });
});

describe('pasta do video-script na config', () => {
  it('INSTA_VIDEO_SCRIPT_DIR acima do config.json; ~/; relativo e chave fora do formato = erro; nenhuma = null', () => {
    const cfg = tempDir();
    expect(resolveVideoScriptDir(cfg, {})).toBeNull();
    expect(resolveVideoScriptDir(cfg, { [VIDEO_SCRIPT_DIR_ENV]: '/home/usuario/video-script/' })).toBe('/home/usuario/video-script');
    expect(() => resolveVideoScriptDir(cfg, { [VIDEO_SCRIPT_DIR_ENV]: 'video-script' })).toThrow(VideoScriptConfigError);
    writeFileSync(join(cfg, 'config.json'), JSON.stringify({ videoScript: { dir: '~/video-script' } }));
    expect(resolveVideoScriptDir(cfg, {})).toMatch(/\/video-script$/);
    expect(resolveVideoScriptDir(cfg, { [VIDEO_SCRIPT_DIR_ENV]: '/outra/pasta' })).toBe('/outra/pasta');
    // O governador aceita a chave.
    expect(() => loadGovernorConfig(cfg)).not.toThrow();
    writeFileSync(join(cfg, 'config.json'), JSON.stringify({ videoScript: { dir: 'relativo/video-script' } }));
    expect(() => resolveVideoScriptDir(cfg, {})).toThrow(/videoScript\.dir: precisa ser um caminho absoluto/);
    writeFileSync(join(cfg, 'config.json'), JSON.stringify({ videoScript: '/home/usuario/video-script' }));
    expect(() => resolveVideoScriptDir(cfg, {})).toThrow(/videoScript precisa ser/);
    writeFileSync(join(cfg, 'config.json'), JSON.stringify({ videoScript: { dir: '/x', outra: 1 } }));
    expect(() => resolveVideoScriptDir(cfg, {})).toThrow(VideoScriptConfigError);
    writeFileSync(join(cfg, 'config.json'), '{');
    expect(() => resolveVideoScriptDir(cfg, {})).toThrow(/JSON inválido/);
  });

  it('daemon: não configurada = VIDEO_SCRIPT_NOT_CONFIGURED; pasta sem scripts/fetch.py = VIDEO_SCRIPT_NOT_FOUND; configurada = exporta', async () => {
    const none = await startTestDaemon();
    cleanups.push(() => none.close());
    const a = await rpcCall(none.port, none.token, Method.video_script_export, { posts: [sc(1)] });
    expect(a.json).toMatchObject({ ok: false, error: { code: ErrorCode.VIDEO_SCRIPT_NOT_CONFIGURED } });
    expect(a.json.error.message).toContain(VIDEO_SCRIPT_DIR_ENV);
    const empty = tempDir();
    const wrong = await startTestDaemon({ videoScript: { dir: empty, convert: null } });
    cleanups.push(() => wrong.close());
    const b = await rpcCall(wrong.port, wrong.token, Method.video_script_export, { posts: [sc(1)] });
    expect(b.json).toMatchObject({ ok: false, error: { code: ErrorCode.VIDEO_SCRIPT_NOT_FOUND } });
    expect(readdirSync(empty)).toEqual([]);
    // O param dir não existe (a pasta nunca vem de quem chama).
    const c = await rpcCall(wrong.port, wrong.token, Method.video_script_export, { posts: [sc(1)], dir: '/tmp' });
    expect(c.json).toMatchObject({ ok: false, error: { code: ErrorCode.BAD_REQUEST } });
    const root = tempDir();
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts', 'fetch.py'), '');
    writeFileSync(join(root, 'scripts', 'common.py'), '');
    const ok = await startTestDaemon({ videoScript: { dir: root, convert: null } });
    cleanups.push(() => ok.close());
    ok.daemon.store.upsertPost(reelPost());
    const d = await rpcCall(ok.port, ok.token, Method.video_script_export, { posts: [sc(1)], run: 'teste' });
    expect(d.json).toMatchObject({ ok: true, result: { root, run: 'teste', runPosts: 1, counts: { posts: 1, partial: 1 } } });
    expect(existsSync(join(root, 'library', 'reels', 'ig_' + sc(1), 'meta.json'))).toBe(true);
    // O log do daemon não leva legenda nem handle.
    for (const l of ok.logs) {
      expect(l).not.toContain('Legenda inventada');
      expect(l).not.toContain(HANDLE);
    }
  });
});

describe('revisão: áudio, meta mais novo, sem hard link, fetched_at do reel', () => {
  it('vídeo da biblioteca sem o áudio esperado não é ligado: partial AUDIO_MISSING, o download.py baixa e junta', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    libraryFiles(r.library, sc(1), [{ name: 'video.mp4', kind: 'video', position: 0, audio: 'missing' }, { name: 'thumb.jpg', kind: 'thumb', position: 0 }]);
    const out = await r.run({ posts: [sc(1)] });
    expect(out.posts[0]).toMatchObject({ status: 'partial', code: 'AUDIO_MISSING', downloaded: false, missing: ['video.mp4'] });
    expect(out.counts.codes).toEqual({ AUDIO_MISSING: 1 });
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(1));
    expect(readdirSync(d).sort()).toEqual(['meta.json', 'thumb.jpg']);
    expect(readMetaJson(r, sc(1)).downloaded).toBe(false);
    // Carrossel: o filho de vídeo sem áudio fica de fora; a imagem dele vai.
    r.store.upsertPost(carouselPost());
    libraryFiles(r.library, sc(2), [
      { name: '01.jpg', kind: 'image', position: 0 }, { name: '02.jpg', kind: 'image', position: 1 }, { name: '02.mp4', kind: 'video', position: 1, audio: 'missing' },
    ]);
    const car = await r.run({ posts: [sc(2)] });
    expect(car.posts[0]).toMatchObject({ status: 'partial', code: 'AUDIO_MISSING', missing: ['slide_02.mp4', 'thumb.jpg'] });
    // silent e unchecked são ligados.
    r.store.upsertPost(post(4, media('video', { imageUrl: cdn('r4.jpg'), videoUrl: cdn('r4.mp4') })));
    libraryFiles(r.library, sc(4), [{ name: 'video.mp4', kind: 'video', position: 0, audio: 'silent' }]);
    r.store.upsertPost(post(5, media('video', { imageUrl: cdn('r5.jpg'), videoUrl: cdn('r5.mp4') })));
    libraryFiles(r.library, sc(5), [{ name: 'video.mp4', kind: 'video', position: 0, audio: 'unchecked' }]);
    expect((await r.run({ posts: [sc(4), sc(5)] })).posts.map((p) => [p.status, p.downloaded])).toEqual([['exported', true], ['exported', true]]);
  });

  it('meta.json de uma leitura mais nova fica: só runs (união) e downloaded mudam; metaKept no post e nas contagens', async () => {
    const r = rig();
    r.store.upsertPost(carouselPost());
    libraryFiles(r.library, sc(2), [
      { name: '01.jpg', kind: 'image', position: 0 }, { name: '02.jpg', kind: 'image', position: 1 }, { name: '02.mp4', kind: 'video', position: 1 },
    ]);
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(2));
    mkdirSync(d, { recursive: true });
    const newer = {
      id: 'ig_' + sc(2), platform: 'instagram', kind: 'carousel', caption: 'Legenda mais nova inventada', metrics: { views: null, likes: 99, comments: 9, shares: null },
      source: { mode: 'ig-tag', query: 'tagexemplo' }, fetched_at: '2026-02-01T00:00:00Z', runs: ['run-b'],
      metrics_history: [{ at: '2026-01-20T00:00:00Z', views: null, likes: 50, comments: 2, shares: null }],
    };
    writeFileSync(join(d, 'meta.json'), JSON.stringify(newer, null, 1));
    const out = await r.run({ posts: [sc(2)], run: 'run-a' });
    expect(out.posts[0]).toMatchObject({ status: 'exported', metaKept: true, mode: 'ig-tag', downloaded: true });
    expect(out.counts.metaKept).toBe(1);
    expect(readFileSync(metaPath(r, sc(2)), 'utf8')).toBe(pyJson({ ...newer, runs: ['run-a', 'run-b'], downloaded: true }));
    // Mídia incompleta: o downloaded antigo fica.
    rmSync(join(r.library, sc(2)), { recursive: true });
    rmSync(join(d, 'slide_02.mp4'));
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...newer, downloaded: true }, null, 1));
    const again = await r.run({ posts: [sc(2)] });
    expect(again.posts[0]).toMatchObject({ status: 'partial', metaKept: true, downloaded: true });
    expect(readMetaJson(r, sc(2))).toEqual({ ...newer, downloaded: true });
    // fetched_at igual ou mais velho: o caminho de sempre (o nosso conteúdo).
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...newer, fetched_at: FETCHED }, null, 1));
    const same = await r.run({ posts: [sc(2)] });
    expect(same.posts[0]!.metaKept).toBe(false);
    expect(readMetaJson(r, sc(2)).caption).toBe('Carrossel inventado');
  });

  it('sem hard link (EPERM): cópia, posta no nome final por cópia exclusiva; EEXIST na cópia = present', async () => {
    const r = rig();
    r.store.upsertPost(carouselPost());
    libraryFiles(r.library, sc(2), [
      { name: '01.jpg', kind: 'image', position: 0 }, { name: '02.webp', kind: 'image', position: 1 }, { name: '02.mp4', kind: 'video', position: 1 },
    ]);
    const modes: (number | undefined)[] = [];
    const noLinks: MediaFs = {
      link: async () => {
        throw Object.assign(new Error('sem hard link'), { code: 'EPERM' });
      },
      copyFile: async (src, dest, mode) => {
        modes.push(mode);
        const { copyFile } = await import('node:fs/promises');
        await copyFile(src, dest, mode);
      },
    };
    const convert: ImageConverter = async (_input, out) => writeFileSync(out, 'jpg convertido');
    const out = await r.run({ posts: [sc(2)] }, convert, noLinks);
    expect(out.posts[0]).toMatchObject({ status: 'exported', downloaded: true });
    expect(out.counts.files).toEqual({ linked: 0, copied: 2, converted: 1, present: 0 });
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(2));
    expect(readFileSync(join(d, 'slide_01.jpg'))).toEqual(readFileSync(join(r.library, sc(2), '01.jpg')));
    expect(statSync(join(d, 'slide_01.jpg')).ino).not.toBe(statSync(join(r.library, sc(2), '01.jpg')).ino);
    expect(readFileSync(join(d, 'slide_02.jpg'), 'utf8')).toBe('jpg convertido');
    expect(modes.filter((m) => m === 1)).toHaveLength(3);
    expect(readdirSync(d).filter((f) => f.startsWith('.'))).toEqual([]);
    // O nome final aparece entre a cópia temporária e a exclusiva: fica o que estava.
    r.store.upsertPost(post(4, media('video', { imageUrl: cdn('r4.jpg'), videoUrl: cdn('r4.mp4') })));
    libraryFiles(r.library, sc(4), [{ name: 'video.mp4', kind: 'video', position: 0 }]);
    const racing: MediaFs = {
      link: noLinks.link,
      copyFile: async (src, dest, mode) => {
        if (mode === 1) {
          writeFileSync(dest, 'chegou antes');
          throw Object.assign(new Error('existe'), { code: 'EEXIST' });
        }
        const { copyFile } = await import('node:fs/promises');
        await copyFile(src, dest);
      },
    };
    const raced = await r.run({ posts: [sc(4)] }, null, racing);
    expect(raced.counts.files).toMatchObject({ copied: 0, present: 1 });
    expect(readFileSync(join(r.root, 'library', 'reels', 'ig_' + sc(4), 'video.mp4'), 'utf8')).toBe('chegou antes');
  });

  it('fetched_at do reel = quando as views foram lidas (uma releitura sem views não muda); imagem = a última gravação', async () => {
    const r = rig();
    r.store.upsertPost(reelPost());
    r.store.upsertPost(imagePost());
    r.clock.setNow(TEST_EPOCH + 2 * 3_600_000);
    // Relidos por get_post (sem views).
    r.store.upsertPost({ ...reelPost(), playCount: null, viewCount: null });
    r.store.upsertPost(imagePost());
    await r.run({ posts: [sc(1), sc(3)] });
    expect(readMetaJson(r, sc(1)).fetched_at).toBe(FETCHED);
    expect(readMetaJson(r, sc(3)).fetched_at).toBe('2026-01-15T14:00:00Z');
    // Reel sem views lidas: a última gravação.
    r.store.upsertPost(post(4, media('video', { imageUrl: cdn('r4.jpg'), videoUrl: cdn('r4.mp4') })));
    await r.run({ posts: [sc(4)] });
    expect(readMetaJson(r, sc(4)).fetched_at).toBe('2026-01-15T14:00:00Z');
  });
});

it('buildMeta sem run nem seguidores: sem as chaves runs e account_followers', () => {
  const dir = tempDir();
  const db = openDatabase(dir);
  cleanups.push(() => db.close());
  const store = new Store(db, new FakeClock());
  store.upsertPost(imagePost());
  const row = store.getPost(pk(3) + '_' + OWNER)!;
  const m = buildMeta({ row, owner: { username: HANDLE, full_name: null }, media: store.getMedia(row.id), comments: [], ownerId: OWNER, source: { mode: 'ig-posts', query: HANDLE } });
  expect(m).not.toHaveProperty('runs');
  expect(m).not.toHaveProperty('account_followers');
  expect(m['posted_at']).toBe('2025-11-18T14:29:43.000Z');
});

// Data estimada pelo id (sessão 3.5): o reel visto só na aba Reels não tem taken_at; o id do post carrega a data.
const IG_EPOCH_MS = 1_314_220_021_721;
/** Id inventado de mídia criada em ms (Unix): (ms - época) << 23, mais bits de fragmento. */
const idAt = (ms: number): string => ((BigInt(ms - IG_EPOCH_MS) << 23n) | 4_321n).toString();
const T_MS = Date.UTC(2026, 10, 18, 14, 29, 43, 567);
const T_ISO = '2026-11-18T14:29:43.000Z';
/** Reel da aba Reels: sem taken_at, com o id carregando T_MS. */
const hiddenReel = (extra: Partial<ReturnType<typeof reelPost>> = {}) =>
  post(1, media('video', { imageUrl: cdn('h1.jpg'), videoUrl: cdn('h1.mp4') }), {
    id: idAt(T_MS) + '_' + OWNER, pk: idAt(T_MS), productType: 'clips', playCount: 700, takenAt: null, ...extra,
  });
const hiddenId = () => idAt(T_MS) + '_' + OWNER;
const REAL_TAKEN_AT = 1_763_476_183;
const REAL_ISO = '2025-11-18T14:29:43.000Z';

describe('data estimada pelo id (sessão 3.5)', () => {
  it('reel sem taken_at: posted_at estimado e posted_at_estimated logo depois; o banco continua sem data', async () => {
    const r = rig();
    r.store.upsertPost(hiddenReel());
    await r.run({ posts: [sc(1)] });
    const m = readMetaJson(r, sc(1));
    expect(m.posted_at).toBe(T_ISO);
    expect(m.posted_at_estimated).toBe(true);
    expect(Object.keys(m).slice(6, 9)).toEqual(['posted_at', 'posted_at_estimated', 'caption']);
    expect(r.store.getPost(hiddenId())!.taken_at).toBeNull();
  });

  it('carrossel e imagem sem taken_at: posted_at null, sem a marca', async () => {
    const r = rig();
    r.store.upsertPost({ ...carouselPost(), takenAt: null });
    r.store.upsertPost({ ...imagePost(), takenAt: null });
    await r.run({ posts: [sc(2), sc(3)] });
    for (const code of [sc(2), sc(3)]) {
      const m = readMetaJson(r, code);
      expect(m.posted_at).toBeNull();
      expect(m).not.toHaveProperty('posted_at_estimated');
    }
  });

  it('exportar de novo com o taken_at real troca a data e a marca some', async () => {
    const r = rig();
    r.store.upsertPost(hiddenReel());
    await r.run({ posts: [sc(1)] });
    expect(readMetaJson(r, sc(1)).posted_at_estimated).toBe(true);
    r.store.upsertPost(hiddenReel({ takenAt: REAL_TAKEN_AT }));
    await r.run({ posts: [sc(1)] });
    const m = readMetaJson(r, sc(1));
    expect(m.posted_at).toBe(REAL_ISO);
    expect(m).not.toHaveProperty('posted_at_estimated');
    expect(r.store.getPost(hiddenId())!.taken_at).toBe(REAL_TAKEN_AT);
  });

  it('meta antigo com data real não é trocado pela estimada; a estimada antiga é trocada pela nova', async () => {
    const r = rig();
    r.store.upsertPost(hiddenReel());
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(1));
    mkdirSync(d, { recursive: true });
    const real = { id: 'ig_' + sc(1), platform: 'instagram', kind: 'reel', posted_at: '2025-10-01T10:00:00.000Z', fetched_at: '2025-12-01T10:00:00Z' };
    writeFileSync(join(d, 'meta.json'), JSON.stringify(real, null, 1));
    await r.run({ posts: [sc(1)] });
    const kept = readMetaJson(r, sc(1));
    expect(kept.posted_at).toBe('2025-10-01T10:00:00.000Z');
    expect(kept).not.toHaveProperty('posted_at_estimated');
    // Meta antigo com a data estimada: a nossa estimativa vale (a marca fica).
    writeFileSync(join(d, 'meta.json'), JSON.stringify({ ...real, posted_at: '2024-01-01T00:00:00.000Z', posted_at_estimated: true }, null, 1));
    await r.run({ posts: [sc(1)] });
    const est = readMetaJson(r, sc(1));
    expect(est.posted_at).toBe(T_ISO);
    expect(est.posted_at_estimated).toBe(true);
  });

  it('meta mais novo que o nosso: a data estimada dele vira a real quando o banco já tem taken_at; sem taken_at fica estimada', async () => {
    const r = rig();
    r.store.upsertPost(hiddenReel());
    const d = join(r.root, 'library', 'reels', 'ig_' + sc(1));
    mkdirSync(d, { recursive: true });
    const newer = {
      id: 'ig_' + sc(1), platform: 'instagram', kind: 'reel', posted_at: T_ISO, posted_at_estimated: true, fetched_at: '2026-02-01T00:00:00Z', runs: [],
    };
    writeFileSync(join(d, 'meta.json'), JSON.stringify(newer, null, 1));
    const still = await r.run({ posts: [sc(1)] });
    expect(still.posts[0]!.metaKept).toBe(true);
    expect(readMetaJson(r, sc(1))).toMatchObject({ posted_at: T_ISO, posted_at_estimated: true });
    r.store.upsertPost(hiddenReel({ takenAt: REAL_TAKEN_AT }));
    const real = await r.run({ posts: [sc(1)] });
    expect(real.posts[0]!.metaKept).toBe(true);
    const m = readMetaJson(r, sc(1));
    expect(m.posted_at).toBe(REAL_ISO);
    expect(m).not.toHaveProperty('posted_at_estimated');
    expect(Object.keys(m).slice(0, 4)).toEqual(['id', 'platform', 'kind', 'posted_at']);
  });
});

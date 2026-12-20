// Job 'download' (sessão 3.1, T3 e T4): alvos no banco, nomes e meta.json da biblioteca, dedupe, T1 (ffprobe, junção DASH,
// áudio), a releitura aninhada do job posts para URLs vencidas (aba simulada: fake-ig-tab.ts) e os passos sem a aba. CDN falso
// em http://127.0.0.1 (lista branca injetada), ffmpeg falso. Handles, ids, shortcodes e bytes inventados.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, LIBRARY_DIR_ENV, Method, rpcOk } from '@insta/shared';
import type { Post } from '@insta/shared/ig';
import {
  AuditLog, Breaker, JobQueue, JobRegistry, LibraryConfigError, Store, createDownloadJob, createMediaTools, downloadEntries, loadGovernorConfig, openDatabase,
  postsJob, profileJob, readMeta, resolveLibraryDir,
} from '../src/index';
import type { JobRecord, MediaTools } from '../src/index';
import { FakeClock, FakeMediaTools, TEST_ACCOUNT, TEST_EPOCH, allowTestCdnUrl, fakeIgStatusResult, rpcCall, startFakeCdn, startTestDaemon, testGovernorConfig } from '../src/testing';
import type { FakeCdn } from '../src/testing';
import { FakeIgTab, OWNER_HANDLE, OWNER_ID, OTHER_OWNER, cdnPage, postsOf, serve } from './fake-ig-tab';
import type { GridItem } from './fake-ig-tab';
import { fakeBytes } from './fake-ig-tab';

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-download-job-test-'));
  dirs.push(d);
  return d;
}

/** oe (hexa, epoch s) fresco (2 dias depois do relógio dos testes) e vencido (antes). */
const FRESH = Math.floor(TEST_EPOCH / 1_000 + 2 * 86_400).toString(16);
const OLD = Math.floor(TEST_EPOCH / 1_000 - 60).toString(16);

const bytes = fakeBytes;

interface Setup {
  q: JobQueue;
  store: Store;
  clock: FakeClock;
  dir: string;
  library: string;
  cdn: FakeCdn;
  tools: FakeMediaTools;
  tab: FakeIgTab;
  statusCalls: { n: number };
  logs: string[];
}

/** Fila com o job download (CDN falso, ffmpeg falso) e a aba simulada (makeTab recebe o CDN: a grade da releitura aponta para ele). */
async function setup(
  makeTab: (cdn: FakeCdn) => FakeIgTab = () => new FakeIgTab(), opts: { connected?: boolean; tools?: MediaTools } = {},
): Promise<Setup> {
  const dir = tempDir();
  const library = join(dir, 'biblioteca');
  const clock = new FakeClock();
  const db = openDatabase(dir);
  const store = new Store(db, clock);
  const cdn = await startFakeCdn();
  const tab = makeTab(cdn);
  const fakeTools = new FakeMediaTools();
  const tools = opts.tools ?? fakeTools;
  const logs: string[] = [];
  const statusCalls = { n: 0 };
  const breaker = new Breaker({ dataDir: dir, config: testGovernorConfig().breaker, clock });
  const audit = new AuditLog({ dataDir: dir, timeZone: 'UTC', clock, sink: (r) => store.insertAudit(r) });
  const registry = new JobRegistry().register(postsJob).register(profileJob).register(createDownloadJob({ libraryDir: library, tools, allowUrl: allowTestCdnUrl }));
  const q = new JobQueue({
    store, registry, breaker, clock, audit, resultsDir: join(dir, 'jobs'), log: (m) => logs.push(m), settleTimeoutMs: 50,
    dispatch: async (m, p) => {
      if (m === 'ig_status') {
        statusCalls.n++;
        if (opts.connected === false) return rpcOk({ ...fakeIgStatusResult(), extensionConnected: false, tabOpen: false, loggedIn: false });
      }
      return tab.dispatch(m, p);
    },
  });
  cleanups.push(async () => {
    await q.stop();
    db.close();
    await cdn.close();
  });
  q.startRunner();
  return { q, store, clock, dir, library, cdn, tools: fakeTools, tab, statusCalls, logs };
}

async function until(cond: () => boolean, what = 'condição'): Promise<void> {
  for (let i = 0; i < 3_000; i++) {
    if (cond()) return;
    await realSleep(i < 50 ? 0 : 2);
  }
  throw new Error('não aconteceu: ' + what);
}
function start(s: Setup, params: Record<string, unknown>): JobRecord {
  const r = s.q.start('download', params);
  if (!r.ok) throw new Error('start falhou: ' + r.code);
  return r.job;
}
async function finished(s: Setup, job: JobRecord): Promise<JobRecord> {
  await until(() => ['done', 'failed', 'paused'].includes(s.q.get(job.id)!.status), 'fim do job');
  return s.q.get(job.id)!;
}
const entries = (j: JobRecord) => downloadEntries(j.cursor)!.posts;
const ls = (d: string) => readdirSync(d).sort();
const reqs = (cdn: FakeCdn, code: string) => cdn.requests.filter((r) => r.path.startsWith('/' + code + '/')).map((r) => r.path.slice(code.length + 2));

/** Grava os posts no banco como uma leitura anterior (list_posts). */
function seed(s: Setup, body: string): Post[] {
  const posts = postsOf(body);
  for (const p of posts) s.store.upsertPost(p);
  return posts;
}

describe('job download: biblioteca, nomes e meta.json', () => {
  it('reel, imagem e carrossel: nomes, pastas 700, arquivos 600, meta sem URL nem texto; capa da imagem copiada; resumo só com números', async () => {
    const s = await setup();
    const page = cdnPage(s.cdn, [{ n: 3, type: 'carousel' }, { n: 2, type: 'reel' }, { n: 1 }], () => FRESH);
    const posts = seed(s, page);
    for (const p of posts) serve(s.cdn, p.shortcode!);
    const [car, reel, img] = posts.map((p) => p.shortcode!);
    const job = start(s, { posts: [img, reel, posts[0]!.id!] });
    const done = await finished(s, job);
    expect(done.status).toBe('done');
    expect(done.summary).toMatchObject({
      posts: 3, downloaded: 3, skipped: 0, partial: 0, failed: 0, files: 2 + 2 + 4, filesSkipped: 0, reread: { creators: 0, posts: 0 },
      withoutAudio: 0, ffmpeg: 'ok', types: ['video', 'images', 'thumb'], codes: {},
    });
    expect(ls(join(s.library, reel!))).toEqual(['meta.json', 'thumb.jpg', 'video.mp4']);
    expect(ls(join(s.library, img!))).toEqual(['image.jpg', 'meta.json', 'thumb.jpg']);
    expect(ls(join(s.library, car!))).toEqual(['01.jpg', '02.jpg', '02.mp4', 'meta.json', 'thumb.jpg']);
    // A capa da imagem é a própria imagem: um pedido só ao CDN.
    expect(reqs(s.cdn, img!)).toEqual(['m.jpg']);
    expect(reqs(s.cdn, car!).sort()).toEqual(['c0.jpg', 'c1.jpg', 'c1.mp4']);
    expect(readFileSync(join(s.library, img!, 'thumb.jpg'))).toEqual(readFileSync(join(s.library, img!, 'image.jpg')));
    expect(statSync(s.library).mode & 0o777).toBe(0o700);
    expect(statSync(join(s.library, reel!)).mode & 0o777).toBe(0o700);
    for (const f of ['video.mp4', 'thumb.jpg', 'meta.json']) expect(statSync(join(s.library, reel!, f)).mode & 0o777).toBe(0o600);
    expect(statSync(join(s.library, img!, 'thumb.jpg')).mode & 0o777).toBe(0o600);
    const meta = readMeta(join(s.library, car!))!;
    expect(meta).toMatchObject({ postId: posts[0]!.id, shortcode: car, ownerId: OWNER_ID, type: 'carousel', ffmpeg: 'ok', downloadedAt: s.clock.now() });
    expect(meta.files.map((f) => [f.name, f.kind, f.position, f.audio])).toEqual([
      ['01.jpg', 'image', 0, null], ['thumb.jpg', 'thumb', 0, null], ['02.mp4', 'video', 1, 'ok'], ['02.jpg', 'image', 1, null],
    ]);
    expect(meta.files.find((f) => f.name === '02.mp4')).toMatchObject({ bytes: 2_100, width: 720, height: 1280 });
    // Nada de URL, legenda ou handle no meta, no resumo ou no log.
    const raw = readFileSync(join(s.library, car!, 'meta.json'), 'utf8') + readFileSync(join(s.library, reel!, 'meta.json'), 'utf8');
    for (const secret of ['http', '127.0.0.1', 'oe=', 'Legenda', OWNER_HANDLE]) {
      expect(raw).not.toContain(secret);
      expect(JSON.stringify(done.summary)).not.toContain(secret);
      expect(s.logs.join('\n')).not.toContain(secret);
    }
    // O resultado por post: na ordem dos alvos, com a pasta e os arquivos.
    expect(entries(done).map((e) => [e.shortcode, e.status, e.code, e.dir])).toEqual([
      [img, 'downloaded', null, join(s.library, img!)], [reel, 'downloaded', null, join(s.library, reel!)], [car, 'downloaded', null, join(s.library, car!)],
    ]);
    expect(entries(done)[1]!.files).toEqual([
      { name: 'video.mp4', kind: 'video', bytes: 2_000, audio: 'ok' }, { name: 'thumb.jpg', kind: 'thumb', bytes: 300, audio: null },
    ]);
    // Os passos de CDN não tocam na aba: nenhum ig_status, nenhuma navegação.
    expect(s.statusCalls.n).toBe(0);
    expect(s.tab.calls).toEqual([]);
    expect(done.accountId).toBeNull();
  });

  it('dedupe: de novo, tudo pulado sem pedir ao CDN; arquivo apagado ou de outro tamanho é baixado de novo', async () => {
    const s = await setup();
    const posts = seed(s, cdnPage(s.cdn, [{ n: 2, type: 'reel' }, { n: 1 }], () => FRESH));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    const handleJob = await finished(s, start(s, { handle: OWNER_HANDLE }));
    expect(handleJob.summary).toMatchObject({ posts: 2, downloaded: 2, files: 4 });
    const before = s.cdn.requests.length;
    const again = await finished(s, start(s, { handle: OWNER_HANDLE.toUpperCase() }));
    expect(again.summary).toMatchObject({ posts: 2, downloaded: 0, skipped: 2, files: 0, filesSkipped: 4, bytes: 0 });
    expect(entries(again).map((e) => e.status)).toEqual(['skipped', 'skipped']);
    expect(s.cdn.requests.length).toBe(before);
    const reel = posts[0]!.shortcode!;
    rmSync(join(s.library, reel, 'thumb.jpg'));
    writeFileSync(join(s.library, reel, 'video.mp4'), 'cortado');
    const third = await finished(s, start(s, { posts: [reel], types: ['video', 'thumb'] }));
    expect(third.summary).toMatchObject({ downloaded: 1, files: 2, filesSkipped: 0 });
    expect(s.cdn.requests.slice(before).map((r) => r.path).sort()).toEqual(['/' + reel + '/m.jpg', '/' + reel + '/m.mp4']);
    expect(statSync(join(s.library, reel, 'video.mp4')).size).toBe(2_000);
  });

  it('alvos: NOT_IN_DB para o que não está no banco (o job não lê nada); limit e ordem por data no handle; jobId', async () => {
    const s = await setup();
    const posts = seed(s, cdnPage(s.cdn, [{ n: 3, taken: 1_765_000_300 }, { n: 2, taken: 1_765_000_100 }, { n: 1, taken: 1_765_000_200 }], () => FRESH));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    const a = await finished(s, start(s, { posts: ['DESCONHECIDO1', '3000000000000000999_1000000001', posts[0]!.shortcode!, posts[0]!.shortcode!] }));
    expect(a.summary).toMatchObject({ posts: 3, downloaded: 1, failed: 2, codes: { NOT_IN_DB: 2 } });
    expect(entries(a).map((e) => [e.postId, e.shortcode, e.status, e.code, e.dir])).toEqual([
      [null, 'DESCONHECIDO1', 'failed', 'NOT_IN_DB', null], ['3000000000000000999_1000000001', null, 'failed', 'NOT_IN_DB', null],
      [posts[0]!.id, posts[0]!.shortcode, 'downloaded', null, join(s.library, posts[0]!.shortcode!)],
    ]);
    expect(s.tab.calls).toEqual([]);
    const b = await finished(s, start(s, { handle: OWNER_HANDLE, limit: 2, types: ['thumb'] }));
    // Mais novos primeiro por taken_at: 3 (300), 1 (200).
    expect(entries(b).map((e) => e.postId)).toEqual([posts[0]!.id, posts[2]!.id]);
    const none = await finished(s, start(s, { handle: 'conta_inexistente' }));
    expect(none.summary).toMatchObject({ posts: 0, code: 'NOT_IN_DB' });
    const c = await finished(s, start(s, { jobId: b.id }));
    expect(entries(c)).toEqual([]);
    expect(c.summary).toMatchObject({ posts: 0, code: 'NOT_IN_DB' });
    // Params: um alvo só; limit só com handle ou jobId.
    expect(s.q.start('download', { posts: ['A'], handle: 'x' })).toMatchObject({ ok: false });
    expect(s.q.start('download', { posts: ['A'], limit: 2 })).toMatchObject({ ok: false });
    expect(s.q.start('download', {})).toMatchObject({ ok: false });
    expect(s.q.start('download', { posts: ['../x'] })).toMatchObject({ ok: false });
    expect(s.q.start('download', { handle: OWNER_HANDLE, types: ['legenda'] })).toMatchObject({ ok: false });
  });

  it('imagem webp: a extensão segue o Content-Type; o meta guarda o nome e o dedupe acha pelo tipo e posição', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 1 }], () => FRESH));
    serve(s.cdn, p!.shortcode!, { imageType: 'image/webp' });
    const done = await finished(s, start(s, { posts: [p!.shortcode!] }));
    expect(ls(join(s.library, p!.shortcode!))).toEqual(['image.webp', 'meta.json', 'thumb.webp']);
    const again = await finished(s, start(s, { posts: [p!.shortcode!] }));
    expect(again.summary).toMatchObject({ skipped: 1, filesSkipped: 2 });
    expect(done.summary).toMatchObject({ files: 2 });
  });
});

describe('job download: vídeo e áudio (T1)', () => {
  it('sem ffmpeg: baixa assim mesmo; áudio unchecked e ffmpeg missing no meta e no resumo; tipo audio falha com AUDIO_MISSING', async () => {
    const s = await setup();
    s.tools.missing = true;
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    const done = await finished(s, start(s, { posts: [p!.shortcode!], types: ['video', 'audio'] }));
    expect(done.status).toBe('done');
    expect(done.summary).toMatchObject({ ffmpeg: 'missing', partial: 1, codes: { AUDIO_MISSING: 1 } });
    expect(readMeta(join(s.library, p!.shortcode!))).toMatchObject({ ffmpeg: 'missing', files: [{ name: 'video.mp4', audio: 'unchecked' }] });
  });

  it('tipo audio: extraído do vídeo da pasta (ffmpeg -vn), sem novo pedido ao CDN', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    await finished(s, start(s, { posts: [p!.shortcode!], types: ['video'] }));
    const n = s.cdn.requests.length;
    const done = await finished(s, start(s, { posts: [p!.shortcode!], types: ['video', 'audio'] }));
    expect(done.summary).toMatchObject({ downloaded: 1, files: 1, filesSkipped: 1 });
    expect(s.cdn.requests.length).toBe(n);
    expect(s.tools.calls.filter((c) => c.op === 'extractAudio').map((c) => c.paths)).toEqual([
      [join(s.library, p!.shortcode!, 'video.mp4'), join(s.library, p!.shortcode!, 'audio.m4a')],
    ]);
    expect(ls(join(s.library, p!.shortcode!))).toEqual(['audio.m4a', 'meta.json', 'video.mp4']);
  });

  it('só DASH: baixa vídeo e áudio e junta com o ffmpeg em video.mp4; progressiva sem áudio junta o áudio DASH; has_audio false = silent', async () => {
    const s = await setup();
    const page = cdnPage(s.cdn, [{ n: 4, type: 'reel' }, { n: 3, type: 'reel' }, { n: 2, type: 'reel' }], () => FRESH);
    const [dash, prog, mute] = postsOf(page);
    const dashUrl = (code: string, f: string) => s.cdn.url('/' + code + '/' + f) + '?oe=' + FRESH;
    dash!.media.videoUrl = null;
    dash!.media.dashVideoUrl = dashUrl(dash!.shortcode!, 'dv.mp4');
    dash!.media.dashAudioUrl = dashUrl(dash!.shortcode!, 'da.m4a');
    prog!.media.dashAudioUrl = dashUrl(prog!.shortcode!, 'da.m4a');
    mute!.hasAudio = false;
    for (const p of [dash, prog, mute]) {
      s.store.upsertPost(p!);
      serve(s.cdn, p!.shortcode!);
      s.cdn.files.set('/' + p!.shortcode! + '/dv.mp4', { body: bytes(1_000, 1) });
      s.cdn.files.set('/' + p!.shortcode! + '/da.m4a', { body: bytes(200, 2) });
    }
    // A progressiva deste post veio sem stream de áudio; a do mudo também (e o post diz has_audio false).
    const libFile = (code: string) => join(s.library, code, 'video.mp4');
    s.tools.probes.set(libFile(prog!.shortcode!), { hasVideo: true, hasAudio: false, durationS: 1, width: 720, height: 1280 });
    s.tools.probes.set(libFile(mute!.shortcode!), { hasVideo: true, hasAudio: false, durationS: 1, width: 720, height: 1280 });
    const done = await finished(s, start(s, { posts: [dash!.shortcode!, prog!.shortcode!, mute!.shortcode!], types: ['video'] }));
    expect(done.summary).toMatchObject({ downloaded: 3, withoutAudio: 0 });
    expect(statSync(libFile(dash!.shortcode!)).size).toBe(1_200);
    expect(statSync(libFile(prog!.shortcode!)).size).toBe(2_200);
    expect(statSync(libFile(mute!.shortcode!)).size).toBe(2_000);
    const audio = (code: string) => readMeta(join(s.library, code))!.files.find((f) => f.kind === 'video')!.audio;
    expect([audio(dash!.shortcode!), audio(prog!.shortcode!), audio(mute!.shortcode!)]).toEqual(['ok', 'ok', 'silent']);
    expect(s.tools.calls.filter((c) => c.op === 'mux')).toHaveLength(2);
    // Nenhum arquivo temporário sobra na pasta.
    for (const p of [dash, prog, mute]) expect(ls(join(s.library, p!.shortcode!)).filter((f) => f.startsWith('.'))).toEqual([]);
  });

  it('falha de download: partial com o código do downloader; o que baixou fica e o meta lista', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    s.cdn.files.set('/' + p!.shortcode! + '/m.mp4', { body: bytes(10), status: 404 });
    const done = await finished(s, start(s, { posts: [p!.shortcode!] }));
    expect(done.summary).toMatchObject({ partial: 1, codes: { HTTP_ERROR: 1 } });
    expect(entries(done)[0]).toMatchObject({ status: 'partial', code: 'HTTP_ERROR', files: [{ name: 'thumb.jpg' }] });
  });
});

const HAS_FFMPEG = (() => {
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-hide_banner', '-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('job download: ffmpeg real', () => {
  it.skipIf(!HAS_FFMPEG)('só DASH (mídia gerada por lavfi): video.mp4 com vídeo e áudio; audio.m4a extraído dele', async () => {
    const s = await setup(undefined, { tools: createMediaTools() });
    const gen = tempDir();
    const v = join(gen, 'v.mp4');
    const a = join(gen, 'a.m4a');
    const q = ['-hide_banner', '-loglevel', 'error', '-y'];
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '1', '-c:v', 'mpeg4', '-an', v]);
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', '-vn', a]);
    const [p] = postsOf(cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    const code = p!.shortcode!;
    p!.media.videoUrl = null;
    p!.media.dashVideoUrl = s.cdn.url('/' + code + '/dv.mp4') + '?oe=' + FRESH;
    p!.media.dashAudioUrl = s.cdn.url('/' + code + '/da.m4a') + '?oe=' + FRESH;
    s.store.upsertPost(p!);
    s.cdn.files.set('/' + code + '/dv.mp4', { body: new Uint8Array(readFileSync(v)), contentType: 'video/mp4' });
    s.cdn.files.set('/' + code + '/da.m4a', { body: new Uint8Array(readFileSync(a)), contentType: 'audio/mp4' });
    const done = await finished(s, start(s, { posts: [code], types: ['video', 'audio'] }));
    expect(done.summary).toMatchObject({ downloaded: 1, files: 2, withoutAudio: 0, ffmpeg: 'ok' });
    const tools = createMediaTools();
    expect(await tools.probe(join(s.library, code, 'video.mp4'))).toMatchObject({ hasVideo: true, hasAudio: true, width: 64, height: 64 });
    expect(await tools.probe(join(s.library, code, 'audio.m4a'))).toMatchObject({ hasVideo: false, hasAudio: true });
    expect(readMeta(join(s.library, code))!.files.map((f) => [f.name, f.audio, f.width])).toEqual([['video.mp4', 'ok', 64], ['audio.m4a', 'ok', null]]);
    expect(ls(join(s.library, code))).toEqual(['audio.m4a', 'meta.json', 'video.mp4']);
  }, 30_000);

  it.skipIf(!HAS_FFMPEG)('faixa DASH muda (anullsrc): juntada, o vídeo tem stream de áudio mas fica silent (lavfi)', async () => {
    const s = await setup(undefined, { tools: createMediaTools() });
    const gen = tempDir();
    const v = join(gen, 'v.mp4');
    const a = join(gen, 'muda.m4a');
    const q = ['-hide_banner', '-loglevel', 'error', '-y'];
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '1', '-c:v', 'mpeg4', '-an', v]);
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', '-c:a', 'aac', a]);
    const [p] = postsOf(cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    const code = p!.shortcode!;
    p!.media.videoUrl = null;
    p!.media.dashVideoUrl = s.cdn.url('/' + code + '/dv.mp4') + '?oe=' + FRESH;
    p!.media.dashAudioUrl = s.cdn.url('/' + code + '/da.m4a') + '?oe=' + FRESH;
    s.store.upsertPost(p!);
    s.cdn.files.set('/' + code + '/dv.mp4', { body: new Uint8Array(readFileSync(v)), contentType: 'video/mp4' });
    s.cdn.files.set('/' + code + '/da.m4a', { body: new Uint8Array(readFileSync(a)), contentType: 'audio/mp4' });
    const done = await finished(s, start(s, { posts: [code], types: ['video'] }));
    expect(done.summary).toMatchObject({ downloaded: 1, silentAudio: 1, withoutAudio: 0 });
    expect(await createMediaTools().probe(join(s.library, code, 'video.mp4'))).toMatchObject({ hasAudio: true });
    expect(readMeta(join(s.library, code))!.files).toMatchObject([{ name: 'video.mp4', audio: 'silent' }]);
  }, 30_000);
});

describe('job download: URLs vencidas e a releitura do criador', () => {
  const navs = (tab: FakeIgTab) => tab.calls.filter((c) => c.method === 'navigate').map((c) => new URL(c.params.url).pathname);

  it('vencidos: uma releitura do criador (job posts aninhado, para no mais velho vencido) e nova tentativa só deles; a conta só nela', async () => {
    const items: GridItem[] = [{ n: 5 }, { n: 4 }, { n: 3, type: 'reel' }, { n: 2 }, { n: 1 }];
    // A grade da releitura traz as URLs novas; a 2ª página nunca deve ser pedida (para no post 3).
    const s = await setup((cdn) => new FakeIgTab({ grid: [cdnPage(cdn, items, () => FRESH, { hasNext: true }), cdnPage(cdn, [{ n: 0 }], () => FRESH)] }));
    const posts = seed(s, cdnPage(s.cdn, items, (n) => ([5, 3].includes(n) ? OLD : FRESH)));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    const done = await finished(s, start(s, { handle: OWNER_HANDLE }));
    expect(done.status).toBe('done');
    expect(done.summary).toMatchObject({ posts: 5, downloaded: 5, failed: 0, reread: { creators: 1, posts: 2 }, codes: {}, items: { users: 1, posts: 3 } });
    expect(entries(done).map((e) => e.status)).toEqual(['downloaded', 'downloaded', 'downloaded', 'downloaded', 'downloaded']);
    expect(navs(s.tab)).toEqual(['/' + OWNER_HANDLE + '/']);
    expect(s.tab.count('scroll')).toBe(0);
    // URL vencida nunca é pedida: os posts 5 e 3 só foram ao CDN depois da releitura, uma vez cada arquivo.
    expect(reqs(s.cdn, posts[0]!.shortcode!)).toEqual(['m.jpg']);
    expect(reqs(s.cdn, posts[2]!.shortcode!).sort()).toEqual(['m.jpg', 'm.mp4']);
    // A conta: só antes e depois do passo da releitura; os dados relidos levam read_by e a consulta do perfil fica gravada.
    expect(s.statusCalls.n).toBe(2);
    expect(done.accountId).toBe(TEST_ACCOUNT.id);
    expect(s.store.getMedia(posts[0]!.id!)[0]!.image_url).toContain('oe=' + FRESH);
    expect(s.store.getPost(posts[0]!.id!)!.read_by).toBe(TEST_ACCOUNT.id);
    expect(s.store.profileLookups([OWNER_HANDLE])[0]).toMatchObject({ job_id: done.id, code: null });
  });

  it('vencido de novo = EXPIRED; não reapareceu = EXPIRED_NOT_SEEN; dono sem handle = EXPIRED_NO_HANDLE (sem releitura); nunca um get_post', async () => {
    const s = await setup((cdn) => new FakeIgTab({ grid: [cdnPage(cdn, [{ n: 5 }, { n: 4 }, { n: 2 }, { n: 1 }], (n) => (n === 5 ? OLD : FRESH), { hasNext: true })] }));
    const posts = seed(s, cdnPage(s.cdn, [{ n: 5 }, { n: 4 }, { n: 3 }], (n) => (n === 4 ? FRESH : OLD)));
    const [orphan] = seed(s, cdnPage(s.cdn, [{ n: 7 }], () => OLD, { noHandle: [7] }));
    for (const p of [...posts, orphan!]) serve(s.cdn, p.shortcode!);
    const done = await finished(s, start(s, { posts: [posts[0]!.shortcode!, posts[2]!.shortcode!, orphan!.shortcode!, posts[1]!.shortcode!] }));
    expect(done.status).toBe('done');
    expect(done.summary).toMatchObject({
      // reread.posts: só os relidos (o do dono sem handle não entra).
      posts: 4, downloaded: 1, failed: 3, reread: { creators: 1, posts: 2 }, codes: { EXPIRED: 1, EXPIRED_NOT_SEEN: 1, EXPIRED_NO_HANDLE: 1 },
    });
    expect(entries(done).map((e) => [e.status, e.code])).toEqual([
      ['failed', 'EXPIRED'], ['failed', 'EXPIRED_NOT_SEEN'], ['failed', 'EXPIRED_NO_HANDLE'], ['downloaded', null],
    ]);
    // Uma navegação (o perfil do criador com handle); nenhuma página de post.
    expect(navs(s.tab)).toEqual(['/' + OWNER_HANDLE + '/']);
    expect(s.tab.count('scroll')).toBe(0);
    expect(reqs(s.cdn, orphan!.shortcode!)).toEqual([]);
  });

  it('releitura sem a extensão: os downloads de CDN terminam e o job pausa no passo da releitura (precisa da aba)', async () => {
    const s = await setup((cdn) => new FakeIgTab({ grid: [cdnPage(cdn, [{ n: 2 }, { n: 1 }], () => FRESH)] }), { connected: false });
    const posts = seed(s, cdnPage(s.cdn, [{ n: 2 }, { n: 1 }], (n) => (n === 2 ? OLD : FRESH)));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    const job = await finished(s, start(s, { handle: OWNER_HANDLE }));
    expect(job).toMatchObject({ status: 'paused', pauseReason: ErrorCode.EXTENSION_NOT_CONNECTED });
    expect(entries(job).map((e) => [e.status, e.code])).toEqual([['pending', 'EXPIRED'], ['downloaded', null]]);
    expect(s.statusCalls.n).toBe(1);
  });
});

describe('job download: concorrência e cancelamento', () => {
  it('no máximo 2 downloads ao mesmo tempo', async () => {
    const s = await setup();
    const posts = seed(s, cdnPage(s.cdn, [{ n: 1, type: 'carousel' }], () => FRESH));
    serve(s.cdn, posts[0]!.shortcode!);
    for (const [path, f] of s.cdn.files) s.cdn.files.set(path, { ...f, delayMs: 40 });
    const done = await finished(s, start(s, { posts: [posts[0]!.shortcode!], types: ['video', 'images'] }));
    expect(done.summary).toMatchObject({ files: 3 });
    expect(s.cdn.maxInFlight).toBe(2);
  });

  it('cancelar no meio do download para na hora; nada de meta.json', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    for (const [path, f] of s.cdn.files) s.cdn.files.set(path, { ...f, delayMs: 5_000 });
    const job = start(s, { posts: [p!.shortcode!] });
    await until(() => s.cdn.inFlight > 0, 'download em andamento');
    expect(s.q.cancel(job.id).ok).toBe(true);
    await until(() => s.q.runningId === null, 'passo parado');
    expect(s.q.get(job.id)!.status).toBe('cancelled');
    expect(existsSync(join(s.library, p!.shortcode!, 'meta.json'))).toBe(false);
  });
});

describe('biblioteca: pasta configurável', () => {
  it('INSTA_LIBRARY_DIR, senão config.json library.dir, senão <dataDir>/library; relativo ou fora do formato recusa', () => {
    const configDir = tempDir();
    const dataDir = tempDir();
    expect(resolveLibraryDir(configDir, dataDir, {})).toBe(join(dataDir, 'library'));
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ library: { dir: '/tmp/biblioteca-inventada' }, governor: {} }));
    expect(resolveLibraryDir(configDir, dataDir, {})).toBe('/tmp/biblioteca-inventada');
    // A chave nova não quebra a config do governador.
    expect(() => loadGovernorConfig(configDir)).not.toThrow();
    expect(resolveLibraryDir(configDir, dataDir, { [LIBRARY_DIR_ENV]: '/tmp/outra-biblioteca' })).toBe('/tmp/outra-biblioteca');
    expect(() => resolveLibraryDir(configDir, dataDir, { [LIBRARY_DIR_ENV]: 'relativa/x' })).toThrow(LibraryConfigError);
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ library: { dir: 'relativa' } }));
    expect(() => resolveLibraryDir(configDir, dataDir, {})).toThrow(LibraryConfigError);
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ library: { pasta: '/x' } }));
    expect(() => resolveLibraryDir(configDir, dataDir, {})).toThrow(LibraryConfigError);
  });

  it('daemon: download_list devolve o resultado por post com caminhos absolutos; outro tipo de job = BAD_REQUEST', async () => {
    const cdn = await startFakeCdn();
    const td = await startTestDaemon({ download: { tools: new FakeMediaTools(), allowUrl: allowTestCdnUrl } });
    cleanups.push(async () => {
      await td.close();
      await cdn.close();
    });
    expect(td.daemon.libraryDir).toBe(join(td.dataDir, 'library'));
    const [p] = postsOf(cdnPage(cdn, [{ n: 1 }], () => 'ffffffff'));
    td.daemon.store.upsertPost(p!);
    serve(cdn, p!.shortcode!);
    const job = td.daemon.jobs.start('download', { posts: [p!.shortcode!, 'NAOESTA'] });
    if (!job.ok) throw new Error('start');
    await until(() => td.daemon.jobs.get(job.job.id)!.status === 'done');
    const r = await rpcCall(td.port, td.token, Method.download_list, { jobId: job.job.id });
    expect(r.json).toMatchObject({
      ok: true,
      result: {
        library: join(td.dataDir, 'library'), ffmpeg: 'ok', total: 2,
        job: { id: job.job.id, type: 'download', status: 'done', summary: { downloaded: 1, failed: 1 } },
        posts: [
          { postId: p!.id, shortcode: p!.shortcode, status: 'downloaded', code: null, dir: join(td.dataDir, 'library', p!.shortcode!) },
          { postId: null, shortcode: 'NAOESTA', status: 'failed', code: 'NOT_IN_DB', dir: null, files: [] },
        ],
      },
    });
    expect(r.json.result.posts[0].files.map((f: any) => f.name)).toEqual(['image.jpg', 'thumb.jpg']);
    const other = td.daemon.jobs.start('profile_probe', { url: 'https://www.instagram.com/conta_exemplo/' });
    if (!other.ok) throw new Error('start');
    expect((await rpcCall(td.port, td.token, Method.download_list, { jobId: other.job.id })).json).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect((await rpcCall(td.port, td.token, Method.download_list, { jobId: '00000000-0000-0000-0000-000000000000' })).json).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('job download: revisão (fixados, DASH vencido, ffprobe, disco, nada a baixar)', () => {
  const navs = (tab: FakeIgTab) => tab.calls.filter((c) => c.method === 'navigate').map((c) => new URL(c.params.url).pathname);

  it('vencido fixado mais velho que os outros: a parada é o vencido não fixado mais velho; a releitura não para no topo', async () => {
    // O fixado (1) fica no topo da grade com o pk mais velho; o 5 é o vencido não fixado.
    const items: GridItem[] = [{ n: 1, pinned: true }, { n: 6 }, { n: 5 }, { n: 4 }, { n: 3 }];
    const s = await setup((cdn) => new FakeIgTab({ grid: [cdnPage(cdn, items, () => FRESH, { hasNext: true }), cdnPage(cdn, [{ n: 0 }], () => FRESH)] }));
    const posts = seed(s, cdnPage(s.cdn, items, (n) => ([1, 5].includes(n) ? OLD : FRESH)));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    expect(s.store.getPost(posts[0]!.id!)!.is_pinned).toBe(1);
    const done = await finished(s, start(s, { posts: posts.map((p) => p.shortcode!) }));
    expect(done.summary).toMatchObject({ posts: 5, downloaded: 5, failed: 0, reread: { creators: 1, posts: 2 } });
    expect(downloadEntries(done.cursor)!.posts.every((e) => e.status === 'downloaded')).toBe(true);
    expect(navs(s.tab)).toEqual(['/' + OWNER_HANDLE + '/']);
    expect(s.tab.count('scroll')).toBe(0);
  });

  it('só fixados vencidos: a releitura lê uma página (sem untilId) e os acha', async () => {
    const items: GridItem[] = [{ n: 1, pinned: true }, { n: 6 }, { n: 5 }];
    const s = await setup((cdn) => new FakeIgTab({ grid: [cdnPage(cdn, items, () => FRESH, { hasNext: true }), cdnPage(cdn, [{ n: 0 }], () => FRESH)] }));
    const posts = seed(s, cdnPage(s.cdn, items, (n) => (n === 1 ? OLD : FRESH)));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    const done = await finished(s, start(s, { posts: [posts[0]!.shortcode!] }));
    expect(done.summary).toMatchObject({ downloaded: 1, failed: 0, reread: { creators: 1, posts: 1 } });
  });

  it('áudio DASH vencido: na 1ª passada leva à releitura; na nova tentativa, DASH ainda vencido (resposta sem manifesto) conta como ausente', async () => {
    const items: GridItem[] = [{ n: 2, type: 'reel' }];
    const s = await setup((cdn) => new FakeIgTab({ grid: [cdnPage(cdn, items, () => FRESH)] }));
    const [p] = postsOf(cdnPage(s.cdn, items, () => FRESH));
    p!.media.dashAudioUrl = s.cdn.url('/' + p!.shortcode! + '/da.m4a') + '?oe=' + OLD;
    s.store.upsertPost(p!);
    serve(s.cdn, p!.shortcode!);
    s.cdn.files.set('/' + p!.shortcode! + '/da.m4a', { body: fakeBytes(100) });
    // A progressiva veio sem stream de áudio: precisa do áudio DASH, que venceu.
    s.tools.probes.set(join(s.library, p!.shortcode!, 'video.mp4'), { hasVideo: true, hasAudio: false, durationS: 1, width: 720, height: 1280 });
    const done = await finished(s, start(s, { posts: [p!.shortcode!], types: ['video'] }));
    expect(done.summary).toMatchObject({ downloaded: 1, withoutAudio: 1, reread: { creators: 1, posts: 1 } });
    expect(readMeta(join(s.library, p!.shortcode!))!.files).toMatchObject([{ name: 'video.mp4', audio: 'missing' }]);
    // O áudio vencido nunca foi pedido; o vídeo foi baixado uma vez na 1ª passada (descartado) e outra na nova tentativa.
    expect(reqs(s.cdn, p!.shortcode!)).toEqual(['m.mp4', 'm.mp4']);
  });

  it('ffprobe presente que falha no vídeo baixado: PROBE_FAILED e o arquivo não fica; a capa fica (partial)', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 2, type: 'reel' }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    s.tools.failing.add('probe');
    const done = await finished(s, start(s, { posts: [p!.shortcode!] }));
    expect(done.summary).toMatchObject({ partial: 1, codes: { PROBE_FAILED: 1 } });
    expect(ls(join(s.library, p!.shortcode!))).toEqual(['meta.json', 'thumb.jpg']);
  });

  it('erro de disco na pasta do post: WRITE_ERROR no post, o job termina (não INTERNAL)', async () => {
    const s = await setup();
    const posts = seed(s, cdnPage(s.cdn, [{ n: 2 }, { n: 1 }], () => FRESH));
    for (const p of posts) serve(s.cdn, p.shortcode!);
    mkdirSync(s.library, { recursive: true });
    // Um arquivo onde a pasta do post devia estar.
    writeFileSync(join(s.library, posts[0]!.shortcode!), 'não é pasta');
    const done = await finished(s, start(s, { posts: posts.map((p) => p.shortcode!) }));
    expect(done.status).toBe('done');
    expect(entries(done).map((e) => [e.status, e.code])).toEqual([['failed', 'WRITE_ERROR'], ['downloaded', null]]);
  });

  it('nada dos tipos pedidos: skipped com NOTHING_TO_DOWNLOAD, fora de "pulados" no resumo', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 1 }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    const done = await finished(s, start(s, { posts: [p!.shortcode!], types: ['video'] }));
    expect(done.summary).toMatchObject({ skipped: 0, nothingToDownload: 1, failed: 0, codes: {} });
    expect(entries(done)[0]).toMatchObject({ status: 'skipped', code: 'NOTHING_TO_DOWNLOAD' });
    expect(s.cdn.requests).toEqual([]);
  });

  it('temporários ocultos saem quando o post termina com falha; vídeo que falhou não é baixado de novo para o áudio', async () => {
    const s = await setup();
    const [dash, prog] = postsOf(cdnPage(s.cdn, [{ n: 3, type: 'reel' }, { n: 2, type: 'reel' }], () => FRESH));
    dash!.media.videoUrl = null;
    dash!.media.dashVideoUrl = s.cdn.url('/' + dash!.shortcode! + '/dv.mp4') + '?oe=' + FRESH;
    for (const p of [dash, prog]) {
      s.store.upsertPost(p!);
      serve(s.cdn, p!.shortcode!);
    }
    // O vídeo DASH cai no meio (o .part do temporário fica no disco até o fim do post); a progressiva do outro dá 404.
    s.cdn.files.set('/' + dash!.shortcode! + '/dv.mp4', { body: fakeBytes(3_000), cutAfter: 500, cutTimes: 5 });
    s.cdn.files.set('/' + prog!.shortcode! + '/m.mp4', { body: fakeBytes(10), status: 404 });
    const done = await finished(s, start(s, { posts: [dash!.shortcode!, prog!.shortcode!], types: ['video', 'audio'] }));
    expect(entries(done).map((e) => [e.status, e.code])).toEqual([['failed', 'NETWORK'], ['failed', 'HTTP_ERROR']]);
    expect(readdirSync(join(s.library, dash!.shortcode!)).filter((f) => f.startsWith('.'))).toEqual([]);
    expect(reqs(s.cdn, prog!.shortcode!)).toEqual(['m.mp4']);
  });

  it('items: um pk sem o dono é procurado como id; o ffmpeg é conferido de novo a cada job', async () => {
    const s = await setup();
    const [p] = seed(s, cdnPage(s.cdn, [{ n: 1 }], () => FRESH));
    serve(s.cdn, p!.shortcode!);
    const pk = p!.id!.split('_')[0]!;
    const a = await finished(s, start(s, { posts: [pk, '3000000000000000999'] }));
    expect(entries(a).map((e) => [e.postId, e.shortcode, e.status, e.code])).toEqual([
      [p!.id, p!.shortcode, 'downloaded', null], ['3000000000000000999', null, 'failed', 'NOT_IN_DB'],
    ]);
    await finished(s, start(s, { posts: [pk] }));
    expect(s.tools.freshChecks).toBe(2);
  });
});

describe('job download: faixa de áudio muda (silent)', () => {
  it('faixa presente e muda (max_volume <= -80 dB) = silent e conta em silentAudio; medidor que falha mantém ok; audio.m4a muda = silent', async () => {
    const s = await setup();
    const [muda, falha, som] = postsOf(cdnPage(s.cdn, [{ n: 4, type: 'reel' }, { n: 3, type: 'reel' }, { n: 2, type: 'reel' }], () => FRESH));
    for (const p of [muda, falha, som]) {
      s.store.upsertPost(p!);
      serve(s.cdn, p!.shortcode!);
    }
    const v = (p: typeof muda) => join(s.library, p!.shortcode!, 'video.mp4');
    s.tools.volumes.set(v(muda), -91);
    s.tools.volumes.set(join(s.library, muda!.shortcode!, 'audio.m4a'), -91);
    s.tools.volumes.set(v(som), -12);
    const done = await finished(s, start(s, { posts: [muda!.shortcode!, som!.shortcode!], types: ['video', 'audio'] }));
    expect(done.summary).toMatchObject({ downloaded: 2, silentAudio: 1, withoutAudio: 0 });
    expect(readMeta(join(s.library, muda!.shortcode!))!.files.map((f) => [f.name, f.audio])).toEqual([['video.mp4', 'silent'], ['audio.m4a', 'silent']]);
    expect(readMeta(join(s.library, som!.shortcode!))!.files.map((f) => [f.name, f.audio])).toEqual([['video.mp4', 'ok'], ['audio.m4a', 'ok']]);
    // O medidor falhou: o arquivo não cai, o áudio fica ok.
    s.tools.failing.add('maxVolume');
    const b = await finished(s, start(s, { posts: [falha!.shortcode!], types: ['video'] }));
    expect(b.summary).toMatchObject({ downloaded: 1, silentAudio: 0 });
    expect(readMeta(join(s.library, falha!.shortcode!))!.files).toMatchObject([{ name: 'video.mp4', audio: 'ok' }]);
  });

  it('has_audio false = silent mesmo com stream de áudio; sem ffmpeg o medidor não roda (ok)', async () => {
    const s = await setup();
    const [mudo, semFf] = postsOf(cdnPage(s.cdn, [{ n: 3, type: 'reel' }, { n: 2, type: 'reel' }], () => FRESH));
    mudo!.hasAudio = false;
    for (const p of [mudo, semFf]) {
      s.store.upsertPost(p!);
      serve(s.cdn, p!.shortcode!);
    }
    const a = await finished(s, start(s, { posts: [mudo!.shortcode!], types: ['video'] }));
    expect(a.summary).toMatchObject({ silentAudio: 1 });
    expect(readMeta(join(s.library, mudo!.shortcode!))!.files).toMatchObject([{ name: 'video.mp4', audio: 'silent' }]);
    s.tools.missing = true;
    s.tools.volumes.set(join(s.library, semFf!.shortcode!, 'video.mp4'), -91);
    await finished(s, start(s, { posts: [semFf!.shortcode!], types: ['video'] }));
    expect(readMeta(join(s.library, semFf!.shortcode!))!.files).toMatchObject([{ name: 'video.mp4', audio: 'unchecked' }]);
    expect(s.tools.calls.filter((c) => c.op === 'maxVolume' && c.paths[0]!.includes(semFf!.shortcode!))).toEqual([]);
  });
});

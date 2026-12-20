// Download de mídia (sessão 3.1): o downloader contra um CDN falso em http://127.0.0.1 (host injetado na lista branca), o
// limitador de concorrência, o ffmpeg/ffprobe (real com mídia gerada por lavfi quando existe; falso) e a escolha da versão.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DOWNLOAD_USER_AGENT, MediaToolError, audioAfterMux, parseMaxVolume, audioDecision, createLimiter, createMediaTools, downloadFile, hasAudioOf, parseProbe,
  planAudio, planPostVideos, planVideo,
} from '../src/index';
import type { DownloadOptions, VideoPlan, VideoSourceRow } from '../src/index';
import { FakeMediaTools, allowTestCdnUrl, startFakeCdn } from '../src/testing';
import type { FakeCdn } from '../src/testing';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-download-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Bytes inventados (padrão conhecido) de um tamanho. */
function bytes(n: number, seed = 7): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
}

describe('downloader: direto do CDN, sem a conta', () => {
  let cdn: FakeCdn;
  let dir: string;
  beforeEach(async () => {
    cdn = await startFakeCdn();
    dir = tempDir();
  });
  afterEach(async () => {
    await cdn.close();
  });
  const dl = (path: string, name: string, extra: Partial<DownloadOptions> = {}) =>
    downloadFile({ url: cdn.url(path), dest: join(dir, 'lib', name), allowUrl: allowTestCdnUrl, ...extra });

  it('sucesso: arquivo final com o corpo inteiro, 600, sem .part; só User-Agent genérico, Accept e identity (nada da conta)', async () => {
    const body = bytes(5_000);
    cdn.files.set('/v.mp4', { body, contentType: 'video/mp4' });
    const r = await dl('/v.mp4', 'video.mp4');
    expect(r).toEqual({ status: 'ok', path: join(dir, 'lib', 'video.mp4'), bytes: 5_000, contentType: 'video/mp4', resumed: false });
    expect(new Uint8Array(readFileSync(join(dir, 'lib', 'video.mp4')))).toEqual(body);
    expect(statSync(join(dir, 'lib', 'video.mp4')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, 'lib', 'video.mp4.part'))).toBe(false);
    const h = cdn.requests[0]!.headers;
    expect(h['user-agent']).toBe(DOWNLOAD_USER_AGENT);
    expect(h['accept-encoding']).toBe('identity');
    expect(h['cookie']).toBeUndefined();
    expect(h['authorization']).toBeUndefined();
    expect(h['range']).toBeUndefined();
    expect(h['referer']).toBeUndefined();
  });

  it('retomada: .part existente pede Range e o 206 acrescenta', async () => {
    const body = bytes(4_000);
    cdn.files.set('/v.mp4', { body });
    writeFileSync(join(dir, 'video.mp4.part'), body.subarray(0, 1_500));
    writeFileSync(join(dir, 'video.mp4.part.json'), JSON.stringify({ path: '/v.mp4', total: 4_000, contentType: 'video/mp4' }));
    const r = await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'video.mp4'), allowUrl: allowTestCdnUrl });
    expect(r).toMatchObject({ status: 'ok', bytes: 4_000, resumed: true });
    expect(cdn.requests[0]!.headers['range']).toBe('bytes=1500-');
    expect(new Uint8Array(readFileSync(join(dir, 'video.mp4')))).toEqual(body);
    expect(existsSync(join(dir, 'video.mp4.part'))).toBe(false);
    expect(existsSync(join(dir, 'video.mp4.part.json'))).toBe(false);
  });

  it('.part de outra URL (pathname) ou de outra versão (total do Content-Range diferente): recomeça do zero', async () => {
    const body = bytes(4_000);
    cdn.files.set('/v.mp4', { body });
    writeFileSync(join(dir, 'video.mp4.part'), bytes(1_500, 99));
    writeFileSync(join(dir, 'video.mp4.part.json'), JSON.stringify({ path: '/outro.mp4', total: 4_000, contentType: null }));
    const a = await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'video.mp4'), allowUrl: allowTestCdnUrl });
    expect(a).toMatchObject({ status: 'ok', bytes: 4_000, resumed: false });
    expect(cdn.requests[0]!.headers['range']).toBeUndefined();
    expect(new Uint8Array(readFileSync(join(dir, 'video.mp4')))).toEqual(body);
    // Mesmo pathname, total diferente: o 206 não continua este .part; a nova tentativa baixa do zero.
    writeFileSync(join(dir, 'w.mp4.part'), bytes(1_500, 98));
    writeFileSync(join(dir, 'w.mp4.part.json'), JSON.stringify({ path: '/v.mp4', total: 9_999, contentType: null }));
    const b = await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'w.mp4'), allowUrl: allowTestCdnUrl });
    expect(b).toMatchObject({ status: 'ok', bytes: 4_000, resumed: false });
    expect(new Uint8Array(readFileSync(join(dir, 'w.mp4')))).toEqual(body);
    expect(cdn.requests.slice(1).map((r) => r.headers['range'])).toEqual(['bytes=1500-', undefined]);
  });

  it('sidecar do parcial: pathname sem a query (sem os tokens do CDN), total e Content-Type; 600', async () => {
    cdn.files.set('/v.mp4', { body: bytes(3_000), contentType: 'video/mp4', cutAfter: 1_000, cutTimes: 2 });
    const r = await downloadFile({ url: cdn.url('/v.mp4') + '?_nc_ht=x&oh=segredo&oe=ffffffff', dest: join(dir, 'video.mp4'), allowUrl: allowTestCdnUrl, retries: 0 });
    expect(r).toMatchObject({ status: 'failed' });
    const raw = readFileSync(join(dir, 'video.mp4.part.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual({ path: '/v.mp4', total: 3_000, contentType: 'video/mp4' });
    expect(raw).not.toContain('segredo');
    expect(statSync(join(dir, 'video.mp4.part.json')).mode & 0o777).toBe(0o600);
  });

  it('TOO_LARGE pelo total do 206: o .part é apagado', async () => {
    cdn.files.set('/v.mp4', { body: bytes(4_000) });
    writeFileSync(join(dir, 'video.mp4.part'), bytes(1_000));
    writeFileSync(join(dir, 'video.mp4.part.json'), JSON.stringify({ path: '/v.mp4', total: 4_000, contentType: null }));
    const r = await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'video.mp4'), allowUrl: allowTestCdnUrl, maxBytes: 3_000 });
    expect(r).toEqual({ status: 'failed', code: 'TOO_LARGE' });
    expect(existsSync(join(dir, 'video.mp4.part'))).toBe(false);
    expect(existsSync(join(dir, 'video.mp4.part.json'))).toBe(false);
  });

  it('200 em resposta ao Range: recomeça do zero (o .part velho não entra)', async () => {
    const body = bytes(3_000);
    cdn.files.set('/v.mp4', { body, ranges: false });
    writeFileSync(join(dir, 'video.mp4.part'), bytes(1_000, 99));
    writeFileSync(join(dir, 'video.mp4.part.json'), JSON.stringify({ path: '/v.mp4', total: 3_000, contentType: null }));
    const r = await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'video.mp4'), allowUrl: allowTestCdnUrl });
    expect(r).toMatchObject({ status: 'ok', bytes: 3_000, resumed: false });
    expect(new Uint8Array(readFileSync(join(dir, 'video.mp4')))).toEqual(body);
  });

  it('416 com o .part já completo: termina sem baixar de novo', async () => {
    const body = bytes(2_000);
    cdn.files.set('/v.mp4', { body });
    writeFileSync(join(dir, 'video.mp4.part'), body);
    writeFileSync(join(dir, 'video.mp4.part.json'), JSON.stringify({ path: '/v.mp4', total: 2_000, contentType: 'image/webp' }));
    const r = await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'video.mp4'), allowUrl: allowTestCdnUrl });
    // O Content-Type do sidecar (o 416 não traz o do arquivo): a extensão da imagem sai certa.
    expect(r).toMatchObject({ status: 'ok', bytes: 2_000, contentType: 'image/webp' });
    expect(cdn.requests[0]!.headers['range']).toBe('bytes=2000-');
    expect(new Uint8Array(readFileSync(join(dir, 'video.mp4')))).toEqual(body);
  });

  it('queda de rede no meio: uma nova tentativa retoma do .part (Range)', async () => {
    const body = bytes(200_000);
    cdn.files.set('/v.mp4', { body, cutAfter: 50_000, cutTimes: 1 });
    const r = await dl('/v.mp4', 'video.mp4');
    expect(r).toMatchObject({ status: 'ok', bytes: 200_000, resumed: true });
    expect(cdn.requests).toHaveLength(2);
    expect(cdn.requests[1]!.headers['range']).toMatch(/^bytes=[1-9][0-9]*-$/);
    expect(new Uint8Array(readFileSync(join(dir, 'lib', 'video.mp4')))).toEqual(body);
  });

  it('queda sem nova tentativa: NETWORK e o .part fica; o pedido seguinte retoma', async () => {
    const body = bytes(200_000);
    cdn.files.set('/v.mp4', { body, cutAfter: 50_000, cutTimes: 1 });
    expect(await dl('/v.mp4', 'video.mp4', { retries: 0 })).toEqual({ status: 'failed', code: 'NETWORK' });
    expect(statSync(join(dir, 'lib', 'video.mp4.part')).size).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'lib', 'video.mp4'))).toBe(false);
    expect(await dl('/v.mp4', 'video.mp4', { retries: 0 })).toMatchObject({ status: 'ok', bytes: 200_000, resumed: true });
    expect(new Uint8Array(readFileSync(join(dir, 'lib', 'video.mp4')))).toEqual(body);
  });

  it('tamanho errado (menos bytes que o Content-Length): falha SIZE_MISMATCH e o .part fica', async () => {
    const fake: typeof fetch = async () => new Response(bytes(40), { status: 200, headers: { 'content-length': '50' } });
    const r = await downloadFile({ url: 'http://127.0.0.1:1/v.mp4', dest: join(dir, 'v.mp4'), allowUrl: allowTestCdnUrl, fetch: fake });
    expect(r).toEqual({ status: 'failed', code: 'SIZE_MISMATCH' });
    expect(statSync(join(dir, 'v.mp4.part')).size).toBe(40);
    expect(existsSync(join(dir, 'v.mp4'))).toBe(false);
    // Mais bytes que o anunciado: falha e o .part (corrompido) sai.
    const over: typeof fetch = async () => new Response(bytes(60), { status: 200, headers: { 'content-length': '50' } });
    const r2 = await downloadFile({ url: 'http://127.0.0.1:1/w.mp4', dest: join(dir, 'w.mp4'), allowUrl: allowTestCdnUrl, fetch: over });
    expect(r2).toEqual({ status: 'failed', code: 'SIZE_MISMATCH' });
    expect(existsSync(join(dir, 'w.mp4.part'))).toBe(false);
  });

  it('403 e 410 = URL vencida (o .part sai); 404 = HTTP_ERROR; 500 tenta de novo uma vez', async () => {
    cdn.files.set('/a', { body: bytes(1), status: 403 });
    cdn.files.set('/b', { body: bytes(1), status: 410 });
    cdn.files.set('/c', { body: bytes(1), status: 500 });
    writeFileSync(join(dir, 'a.part'), bytes(10));
    expect(await downloadFile({ url: cdn.url('/a'), dest: join(dir, 'a'), allowUrl: allowTestCdnUrl })).toEqual({ status: 'expired', reason: 'http', httpStatus: 403 });
    expect(existsSync(join(dir, 'a.part'))).toBe(false);
    expect(await dl('/b', 'b')).toEqual({ status: 'expired', reason: 'http', httpStatus: 410 });
    expect(await dl('/nada', 'n')).toEqual({ status: 'failed', code: 'HTTP_ERROR', httpStatus: 404 });
    const before = cdn.requests.length;
    expect(await dl('/c', 'c')).toEqual({ status: 'failed', code: 'HTTP_ERROR', httpStatus: 500 });
    expect(cdn.requests.length - before).toBe(2);
  });

  it('oe vencido (com a margem): não chama o CDN', async () => {
    cdn.files.set('/v.mp4', { body: bytes(10) });
    const oe = Math.floor(Date.UTC(2026, 0, 15) / 1000);
    const url = cdn.url('/v.mp4') + '?_nc_sid=x&oe=' + oe.toString(16) + '&oh=y';
    const at = (ms: number) => downloadFile({ url, dest: join(dir, 'v.mp4'), allowUrl: allowTestCdnUrl, now: () => ms });
    expect(await at(oe * 1000 - 60_000)).toEqual({ status: 'expired', reason: 'oe' });
    expect(cdn.requests).toHaveLength(0);
    // Longe do prazo: baixa.
    expect(await at(oe * 1000 - 3_600_000)).toMatchObject({ status: 'ok', bytes: 10 });
    expect(cdn.requests).toHaveLength(1);
  });

  it('host fora da lista: recusado sem pedido (o padrão só aceita https do CDN); redirect para fora também', async () => {
    cdn.files.set('/v.mp4', { body: bytes(10) });
    expect(await downloadFile({ url: cdn.url('/v.mp4'), dest: join(dir, 'v.mp4') })).toEqual({ status: 'failed', code: 'HOST_NOT_ALLOWED' });
    expect(await downloadFile({ url: 'lixo', dest: join(dir, 'v.mp4') })).toEqual({ status: 'failed', code: 'HOST_NOT_ALLOWED' });
    expect(cdn.requests).toHaveLength(0);
    cdn.files.set('/fora', { body: bytes(1), redirect: 'https://outro-host.example/v.mp4' });
    expect(await dl('/fora', 'f')).toEqual({ status: 'failed', code: 'HOST_NOT_ALLOWED' });
    // Redirect dentro da lista: seguido.
    cdn.files.set('/dentro', { body: bytes(1), redirect: cdn.url('/v.mp4') });
    expect(await dl('/dentro', 'd')).toMatchObject({ status: 'ok', bytes: 10 });
  });

  it('teto de tamanho: Content-Length acima = TOO_LARGE sem gravar', async () => {
    cdn.files.set('/v.mp4', { body: bytes(1_000) });
    expect(await dl('/v.mp4', 'v.mp4', { maxBytes: 100 })).toEqual({ status: 'failed', code: 'TOO_LARGE' });
    expect(existsSync(join(dir, 'lib', 'v.mp4.part'))).toBe(false);
    expect(existsSync(join(dir, 'lib', 'v.mp4'))).toBe(false);
  });

  it('prazo do arquivo: TIMEOUT', async () => {
    cdn.files.set('/lento', { body: bytes(10), delayMs: 2_000 });
    expect(await dl('/lento', 'l', { timeoutMs: 100, retries: 0 })).toEqual({ status: 'failed', code: 'TIMEOUT' });
  });

  it('aborto pelo signal do passo: lança o motivo na hora e o .part fica', async () => {
    cdn.files.set('/lento', { body: bytes(10), delayMs: 2_000 });
    writeFileSync(join(dir, 'l.part'), bytes(3));
    writeFileSync(join(dir, 'l.part.json'), JSON.stringify({ path: '/lento', total: 10, contentType: null }));
    const ac = new AbortController();
    const reason = new Error('cancelado');
    setTimeout(() => ac.abort(reason), 50);
    const t0 = Date.now();
    await expect(downloadFile({ url: cdn.url('/lento'), dest: join(dir, 'l'), allowUrl: allowTestCdnUrl, signal: ac.signal })).rejects.toBe(reason);
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(statSync(join(dir, 'l.part')).size).toBe(3);
    // Já abortado: nem pede.
    const n = cdn.requests.length;
    await expect(downloadFile({ url: cdn.url('/lento'), dest: join(dir, 'l'), allowUrl: allowTestCdnUrl, signal: ac.signal })).rejects.toBe(reason);
    expect(cdn.requests.length).toBe(n);
  });

  it('concorrência: com o limitador, no máximo 2 downloads ao mesmo tempo', async () => {
    for (let i = 0; i < 6; i++) cdn.files.set('/f' + i, { body: bytes(100, i), delayMs: 80 });
    const limit = createLimiter();
    const all = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => limit.run(() => dl('/f' + i, 'f' + i))));
    expect(all.every((r) => r.status === 'ok')).toBe(true);
    expect(cdn.maxInFlight).toBe(2);
  });
});

describe('limitador de concorrência', () => {
  it('ordem de chegada, no máximo N; a vaga passa para o próximo; erro libera a vaga', async () => {
    const l = createLimiter(2);
    const log: string[] = [];
    let open = 0;
    let peak = 0;
    const task = (name: string, ms: number, fail = false) => () =>
      new Promise<string>((resolve, reject) => {
        open++;
        peak = Math.max(peak, open);
        log.push('+' + name);
        setTimeout(() => {
          open--;
          log.push('-' + name);
          if (fail) reject(new Error(name));
          else resolve(name);
        }, ms);
      });
    const rs = await Promise.allSettled([l.run(task('a', 30)), l.run(task('b', 10, true)), l.run(task('c', 10)), l.run(task('d', 10))]);
    expect(rs.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(peak).toBe(2);
    expect(log.slice(0, 2)).toEqual(['+a', '+b']);
    expect(log.indexOf('+c')).toBeGreaterThan(log.indexOf('-b'));
    expect(l.active).toBe(0);
    expect(l.waiting).toBe(0);
    expect(() => createLimiter(0)).toThrow();
  });

  it('abortado na fila: sai sem rodar', async () => {
    const l = createLimiter(1);
    let release!: () => void;
    const first = l.run(() => new Promise<void>((r) => (release = r)));
    const ac = new AbortController();
    let ran = false;
    const second = l.run(async () => {
      ran = true;
    }, ac.signal);
    expect(l.waiting).toBe(1);
    ac.abort(new Error('parar'));
    await expect(second).rejects.toThrow('parar');
    expect(l.waiting).toBe(0);
    release();
    await first;
    expect(ran).toBe(false);
    expect(l.active).toBe(0);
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

describe('ffmpeg e ffprobe', () => {
  it('parseMaxVolume: lê max_volume do volumedetect (-inf = silêncio digital); sem a linha = FAILED', () => {
    expect(parseMaxVolume('[Parsed_volumedetect_0 @ 0x1] mean_volume: -91.0 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: -91.0 dB\n')).toBe(-91);
    expect(parseMaxVolume('max_volume: -3.2 dB')).toBe(-3.2);
    expect(parseMaxVolume('max_volume: 0.0 dB')).toBe(0);
    expect(parseMaxVolume('max_volume: -inf dB')).toBe(-Infinity);
    expect(() => parseMaxVolume('nada')).toThrow(MediaToolError);
  });

  it.skipIf(!HAS_FFMPEG)('real (lavfi): faixa muda (anullsrc) fica abaixo de -80 dB; seno (sine) bem acima', async () => {
    const dir = tempDir();
    const q = ['-hide_banner', '-loglevel', 'error', '-y'];
    const mute = join(dir, 'muda.m4a');
    const tone = join(dir, 'seno.m4a');
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', '-c:a', 'aac', mute]);
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', tone]);
    const tools = createMediaTools();
    expect(await tools.maxVolume(mute)).toBeLessThanOrEqual(-80);
    expect(await tools.maxVolume(tone)).toBeGreaterThan(-40);
    writeFileSync(join(dir, 'lixo.m4a'), 'não é áudio');
    await expect(tools.maxVolume(join(dir, 'lixo.m4a'))).rejects.toMatchObject({ code: 'FAILED' });
    await expect(tools.maxVolume('relativo.m4a')).rejects.toThrow();
  }, 30_000);

  it.skipIf(!HAS_FFMPEG)('real (mídia gerada por lavfi): probe, juntar vídeo e áudio (-c copy) e extrair o áudio', async () => {
    const dir = tempDir();
    const v = join(dir, 'video-dash.mp4');
    const a = join(dir, 'audio-dash.m4a');
    const q = ['-hide_banner', '-loglevel', 'error', '-y'];
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '1', '-c:v', 'mpeg4', '-an', v]);
    execFileSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', '-vn', a]);
    const tools = createMediaTools();
    expect(await tools.check()).toEqual({ ffmpeg: true, ffprobe: true });
    expect(await tools.probe(v)).toMatchObject({ hasVideo: true, hasAudio: false, width: 64, height: 64 });
    expect(await tools.probe(a)).toMatchObject({ hasVideo: false, hasAudio: true });
    const out = join(dir, 'video.mp4');
    await tools.mux(v, a, out);
    const p = await tools.probe(out);
    expect(p).toMatchObject({ hasVideo: true, hasAudio: true, width: 64, height: 64 });
    expect(p.durationS).toBeGreaterThan(0.5);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(existsSync(out + '.tmp')).toBe(false);
    const m4a = join(dir, 'audio.m4a');
    await tools.extractAudio(out, m4a);
    expect(await tools.probe(m4a)).toMatchObject({ hasVideo: false, hasAudio: true });
    // Extrair de um vídeo sem áudio: FAILED, sem arquivo pela metade.
    const none = join(dir, 'nada.m4a');
    await expect(tools.extractAudio(v, none)).rejects.toMatchObject({ code: 'FAILED' });
    expect(existsSync(none) || existsSync(none + '.tmp')).toBe(false);
    // Arquivo que não é mídia: FAILED.
    writeFileSync(join(dir, 'lixo.mp4'), 'não é vídeo');
    await expect(tools.probe(join(dir, 'lixo.mp4'))).rejects.toMatchObject({ code: 'FAILED' });
  }, 30_000);

  it('check guarda o resultado; check(true) confere de novo (ffmpeg removido com o daemon no ar)', async () => {
    const dir = tempDir();
    const bin = join(dir, 'ffmpeg-falso');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const tools = createMediaTools({ ffmpegPath: bin, ffprobePath: bin });
    expect(await tools.check()).toEqual({ ffmpeg: true, ffprobe: true });
    rmSync(bin);
    expect(await tools.check()).toEqual({ ffmpeg: true, ffprobe: true });
    expect(await tools.check(true)).toEqual({ ffmpeg: false, ffprobe: false });
  });

  it('ferramenta ausente: check diz false e as operações lançam MISSING; caminho relativo é recusado', async () => {
    const tools = createMediaTools({ ffmpegPath: '/nao/existe/ffmpeg', ffprobePath: '/nao/existe/ffprobe' });
    expect(await tools.check()).toEqual({ ffmpeg: false, ffprobe: false });
    const e = await tools.probe('/tmp/x.mp4').catch((err: unknown) => err);
    expect(e).toBeInstanceOf(MediaToolError);
    expect((e as MediaToolError).code).toBe('MISSING');
    await expect(tools.mux('/tmp/a.mp4', '/tmp/b.m4a', '/tmp/c.mp4')).rejects.toMatchObject({ code: 'MISSING' });
    await expect(tools.probe('relativo.mp4')).rejects.toThrow('absoluto');
  });

  it('parseProbe: streams e duração; capa anexada não conta como vídeo; saída ilegível = FAILED', () => {
    expect(parseProbe(JSON.stringify({
      streams: [{ codec_type: 'video', width: 720, height: 1280 }, { codec_type: 'audio' }], format: { duration: '12.500000' },
    }))).toEqual({ hasVideo: true, hasAudio: true, durationS: 12.5, width: 720, height: 1280 });
    expect(parseProbe(JSON.stringify({ streams: [{ codec_type: 'video', width: 1, height: 1, disposition: { attached_pic: 1 } }, { codec_type: 'audio' }] })))
      .toEqual({ hasVideo: false, hasAudio: true, durationS: null, width: null, height: null });
    expect(parseProbe('{}')).toEqual({ hasVideo: false, hasAudio: false, durationS: null, width: null, height: null });
    expect(() => parseProbe('lixo')).toThrow(MediaToolError);
  });

  it('falso injetável: probe pelo mapa, mux e extração gravam arquivos; missing lança MISSING', async () => {
    const dir = tempDir();
    const f = new FakeMediaTools();
    writeFileSync(join(dir, 'v'), 'V');
    writeFileSync(join(dir, 'a'), 'A');
    f.probes.set(join(dir, 'v'), { hasVideo: true, hasAudio: false, durationS: 1, width: 1, height: 1 });
    expect((await f.probe(join(dir, 'v'))).hasAudio).toBe(false);
    await f.mux(join(dir, 'v'), join(dir, 'a'), join(dir, 'out'));
    expect(readFileSync(join(dir, 'out'), 'utf8')).toBe('VA');
    expect((await f.probe(join(dir, 'out'))).hasAudio).toBe(true);
    f.missing = true;
    expect(await f.check()).toEqual({ ffmpeg: false, ffprobe: false });
    await expect(f.probe(join(dir, 'v'))).rejects.toMatchObject({ code: 'MISSING' });
    expect(f.calls.map((c) => c.op)).toEqual(['probe', 'mux', 'probe', 'probe']);
  });
});

describe('escolha da versão (T1)', () => {
  const PV = 'https://instagram.x.fna.fbcdn.net/v/progressiva.mp4';
  const DV = 'https://instagram.x.fna.fbcdn.net/v/dash-video.mp4';
  const DA = 'https://instagram.x.fna.fbcdn.net/v/dash-audio.mp4';
  const row = (extra: Partial<VideoSourceRow> = {}): VideoSourceRow => ({ media_type: 'video', video_url: PV, dash_video_url: DV, dash_audio_url: DA, ...extra });

  it('planVideo: progressiva primeiro; sem ela, DASH (com o áudio junto se o post pode ter áudio); imagem ou sem URL = null', () => {
    expect(planVideo(row(), null)).toEqual({ videoUrl: PV, source: 'progressive', expectAudio: true, audioUrl: DA, prefetchAudio: false });
    expect(planVideo(row({ video_url: null }), true)).toEqual({ videoUrl: DV, source: 'dash', expectAudio: true, audioUrl: DA, prefetchAudio: true });
    expect(planVideo(row({ video_url: null, dash_audio_url: null }), null)).toEqual({ videoUrl: DV, source: 'dash', expectAudio: true, audioUrl: null, prefetchAudio: false });
    // has_audio false: mudo é o esperado, o áudio DASH nem entra.
    expect(planVideo(row({ video_url: null }), false)).toEqual({ videoUrl: DV, source: 'dash', expectAudio: false, audioUrl: null, prefetchAudio: false });
    expect(planVideo(row({ media_type: 'image' }), null)).toBeNull();
    expect(planVideo(row({ video_url: null, dash_video_url: null }), null)).toBeNull();
    expect(planVideo(row({ video_url: '' , dash_video_url: '' }), null)).toBeNull();
  });

  it('planPostVideos e hasAudioOf: as linhas de vídeo do post, com o has_audio do post', () => {
    expect(hasAudioOf({ has_audio: 1 })).toBe(true);
    expect(hasAudioOf({ has_audio: 0 })).toBe(false);
    expect(hasAudioOf({ has_audio: null })).toBeNull();
    const rows = [{ position: 0, ...row({ media_type: 'image', video_url: null }) }, { position: 1, ...row() }, { position: 2, ...row({ video_url: null }) }];
    expect(planPostVideos({ has_audio: 0 }, rows).map((x) => [x.position, x.plan.source, x.plan.expectAudio])).toEqual([[1, 'progressive', false], [2, 'dash', false]]);
  });

  it('audioDecision: ok com áudio; silent quando has_audio false; juntar quando falta e há áudio DASH e ffmpeg; senão missing/unchecked', () => {
    const prog = planVideo(row(), null)!;
    const progNoDash = planVideo(row({ dash_audio_url: null }), null)!;
    const dash = planVideo(row({ video_url: null }), null)!;
    const dashNoAudio = planVideo(row({ video_url: null, dash_audio_url: null }), null)!;
    const mute: VideoPlan = planVideo(row(), false)!;
    const yes = { hasAudio: true };
    const no = { hasAudio: false };
    expect(audioDecision(prog, yes, true)).toEqual({ kind: 'done', audio: 'ok' });
    expect(audioDecision(prog, no, true)).toEqual({ kind: 'mux', audioUrl: DA });
    expect(audioDecision(prog, no, false)).toEqual({ kind: 'done', audio: 'missing' });
    expect(audioDecision(progNoDash, no, true)).toEqual({ kind: 'done', audio: 'missing' });
    expect(audioDecision(prog, null, false)).toEqual({ kind: 'done', audio: 'unchecked' });
    expect(audioDecision(dash, no, true)).toEqual({ kind: 'mux', audioUrl: DA });
    // DASH sem ffprobe: o vídeo DASH nunca traz áudio, então junta mesmo assim (com ffmpeg).
    expect(audioDecision(dash, null, true)).toEqual({ kind: 'mux', audioUrl: DA });
    expect(audioDecision(dash, null, false)).toEqual({ kind: 'done', audio: 'missing' });
    expect(audioDecision(dashNoAudio, no, true)).toEqual({ kind: 'done', audio: 'missing' });
    expect(audioDecision(mute, no, true)).toEqual({ kind: 'done', audio: 'silent' });
    // has_audio false manda, mesmo com stream de áudio (a faixa que o Instagram põe nesses vídeos é muda).
    expect(audioDecision(mute, yes, true)).toEqual({ kind: 'done', audio: 'silent' });
    expect(audioDecision(mute, null, true)).toEqual({ kind: 'done', audio: 'silent' });
  });

  it('audioAfterMux: ok pelo probe; sem probe unchecked; falhou ou sem áudio, missing', () => {
    expect(audioAfterMux(true, { hasAudio: true })).toBe('ok');
    expect(audioAfterMux(true, { hasAudio: false })).toBe('missing');
    expect(audioAfterMux(true, null)).toBe('unchecked');
    expect(audioAfterMux(false, { hasAudio: true })).toBe('missing');
  });

  it('planAudio (audio.m4a): extrair do vídeo que existe; senão o áudio DASH; senão baixar o vídeo para extrair', () => {
    expect(planAudio(row(), null, true, true)).toEqual({ kind: 'extract', needsVideo: false });
    expect(planAudio(row(), null, false, true)).toEqual({ kind: 'download', url: DA });
    expect(planAudio(row(), null, true, false)).toEqual({ kind: 'download', url: DA });
    expect(planAudio(row({ dash_audio_url: null }), null, false, true)).toEqual({ kind: 'extract', needsVideo: true });
    expect(planAudio(row({ dash_audio_url: null }), null, false, false)).toEqual({ kind: 'none', audio: 'missing' });
    expect(planAudio(row(), false, true, true)).toEqual({ kind: 'none', audio: 'silent' });
    expect(planAudio(row({ media_type: 'image' }), null, true, true)).toEqual({ kind: 'none', audio: 'missing' });
  });
});

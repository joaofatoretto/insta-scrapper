// Download de mídia (sessão 3.1): representações do manifesto DASH (dashRepresentationsOf), as URLs DASH no parser (post e
// filho de carrossel), a expiração das URLs do CDN (cdnExpiry) e os hosts aceitos. MPD e URLs inventados.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CDN_EXPIRY_MARGIN_MS, CDN_HOST_SUFFIXES, DOWNLOAD_CONCURRENCY, DOWNLOAD_DEFAULT_TYPES, DOWNLOAD_TYPES, cdnExpiry, isCdnExpired, isCdnHost, isCdnUrl,
} from '../src/index';
import { DASH_MAX_CHARS, dashDurationOf, dashRepresentationsOf, parseMediaInfo } from '../src/ig/index';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'ig');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fixtures são JSON livre
type J = Record<string, any>;
const fx = (name: string): J => JSON.parse(readFileSync(join(FIXTURES, name + '.json'), 'utf8')) as J;

const CDN = 'https://instagram.fxyz1-1.fna.fbcdn.net/o1/v/t2/f2/m86/';
/** URL inventada como as do BaseURL, com &amp; no lugar de & (como vem no XML). */
const xmlUrl = (name: string) => CDN + name + '.mp4?_nc_cat=1&amp;_nc_sid=abc&amp;oe=6A000000&amp;oh=00_inventado';
const plainUrl = (name: string) => CDN + name + '.mp4?_nc_cat=1&_nc_sid=abc&oe=6A000000&oh=00_inventado';

function rep(attrs: string, url: string | null, extra = ''): string {
  return '<Representation ' + attrs + '>' + extra + (url === null ? '' : '<BaseURL>' + url + '</BaseURL>') +
    '<SegmentBase indexRange="800-1200" timescale="15360"><Initialization range="0-799"/></SegmentBase></Representation>';
}
function mpd(sets: string[]): string {
  return '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.500S" type="static" ' +
    'mediaPresentationDuration="PT12.5S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period id="0" duration="PT12.5S">' +
    sets.join('') + '</Period></MPD>';
}
const videoSet = (...reps: string[]) => '<AdaptationSet id="0" contentType="video" frameRate="30/1" maxWidth="720" maxHeight="1280" par="9:16" subsegmentAlignment="true">' + reps.join('') + '</AdaptationSet>';
const audioSet = (...reps: string[]) => '<AdaptationSet id="1" contentType="audio" subsegmentAlignment="true">' + reps.join('') + '</AdaptationSet>';

const FULL = mpd([
  videoSet(
    rep('id="v1" bandwidth="300000" codecs="avc1.4D401E" mimeType="video/mp4" sar="1:1" width="360" height="640" FBQualityLabel="360p"', xmlUrl('v360')),
    rep('id="v3" bandwidth="1500000" codecs="avc1.64001F" mimeType="video/mp4" sar="1:1" width="720" height="1280" FBQualityLabel="720p"', xmlUrl('v720')),
    rep('id="v2" bandwidth="800000" codecs="avc1.4D401F" mimeType="video/mp4" sar="1:1" width="540" height="960"', xmlUrl('v540')),
  ),
  audioSet(
    rep('id="a1" bandwidth="48000" codecs="mp4a.40.5" mimeType="audio/mp4" audioSamplingRate="44100"', xmlUrl('a48'), '<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2"/>'),
    rep('id="a2" bandwidth="96000" codecs="mp4a.40.2" mimeType="audio/mp4" audioSamplingRate="44100"', xmlUrl('a96')),
  ),
]);

describe('dashRepresentationsOf: a maior representação de vídeo e de áudio', () => {
  it('maior bandwidth de cada tipo, com as entidades XML decodificadas', () => {
    expect(dashRepresentationsOf(FULL)).toEqual({ videoUrl: plainUrl('v720'), audioUrl: plainUrl('a96') });
    // O mesmo manifesto ainda dá a duração.
    expect(dashDurationOf(FULL)).toBe(12.5);
  });

  it('empate de bandwidth: a maior área; sem bandwidth conta 0; o tipo pelo mimeType quando o AdaptationSet não diz', () => {
    const m = mpd([
      '<AdaptationSet id="0">' +
        rep('id="x" bandwidth="500" mimeType="video/mp4" width="100" height="100"', xmlUrl('pequeno')) +
        rep('id="y" bandwidth="500" mimeType="video/mp4" width="200" height="200"', xmlUrl('grande')) +
        rep('id="z" mimeType="video/mp4" width="999" height="999"', xmlUrl('sem_bw')) +
        rep('id="w" bandwidth="10" mimeType="audio/mp4"', xmlUrl('audio')) +
        '</AdaptationSet>',
    ]);
    expect(dashRepresentationsOf(m)).toEqual({ videoUrl: plainUrl('grande'), audioUrl: plainUrl('audio') });
  });

  it('vídeo sem áudio: audioUrl null; sem vídeo: videoUrl null', () => {
    expect(dashRepresentationsOf(mpd([videoSet(rep('bandwidth="1" mimeType="video/mp4"', xmlUrl('v')))]))).toEqual({ videoUrl: plainUrl('v'), audioUrl: null });
    expect(dashRepresentationsOf(mpd([audioSet(rep('bandwidth="1" mimeType="audio/mp4"', xmlUrl('a')))]))).toEqual({ videoUrl: null, audioUrl: plainUrl('a') });
  });

  it('representação sem BaseURL, BaseURL que não é https, entidade desconhecida ou tipo desconhecido: fica de fora', () => {
    const m = mpd([
      videoSet(
        rep('bandwidth="9000" mimeType="video/mp4"', null),
        rep('bandwidth="8000" mimeType="video/mp4"', 'http://inseguro.example/v.mp4'),
        rep('bandwidth="7000" mimeType="video/mp4"', CDN + 'v.mp4?a=1&bogus;b=2'),
        rep('bandwidth="6000" mimeType="video/mp4"', 'javascript:alert(1)'),
        rep('bandwidth="10" mimeType="video/mp4"', xmlUrl('valida')),
      ),
      '<AdaptationSet contentType="text">' + rep('bandwidth="99999" mimeType="text/vtt"', xmlUrl('legenda')) + '</AdaptationSet>',
    ]);
    expect(dashRepresentationsOf(m)).toEqual({ videoUrl: plainUrl('valida'), audioUrl: null });
  });

  it('ausente, não texto, lixo, XML cortado ou além do teto: nulls, sem lançar', () => {
    const none = { videoUrl: null, audioUrl: null };
    for (const bad of [null, undefined, 12, {}, [], '', 'lixo', '<MPD', '<AdaptationSet contentType="video"><Representation', mpd([])]) {
      expect(dashRepresentationsOf(bad)).toEqual(none);
    }
    // Cortado no meio do segundo AdaptationSet: o que veio inteiro vale.
    expect(dashRepresentationsOf(FULL.slice(0, FULL.indexOf('id="a2"')))).toEqual({ videoUrl: plainUrl('v720'), audioUrl: plainUrl('a48') });
    // RepresentationIndex não é Representation.
    expect(dashRepresentationsOf(mpd([videoSet('<RepresentationIndex sourceURL="x"/>' + rep('bandwidth="1" mimeType="video/mp4"', xmlUrl('v')))]))).toEqual({ videoUrl: plainUrl('v'), audioUrl: null });
    expect(dashRepresentationsOf(' '.repeat(DASH_MAX_CHARS) + FULL)).toEqual(none);
  });
});

describe('parser: URLs DASH no post e no filho de carrossel', () => {
  it('vídeo do post: dashVideoUrl e dashAudioUrl do manifesto; sem manifesto, null', () => {
    const j = fx('media-info');
    const item = j.data.xdt_api__v1__media__shortcode__web_info.items[0];
    item.video_dash_manifest = FULL;
    const r = parseMediaInfo(j);
    expect(r.warnings).toEqual([]);
    expect(r.value!.media).toMatchObject({ kind: 'video', dashVideoUrl: plainUrl('v720'), dashAudioUrl: plainUrl('a96') });
    item.video_dash_manifest = null;
    expect(parseMediaInfo(j).value!.media).toMatchObject({ dashVideoUrl: null, dashAudioUrl: null });
    // Imagem: o manifesto nem é lido.
    item.video_dash_manifest = FULL;
    item.media_type = 1;
    expect(parseMediaInfo(j).value!.media).toMatchObject({ kind: 'image', dashVideoUrl: null, dashAudioUrl: null });
  });

  it('filhos do carrossel: o de vídeo traz as URLs do seu manifesto; o de imagem, null; manifesto de tipo errado é aviso', () => {
    const j = fx('media-info');
    const item = j.data.xdt_api__v1__media__shortcode__web_info.items[0];
    const child = (n: number, type: number, extra: J = {}): J => ({
      id: '300000000000000009' + n + '_1000000001', pk: '300000000000000009' + n, media_type: type, original_width: 720, original_height: 1280,
      image_versions2: { candidates: [{ url: 'https://cdn.example/filho' + n + '.jpg', width: 720, height: 1280 }] },
      video_versions: type === 2 ? [{ type: 101, url: 'https://cdn.example/filho' + n + '.mp4', width: 720, height: 1280 }] : null,
      ...extra,
    });
    item.media_type = 8;
    item.product_type = 'carousel_container';
    item.video_versions = null;
    item.video_dash_manifest = null;
    item.carousel_media_count = 3;
    item.carousel_media = [child(1, 1, { video_dash_manifest: null }), child(2, 2, { video_dash_manifest: FULL }), child(3, 2)];
    const r = parseMediaInfo(j);
    expect(r.warnings).toEqual([]);
    const kids = r.value!.media.children;
    expect(kids.map((c) => [c.kind, c.dashVideoUrl, c.dashAudioUrl])).toEqual([
      ['image', null, null], ['video', plainUrl('v720'), plainUrl('a96')], ['video', null, null],
    ]);
    expect(r.value!.media).toMatchObject({ kind: 'carousel', dashVideoUrl: null, dashAudioUrl: null });
    item.carousel_media[2].video_dash_manifest = 7;
    expect(parseMediaInfo(j).warnings).toEqual([
      { path: 'data.xdt_api__v1__media__shortcode__web_info.items[0].carousel_media[2].video_dash_manifest', expected: 'string|null', got: 'integer' },
    ]);
  });
});

describe('URLs do CDN: expiração e hosts', () => {
  it('cdnExpiry lê oe (hexa, epoch em s); sem oe, oe fora do formato ou URL inválida = null', () => {
    expect(cdnExpiry(plainUrl('v'))).toBe(0x6a000000);
    expect(cdnExpiry(CDN + 'x.jpg?oe=6A1B2C3D&oh=1')).toBe(0x6a1b2c3d);
    expect(cdnExpiry(CDN + 'x.jpg?oe=6a1b2c3d')).toBe(0x6a1b2c3d);
    for (const bad of [CDN + 'x.jpg', CDN + 'x.jpg?oe=', CDN + 'x.jpg?oe=zz', CDN + 'x.jpg?oe=0', CDN + 'x.jpg?oe=1234567890abcdef', 'não é url', '']) {
      expect(cdnExpiry(bad)).toBeNull();
    }
  });

  it('isCdnExpired: oe até agora + margem = vencida; sem oe, não se sabe (false)', () => {
    const oe = 0x6a000000;
    const url = CDN + 'x.mp4?oe=' + oe.toString(16);
    expect(isCdnExpired(url, oe * 1000 - CDN_EXPIRY_MARGIN_MS - 1)).toBe(false);
    expect(isCdnExpired(url, oe * 1000 - CDN_EXPIRY_MARGIN_MS)).toBe(true);
    expect(isCdnExpired(url, oe * 1000 + 1)).toBe(true);
    expect(isCdnExpired(url, oe * 1000 - 10, 0)).toBe(false);
    expect(isCdnExpired(CDN + 'x.mp4', Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it('hosts aceitos: subdomínios de fbcdn.net e cdninstagram.com, só https e porta padrão', () => {
    expect(CDN_HOST_SUFFIXES).toEqual(['.fbcdn.net', '.cdninstagram.com']);
    expect(isCdnHost('instagram.fxyz1-1.fna.fbcdn.net')).toBe(true);
    expect(isCdnHost('SCONTENT.CDNINSTAGRAM.COM')).toBe(true);
    for (const h of ['fbcdn.net', '.fbcdn.net', 'fbcdn.net.evil.example', 'evilfbcdn.net', 'www.instagram.com', '127.0.0.1']) expect(isCdnHost(h)).toBe(false);
    expect(isCdnUrl(plainUrl('v'))).toBe(true);
    expect(isCdnUrl(plainUrl('v').replace('https:', 'http:'))).toBe(false);
    expect(isCdnUrl('https://instagram.x.fna.fbcdn.net:8443/v.mp4')).toBe(false);
    expect(isCdnUrl('https://user:pw@instagram.x.fna.fbcdn.net/v.mp4')).toBe(false);
    expect(isCdnUrl('https://www.instagram.com/p/EXEMPLO/')).toBe(false);
    expect(isCdnUrl('lixo')).toBe(false);
  });

  it('constantes do download', () => {
    expect(DOWNLOAD_CONCURRENCY).toBe(2);
    expect(DOWNLOAD_TYPES).toEqual(['video', 'images', 'thumb', 'audio']);
    expect(DOWNLOAD_DEFAULT_TYPES).toEqual(['video', 'images', 'thumb']);
  });
});

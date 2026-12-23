// Post avulso (sessão 2.3): comentários embutidos (comments_media), duração pelo manifesto DASH, entrada de get_post
// (URL ou shortcode) e os schemas do método post_get. Fixtures com a forma observada e os valores inventados.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ErrorCode, MCP_POST_TOOL_INPUT, POST_CACHE_MAX_AGE_MS, POST_COMMENTS_MAX, POST_MAX_URLS, postGetParamsSchema, postGetResultSchema,
  VIEWS_MAX_AGE_MS, VIEWS_MAX_SCROLLS, postRefFromInput, postShortcodeFromInput, postShortcodesSchema,
} from '../src/index';
import type { NetEntry } from '../src/index';
import { DASH_SCAN_CHARS, IG_FRIENDLY_NAMES, dashDurationOf, igKindOf, parseCommentsMedia, parseMediaInfo, parseNetEntry } from '../src/ig/index';
import { IG_DATA_KEYS, extractEmbeddedData, mightHoldEmbeddedData } from '../src/ig/embedded';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'ig');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fixtures são JSON livre
type J = Record<string, any>;
const fx = (name: string): J => JSON.parse(readFileSync(join(FIXTURES, name + '.json'), 'utf8')) as J;
const CM = 'data.comments_media';

function preloader(data: unknown, query: string): unknown[] {
  return ['RelayPrefetchedStreamCache', 'next', [], ['adp_' + query + 'RelayPreloader_1a2b', { __bbox: { complete: true, result: { data, extensions: {} } } }]];
}
function block(...preloaders: unknown[][]): string {
  return JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: preloaders } }]]] });
}
function entry(kind: NetEntry['kind'], body: unknown, extra: Partial<NetEntry> = {}): NetEntry {
  return {
    seq: 1, kind, method: kind === 'embedded' ? 'GET' : 'POST', url: kind === 'embedded' ? 'https://www.instagram.com/p/EXEMPLO05/' : 'https://www.instagram.com/graphql/query',
    status: 200, startedAt: 1, endedAt: 1, body: JSON.stringify(body), ...extra,
  };
}

describe('comentários embutidos (comments_media)', () => {
  it('parseCommentsMedia: id da mídia, comentários de primeiro nível (sem nome nem privado), cursor e há mais', () => {
    const r = parseCommentsMedia({ data: fx('comments-media') });
    expect(r.warnings).toEqual([]);
    const v = r.value!;
    expect(v.mediaId).toBe('POLARIS_3000000000000000005');
    expect(v.nextCursor).toBe('cursor_inventado_comentarios_1');
    expect(v.hasMore).toBe(true);
    expect(v.items).toHaveLength(3);
    expect(v.items[0]).toEqual({
      id: '7000000101', text: 'Comentário embutido inventado 1', createdAt: 1765000401, likeCount: 5, childCommentCount: 2, childPaging: null,
      replies: [], parentId: null,
      user: {
        id: '2000000011', username: 'conta_exemplo_pessoa11', fullName: null, isPrivate: null, isVerified: false, isBusiness: null, accountType: null,
        category: null, biography: null, externalUrl: null, bioLinks: null, followerCount: null, followingCount: null, mediaCount: null,
        clipsCount: null, mutualFollowersCount: null, profilePicUrl: 'https://cdn.example/comentario1.jpg', hdProfilePicUrl: null, friendship: null,
      },
    });
    expect(v.items[1]!.user).toMatchObject({ id: '1000000001', username: 'conta_exemplo', isVerified: true });
  });

  it('parseCommentsMedia: última página sem cursor; campo obrigatório sumido avisa sem o valor; raiz errada = null', () => {
    const last = fx('comments-media');
    last.comments_media.comments_connection.page_info = { end_cursor: null, has_next_page: false, has_previous_page: false, start_cursor: null };
    expect(parseCommentsMedia({ data: last }).value).toMatchObject({ nextCursor: null, hasMore: false });
    const broken = fx('comments-media');
    delete broken.comments_media.id;
    broken.comments_media.comments_connection.edges[0].node.text = 42;
    delete broken.comments_media.comments_connection.edges[1].node.user.username;
    const r = parseCommentsMedia({ data: broken });
    expect(r.value!.mediaId).toBeNull();
    expect(r.value!.items[0]!.text).toBeNull();
    expect(r.warnings).toEqual([
      { path: CM + '.id', expected: 'string', got: 'missing' },
      { path: CM + '.comments_connection.edges[0].node.text', expected: 'string', got: 'integer' },
      { path: CM + '.comments_connection.edges[1].node.user.username', expected: 'string', got: 'missing' },
    ]);
    expect(JSON.stringify(r.warnings)).not.toContain('inventado');
    for (const bad of [null, {}, { data: {} }, { data: { comments_media: { id: 'x' } } }]) expect(parseCommentsMedia(bad).value).toBeNull();
  });

  it('parseNetEntry: entrada embedded com comments_media e a mesma forma pela rede (friendly name) viram commentsMedia', () => {
    const data = fx('comments-media');
    const emb = parseNetEntry(entry('embedded', { data }, { friendlyName: 'PolarisPostCommentsContainerQuery' }));
    expect(emb?.kind).toBe('commentsMedia');
    expect(emb?.kind === 'commentsMedia' && emb.result.value?.items.length).toBe(3);
    expect(IG_FRIENDLY_NAMES.PolarisPostCommentsContainerQuery).toBe('commentsMedia');
    expect(IG_DATA_KEYS.comments_media).toBe('commentsMedia');
    const net = parseNetEntry(entry('fetch', { data }, { friendlyName: 'PolarisPostCommentsContainerQuery' }));
    expect(net?.kind).toBe('commentsMedia');
    // GraphQL sem friendly name conhecido: pela chave de data.
    expect(parseNetEntry(entry('fetch', { data }))?.kind).toBe('commentsMedia');
    expect(igKindOf({ url: 'https://www.instagram.com/api/graphql', friendlyName: 'PolarisPostCommentsContainerQuery' })).toBe('commentsMedia');
  });

  it('extractEmbeddedData: o post e a primeira página de comentários da mesma carga, na ordem; o filtro barato exige __bbox', () => {
    const post = fx('embedded-post');
    const comments = fx('comments-media');
    const got = extractEmbeddedData(block(preloader(post, 'PolarisPostRootQuery'), preloader(comments, 'PolarisPostCommentsContainerQuery')));
    expect(got).toEqual([{ data: post, queryName: 'PolarisPostRootQuery' }, { data: comments, queryName: 'PolarisPostCommentsContainerQuery' }]);
    // A chave sozinha (sem __bbox), ou o nome dentro de um texto, não passa do filtro nem vira entrada.
    expect(mightHoldEmbeddedData(JSON.stringify({ comments_media: {} }))).toBe(false);
    expect(extractEmbeddedData(block(['adp_XRelayPreloader_1', { texto: '"comments_media"', __bbox: { require: [] } }]))).toEqual([]);
    expect(extractEmbeddedData(JSON.stringify({ __bbox: { require: [{ comments_media: { id: 'x' } }] } }))).toEqual([]);
  });
});

describe('duração pelo manifesto DASH (video_dash_manifest)', () => {
  const mpd = (dur: string) => '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.500S" type="static" mediaPresentationDuration="' + dur + '" profiles="x"><Period/></MPD>';

  it('lê PT…H…M…S do elemento MPD em segundos', () => {
    expect(dashDurationOf(mpd('PT15.533S'))).toBe(15.533);
    expect(dashDurationOf(mpd('PT1M2.5S'))).toBe(62.5);
    expect(dashDurationOf(mpd('PT1H0M3S'))).toBe(3603);
    expect(dashDurationOf(mpd('PT2M'))).toBe(120);
  });

  it('ausente, inválido, zero, fora do MPD, além do começo do texto ou não texto: null, sem lançar', () => {
    for (const bad of [null, undefined, 42, {}, '', 'x', mpd('PT'), mpd('P1D'), mpd('PT0S'), mpd('PTxS'), mpd('-PT5S'), '<Period mediaPresentationDuration="PT5S"/>']) {
      expect(dashDurationOf(bad)).toBeNull();
    }
    expect(dashDurationOf(' '.repeat(DASH_SCAN_CHARS) + mpd('PT5S'))).toBeNull();
    expect(dashDurationOf(mpd('PT9999999H'))).toBeNull();
  });

  it('readPost: vídeo sem video_duration usa o manifesto; com video_duration, ele vale; imagem nunca', () => {
    const j = fx('media-info');
    const item = j.data.xdt_api__v1__media__shortcode__web_info.items[0];
    item.video_dash_manifest = mpd('PT21.2S');
    delete item.video_duration;
    const r = parseMediaInfo(j);
    expect(r.warnings).toEqual([]);
    expect(r.value!.videoDuration).toBe(21.2);
    item.video_duration = 20;
    expect(parseMediaInfo(j).value!.videoDuration).toBe(20);
    item.video_duration = null;
    item.media_type = 1;
    expect(parseMediaInfo(j).value!.videoDuration).toBeNull();
    item.media_type = 2;
    item.video_dash_manifest = 12;
    const bad = parseMediaInfo(j);
    expect(bad.value!.videoDuration).toBeNull();
    expect(bad.warnings).toEqual([{ path: 'data.xdt_api__v1__media__shortcode__web_info.items[0].video_dash_manifest', expected: 'string|null', got: 'integer' }]);
  });
});

describe('entrada de get_post: URL ou shortcode', () => {
  it('postRefFromInput: /p/, /reel/, /reels/, /<handle>/p/ e /<handle>/reel/, com ou sem www, esquema, query e barra final; shortcode puro', () => {
    const cases: [string, { kind: 'post' | 'reel'; shortcode: string }][] = [
      ['https://www.instagram.com/p/EXEMPLO05/', { kind: 'post', shortcode: 'EXEMPLO05' }],
      ['https://www.instagram.com/p/EXEMPLO05', { kind: 'post', shortcode: 'EXEMPLO05' }],
      ['instagram.com/p/Ex-emplo_5/?img_index=2#x', { kind: 'post', shortcode: 'Ex-emplo_5' }],
      ['http://www.instagram.com/reel/EXEMPLOCF1/?igsh=inventado', { kind: 'reel', shortcode: 'EXEMPLOCF1' }],
      ['https://www.instagram.com/reels/EXEMPLOCF1/', { kind: 'reel', shortcode: 'EXEMPLOCF1' }],
      ['https://www.instagram.com/conta_exemplo/p/EXEMPLO04/', { kind: 'post', shortcode: 'EXEMPLO04' }],
      ['www.instagram.com/conta.exemplo/reel/EXEMPLO06/', { kind: 'reel', shortcode: 'EXEMPLO06' }],
      ['  EXEMPLO07  ', { kind: 'post', shortcode: 'EXEMPLO07' }],
    ];
    for (const [input, want] of cases) expect(postRefFromInput(input), input).toEqual(want);
    expect(postShortcodeFromInput('https://www.instagram.com/reel/EXEMPLOCF1/')).toBe('EXEMPLOCF1');
  });

  it('postRefFromInput: perfil, outra rota, comentário, outro site, porta, usuário na URL, caracteres fora do shortcode = null', () => {
    for (const bad of [
      '', '   ', '@conta_exemplo', 'https://www.instagram.com/conta_exemplo/', 'https://www.instagram.com/p/', 'https://www.instagram.com/reels/',
      'https://www.instagram.com/p/EXEMPLO05/c/123/', 'https://www.instagram.com/p/EXEMPLO05/comments/', 'https://www.instagram.com/explore/p/EXEMPLO05/',
      'https://www.instagram.com/stories/conta_exemplo/123/', 'https://evil.example/p/EXEMPLO05/', 'https://www.instagram.com.evil.example/p/EXEMPLO05/',
      'https://www.instagram.com:8443/p/EXEMPLO05/', 'https://user:senha@www.instagram.com/p/EXEMPLO05/', 'https://www.instagram.com/p/EX%41MPLO/',
      'https://www.instagram.com/tv/EXEMPLO05/', 'EXEMPLO 05', 'EXEMPLO05/', 'x'.repeat(65), 'https://www.instagram.com/' + 'a'.repeat(31) + '/p/EXEMPLO05/',
    ]) expect(postRefFromInput(bad), bad).toBeNull();
    expect(postShortcodeFromInput(42 as unknown as string)).toBeNull();
  });
});

describe('post_get e get_post: schemas', () => {
  it('lista de shortcodes: sem repetição e na ordem (diferencia maiúsculas); 1 a 30; inválido recusa', () => {
    expect(postShortcodesSchema.parse(['EXEMPLO02', 'EXEMPLO01', 'EXEMPLO02', 'exemplo02'])).toEqual(['EXEMPLO02', 'EXEMPLO01', 'exemplo02']);
    for (const bad of [[], ['https://www.instagram.com/p/EXEMPLO01/'], ['EX EMPLO'], Array.from({ length: POST_MAX_URLS + 1 }, (_, i) => 'EXEMPLO' + i)]) {
      expect(postShortcodesSchema.safeParse(bad).success).toBe(false);
    }
    expect(POST_MAX_URLS).toBe(30);
    expect(POST_CACHE_MAX_AGE_MS).toBe(6 * 3_600_000);
    expect(VIEWS_MAX_AGE_MS).toBe(24 * 3_600_000);
    expect(VIEWS_MAX_SCROLLS).toBe(100);
  });

  it('post_get: params estritos, comments de 0 a 10; o resultado com estados e o post sem URL de CDN', () => {
    expect(postGetParamsSchema.parse({ shortcodes: ['EXEMPLO01'], comments: POST_COMMENTS_MAX })).toEqual({ shortcodes: ['EXEMPLO01'], comments: 10 });
    for (const bad of [{ shortcodes: ['EXEMPLO01'], comments: 11 }, { shortcodes: ['EXEMPLO01'], comments: -1 }, { shortcodes: ['EXEMPLO01'], extra: 1 }, {}]) {
      expect(postGetParamsSchema.safeParse(bad).success).toBe(false);
    }
    const post = {
      id: '3000000000000000005_1000000001', shortcode: 'EXEMPLO05', type: 'carousel', productType: 'carousel_container', takenAt: 1765000005, takenAtEstimated: false,
      caption: 'Carrossel inventado', hashtags: [], mentions: [], videoDuration: null, views: null, viewsReadAt: null, playCount: null, viewCount: null, likes: 2,
      comments: 1, shares: null, music: null, isPinned: null, isPaidPartnership: false, mediaCount: 1, childrenMissing: false,
      owner: { id: '1000000001', username: 'conta_exemplo', fullName: 'Conta Exemplo', isVerified: true }, coauthors: [], location: null,
      children: [{ position: 0, type: 'image', width: 1080, height: 1080, hasImage: true, hasVideo: false }],
      commentSample: [{ id: '7000000101', username: 'conta_exemplo_pessoa11', text: 'x', likes: 5, createdAt: 1765000401, replies: 2, byOwner: false }],
      commentsRead: true,
    };
    const ok = postGetResultSchema.safeParse({ posts: [{ shortcode: 'EXEMPLO05', status: 'fresh', code: null, readAt: 1, post }, { shortcode: 'X', status: 'missing', code: null, readAt: null, post: null }] });
    expect(ok.success).toBe(true);
    expect(postGetResultSchema.safeParse({ posts: [{ shortcode: 'X', status: 'velho', code: null, readAt: null, post: null }] }).success).toBe(false);
    expect(ErrorCode.POST_UNAVAILABLE).toBe('POST_UNAVAILABLE');
  });

  it('get_post: entrada larga (um ou uma lista; o MCP valida)', () => {
    expect(Object.keys(MCP_POST_TOOL_INPUT)).toEqual(['urls', 'refresh', 'comments', 'wait_s', 'views']);
    expect(MCP_POST_TOOL_INPUT.views.safeParse(true).success).toBe(true);
    expect(MCP_POST_TOOL_INPUT.urls.safeParse('EXEMPLO01').success).toBe(true);
    expect(MCP_POST_TOOL_INPUT.urls.safeParse(['a', 'b']).success).toBe(true);
    expect(MCP_POST_TOOL_INPUT.comments.safeParse(99).success).toBe(true);
  });
});

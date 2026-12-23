// JSON embutido no HTML (sessão 1.6): extrator do bloco <script type="application/json"> e conferência do data.viewer.
// Blocos inventados: a estrutura require/__bbox observada (padrão Meta) em volta das fixtures embedded-post e embedded-reels,
// que têm a forma real e os valores inventados. Nenhum dado real do Instagram.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { netEntrySchema } from '../src/index';
import type { NetEntry } from '../src/index';
import { CAPTURE_MAX_BODY_CHARS, EMBEDDED_MAX_BLOCK_CHARS, VIEWER_SCAN_MAX_CHARS } from '../src/constants';
import { IG_DATA_KEYS as REGISTRY_KEYS, parseNetEntry } from '../src/ig/index';
import { IG_DATA_KEYS, extractEmbeddedData, hasKnownDataKey, mightHoldEmbeddedData } from '../src/ig/embedded';
import { viewerIdOfBody, viewerIdOfData } from '../src/ig/viewer';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'ig');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fixtures são JSON livre
type J = Record<string, any>;
const fx = (name: string): J => JSON.parse(readFileSync(join(FIXTURES, name + '.json'), 'utf8')) as J;

/** Um preloader do RelayPrefetchedStreamCache: ["adp_<Consulta>RelayPreloader_<id>", {"__bbox":{"result":{"data":...}}}]. */
function preloader(data: unknown, query = 'PolarisPostRootQuery', id = '1a2b3c'): unknown[] {
  return ['RelayPrefetchedStreamCache', 'next', [], ['adp_' + query + 'RelayPreloader_' + id, { __bbox: { complete: true, result: { data, extensions: { is_final: true } } } }]];
}

/** O texto de um bloco: {"require":[["ScheduledServerJS","handle",null,[{"__bbox":{"require":[...preloaders]}}]]]}. */
function block(...preloaders: unknown[][]): string {
  return JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: preloaders } }]]] });
}

const PAGE = 'https://www.instagram.com/p/EXEMPLO05/';
function embeddedEntry(data: unknown, friendlyName?: string): NetEntry {
  return {
    seq: 1,
    kind: 'embedded',
    method: 'GET',
    url: PAGE,
    status: 200,
    ...(friendlyName !== undefined ? { friendlyName } : {}),
    startedAt: 1_000,
    endedAt: 1_000,
    body: JSON.stringify({ data }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('embutido: extrator do bloco (ig/embedded)', () => {
  it('embutido: acha o post (mediaInfo) com o nome da consulta do preloader', () => {
    const post = fx('embedded-post');
    const got = extractEmbeddedData(block(preloader(post, 'PolarisPostRootQuery')));
    expect(got).toEqual([{ data: post, queryName: 'PolarisPostRootQuery' }]);
  });

  it('embutido: acha o feed de reels (clipsFeed) com o nome da consulta, na ordem do documento', () => {
    const reels = fx('embedded-reels');
    const post = fx('embedded-post');
    const text = block(
      preloader({ xdt_api__v1__profile_timeline: { items: [] } }, 'PolarisDesktopPostPageRelatedMediaGridQuery'),
      preloader(reels, 'PolarisClipsTabDesktopContainerQuery'),
      preloader(post, 'PolarisPostRootQuery'),
    );
    const got = extractEmbeddedData(text);
    expect(got.map((e) => e.queryName)).toEqual(['PolarisClipsTabDesktopContainerQuery', 'PolarisPostRootQuery']);
    expect(got[0]!.data).toEqual(reels);
  });

  it('embutido: blocos de ruído (sem __bbox ou sem chave conhecida) nem chegam ao JSON.parse', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const noise = [
      '{"require":[["Bootloader","handlePayload",[],[{"consistency":{"rev":1}}]]]}',
      block(preloader({ xdt_api__v1__profile_timeline: {} }, 'PolarisDesktopPostPageRelatedMediaGridQuery')),
      '{"xdt_api__v1__media__shortcode__web_info":{}}',
      '',
    ];
    for (const t of noise) expect(extractEmbeddedData(t)).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
    expect(mightHoldEmbeddedData(block(preloader(fx('embedded-post'))))).toBe(true);
  });

  it('embutido: JSON malformado, valor que não é texto e bloco grande demais são pulados sem lançar', () => {
    const good = block(preloader(fx('embedded-post')));
    expect(extractEmbeddedData(good.slice(0, -5))).toEqual([]);
    for (const bad of [null, undefined, 1, {}, [], 'x']) expect(extractEmbeddedData(bad)).toEqual([]);
    expect(extractEmbeddedData(good, { maxChars: good.length - 1 })).toEqual([]);
    expect(extractEmbeddedData(good, { maxChars: good.length })).toHaveLength(1);
    const huge = good + ' '.repeat(EMBEDDED_MAX_BLOCK_CHARS);
    expect(extractEmbeddedData(huge)).toEqual([]);
  });

  it('embutido: chave conhecida fora de __bbox.result.data, ou data que é lista, não vira entrada', () => {
    const asText = block(['adp_XRelayPreloader_1', { texto: 'xdt_api__v1__media__shortcode__web_info', __bbox: { require: [] } }]);
    const loose = JSON.stringify({ require: [{ __bbox: { require: [{ xdt_api__v1__media__shortcode__web_info: { items: [] } }] } }] });
    const listData = block(['adp_XRelayPreloader_1', { __bbox: { result: { data: [{ xdt_api__v1__media__shortcode__web_info: {} }] } } }]);
    for (const t of [asText, loose, listData]) expect(extractEmbeddedData(t)).toEqual([]);
    expect(hasKnownDataKey({ xdt_api__v1__media__shortcode__web_info: {} })).toBe(true);
    expect(hasKnownDataKey({ outra: 1 })).toBe(false);
    expect(hasKnownDataKey(Object.create({ xdt_api__v1__media__shortcode__web_info: {} }))).toBe(false);
  });

  it('embutido: o data de __bbox.result não é percorrido (um __bbox aninhado lá dentro não vira entrada)', () => {
    const post = fx('embedded-post');
    post['xdt_api__v1__media__shortcode__web_info'].items[0].aninhado = { __bbox: { result: { data: fx('embedded-reels') } } };
    const got = extractEmbeddedData(block(preloader(post)));
    expect(got).toHaveLength(1);
    expect(Object.keys(got[0]!.data)).toEqual(['xdt_api__v1__media__shortcode__web_info']);
  });

  it('embutido: nome de consulta ausente ou fora do padrão fica de fora (a entrada vale assim mesmo)', () => {
    const post = fx('embedded-post');
    const semNome = block(['RelayPrefetchedStreamCache', 'next', [], [{ __bbox: { result: { data: post } } }]]);
    expect(extractEmbeddedData(semNome)).toEqual([{ data: post }]);
    const torto = block(['adp_' + 'X'.repeat(200) + 'RelayPreloader_1', { __bbox: { result: { data: post } } }]);
    expect(extractEmbeddedData(torto)).toEqual([{ data: post }]);
    const outroPadrao = block(['qualquer coisa <script>', { __bbox: { result: { data: post } } }]);
    expect(extractEmbeddedData(outroPadrao)).toEqual([{ data: post }]);
  });

  it('embutido: tetos de profundidade, de nós e de entradas', () => {
    const post = fx('embedded-post');
    const text = block(preloader(post, 'A'), preloader(fx('embedded-reels'), 'B'), preloader(post, 'C'));
    expect(extractEmbeddedData(text)).toHaveLength(3);
    expect(extractEmbeddedData(text, { maxEntries: 2 }).map((e) => e.queryName)).toEqual(['A', 'B']);
    expect(extractEmbeddedData(text, { maxDepth: 3 })).toEqual([]);
    expect(extractEmbeddedData(text, { maxNodes: 5 })).toEqual([]);
    // Aninhamento absurdo antes do __bbox: para no teto, sem estourar a pilha.
    const inner = JSON.stringify({ __bbox: { result: { data: post } } });
    const deep = '{"require":' + '['.repeat(5_000) + inner + ']'.repeat(5_000) + '}';
    expect(extractEmbeddedData(deep)).toEqual([]);
    expect(extractEmbeddedData(deep, { maxDepth: 6_000 })).toHaveLength(1);
  });

  it('embutido: registry e extrator usam a mesma lista de chaves', () => {
    expect(REGISTRY_KEYS).toBe(IG_DATA_KEYS);
  });
});

describe('embutido: a entrada no buffer e os parsers', () => {
  it('embutido: parseNetEntry na entrada embedded do post dá o post certo, sem aviso de formato', () => {
    const [found] = extractEmbeddedData(block(preloader(fx('embedded-post'))));
    const entry = embeddedEntry(found!.data, found!.queryName);
    expect(netEntrySchema.safeParse(entry).success).toBe(true);
    const parsed = parseNetEntry(entry);
    expect(parsed).toMatchObject({ kind: 'mediaInfo', result: { warnings: [], value: { shortcode: 'EXEMPLO05', media: { kind: 'carousel' } } } });
  });

  it('embutido: parseNetEntry na entrada embedded do feed de reels dá o feed, sem aviso de formato', () => {
    const [found] = extractEmbeddedData(block(preloader(fx('embedded-reels'), 'PolarisClipsTabDesktopContainerQuery')));
    const parsed = parseNetEntry(embeddedEntry(found!.data, found!.queryName));
    expect(parsed).toMatchObject({ kind: 'clipsFeed', result: { warnings: [], value: { nextCursor: 'cursor_inventado_feed0', hasMore: true } } });
  });

  it('embutido: entrada embedded sem chave conhecida ou com corpo ilegível = null; o mesmo corpo como fetch não vira post', () => {
    expect(parseNetEntry(embeddedEntry({ outra: {} }))).toBeNull();
    expect(parseNetEntry({ ...embeddedEntry({}), body: '{quebrado' })).toBeNull();
    expect(parseNetEntry({ ...embeddedEntry({}), body: '[1,2]' })).toBeNull();
    // Como resposta de rede numa URL de página (não GraphQL), o registry não reconhece: só kind embedded vai ao parseEmbedded.
    expect(parseNetEntry({ ...embeddedEntry(fx('embedded-post')), kind: 'fetch' })).toBeNull();
  });

  it('embutido: o schema do protocolo aceita kind embedded e recusa corpo acima do teto', () => {
    expect(netEntrySchema.safeParse(embeddedEntry({ a: 1 })).success).toBe(true);
    expect(netEntrySchema.safeParse({ ...embeddedEntry({}), body: 'x'.repeat(CAPTURE_MAX_BODY_CHARS + 1) }).success).toBe(false);
    expect(netEntrySchema.safeParse({ ...embeddedEntry({}), kind: 'html' }).success).toBe(false);
  });
});

describe('conta ativa: data.viewer (ig/viewer)', () => {
  const profile = fx('profile-page');
  it('conta ativa: lê data.viewer.user.id da resposta do perfil (fixture inventada)', () => {
    expect(viewerIdOfBody(JSON.stringify(profile))).toBe('1000000099');
    expect(viewerIdOfBody('for (;;);' + JSON.stringify(profile))).toBe('1000000099');
    expect(viewerIdOfData(profile['data'])).toBe('1000000099');
  });

  it('conta ativa: id ou pk, em texto ou número; divergentes ou fora do padrão = null', () => {
    const body = (user: unknown) => JSON.stringify({ data: { viewer: { user } } });
    expect(viewerIdOfBody(body({ pk: '42' }))).toBe('42');
    expect(viewerIdOfBody(body({ id: 42, pk: '42' }))).toBe('42');
    expect(viewerIdOfBody(body({ id: '41', pk: '42' }))).toBeNull();
    // Só o id, sem pk: é outro número da mesma conta (PolarisViewerSettingsQuery, ao abrir uma conversa), não o do cookie.
    expect(viewerIdOfBody(body({ id: '70000000000000001' }))).toBeNull();
    expect(viewerIdOfBody(body({ pk: 'abc' }))).toBeNull();
    expect(viewerIdOfBody(body({ id: -1 }))).toBeNull();
    expect(viewerIdOfBody(body({ id: 1.5 }))).toBeNull();
    expect(viewerIdOfBody(body({ id: 2 ** 60 }))).toBeNull();
    expect(viewerIdOfBody(body(null))).toBeNull();
  });

  it('conta ativa: corpo sem a chave viewer, grande demais ou ilegível não é examinado; partes por linha são lidas', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(viewerIdOfBody('{"data":{"x":{"can_viewer_reshare":true}}}')).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    const big = JSON.stringify({ data: { viewer: { user: { pk: '7' } }, pad: 'x'.repeat(VIEWER_SCAN_MAX_CHARS) } });
    expect(viewerIdOfBody(big)).toBeNull();
    expect(viewerIdOfBody('{"data":{"viewer":')).toBeNull();
    const parts = '{"data":{"outra":1}}\n{"data":{"viewer":{"user":{"pk":"8"}}}}\n';
    expect(viewerIdOfBody(parts)).toBe('8');
    for (const bad of [null, 1, {}, undefined]) expect(viewerIdOfBody(bad)).toBeNull();
    // viewer aninhado (não em data.viewer) não conta.
    expect(viewerIdOfBody(JSON.stringify({ data: { x: { viewer: { user: { id: '9' } } } } }))).toBeNull();
  });
});

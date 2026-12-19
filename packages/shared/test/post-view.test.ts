import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { childrenMissing, parseClipsFeed, parseUserClips, parseUserTimeline, postTypeOf, viewsOf } from '../src/ig/index';
import type { Post } from '../src/ig/index';

// Fixtures da sessão 1.3 (forma real, valores inventados).
const FIXTURES = join(import.meta.dirname, 'fixtures', 'ig');
const fx = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name + '.json'), 'utf8'));

const timeline = (): Post[] => parseUserTimeline(fx('user-timeline')).value!.items;
const byCode = (posts: Post[], code: string): Post => posts.find((p) => p.shortcode === code)!;

describe('postTypeOf: o tipo do map_ig do video-script', () => {
  it('imagem, vídeo (reel) e carrossel da grade', () => {
    const t = timeline();
    expect(postTypeOf(byCode(t, 'EXEMPLO01'))).toBe('image');
    expect(postTypeOf(byCode(t, 'EXEMPLO02'))).toBe('reel');
    expect(postTypeOf(byCode(t, 'EXEMPLO03'))).toBe('carousel');
  });

  it('aba de reels: reel; tipo desconhecido (media_type fora de 1|2|8) conta como imagem', () => {
    for (const p of parseUserClips(fx('user-clips')).value!.items) expect(postTypeOf(p)).toBe('reel');
    const p = byCode(timeline(), 'EXEMPLO02');
    expect(postTypeOf({ ...p, media: { ...p.media, kind: null } })).toBe('image');
  });
});

describe('viewsOf: play_count, senão view_count, senão combined_view_count', () => {
  it('aba de reels traz play_count; a grade, combined_view_count', () => {
    const clips = parseUserClips(fx('user-clips')).value!.items;
    expect(clips.map(viewsOf)).toEqual(clips.map((p) => p.playCount));
    expect(clips.every((p) => typeof viewsOf(p) === 'number')).toBe(true);
    const reel = byCode(timeline(), 'EXEMPLO02');
    expect(reel.playCount).toBeNull();
    expect(viewsOf(reel)).toBe(reel.combinedViewCount);
    expect(viewsOf(reel)).toBe(5000);
  });

  it('feed de reels traz view_count', () => {
    for (const p of parseClipsFeed(fx('clips-feed')).value!.items) expect(viewsOf(p)).toBe(p.viewCount);
  });

  it('ordem de preferência e null quando nenhuma veio', () => {
    const p = byCode(timeline(), 'EXEMPLO02');
    expect(viewsOf({ ...p, playCount: 1, viewCount: 2, combinedViewCount: 3 })).toBe(1);
    expect(viewsOf({ ...p, playCount: null, viewCount: 2, combinedViewCount: 3 })).toBe(2);
    expect(viewsOf({ ...p, playCount: null, viewCount: null, combinedViewCount: 3 })).toBe(3);
    expect(viewsOf({ ...p, playCount: null, viewCount: null, combinedViewCount: null })).toBeNull();
    // Zero é contagem, não ausência.
    expect(viewsOf({ ...p, playCount: 0, viewCount: 2, combinedViewCount: 3 })).toBe(0);
    expect(viewsOf(byCode(timeline(), 'EXEMPLO01'))).toBeNull();
  });
});

describe('childrenMissing: carrossel incompleto (marcar para get_post)', () => {
  it('carrossel da grade com todos os filhos: false; fora de carrossel: sempre false', () => {
    const t = timeline();
    const c = byCode(t, 'EXEMPLO03');
    expect(c.media.children).toHaveLength(2);
    expect(c.carouselCount).toBe(2);
    expect(childrenMissing(c)).toBe(false);
    expect(childrenMissing(byCode(t, 'EXEMPLO01'))).toBe(false);
    expect(childrenMissing(byCode(t, 'EXEMPLO02'))).toBe(false);
    const img = byCode(t, 'EXEMPLO01');
    expect(childrenMissing({ ...img, carouselCount: 5 })).toBe(false);
  });

  it('sem os filhos na resposta, ou com menos que carousel_count: true', () => {
    const c = byCode(timeline(), 'EXEMPLO03');
    expect(childrenMissing({ ...c, media: { ...c.media, children: [] } })).toBe(true);
    expect(childrenMissing({ ...c, media: { ...c.media, children: [] }, carouselCount: null })).toBe(true);
    expect(childrenMissing({ ...c, media: { ...c.media, children: [c.media.children[0]!] } })).toBe(true);
    expect(childrenMissing({ ...c, carouselCount: 3 })).toBe(true);
    // Sem carousel_count conhecido e com filhos: o que veio é o que há.
    expect(childrenMissing({ ...c, carouselCount: null })).toBe(false);
  });

  it('carrossel sem carousel_media na resposta (parser avisa e deixa os filhos vazios): marcado', () => {
    const j = fx('user-timeline') as { data: { xdt_api__v1__feed__user_timeline_graphql_connection: { edges: { node: Record<string, unknown> }[] } } };
    const node = j.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges.find((e) => e.node.code === 'EXEMPLO03')!.node;
    node.carousel_media = null;
    const r = parseUserTimeline(j);
    expect(r.warnings.map((w) => w.path)).toEqual([expect.stringMatching(/carousel_media$/)]);
    expect(childrenMissing(byCode(r.value!.items, 'EXEMPLO03'))).toBe(true);
  });
});

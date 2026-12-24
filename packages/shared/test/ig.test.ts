import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NetEntry } from '../src/index';
import {
  IG_FRIENDLY_NAMES, MAX_WARNINGS, hashtagsOf, igKindOf, mentionsOf, parseApproxCount, parseChildComments, parseClipsFeed, parseCommentCreate, parseCommentReplies, parseComments, parseCommentsMedia,
  parseCreatedThread, parseDirectInbox, parseDirectSend, parseDirectThread, parseEmbedded, parseFriendships, parseHashtagHeader, parseKeywordSearch, parseLikers, parseMediaInfo, parseNetEntry, parseProfilePage, parseSuggestedUsers,
  parseTopSearch, parseUserClips, parseUserHoverCard, parseUserTagged, parseUserTimeline,
} from '../src/ig/index';
import type { ParseResult, Post, User } from '../src/ig/index';

// Fixtures com a forma das respostas reais (sessão 1.3) e todos os valores inventados.
const FIXTURES = join(import.meta.dirname, 'fixtures', 'ig');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fixtures são JSON livre, mexidas nos testes de variação
type J = Record<string, any>;
const fx = (name: string): J => JSON.parse(readFileSync(join(FIXTURES, name + '.json'), 'utf8')) as J;

const TL = 'data.xdt_api__v1__feed__user_timeline_graphql_connection';
const NULL_USER: User = {
  id: null, username: null, fullName: null, isPrivate: null, isVerified: null, isBusiness: null, accountType: null, category: null,
  biography: null, externalUrl: null, bioLinks: null, followerCount: null, followingCount: null, mediaCount: null, clipsCount: null,
  mutualFollowersCount: null, profilePicUrl: null, hdProfilePicUrl: null, friendship: null,
};
const OWNER: User = {
  ...NULL_USER, id: '1000000001', username: 'conta_exemplo', fullName: 'Conta Exemplo', isPrivate: false, isVerified: true,
  profilePicUrl: 'https://cdn.example/perfil-1000000001.jpg',
};

/** Todos os parsers sobre a sua fixture: a base dos testes de formato. */
const CASES: [string, string, (j: unknown) => ParseResult<unknown>][] = [
  ['parseProfilePage', 'profile-page', parseProfilePage],
  ['parseDirectInbox', 'direct-inbox', parseDirectInbox],
  ['parseDirectInbox (solicitações)', 'direct-requests', parseDirectInbox],
  ['parseUserHoverCard', 'hover-card', parseUserHoverCard],
  ['parseUserTimeline', 'user-timeline', parseUserTimeline],
  ['parseUserClips', 'user-clips', parseUserClips],
  ['parseMediaInfo', 'media-info', parseMediaInfo],
  ['parseClipsFeed', 'clips-feed', parseClipsFeed],
  ['parseKeywordSearch', 'keyword-search', parseKeywordSearch],
  ['parseTopSearch', 'top-search', parseTopSearch],
  ['parseTopSearch (hashtags)', 'top-search-hashtags', parseTopSearch],
  ['parseHashtagHeader', 'hashtag-header', parseHashtagHeader],
  ['parseLikers', 'likers', parseLikers],
  ['parseFriendships (followers)', 'followers', (j) => parseFriendships(j, 'followers')],
  ['parseFriendships (following)', 'following', (j) => parseFriendships(j, 'following')],
  ['parseComments', 'comments', parseComments],
  ['parseChildComments', 'child-comments', parseChildComments],
  ['parseSuggestedUsers', 'suggested-users', parseSuggestedUsers],
  ['parseUserTagged', 'user-tagged', parseUserTagged],
  // A fixture é o data embutido (como embedded-post): o parser recebe { data }.
  ['parseCommentsMedia', 'comments-media', (j) => parseCommentsMedia({ data: j })],
  ['parseCommentReplies', 'comment-replies', parseCommentReplies],
  ['parseDirectThread', 'direct-thread', parseDirectThread],
  ['parseCreatedThread', 'created-thread', parseCreatedThread],
  ['parseDirectSend', 'direct-send', parseDirectSend],
  ['parseCommentCreate', 'comment-create', parseCommentCreate],
];

describe('parsers do Instagram: cada fixture dá o valor esperado e zero avisos', () => {
  it.each(CASES)('%s sobre %s.json: sem avisos e com valor', (_n, name, parse) => {
    const r = parse(fx(name));
    expect(r.warnings).toEqual([]);
    expect(r.value).not.toBeNull();
  });

  it('parseProfilePage: o usuário completo', () => {
    expect(parseProfilePage(fx('profile-page')).value).toEqual({
      id: '1000000001', username: 'conta_exemplo', fullName: 'Conta Exemplo', isPrivate: false, isVerified: true, isBusiness: false,
      accountType: 2, category: 'Criador de conteúdo', biography: 'Bio inventada para teste. Contato: @conta_exemplo_2',
      externalUrl: 'https://example.com/site', bioLinks: [{ url: 'https://example.com/site', title: 'Site inventado' }],
      followerCount: 12345, followingCount: 321, mediaCount: 42, clipsCount: 17, mutualFollowersCount: 0,
      profilePicUrl: 'https://cdn.example/perfil.jpg', hdProfilePicUrl: 'https://cdn.example/perfil-hd.jpg',
      friendship: { following: false, followedBy: false, blocking: false, incomingRequest: false, outgoingRequest: false, isRestricted: false },
    } satisfies User);
  });

  it('parseUserHoverCard: contagens e relação', () => {
    expect(parseUserHoverCard(fx('hover-card')).value).toMatchObject({
      id: '1000000001', username: 'conta_exemplo', followerCount: 12345, followingCount: 321, mediaCount: 42,
      hdProfilePicUrl: 'https://cdn.example/perfil-hd.jpg', friendship: { followedBy: true, following: false },
    });
  });

  it('parseUserTimeline: imagem fixada, reel com música e carrossel com filhos; cursor da próxima página', () => {
    const v = parseUserTimeline(fx('user-timeline')).value!;
    expect(v.nextCursor).toBe('cursor_inventado_1');
    expect(v.hasMore).toBe(true);
    expect(v.items).toHaveLength(3);
    expect(v.items[0]).toEqual({
      id: '3000000000000000001_1000000001', pk: '3000000000000000001', shortcode: 'EXEMPLO01', url: 'https://www.instagram.com/p/EXEMPLO01/',
      productType: 'feed', takenAt: 1765000001, caption: 'Legenda inventada #tag_exemplo #outra_tag com @conta_exemplo_2.',
      hashtags: ['tag_exemplo', 'outra_tag'], mentions: ['conta_exemplo_2'],
      owner: { ...OWNER, friendship: { following: false, followedBy: null, blocking: null, incomingRequest: null, outgoingRequest: null, isRestricted: false } },
      coauthors: [], taggedUsers: [], likeCount: 340, commentCount: 12,
      viewCount: null, playCount: null, combinedViewCount: null, reshareCount: null, repostCount: 0, countsHidden: false,
      viewerHasLiked: false, commentsDisabled: null,
      videoDuration: null, hasAudio: null, music: null, isPaidPartnership: false, isPinned: true, location: null, carouselCount: null,
      media: {
        id: '3000000000000000001_1000000001', kind: 'image', width: 1080, height: 1350,
        imageUrl: 'https://cdn.example/post1-1080.jpg', videoUrl: null, dashVideoUrl: null, dashAudioUrl: null, children: [],
      },
    } satisfies Post);
    expect(v.items[1]).toMatchObject({
      productType: 'clips', videoDuration: 15.5, hasAudio: true, combinedViewCount: 5000, reshareCount: 7, repostCount: 2,
      isPaidPartnership: true, isPinned: false,
      coauthors: [{ ...NULL_USER, id: '2000000007', username: 'conta_exemplo_pessoa7', fullName: 'Pessoa Exemplo 7', isVerified: true, profilePicUrl: 'https://cdn.example/pessoa7.jpg',
        friendship: { following: false, followedBy: false, blocking: false, incomingRequest: false, outgoingRequest: false, isRestricted: false } }],
      taggedUsers: [{ ...NULL_USER, id: '2000000008', username: 'conta_exemplo_pessoa8', fullName: 'Pessoa Exemplo 8', isVerified: false, profilePicUrl: 'https://cdn.example/pessoa8.jpg' }],
      music: { title: 'Música Inventada', artist: 'Artista Exemplo', audioId: '9000000001', original: false },
      media: { kind: 'video', videoUrl: 'https://cdn.example/reel2-720.mp4', imageUrl: 'https://cdn.example/reel2-1080.jpg' },
    });
    expect(v.items[2]).toMatchObject({
      caption: null, hashtags: [], location: { id: '4000000001', name: 'Lugar Inventado' }, carouselCount: 2,
      media: {
        kind: 'carousel', videoUrl: null,
        children: [
          { id: '3000000000000000031_1000000001', kind: 'image', imageUrl: 'https://cdn.example/filho31-1080.jpg', videoUrl: null, children: [] },
          { id: '3000000000000000032_1000000001', kind: 'video', width: 720, height: 1280, videoUrl: 'https://cdn.example/filho32-720.mp4' },
        ],
      },
    });
  });

  it('parseUserClips: forma enxuta (play_count; sem legenda, data, vídeo nem has_liked)', () => {
    const v = parseUserClips(fx('user-clips')).value!;
    expect(v).toMatchObject({ nextCursor: 'cursor_inventado_reels', hasMore: true });
    expect(v.items.map((p) => [p.shortcode, p.playCount, p.isPinned, p.caption, p.takenAt, p.media.videoUrl, p.viewerHasLiked])).toEqual([
      ['EXEMPLORL1', 10000, false, null, null, null, null],
      ['EXEMPLORL2', 20000, false, null, null, null, null],
    ]);
    expect(v.items[0]!.owner!.friendship).toMatchObject({ following: false });
  });

  it('parseUserClips: clips_tab_pinned_user_ids com o dono = fixado (forma suposta: a sondagem só viu listas vazias)', () => {
    const j = fx('user-clips');
    j.data.fetch__XDTUserDict.clips_connection.edges[0].node.media.clips_tab_pinned_user_ids = ['1000000001'];
    const r = parseUserClips(j);
    expect(r.warnings).toEqual([]);
    expect(r.value!.items.map((p) => p.isPinned)).toEqual([true, false]);
  });

  it('parseMediaInfo: post aberto, áudio original, contagens escondidas, menções em minúsculas', () => {
    expect(parseMediaInfo(fx('media-info')).value).toMatchObject({
      shortcode: 'EXEMPLO04', takenAt: 1765000004, likeCount: 0, countsHidden: true, hashtags: ['tag_exemplo'], mentions: ['conta_exemplo_3'],
      music: { title: 'Áudio original', artist: 'conta_exemplo', audioId: '9000000003', original: true },
      owner: { username: 'conta_exemplo', friendship: { following: true, blocking: false, isRestricted: false } },
      coauthors: [], taggedUsers: [{ id: '2000000006', username: 'conta_exemplo_pessoa6' }], viewerHasLiked: false, commentsDisabled: null,
      carouselCount: null, reshareCount: null, repostCount: null,
      media: { kind: 'video', videoUrl: 'https://cdn.example/video4-720.mp4' },
    });
  });

  it('parseClipsFeed: feed de reels com view_count, legenda null aceita', () => {
    const v = parseClipsFeed(fx('clips-feed')).value!;
    expect(v).toMatchObject({ nextCursor: 'cursor_inventado_feed1', hasMore: true });
    expect(v.items.map((p) => [p.shortcode, p.viewCount, p.reshareCount, p.caption === null, p.owner?.username])).toEqual([
      ['EXEMPLOCF1', 1000, 1, false, 'conta_exemplo_2'],
      ['EXEMPLOCF2', 2000, 2, true, 'conta_exemplo_3'],
    ]);
  });

  it('parseSuggestedUsers: as contas na ordem da resposta; lista única, sem cursor; vazia é uma resposta válida', () => {
    const v = parseSuggestedUsers(fx('suggested-users')).value!;
    expect(v).toMatchObject({ nextCursor: null, hasMore: false });
    expect(v.items.map((u) => [u.id, u.username, u.isVerified, u.isPrivate, u.friendship?.following, u.followerCount])).toEqual([
      ['5000000001', 'conta_exemplo_sugerida1', true, false, false, null],
      ['5000000002', 'conta_exemplo_sugerida2', false, false, true, null],
      ['5000000003', 'conta_exemplo_sugerida3', false, true, false, null],
    ]);
    const j = fx('suggested-users');
    j.data.xdt_api__v1__discover__chaining.users = [];
    expect(parseSuggestedUsers(j)).toMatchObject({ value: { items: [] }, warnings: [] });
    // Sem a lista: value null e aviso (nunca "nenhuma sugestão").
    expect(parseSuggestedUsers({ data: { xdt_api__v1__discover__chaining: null } }).value).toBeNull();
    expect(parseSuggestedUsers({ data: { xdt_api__v1__discover__chaining: {} } }).warnings).toHaveLength(1);
  });

  it('parseUserTagged: posts de outras contas, sem data nem views; filhos do carrossel sem tamanho não geram aviso', () => {
    const v = parseUserTagged(fx('user-tagged')).value!;
    expect(v).toMatchObject({ nextCursor: 'cursor_inventado_marcados', hasMore: true });
    expect(v.items.map((p) => [p.shortcode, p.media.kind, p.owner?.username, p.takenAt, p.playCount ?? p.viewCount, p.likeCount, p.videoDuration])).toEqual([
      ['EXEMPLOTG1', 'image', 'conta_exemplo_marcou1', null, null, 100, null],
      ['EXEMPLOTG2', 'video', 'conta_exemplo_marcou2', null, null, 200, 21.5],
      ['EXEMPLOTG3', 'carousel', 'conta_exemplo_marcou3', null, null, 300, null],
    ]);
    expect(v.items[1]!.coauthors.map((u) => u.username)).toEqual(['conta_exemplo_pessoa9']);
    expect(v.items[2]).toMatchObject({ caption: null, carouselCount: 2 });
    expect(v.items[2]!.media.children.map((m) => [m.kind, m.width, m.height])).toEqual([['image', null, null], ['video', null, null]]);
  });

  it('parseNetEntry: sugeridas e marcados pelo friendly name (1ª página e seguintes) e pela chave de data', () => {
    const e = (friendlyName: string | undefined, name: string) => ({ url: 'https://www.instagram.com/api/graphql', body: JSON.stringify(fx(name)), ...(friendlyName ? { friendlyName } : {}) });
    expect(parseNetEntry(e('PolarisProfileSuggestedUsersWithPreloadableQuery', 'suggested-users'))?.kind).toBe('suggested');
    expect(parseNetEntry(e('PolarisProfileTaggedTabContentQuery', 'user-tagged'))?.kind).toBe('tagged');
    expect(parseNetEntry(e('PolarisProfileTaggedTabContentQuery_connection', 'user-tagged'))?.kind).toBe('tagged');
    expect(parseNetEntry(e(undefined, 'suggested-users'))?.kind).toBe('suggested');
    expect(parseNetEntry(e(undefined, 'user-tagged'))?.kind).toBe('tagged');
  });

  it('parseKeywordSearch: itens de todas as edges achatados', () => {
    const v = parseKeywordSearch(fx('keyword-search')).value!;
    expect(v.items.map((p) => [p.shortcode, p.media.kind])).toEqual([
      ['EXEMPLOKW1', 'image'], ['EXEMPLOKW2', 'video'], ['EXEMPLOKW3', 'image'],
    ]);
    expect(v).toMatchObject({ nextCursor: 'cursor_inventado_kw', hasMore: true });
  });

  it('parseTopSearch: usuários em ordem de position, com os seguidores aproximados só do contexto de contagem; lugares só contados', () => {
    const v = parseTopSearch(fx('top-search')).value!;
    expect(v.users.map((x) => [x.position, x.user.id, x.user.username, x.user.isVerified, x.user.hdProfilePicUrl, x.followersApprox])).toEqual([
      [0, '1000000001', 'conta_exemplo_1', true, 'https://cdn.example/perfil1-hd.jpg', 12_300_000],
      // Seguidores em comum: nomeia terceiros, nunca vira número nem sai do parser.
      [1, '1000000002', 'conta_exemplo_2', false, 'https://cdn.example/perfil2-hd.jpg', null],
      [2, '1000000003', 'conta_exemplo_3', false, 'https://cdn.example/perfil3-hd.jpg', 381_000],
    ]);
    expect(JSON.stringify(v)).not.toContain('Seguido por');
    expect(JSON.stringify(v)).not.toContain('seguidores');
    expect(v).toMatchObject({ hashtags: [], hashtagCount: 0, placeCount: 0 });
    // Fora de ordem na resposta: sai em ordem de position.
    const j = fx('top-search');
    j.data.xdt_api__v1__fbsearch__topsearch_connection.users.reverse();
    expect(parseTopSearch(j).value!.users.map((x) => x.position)).toEqual([0, 1, 2]);
  });

  it('parseTopSearch com "#": hashtags com nome (sem #) e media_count; o id numérico (impreciso) não é lido', () => {
    const r = parseTopSearch(fx('top-search-hashtags'));
    expect(r.warnings).toEqual([]);
    expect(r.value).toEqual({
      users: [],
      hashtags: [
        { name: 'palavra_exemplo', mediaCount: 8_200_000, position: 0 },
        { name: 'palavra_exemplo_facil', mediaCount: 452_000, position: 1 },
        { name: 'palavra_exemplo_fit', mediaCount: 9_100, position: 2 },
      ],
      hashtagCount: 3,
      placeCount: 0,
    });
  });

  it('parseApproxCount: pt-BR (vírgula decimal, mil, mi, bi, ponto de milhar) e inglês (K, M, B); o resto é null', () => {
    const nbsp = String.fromCharCode(160);
    const cases: [string, number | null][] = [
      ['12,3 mi seguidores', 12_300_000], ['381 mil seguidores', 381_000], ['7 mi seguidores', 7_000_000], ['2,6 mi', 2_600_000],
      ['123 seguidores', 123], ['1 seguidor', 1], ['1.234 seguidores', 1_234], ['1.234.567 seguidores', 1_234_567], ['2,5 bi seguidores', 2_500_000_000],
      ['2.6M followers', 2_600_000], ['381K followers', 381_000], ['12.5k followers', 12_500], ['1,234 followers', 1_234],
      ['12,3' + nbsp + 'mi' + nbsp + 'seguidores', 12_300_000],
      ['Seguido por conta_exemplo_9 e mais 1 pessoas', null], ['', null], ['123', null], ['1.23 seguidores', null], ['1,2,3 seguidores', null],
      ['muitos seguidores', null], ['2,6 milhão', null],
    ];
    for (const [text, want] of cases) expect(parseApproxCount(text), text).toBe(want);
    expect(parseApproxCount(null)).toBeNull();
    expect(parseApproxCount(12)).toBeNull();
  });

  it('parseHashtagHeader: { id } = a tag existe; null = não; chave ausente = aviso', () => {
    expect(parseHashtagHeader(fx('hashtag-header')).value).toEqual({ tagFound: true });
    expect(parseHashtagHeader({ data: { fetch__XDTTagInfo: null } })).toEqual({ value: { tagFound: false }, warnings: [] });
    expect(parseHashtagHeader({ data: {} })).toEqual({ value: null, warnings: [{ path: 'data.fetch__XDTTagInfo', expected: 'object|null', got: 'missing' }] });
    expect(IG_FRIENDLY_NAMES.PolarisHashtagHeaderActionButtonsQuery).toBe('hashtagHeader');
  });

  it('parseLikers: lista cortada, sem cursor e sem saber se há mais', () => {
    const v = parseLikers(fx('likers')).value!;
    expect(v.items.map((u) => u.username)).toEqual(['conta_exemplo_pessoa1', 'conta_exemplo_pessoa2', 'conta_exemplo_pessoa3']);
    expect(v.items[0]).toMatchObject({ id: '2000000001', fullName: 'Pessoa Exemplo 1', isPrivate: null, friendship: { following: false } });
    expect(v).toMatchObject({ mediaId: '3000000000000000001_1000000001', nextCursor: null, hasMore: null });
    // Sem o id da mídia a lista ainda sai, com aviso: quem a usa confere o post e a recusa.
    const l = fx('likers');
    delete l.data.fetch__XDTMediaDict.id;
    expect(parseLikers(l)).toMatchObject({ value: { mediaId: null }, warnings: [{ path: 'data.fetch__XDTMediaDict.id', got: 'missing' }] });
  });

  it('parseFriendships: seguidores cortados (limited) e seguindo com next_max_id', () => {
    expect(parseFriendships(fx('followers'), 'followers').value).toMatchObject({ nextCursor: null, hasMore: false, limited: true });
    const g = parseFriendships(fx('following'), 'following').value!;
    expect(g).toMatchObject({ nextCursor: '12', hasMore: true, limited: false });
    expect(g.items.map((u) => [u.id, u.username, u.isPrivate])).toEqual([
      ['2000000003', 'conta_exemplo_pessoa3', false], ['2000000004', 'conta_exemplo_pessoa4', true],
    ]);
    // Sem kind: qualquer dos dois sinais.
    expect(parseFriendships(fx('followers')).value!.limited).toBe(true);
    expect(parseFriendships(fx('following')).value!.limited).toBe(false);
  });

  it('parseComments: comentários, cursor min_id, paginação e prévia das respostas; pk inteiro do usuário vira string', () => {
    const v = parseComments(fx('comments')).value!;
    expect(v).toMatchObject({ nextCursor: 'cursor_inventado_min', hasMore: true });
    const person = (i: number): User => ({
      ...NULL_USER, id: '200000000' + i, username: 'conta_exemplo_pessoa' + i, fullName: 'Pessoa Exemplo ' + i, isPrivate: false,
      isVerified: false, profilePicUrl: 'https://cdn.example/pessoa' + i + '.jpg',
    });
    expect(v.items[0]).toEqual({
      id: '7000000001', text: 'Comentário inventado 1', createdAt: 1765000301, likeCount: 2, childCommentCount: 2,
      childPaging: { hasMoreTail: true, hasMoreHead: false, maxCursor: 'cursor_inventado_max', minCursor: 'cursor_inventado_resp' },
      replies: [{
        id: '7000000005', text: 'Resposta inventada 5', createdAt: 1765000305, likeCount: 1, childCommentCount: null, childPaging: null,
        replies: [], parentId: '7000000001', user: person(5),
      }],
      parentId: null, user: person(1),
    });
    expect(v.items[1]).toMatchObject({ childPaging: { hasMoreTail: false, hasMoreHead: false, maxCursor: null, minCursor: null }, replies: [] });
    expect(v.items[1]!.user!.id).toBe('2000000002');
  });

  it('parseChildComments: respostas com o pai; última página sem cursor', () => {
    const v = parseChildComments(fx('child-comments')).value!;
    expect(v.items.map((c) => [c.id, c.parentId, c.childCommentCount, c.childPaging])).toEqual([
      ['7000000003', '7000000001', null, null], ['7000000004', '7000000001', null, null],
    ]);
    expect(v).toMatchObject({ nextCursor: null, hasMore: false, cursorParam: null });
  });

  it('parseChildComments: há mais (forma suposta) → cursor pela direção; sem o cursor da direção, aviso', () => {
    const tail = fx('child-comments');
    Object.assign(tail, { has_more_tail_child_comments: true, next_max_child_cursor: 'cursor_inventado_max', next_min_child_cursor: 'cursor_inventado_min' });
    expect(parseChildComments(tail)).toMatchObject({ value: { nextCursor: 'cursor_inventado_max', hasMore: true, cursorParam: 'max_id' }, warnings: [] });
    const head = fx('child-comments');
    Object.assign(head, { has_more_head_child_comments: true, next_min_child_cursor: 'cursor_inventado_min' });
    expect(parseChildComments(head)).toMatchObject({ value: { nextCursor: 'cursor_inventado_min', hasMore: true, cursorParam: 'min_id' }, warnings: [] });
    const none = fx('child-comments');
    none.has_more_tail_child_comments = true;
    expect(parseChildComments(none)).toMatchObject({
      value: { nextCursor: null, hasMore: true, cursorParam: null },
      warnings: [{ path: 'next_max_child_cursor', expected: 'string', got: 'missing' }],
    });
  });
});

describe('respostas de um comentário e páginas seguintes da lista (sessão 4.1)', () => {
  const net = (friendlyName: string | undefined, body: unknown) => ({
    url: 'https://www.instagram.com/graphql/query', body: JSON.stringify(body), ...(friendlyName ? { friendlyName } : {}),
  });

  it('parseCommentReplies: o comentário pai, as respostas com o pai e sem contagem de respostas; última página sem cursor', () => {
    const r = parseCommentReplies(fx('comment-replies'));
    expect(r.warnings).toEqual([]);
    const v = r.value!;
    expect(v).toMatchObject({ commentId: '7000000101', nextCursor: null, hasMore: false });
    expect(v.items.map((c) => [c.id, c.parentId, c.childCommentCount, c.childPaging, c.replies, c.likeCount, c.user?.username])).toEqual([
      ['7000000201', '7000000101', null, null, [], 0, 'conta_exemplo_pessoa21'],
      ['7000000202', '7000000101', null, null, [], 1, 'conta_exemplo_pessoa22'],
    ]);
    expect(v.items[0]).toMatchObject({ text: 'Resposta inventada 1', createdAt: 1765000501, user: { id: '2000000021', isVerified: false, fullName: null, isPrivate: null } });
  });

  it('parseCommentReplies: com mais páginas, o end_cursor é o próximo cursor', () => {
    const j = fx('comment-replies');
    Object.assign(j.data.fetch__XIGComment.child_comments_connection.page_info, { has_next_page: true, end_cursor: 'cursor_inventado_respostas' });
    expect(parseCommentReplies(j)).toMatchObject({ value: { nextCursor: 'cursor_inventado_respostas', hasMore: true }, warnings: [] });
  });

  it('parseCommentReplies: resposta sem parent_comment_id gera aviso', () => {
    const j = fx('comment-replies');
    j.data.fetch__XIGComment.child_comments_connection.edges[0].node.parent_comment_id = null;
    const r = parseCommentReplies(j);
    expect(r.value!.items[0]!.parentId).toBeNull();
    expect(r.warnings.map((w) => w.path)).toEqual(['data.fetch__XIGComment.child_comments_connection.edges[0].node.parent_comment_id']);
  });

  it('parseCommentReplies: raiz desconhecida = value null e aviso', () => {
    const r = parseCommentReplies({ data: { fetch__RaizInventada: {} } });
    expect(r.value).toBeNull();
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('parseNetEntry pelo friendly name: respostas (commentReplies) e a página seguinte da lista (commentsMedia)', () => {
    const replies = parseNetEntry(net('PolarisPostChildCommentsQuery', fx('comment-replies')));
    expect(replies?.kind).toBe('commentReplies');
    expect(replies?.result).toMatchObject({ value: { commentId: '7000000101' }, warnings: [] });
    const page = parseNetEntry(net('PolarisPostCommentsPaginationQuery', { data: fx('comments-media') }));
    expect(page?.kind).toBe('commentsMedia');
    expect(page?.result).toMatchObject({
      value: { mediaId: 'POLARIS_3000000000000000005', nextCursor: 'cursor_inventado_comentarios_1', hasMore: true },
      warnings: [],
    });
    expect(IG_FRIENDLY_NAMES.PolarisPostChildCommentsQuery).toBe('commentReplies');
    expect(IG_FRIENDLY_NAMES.PolarisPostCommentsPaginationQuery).toBe('commentsMedia');
  });
});

describe('parsers do Instagram: formato mudado vira null e aviso, nunca exceção', () => {
  it('campo obrigatório removido: null e aviso com caminho e tipo', () => {
    const j = fx('user-timeline');
    delete j.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges[1].node.taken_at;
    const r = parseUserTimeline(j);
    expect(r.value!.items[1]!.takenAt).toBeNull();
    expect(r.warnings).toEqual([{ path: TL + '.edges[1].node.taken_at', expected: 'number', got: 'missing' }]);
  });

  it('tipo trocado: null e aviso que não carrega o valor', () => {
    const j = fx('profile-page');
    j.data.user.follower_count = 'VALOR_INVENTADO_SECRETO';
    j.data.user.username = 12345;
    const r = parseProfilePage(j);
    expect(r.value).toMatchObject({ followerCount: null, username: null, followingCount: 321 });
    expect(r.warnings).toEqual([
      { path: 'data.user.username', expected: 'string', got: 'integer' },
      { path: 'data.user.follower_count', expected: 'number', got: 'string' },
    ]);
    expect(JSON.stringify(r.warnings)).not.toContain('VALOR_INVENTADO_SECRETO');
  });

  it('raiz errada: value null e aviso, para todo parser e toda entrada estranha', () => {
    for (const [, , parse] of CASES) {
      for (const bad of [null, undefined, 'texto', 42, [], {}, { data: null }, { data: [] }, { status: 'fail', message: 'inventado' }]) {
        const r = parse(bad);
        expect(r.value).toBeNull();
        expect(r.warnings.length).toBeGreaterThan(0);
        expect(JSON.stringify(r.warnings)).not.toContain('inventado');
      }
    }
    expect(parseProfilePage({ data: {} }).warnings).toEqual([{ path: 'data.user', expected: 'object', got: 'missing' }]);
    expect(parseProfilePage(null).warnings).toEqual([{ path: '$', expected: 'object', got: 'null' }]);
  });

  it('lista vazia: página vazia e zero avisos', () => {
    const t = fx('user-timeline');
    t.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges = [];
    expect(parseUserTimeline(t)).toEqual({ value: { items: [], nextCursor: 'cursor_inventado_1', hasMore: true }, warnings: [] });
    const c = fx('comments');
    c.comments = [];
    expect(parseComments(c).value!.items).toEqual([]);
    expect(parseComments(c).warnings).toEqual([]);
    const l = fx('likers');
    l.data.fetch__XDTMediaDict.likers_connection.edges = [];
    expect(parseLikers(l)).toEqual({ value: { mediaId: '3000000000000000001_1000000001', items: [], nextCursor: null, hasMore: null }, warnings: [] });
  });

  it('página final sem cursor: nextCursor null, hasMore false e zero avisos', () => {
    const t = fx('user-timeline');
    const pi = t.data.xdt_api__v1__feed__user_timeline_graphql_connection.page_info;
    pi.has_next_page = false;
    pi.end_cursor = null;
    expect(parseUserTimeline(t)).toMatchObject({ value: { nextCursor: null, hasMore: false }, warnings: [] });
    const k = fx('keyword-search');
    k.data.xdt_fbsearch__top_serp_graphql.page_info = { has_next_page: false };
    expect(parseKeywordSearch(k)).toMatchObject({ value: { nextCursor: null, hasMore: false }, warnings: [] });
    const c = fx('comments');
    c.has_more_comments = false;
    delete c.next_min_id;
    expect(parseComments(c)).toMatchObject({ value: { nextCursor: null, hasMore: false }, warnings: [] });
    const g = fx('following');
    g.has_more = false;
    delete g.next_max_id;
    expect(parseFriendships(g, 'following')).toMatchObject({ value: { nextCursor: null, hasMore: false }, warnings: [] });
  });

  it('diz que há mais mas falta o cursor: aviso', () => {
    const t = fx('user-clips');
    delete t.data.fetch__XDTUserDict.clips_connection.page_info.end_cursor;
    expect(parseUserClips(t).warnings).toEqual([
      { path: 'data.fetch__XDTUserDict.clips_connection.page_info.end_cursor', expected: 'string', got: 'missing' },
    ]);
    const c = fx('comments');
    delete c.next_min_id;
    expect(parseComments(c)).toMatchObject({ value: { nextCursor: null, hasMore: true }, warnings: [{ path: 'next_min_id', expected: 'string', got: 'missing' }] });
  });

  it('media_type desconhecido, carrossel sem filhos e item que não é objeto', () => {
    const t = fx('user-timeline');
    const edges = t.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges;
    edges[0].node.media_type = 99;
    edges[2].node.carousel_media = null;
    edges.push('texto');
    const r = parseUserTimeline(t);
    expect(r.value!.items).toHaveLength(3);
    expect(r.value!.items[0]!.media.kind).toBeNull();
    expect(r.value!.items[2]!.media.children).toEqual([]);
    expect(r.warnings).toEqual([
      { path: TL + '.edges[0].node.media_type', expected: '1|2|8', got: 'integer' },
      { path: TL + '.edges[2].node.carousel_media', expected: 'array', got: 'null' },
      { path: TL + '.edges[3]', expected: 'object', got: 'string' },
    ]);
  });

  it('status REST diferente de ok: aviso sem o valor', () => {
    const c = fx('comments');
    c.status = 'fail';
    const r = parseComments(c);
    expect(r.warnings).toEqual([{ path: 'status', expected: '"ok"', got: 'string' }]);
  });

  it('busca com lugares (forma nunca observada): contados e avisados para mapear; hashtag fora do formato é pulada com aviso', () => {
    const j = fx('top-search');
    j.data.xdt_api__v1__fbsearch__topsearch_connection.places = [{ nome: 'inventado' }];
    j.data.xdt_api__v1__fbsearch__topsearch_connection.hashtags = [{ nome: 'inventado' }];
    const r = parseTopSearch(j);
    expect(r.value).toMatchObject({ hashtags: [], hashtagCount: 1, placeCount: 1 });
    expect(r.warnings).toEqual([
      { path: 'data.xdt_api__v1__fbsearch__topsearch_connection.hashtags[0].hashtag', expected: 'object', got: 'missing' },
      { path: 'data.xdt_api__v1__fbsearch__topsearch_connection.places[0]', expected: 'não mapeado', got: 'object' },
    ]);
  });

  it('campos desconhecidos não vão para a saída', () => {
    const j = fx('media-info');
    const item = j.data.xdt_api__v1__media__shortcode__web_info.items[0];
    item.campo_novo_inventado = 'x';
    item.user.campo_novo_inventado = 'x';
    const v = parseMediaInfo(j).value!;
    expect(JSON.stringify(v)).not.toContain('campo_novo_inventado');
    expect(Object.keys(v).sort()).toEqual(Object.keys(parseMediaInfo(fx('media-info')).value!).sort());
  });

  it('o mesmo defeito em muitos itens vira um aviso só; o total tem teto', () => {
    const t = fx('user-timeline');
    const edges = t.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges;
    for (const e of edges) delete e.node.code;
    expect(parseUserTimeline(t).warnings).toEqual([{ path: TL + '.edges[0].node.code', expected: 'string', got: 'missing' }]);
    // Um nó com todo campo trocado por true: muitos defeitos diferentes, avisos até o teto.
    const many = fx('user-timeline');
    const conn = many.data.xdt_api__v1__feed__user_timeline_graphql_connection;
    const broken = (n: J): J => Object.fromEntries(Object.keys(n).map((k) => [k, true]));
    conn.edges = conn.edges.map((e: J) => ({ node: { ...broken(e.node), user: broken(e.node.user) } }));
    const w = parseUserTimeline(many).warnings;
    expect(w.length).toBeGreaterThan(10);
    expect(w.length).toBeLessThanOrEqual(MAX_WARNINGS);
  });

  it('mutações aleatórias das fixtures nunca lançam', () => {
    let seed = 1234567;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const replacements = [null, undefined, 'x', 7, 1.5, true, [], {}, [null], [{}]];
    const mutate = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(mutate);
      if (typeof v === 'object' && v !== null) {
        const o: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) {
          const p = rand();
          if (p < 0.05) continue;
          o[k] = p < 0.12 ? replacements[Math.floor(rand() * replacements.length)] : mutate(x);
        }
        return o;
      }
      return v;
    };
    for (let round = 0; round < 40; round++) {
      for (const [, name, parse] of CASES) {
        const r = parse(mutate(fx(name)));
        expect(Array.isArray(r.warnings)).toBe(true);
        expect(r.warnings.length).toBeLessThanOrEqual(MAX_WARNINGS);
      }
    }
  });
});

describe('parsers do Instagram: campos que a forma sempre traz avisam quando somem', () => {
  const rename = (o: J, from: string, to: string): void => {
    o[to] = o[from];
    delete o[from];
  };

  it('friendship_status: os seis subcampos no cartão, no perfil e nas curtidas', () => {
    const h = fx('hover-card');
    const fs = h.data.xig_user_by_igid_v2.user_dict.friendship_status;
    for (const k of ['blocking', 'incoming_request', 'outgoing_request', 'is_restricted']) rename(fs, k, k + '_novo');
    const r = parseUserHoverCard(h);
    expect(r.value!.friendship).toMatchObject({ blocking: null, incomingRequest: null, outgoingRequest: null, isRestricted: null, followedBy: true });
    expect(r.warnings.map((w) => w.path)).toEqual(['blocking', 'incoming_request', 'outgoing_request', 'is_restricted']
      .map((k) => 'data.xig_user_by_igid_v2.user_dict.friendship_status.' + k));
    const l = fx('likers');
    rename(l.data.fetch__XDTMediaDict.likers_connection.edges[0].node.friendship_status, 'following', 'seguindo');
    expect(parseLikers(l).warnings).toEqual([
      { path: 'data.fetch__XDTMediaDict.likers_connection.edges[0].node.friendship_status.following', expected: 'boolean', got: 'missing' },
    ]);
  });

  it('post embutido: media_repost_count renomeado gera aviso (a resposta de rede não o traz)', () => {
    const j = fx('embedded-post');
    rename(j.xdt_api__v1__media__shortcode__web_info.items[0], 'media_repost_count', 'repost_count_novo');
    const p = parseEmbedded(j);
    expect(p?.result.warnings).toEqual([
      { path: 'data.xdt_api__v1__media__shortcode__web_info.items[0].media_repost_count', expected: 'number', got: 'missing' },
    ]);
    expect(parseMediaInfo(fx('media-info')).value!.repostCount).toBeNull();
  });

  it('música, áudio original, lugar, links da bio, coautores e marcados', () => {
    const t = fx('user-timeline');
    const edges = t.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges;
    rename(edges[1].node.clips_metadata.music_info.music_asset_info, 'display_artist', 'artista');
    rename(edges[1].node.clips_metadata, 'original_sound_info', 'som_original');
    rename(edges[2].node.location, 'name', 'nome');
    rename(edges[0].node, 'coauthor_producers', 'coautores');
    rename(edges[1].node.usertags.in[0], 'user', 'usuario');
    const base = TL + '.edges';
    expect(parseUserTimeline(t).warnings).toEqual([
      { path: base + '[0].node.coauthor_producers', expected: 'array', got: 'missing' },
      { path: base + '[1].node.usertags.in[0].user', expected: 'object', got: 'missing' },
      { path: base + '[1].node.clips_metadata.original_sound_info', expected: 'object|null', got: 'missing' },
      { path: base + '[1].node.clips_metadata.music_info.music_asset_info.display_artist', expected: 'string', got: 'missing' },
      { path: base + '[2].node.location.name', expected: 'string', got: 'missing' },
    ]);
    const m = fx('media-info');
    rename(m.data.xdt_api__v1__media__shortcode__web_info.items[0].clips_metadata.original_sound_info.ig_artist, 'username', 'nome');
    expect(parseMediaInfo(m).warnings).toEqual([{
      path: 'data.xdt_api__v1__media__shortcode__web_info.items[0].clips_metadata.original_sound_info.ig_artist.username',
      expected: 'string', got: 'missing',
    }]);
    const p = fx('profile-page');
    rename(p.data.user.bio_links[0], 'title', 'titulo');
    expect(parseProfilePage(p).warnings).toEqual([{ path: 'data.user.bio_links[0].title', expected: 'string', got: 'missing' }]);
  });

  it('perfil com categoria ou link null = não tem (vira vazio, para trocar o valor antigo no banco); campo ausente segue desconhecido', () => {
    const p = fx('profile-page');
    p.data.user.category = null;
    p.data.user.external_url = null;
    expect(parseProfilePage(p)).toMatchObject({ value: { category: '', externalUrl: '' }, warnings: [] });
    delete p.data.user.category;
    expect(parseProfilePage(p).value).toMatchObject({ category: null });
  });

  it('shortcode fora do formato (até surrogate solto) não derruba a página: aviso e url null', () => {
    const t = fx('user-timeline');
    const edges = t.data.xdt_api__v1__feed__user_timeline_graphql_connection.edges;
    edges[0].node.code = 'abc' + String.fromCharCode(0xd800);
    edges[1].node.code = 'ab/../c';
    const r = parseUserTimeline(t);
    expect(r.value!.items).toHaveLength(3);
    expect(r.value!.items.map((p) => [p.shortcode, p.url])).toEqual([
      [null, null], [null, null], ['EXEMPLO03', 'https://www.instagram.com/p/EXEMPLO03/'],
    ]);
    // O mesmo defeito em dois itens vira um aviso só.
    expect(r.warnings).toEqual([{ path: TL + '.edges[0].node.code', expected: 'shortcode [A-Za-z0-9_-]', got: 'string' }]);
  });

  it('id null cai no pk; id inteiro fora da faixa segura é aviso unsafe-integer', () => {
    const l = fx('followers');
    l.users[0].id = null;
    l.users[1].id = 2 ** 60;
    const r = parseFriendships(l, 'followers');
    expect(r.value!.items.map((u) => u.id)).toEqual(['2000000001', null]);
    expect(r.warnings).toEqual([{ path: 'users[1].id', expected: 'string', got: 'unsafe-integer' }]);
  });
});

describe('registro: resposta capturada → parser', () => {
  const entry = (url: string, body: unknown, friendlyName?: string): NetEntry => ({
    seq: 1, kind: 'xhr', method: 'POST', url, status: 200, startedAt: 1, endedAt: 2,
    body: typeof body === 'string' ? body : JSON.stringify(body), ...(friendlyName === undefined ? {} : { friendlyName }),
  });
  const GQL = 'https://www.instagram.com/api/graphql';

  it('igKindOf: friendly names e caminhos REST', () => {
    expect(igKindOf({ url: GQL, friendlyName: 'PolarisProfilePageContentQuery' })).toBe('profile');
    expect(igKindOf({ url: GQL, friendlyName: 'PolarisProfilePostsTabContentQuery_connection' })).toBe('timeline');
    expect(igKindOf({ url: GQL, friendlyName: 'PolarisProfileReelsTabContentQuery_connection' })).toBe('clips');
    expect(igKindOf({ url: GQL, friendlyName: 'PolarisKeywordSearchExplorePageRelayPaginationQuery' })).toBe('keywordSearch');
    expect(igKindOf({ url: GQL, friendlyName: 'PolarisFeedTimelineRootV2Query' })).toBeNull();
    expect(igKindOf({ url: GQL, friendlyName: 'toString' })).toBeNull();
    const api = 'https://www.instagram.com/api/v1/';
    expect(igKindOf({ url: api + 'media/3000000000000000001/comments/?can_support_threading=true&permalink_enabled=false' })).toBe('comments');
    expect(igKindOf({ url: api + 'media/3000000000000000001/comments/7000000001/child_comments/?min_id=x' })).toBe('childComments');
    expect(igKindOf({ url: api + 'friendships/1000000001/followers/?count=12&search_surface=x' })).toBe('followers');
    expect(igKindOf({ url: api + 'friendships/1000000001/following/?count=12&max_id=12' })).toBe('following');
    expect(igKindOf({ url: api + 'friendships/show_many/' })).toBeNull();
    expect(igKindOf({ url: api + 'discover/topical_explore/?module=x' })).toBeNull();
  });

  it('parseNetEntry: pelo friendly name, pelo caminho REST e pela chave de data quando falta o nome', () => {
    const p = parseNetEntry(entry(GQL, fx('profile-page'), 'PolarisProfilePageContentQuery'));
    expect(p?.kind).toBe('profile');
    expect(p?.result.warnings).toEqual([]);
    const f = parseNetEntry(entry('https://www.instagram.com/api/v1/friendships/1000000001/followers/?count=12', fx('followers')));
    expect(f).toMatchObject({ kind: 'followers', result: { value: { limited: true }, warnings: [] } });
    const t = parseNetEntry(entry(GQL, fx('user-timeline')));
    expect(t?.kind).toBe('timeline');
    const k = parseNetEntry(entry('https://www.instagram.com/graphql/query', fx('keyword-search'), 'NomeNovoInventadoQuery'));
    expect(k?.kind).toBe('keywordSearch');
    // Barra final no caminho da GraphQL também vale.
    expect(parseNetEntry(entry(GQL + '/', fx('top-search')))?.kind).toBe('topSearch');
    expect(parseNetEntry(entry('https://www.instagram.com/graphql/query/', fx('hover-card')))?.kind).toBe('hoverCard');
  });

  it('parseNetEntry: ruído dá null; corpo que não é JSON dá value null e aviso', () => {
    expect(parseNetEntry(entry(GQL, { data: { outra_coisa: {} } }, 'PolarisFeedTimelineRootV2Query'))).toBeNull();
    expect(parseNetEntry(entry('https://www.instagram.com/api/v1/web/fxcal/ig_sso_users/', { status: 'ok' }))).toBeNull();
    expect(parseNetEntry(entry(GQL, '<html>inventado</html>'))).toBeNull();
    expect(parseNetEntry(entry(GQL, '<html>inventado</html>', 'PolarisProfilePageContentQuery'))).toEqual({
      kind: 'profile', result: { value: null, warnings: [{ path: '$', expected: 'json', got: 'unparsable' }] },
    });
    // Prefixo anti-JSON do Instagram é aceito.
    const pre = parseNetEntry(entry(GQL, 'for (;;);' + JSON.stringify(fx('likers')), 'PolarisPostLikedByListDialogQuery'));
    expect(pre).toMatchObject({ kind: 'likers', result: { warnings: [] } });
  });

  it('parseEmbedded: o data de __bbox.result do post e do feed de reels', () => {
    const post = parseEmbedded(fx('embedded-post'));
    expect(post).toMatchObject({ kind: 'mediaInfo', result: { warnings: [], value: { shortcode: 'EXEMPLO05', media: { kind: 'carousel' } } } });
    if (post?.kind === 'mediaInfo') expect(post.result.value!.media.children.map((c) => c.id)).toEqual(['3000000000000000051_1000000001']);
    const reels = parseEmbedded(fx('embedded-reels'));
    expect(reels).toMatchObject({ kind: 'clipsFeed', result: { warnings: [], value: { nextCursor: 'cursor_inventado_feed0', hasMore: true } } });
    expect(parseEmbedded({ xdt_api__v1__profile_timeline: {} })).toBeNull();
    for (const bad of [null, 'x', 1, [], {}]) expect(parseEmbedded(bad)).toBeNull();
  });
});

describe('conversas (sessão 6.1)', () => {
  const GQL = 'https://www.instagram.com/api/graphql';
  const T = 'https://www.instagram.com/api/v1/direct_v2/create_group_thread/';
  const entry = (url: string, body: unknown, friendlyName?: string) => ({ url, body: JSON.stringify(body), friendlyName });
  const send = (body: unknown) => parseDirectSend(body).value;

  it('a conversa aberta: com quem é, se dá para escrever e as mensagens com quem as mandou', () => {
    const r = parseNetEntry(entry(GQL, fx('direct-thread'), 'IGDChatTabRootOffMsysQuery'));
    expect(r).toMatchObject({ kind: 'directThread', result: { warnings: [] } });
    expect(r!.result.value).toEqual({
      id: '8000000000000001', viewerId: '9000000001', isGroup: false, users: [{ id: '2000000001', username: 'conta_exemplo_dois' }], reachable: true, pending: false, requestLimit: null,
      messages: [
        { id: 'mid.$inventado1', senderId: '9000000001', text: 'Mensagem inventada da conta', at: 1_000_000_000_100, kind: 'text', contentType: 'TEXT' },
        { id: 'mid.$inventado2', senderId: '2000000001', text: 'Resposta inventada', at: 1_000_000_000_200, kind: 'text', contentType: 'TEXT' },
      ],
      // Sem os recibos de leitura, não dá para saber: conta como não lida.
      hasOlder: false, unread: true,
    });
    expect(igKindOf(entry(GQL, {}, 'IGDThreadDetailQuery'))).toBe('directThread');
    const j = fx('direct-thread');
    Object.assign(j.data.get_slide_thread_nullable.as_ig_direct_thread, { reachability_status: 'UNREACHABLE_EXEMPLO', system_folder: 'PENDING' });
    expect(parseDirectThread(j).value).toMatchObject({ reachable: false, pending: true });
  });

  it('o botão do perfil diz se a conta já gastou o convite', () => {
    const j = fx('created-thread');
    expect(parseNetEntry(entry(T, j))).toMatchObject({ kind: 'createdThread', result: { warnings: [], value: { requestLimit: false, pending: false, users: [{ id: '2000000001' }], messages: null } } });
    expect(parseCreatedThread({ ...j, has_reached_message_request_limit: true, pending: true }).value).toMatchObject({ requestLimit: true, pending: true });
    expect(parseCreatedThread({ status: 'fail' }).value).toBeNull();
  });

  it('o envio: só o id diz que foi, só um erro diz que não foi, e o resto é "não sei"', () => {
    const field = 'xig_direct_text_send_with_slide_messaging_response';
    expect(send(fx('direct-send'))).toEqual({ ok: true, id: 'mid.$inventado3', at: 1_000_000_000_300 });
    expect(send({ data: { [field]: null }, errors: [{ message: 'x' }] })).toEqual({ ok: false, id: null, at: null });
    // Com o id, um erro ao lado não muda que foi.
    expect(send({ ...fx('direct-send'), errors: [{ message: 'x' }] })).toMatchObject({ ok: true });
    for (const unsure of [{ data: { [field]: null } }, { data: { [field]: {} } }, { data: { [field]: {} }, errors: [{ message: 'x' }] }, { data: { [field]: { message_id: null } }, errors: [{ message: 'x' }] }, { errors: [{ message: 'x' }] }, { data: {} }, {}, { errors: [] }, null, 'x']) expect(send(unsure), JSON.stringify(unsure)).toBeNull();
    expect(parseCommentCreate(fx('comment-create')).value).toEqual({ ok: true, id: '7000000001', at: 1_000_000_000_000 });
    expect(parseCommentCreate({ data: { xig_comment_create: { __typename: 'OutraResposta' } } }).value).toBeNull();
  });
});

describe('lista de conversas (sessão 6.3)', () => {
  const GQL = 'https://www.instagram.com/api/graphql';
  const KEY = 'get_slide_mailbox_for_iris_subscription';
  const inbox = (change: (thread: any, box: any) => void = () => {}) => {
    const j = fx('direct-inbox');
    const box = j.data[KEY];
    change(box.threads_by_folder.edges[1].node.as_ig_direct_thread, box);
    return parseDirectInbox(j).value!.main!;
  };

  it('cada conversa uma vez, da mais nova à mais velha, com quem escreveu cada mensagem', () => {
    const r = parseNetEntry({ url: GQL, body: JSON.stringify(fx('direct-inbox')), friendlyName: 'PolarisDirectInboxQuery' });
    expect(r).toMatchObject({ kind: 'directInbox', result: { warnings: [], value: { hidden: null, main: { hasMore: false, olderRequests: false } } } });
    const { threads } = inbox();
    expect(threads.map((t) => [t.id.at(-1), t.isGroup, t.unread])).toEqual([['1', false, true], ['2', false, false], ['3', false, true], ['4', false, false], ['5', true, false]]);
    expect(threads[0]).toEqual({
      id: '8000000000000001', viewerId: '9000000001', isGroup: false, unread: true, lastAt: 1_000_000_000_400, users: [{ id: '2000000001', username: 'conta_exemplo_1', fullName: 'Pessoa Exemplo 1' }],
      messages: [
        { id: null, senderId: '2000000001', text: 'Resposta inventada', at: 1_000_000_000_400, kind: 'text', contentType: 'TEXT' },
        { id: null, senderId: '9000000001', text: 'Mensagem inventada da conta', at: 1_000_000_000_100, kind: 'text', contentType: 'TEXT' },
      ],
    });
    expect(threads[2]!.messages[0]).toMatchObject({ kind: 'media', contentType: 'MESSAGE_INLINE_SHARE' });
    expect(threads[3]!.messages[0]).toMatchObject({ kind: 'notice', text: null });
    expect(threads[4]!.messages[0]!.senderId).toBe('2000000006');
  });

  it('na dúvida, a conversa é não lida', () => {
    const second = (change: (t: any) => void) => inbox((t) => change(t)).threads.find((t) => t.id.endsWith('2'))!.unread;
    expect(second(() => {})).toBe(false);
    const doubts: Record<string, (t: any) => void> = {
      'marcada como não lida': (t) => (t.marked_as_unread = true),
      'sem dizer se está marcada': (t) => delete t.marked_as_unread,
      'sem recibos': (t) => delete t.slide_read_receipts,
      'recibo só da outra pessoa': (t) => (t.slide_read_receipts = [{ participant_fbid: '7000000000000002', watermark_timestamp_ms: '1000000000999' }]),
      'dois recibos que podem ser da conta': (t) => t.slide_read_receipts.push({ participant_fbid: '7000000000000008', watermark_timestamp_ms: '1000000000999' }),
      'recibo de antes da última atividade': (t) => (t.last_activity_timestamp_ms = '1000000000351'),
      'recibo sem hora': (t) => (t.slide_read_receipts[0].watermark_timestamp_ms = null),
      'sem saber quem é a outra pessoa': (t) => delete t.users[0].interop_messaging_user_fbid,
      'sem nenhuma hora': (t) => Object.assign(t, { last_activity_timestamp_ms: null, slide_messages: { edges: [] } }),
    };
    for (const [why, change] of Object.entries(doubts)) expect(second(change), why).toBe(true);
  });

  it('sem saber quem escreveu, não atribui a ninguém', () => {
    const t = inbox((x) => delete x.users[0].interop_messaging_user_fbid).threads.find((x) => x.id.endsWith('2'))!;
    expect(t.messages[0]!.senderId).toBeNull();
  });

  it('solicitações: as da lista e as ocultas; mais de 30 dias; e se há mais conversas', () => {
    const { value, warnings } = parseDirectInbox(fx('direct-requests'));
    expect(warnings).toEqual([]);
    expect(value).toMatchObject({ main: { threads: [], olderRequests: true }, hidden: { olderRequests: false, threads: [{ id: '8000000000000007', unread: true, users: [{ id: '2000000007' }] }] } });
    expect(inbox((_, box) => (box.threads_by_folder.page_info.has_next_page = true)).hasMore).toBe(true);
    expect(inbox((_, box) => delete box.threads_by_folder.page_info).hasMore).toBe(true);
    // Uma fixada que não está nas outras listas entra também.
    expect(inbox((t, box) => box.pinned_threads_v2.push({ as_ig_direct_thread: { ...t, id: '8000000000000009' } })).threads.map((t) => t.id)).toContain('8000000000000009');
  });

  it('um formato desconhecido não inventa uma lista vazia', () => {
    expect(parseDirectInbox({ data: {} })).toMatchObject({ value: null, warnings: [{ path: 'data.' + KEY }] });
    for (const bad of [null, {}, { data: null }, { data: { [KEY]: null } }, { data: { [KEY]: { id: 'x' } } }, { data: { [KEY]: { threads_by_folder: {} } } }]) expect(parseDirectInbox(bad).value).toBeNull();
    const j = fx('direct-inbox');
    j.data[KEY].threads_by_folder.edges.push({ node: { outra: 1 } });
    expect(parseDirectInbox(j).warnings.length).toBeGreaterThan(0);
  });
});

describe('legenda: hashtags e menções', () => {
  it('hashtags: unicode, sem repetição, sem só números, sem entidade HTML', () => {
    expect(hashtagsOf('Oi #Café_da_manhã #café_da_manhã #123 #tag2 #tag2 fim&#38;')).toEqual(['Café_da_manhã', 'café_da_manhã', 'tag2']);
    expect(hashtagsOf('sem tags')).toEqual([]);
  });
  it('menções: minúsculas, sem ponto final, sem e-mail, sem repetição', () => {
    expect(mentionsOf('Com @Conta_Exemplo. e @conta_exemplo e pessoa@example.com e (@conta.exemplo_2)')).toEqual(['conta_exemplo', 'conta.exemplo_2']);
    // Letra não ASCII antes do @ também é parte de palavra: não é menção.
    expect(mentionsOf('olá@conta_exemplo ação@conta_exemplo_2 9@conta_exemplo_3 é @conta_exemplo_4')).toEqual(['conta_exemplo_4']);
    expect(hashtagsOf('café#tag_exemplo e #tag_ok')).toEqual(['tag_ok']);
  });
});

describe('fixtures do Instagram: só dados inventados', () => {
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json'));
  const strings: [string, string][] = [];
  const ints: [string, number][] = [];
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') strings.push([key, v]);
    else if (typeof v === 'number') ints.push([key, v]);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  for (const f of files) walk(JSON.parse(readFileSync(join(FIXTURES, f), 'utf8')), '$');

  it('há fixtures e cada uma é usada por um teste', () => {
    expect(files.length).toBeGreaterThanOrEqual(15);
    const src = readFileSync(join(import.meta.dirname, 'ig.test.ts'), 'utf8');
    for (const f of files) expect(src).toContain("'" + f.replace(/\.json$/, '') + "'");
  });

  it('URLs só de domínios de exemplo; nada de CDN do Instagram', () => {
    for (const [, s] of strings) {
      for (const m of s.matchAll(/[a-z]+:\/\/([^/?#\s]+)/gi)) expect(m[1]).toMatch(/(^|\.)example(\.com)?$/);
      expect(s).not.toMatch(/fbcdn|cdninstagram|instagram\.com/i);
    }
  });

  it('handles com prefixo inventado (username e menções)', () => {
    for (const [k, s] of strings) {
      if (k === 'username') expect(s).toMatch(/^conta_exemplo/);
      for (const m of s.matchAll(/(?<![\w@.])@([A-Za-z0-9._]+)/g)) expect(m[1]!.toLowerCase()).toMatch(/^conta[._]exemplo/);
    }
  });

  it('ids numéricos de faixas inventadas (um dígito seguido de zeros)', () => {
    for (const [, s] of strings) {
      for (const part of s.split('_')) if (/^[0-9]{6,}$/.test(part)) expect(part).toMatch(/^[1-9]0{5,}[0-9]{0,3}$/);
    }
    // Ids inteiros (pk, user_id, ...) também; contagens e datas ficam de fora.
    const idKeys = ints.filter(([k]) => /^(pk|id|user_id)$|_id$/.test(k));
    expect(idKeys.length).toBeGreaterThan(0);
    for (const [, n] of idKeys) expect(String(n)).toMatch(/^[1-9]0{5,}[0-9]{0,3}$/);
  });
});

describe('módulo ig: roda no navegador', () => {
  it('src/ig só importa módulos do próprio pacote, sem node: nem zod em tempo de execução', () => {
    const dir = join(import.meta.dirname, '..', 'src', 'ig');
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(/^(import|export)\s+(type\s+)?[^;]*?from '([^']+)';/gms)) {
        expect(m[3]).toMatch(/^\.\.?\//);
        if (m[3] === '../methods') expect(m[2]).toBe('type ');
      }
      expect(src).not.toMatch(/\brequire\(|\bimport\(/);
    }
  });
});

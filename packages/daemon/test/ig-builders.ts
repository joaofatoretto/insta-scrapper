// Modelos do Instagram inventados para os testes da exportação para o video-script (sessão 3.2), no daemon e no MCP: usuário,
// mídia, post e comentário com todos os campos (o resto null). Ids, handles e URLs inventados.
import type { Comment, Media, Post, User } from '@insta/shared/ig';

export const OWNER = '1000000001';
export const HANDLE = 'conta_exemplo';
export const FAN = '1000000002';
/** oe fresco (inventado) nas URLs do CDN. */
export const cdn = (path: string) => 'https://instagram.fexemplo1-1.fna.fbcdn.net/v/' + path + '?oe=6A000000';

export function user(id: string, username: string | null, extra: Partial<User> = {}): User {
  return {
    id, username, fullName: null, isPrivate: null, isVerified: null, isBusiness: null, accountType: null, category: null, biography: null,
    externalUrl: null, bioLinks: null, followerCount: null, followingCount: null, mediaCount: null, clipsCount: null, mutualFollowersCount: null,
    profilePicUrl: null, hdProfilePicUrl: null, friendship: null, ...extra,
  };
}
export function media(kind: Media['kind'], extra: Partial<Media> = {}): Media {
  return { id: null, kind, width: 720, height: 1280, imageUrl: null, videoUrl: null, dashVideoUrl: null, dashAudioUrl: null, children: [], ...extra };
}
export const pk = (n: number) => '3100000000000' + String(n).padStart(6, '0');
export const sc = (n: number) => 'EXEMPLO' + String(n).padStart(2, '0');
export function post(n: number, m: Media, extra: Partial<Post> = {}): Post {
  return {
    id: pk(n) + '_' + OWNER, pk: pk(n), shortcode: sc(n), url: null, productType: null, takenAt: 1_763_476_183, caption: null, hashtags: [],
    mentions: [], owner: user(OWNER, HANDLE, { fullName: 'Conta Exemplo' }), coauthors: [], taggedUsers: [], likeCount: null,
    commentCount: null, viewCount: null, playCount: null, combinedViewCount: null, reshareCount: null, repostCount: null, countsHidden: null,
    viewerHasLiked: null, commentsDisabled: null, videoDuration: null, hasAudio: null, music: null, isPaidPartnership: null, isPinned: null,
    location: null, carouselCount: null, media: m, ...extra,
  };
}
export function comment(id: string, text: string, by: User, createdAt: number): Comment {
  return { id, text, createdAt, likeCount: 0, childCommentCount: 0, childPaging: null, replies: [], parentId: null, user: by };
}


// #tags e @menções extraídas do texto de uma legenda (o Instagram não manda a lista separada nas formas observadas).

const HASHTAG = /(?<![\p{L}\p{M}\p{N}_&])#([\p{L}\p{M}\p{N}_]+)/gu;
const MENTION = /(?<![\p{L}\p{M}\p{N}_@.])@([A-Za-z0-9._]{1,30})/gu;

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

/** Hashtags sem o '#', na ordem e sem repetição. */
export function hashtagsOf(text: string): string[] {
  return unique([...text.matchAll(HASHTAG)].map((m) => m[1] ?? '').filter((t) => t !== '' && !/^[0-9]+$/.test(t)));
}

/** Menções sem o '@', em minúsculas (usernames não diferenciam caixa), sem ponto final, na ordem e sem repetição. */
export function mentionsOf(text: string): string[] {
  return unique(
    [...text.matchAll(MENTION)].map((m) => (m[1] ?? '').replace(/\.+$/, '').toLowerCase()).filter((u) => u !== ''),
  );
}

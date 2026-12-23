// Texto de uma mensagem ou comentário (sessão 6.1), sem zod: o content script usa as mesmas regras do daemon.

/** Teto de caracteres de uma DM (o do Instagram) e, por folga, de um comentário. */
export const MESSAGE_MAX_CHARS = 1_000;
/**
 * Nunca num texto a digitar: controle (menos a quebra de linha), separadores de linha e parágrafo, e os caracteres invisíveis, que fariam o texto
 * que o usuário aprova parecer outro (os que invertem a ordem das letras) ou dois textos iguais passarem por diferentes. O que une os emojis
 * compostos vale.
 */
const FORBIDDEN = /[\x00-\x09\x0b-\x1f\x7f-\x9f\xad\u{61c}\u{200b}\u{200e}\u{200f}\u{2028}-\u{202e}\u{2060}-\u{206f}\u{feff}]/u;

/** O texto como é guardado, aprovado e digitado: NFC, quebras \n, sem espaço nas pontas; null = vazio, longo demais ou com caractere de controle. */
export function messageText(raw: string): string | null {
  const s = raw.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\xa0/g, ' ').trim();
  return s === '' || s.length > MESSAGE_MAX_CHARS || FORBIDDEN.test(s) ? null : s;
}

/** Os caracteres como a pessoa os vê: um emoji composto ou uma letra com acento é uma tecla só, nunca meia. */
export function graphemes(text: string): string[] {
  return Array.from(new Intl.Segmenter('pt', { granularity: 'grapheme' }).segment(text), (s) => s.segment);
}

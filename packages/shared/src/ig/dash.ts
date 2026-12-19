// Duração de um vídeo pelo manifesto DASH (video_dash_manifest, um MPD em XML) que o post e o feed de reels trazem: o
// atributo mediaPresentationDuration="PT…H…M…S" do elemento MPD. O post aberto por shortcode não traz video_duration
// (visto ao vivo em 2026-12-19), só o manifesto. Conferido ao vivo em 2026-12-19 num reel: mediaPresentationDuration="PT30.037333S"
// deu 30.037 s, o mesmo video_duration que a grade do perfil gravou (docs/endpoints.md).

/** Só o começo do manifesto é olhado: o atributo fica no elemento MPD, no topo. */
export const DASH_SCAN_CHARS = 4_096;
/** Duração aceita, em segundos (acima disso o valor é tratado como inválido). */
const MAX_SECONDS = 7 * 86_400;

/** Só o formato PT[nH][nM][nS] (sem dias nem meses, que um vídeo não usa), no elemento MPD. */
const DURATION = /<MPD\b[^>]{0,2048}?\smediaPresentationDuration\s*=\s*"PT(?:(\d{1,9}(?:\.\d{1,9})?)H)?(?:(\d{1,9}(?:\.\d{1,9})?)M)?(?:(\d{1,9}(?:\.\d{1,9})?)S)?"/;

/** Segundos de mediaPresentationDuration do elemento MPD, ou null (ausente, inválido, zero ou fora da faixa). Nunca lança. */
export function dashDurationOf(manifest: unknown): number | null {
  if (typeof manifest !== 'string' || manifest === '') return null;
  try {
    const m = DURATION.exec(manifest.slice(0, DASH_SCAN_CHARS));
    if (m === null || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
    const part = (s: string | undefined) => (s === undefined ? 0 : Number(s));
    const total = part(m[1]) * 3_600 + part(m[2]) * 60 + part(m[3]);
    if (!Number.isFinite(total) || total <= 0 || total > MAX_SECONDS) return null;
    return Math.round(total * 1_000) / 1_000;
  } catch {
    return null;
  }
}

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

// Representações do manifesto (sessão 3.1): a maior de vídeo e a maior de áudio, para o download quando não há vídeo
// progressivo (video_versions) ou quando a progressiva veio sem áudio. No MPD do Instagram, cada AdaptationSet tem
// contentType (video/audio) e cada Representation tem bandwidth, width/height (vídeo), mimeType e um BaseURL com a URL do
// CDN (com &amp; no lugar de &). O vídeo DASH vem sem áudio: as duas URLs se baixam e se juntam (ffmpeg, -c copy).

/** Teto de texto lido do manifesto (o MPD visto tem ~18 KB). */
export const DASH_MAX_CHARS = 262_144;
/** Teto de tamanho de uma URL lida do BaseURL. */
const MAX_URL_CHARS = 4_096;

/** URL da maior Representation de vídeo e da maior de áudio (por bandwidth, depois área); null quando não há. */
export interface DashRepresentations {
  videoUrl: string | null;
  audioUrl: string | null;
}

const NO_DASH: DashRepresentations = { videoUrl: null, audioUrl: null };

const ATTR_CACHE = new Map<string, RegExp>();
function attrOf(tag: string, name: string): string | null {
  let re = ATTR_CACHE.get(name);
  if (re === undefined) {
    re = new RegExp('\\s' + name + '\\s*=\\s*"([^"]{0,512})"');
    ATTR_CACHE.set(name, re);
  }
  const m = re.exec(tag);
  return m === null ? null : (m[1] ?? null);
}

/** Entidades XML (&amp; &lt; &gt; &quot; &apos; &#n; &#xh;); entidade desconhecida = null (texto inválido). */
function decodeXml(s: string): string | null {
  let bad = false;
  const out = s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,15});/g, (_all, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e.startsWith('#x') ? parseInt(e.slice(2), 16) : e.startsWith('#') ? parseInt(e.slice(1), 10) : NaN;
    if (!Number.isInteger(code) || code < 0x20 || code > 0x10ffff) {
      bad = true;
      return '';
    }
    return String.fromCodePoint(code);
  });
  return bad ? null : out;
}

/** Próximo elemento <name ...> a partir de from (o nome inteiro: <Representation não casa <RepresentationIndex). */
function openTag(text: string, name: string, from: number): { start: number; end: number; selfClosing: boolean } | null {
  let i = from;
  for (;;) {
    const at = text.indexOf('<' + name, i);
    if (at < 0) return null;
    const next = text.charAt(at + 1 + name.length);
    if (next === '>' || next === '/' || /\s/.test(next)) {
      const end = text.indexOf('>', at);
      if (end < 0) return null;
      return { start: at, end: end + 1, selfClosing: text.charAt(end - 1) === '/' };
    }
    i = at + 1;
  }
}

/** Tipo de conteúdo pelo contentType ou pelo mimeType (video/..., audio/...). */
function contentOf(tag: string): 'video' | 'audio' | null {
  const ct = attrOf(tag, 'contentType') ?? attrOf(tag, 'mimeType');
  if (ct === null) return null;
  if (ct.startsWith('video')) return 'video';
  if (ct.startsWith('audio')) return 'audio';
  return null;
}

const posInt = (s: string | null): number => {
  if (s === null || !/^[0-9]{1,12}$/.test(s)) return 0;
  return Number(s);
};

/** URL https do BaseURL (entidades decodificadas), ou null. */
function baseUrlOf(body: string): string | null {
  const m = /<BaseURL(?:\s[^>]{0,256})?>([^<]{1,8192})<\/BaseURL>/.exec(body);
  if (m === null) return null;
  const url = decodeXml((m[1] ?? '').trim());
  if (url === null || url.length > MAX_URL_CHARS || !/^https:\/\/[^\s"<>]+$/.test(url)) return null;
  return url;
}

/**
 * A maior Representation de vídeo e a maior de áudio do manifesto (video_dash_manifest): por bandwidth, depois por área
 * (largura x altura), a primeira em empate. Representation sem BaseURL https fica de fora. Nunca lança; manifesto ausente,
 * não texto ou sem representações = { videoUrl: null, audioUrl: null }. Só os primeiros DASH_MAX_CHARS são lidos.
 */
export function dashRepresentationsOf(manifest: unknown): DashRepresentations {
  if (typeof manifest !== 'string' || manifest === '') return NO_DASH;
  try {
    const text = manifest.slice(0, DASH_MAX_CHARS);
    type Best = { url: string; bandwidth: number; area: number };
    const best: { video: Best | null; audio: Best | null } = { video: null, audio: null };
    let pos = 0;
    for (;;) {
      const set = openTag(text, 'AdaptationSet', pos);
      if (set === null) break;
      const setTag = text.slice(set.start, set.end);
      const close = set.selfClosing ? set.end : text.indexOf('</AdaptationSet>', set.end);
      const setEnd = close < 0 ? text.length : close;
      const setContent = contentOf(setTag);
      let rpos = set.end;
      while (rpos < setEnd) {
        const rep = openTag(text, 'Representation', rpos);
        if (rep === null || rep.start >= setEnd) break;
        const repTag = text.slice(rep.start, rep.end);
        let body = '';
        if (rep.selfClosing) {
          rpos = rep.end;
        } else {
          const rclose = text.indexOf('</Representation>', rep.end);
          const rend = rclose < 0 || rclose > setEnd ? setEnd : rclose;
          body = text.slice(rep.end, rend);
          rpos = rend;
        }
        const kind = contentOf(repTag) ?? setContent;
        const url = kind === null ? null : baseUrlOf(body);
        if (kind === null || url === null) continue;
        const cand: Best = {
          url,
          bandwidth: posInt(attrOf(repTag, 'bandwidth')),
          area: posInt(attrOf(repTag, 'width')) * posInt(attrOf(repTag, 'height')),
        };
        const cur = best[kind];
        if (cur === null || cand.bandwidth > cur.bandwidth || (cand.bandwidth === cur.bandwidth && cand.area > cur.area)) best[kind] = cand;
      }
      pos = setEnd;
      if (close < 0) break;
    }
    return { videoUrl: best.video?.url ?? null, audioUrl: best.audio?.url ?? null };
  } catch {
    return NO_DASH;
  }
}

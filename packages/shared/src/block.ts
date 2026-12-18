// Sinais de bloqueio do Instagram (sem zod: o content script e o service worker importam daqui).
// Um sinal é só { code, source, at }: nunca conteúdo, nunca a URL.
import { normalizedPath } from './navigation';

/**
 * Códigos de sinal de bloqueio. Nenhum foi observado ao vivo (não dá para provocar com segurança): a lista segue a
 * arquitetura e o formato conhecido das APIs web (docs/endpoints.md, "Sinais de bloqueio").
 */
export const BLOCK_CODES = [
  /** Resposta HTTP 429 (ou error_type rate_limit_error). */
  'HTTP_429',
  /** JSON com message/error_type feedback_required (bloqueio de ação). */
  'FEEDBACK_REQUIRED',
  /** JSON com spam: true no primeiro nível. */
  'SPAM',
  /** JSON com message checkpoint_required ou checkpoint_url no primeiro nível. */
  'CHECKPOINT_REQUIRED',
  /** JSON com message challenge_required ou um objeto challenge no primeiro nível. */
  'CHALLENGE_REQUIRED',
  /** Uma URL (da aba ou de uma resposta) em /challenge/. */
  'CHALLENGE_URL',
  /** Aviso "Tente novamente mais tarde" na tela. */
  'SCREEN_TRY_AGAIN_LATER',
  /** Aviso de restrição de atividade na tela. */
  'SCREEN_RESTRICTED',
] as const;
export type BlockCode = (typeof BLOCK_CODES)[number];

/** De onde veio o sinal: resposta de rede, URL da aba ou aviso na tela. */
export const BLOCK_SOURCES = ['network', 'url', 'screen'] as const;
export type BlockSource = (typeof BLOCK_SOURCES)[number];

export interface BlockSignal {
  code: BlockCode;
  source: BlockSource;
  /** Quando foi visto (epoch ms). */
  at: number;
}

export function isBlockCode(x: unknown): x is BlockCode {
  return typeof x === 'string' && (BLOCK_CODES as readonly string[]).includes(x);
}

export function isBlockSource(x: unknown): x is BlockSource {
  return typeof x === 'string' && (BLOCK_SOURCES as readonly string[]).includes(x);
}

/** Corpo maior que isto não é examinado (respostas de bloqueio são pequenas; parsear megabytes custaria caro). */
export const BLOCK_SCAN_MAX_CHARS = 256 * 1024;

/** Prefixo anti-JSON-hijacking que algumas respostas do Instagram trazem. */
const JSON_PREFIX = 'for (;;);';

/** Palavras que precisam estar no corpo para valer a pena parsear (filtro barato). */
const PREFILTER = ['feedback_required', 'checkpoint_required', 'challenge_required', 'checkpoint_url', '"challenge"', '"spam"', '"fail"'];

/** message (e errors[].message) conhecidas. */
const MESSAGES: Readonly<Record<string, BlockCode>> = {
  feedback_required: 'FEEDBACK_REQUIRED',
  checkpoint_required: 'CHECKPOINT_REQUIRED',
  challenge_required: 'CHALLENGE_REQUIRED',
};

/** error_type conhecidos (com status "fail"). sentry_block e rate_limit_error são hipóteses do formato das APIs. */
const ERROR_TYPES: Readonly<Record<string, BlockCode>> = {
  feedback_required: 'FEEDBACK_REQUIRED',
  sentry_block: 'FEEDBACK_REQUIRED',
  checkpoint_required: 'CHECKPOINT_REQUIRED',
  checkpoint_challenge_required: 'CHECKPOINT_REQUIRED',
  challenge_required: 'CHALLENGE_REQUIRED',
  rate_limit_error: 'HTTP_429',
  spam: 'SPAM',
};

const lookup = (table: Readonly<Record<string, BlockCode>>, v: unknown): BlockCode | null =>
  typeof v === 'string' && Object.hasOwn(table, v) ? table[v]! : null;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Só os campos do primeiro nível (e, em errors[], os do primeiro nível de cada erro): conteúdo aninhado nunca conta. */
function topLevelCode(json: Record<string, unknown>): BlockCode | null {
  const byMessage = lookup(MESSAGES, json.message);
  if (byMessage) return byMessage;
  if (json.status === 'fail') {
    const byType = lookup(ERROR_TYPES, json.error_type);
    if (byType) return byType;
  }
  if (json.spam === true) return 'SPAM';
  if (typeof json.checkpoint_url === 'string' && json.checkpoint_url.length > 0) return 'CHECKPOINT_REQUIRED';
  if (isPlainObject(json.challenge)) return 'CHALLENGE_REQUIRED';
  if (Array.isArray(json.errors)) {
    for (const e of json.errors.slice(0, 10)) {
      if (!isPlainObject(e)) continue;
      const code = lookup(MESSAGES, e.message) ?? lookup(ERROR_TYPES, e.error_type);
      if (code) return code;
    }
  }
  return null;
}

/** O caminho (já decodificado e normalizado como em navigation.ts) é de um checkpoint/desafio (/challenge ou /challenge/...)? */
export function detectBlockInPath(pathname: string): boolean {
  try {
    const p = normalizedPath(pathname);
    if (p === null) return false;
    return p === '/challenge' || p.startsWith('/challenge/');
  } catch {
    return false;
  }
}

/** O caminho de uma URL absoluta é de desafio? URL ilegível = não. */
export function detectBlockInUrl(url: string): boolean {
  try {
    return detectBlockInPath(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * Sinal de bloqueio numa resposta capturada: status 429; URL em /challenge/; ou, no JSON do corpo (até BLOCK_SCAN_MAX_CHARS,
 * com ou sem o prefixo for (;;);), só campos do primeiro nível: message feedback_required/checkpoint_required/
 * challenge_required, status "fail" com error_type conhecido, spam: true, checkpoint_url, challenge, ou errors[] com
 * message/error_type conhecidos. Uma legenda, bio ou comentário com essas palavras, aninhado, nunca dispara. Nunca lança.
 */
export function detectBlockInResponse(r: { status: number; url: string; body: string }): BlockCode | null {
  try {
    if (r.status === 429) return 'HTTP_429';
    if (typeof r.url === 'string' && detectBlockInUrl(r.url)) return 'CHALLENGE_URL';
    const body = r.body;
    if (typeof body !== 'string' || body.length === 0 || body.length > BLOCK_SCAN_MAX_CHARS) return null;
    if (!PREFILTER.some((w) => body.includes(w))) return null;
    let text = body.trimStart();
    if (text.startsWith(JSON_PREFIX)) text = text.slice(JSON_PREFIX.length);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return null;
    }
    return isPlainObject(json) ? topLevelCode(json) : null;
  } catch {
    return null;
  }
}

// Download de um arquivo do CDN do Instagram (sessão 3.1): fetch do Node direto do CDN, sem a conta. Só https e host da lista
// branca (sufixos .fbcdn.net e .cdninstagram.com; injetável nos testes); redirect seguido à mão e só para host da lista;
// cabeçalhos só User-Agent genérico, Accept e Accept-Encoding identity (+ Range na retomada). Nunca cookie, token ou
// cabeçalho da conta, e nada passa pelo governador nem pela extensão (o CDN não vê a conta).
//
// Grava em <destino>.part e retoma com Range: bytes=<tamanho>- (206 acrescenta; 200 recomeça do zero). Confere o tamanho
// (bytes = Content-Length, ou o total do Content-Range) antes do rename atômico para o nome final. URL com oe vencido não é
// pedida; 403/410 do CDN também contam como vencida. Prazo por arquivo e teto de tamanho. O signal do passo para na hora
// (lança o motivo do abort) e o .part fica para retomar. Logs nunca recebem a URL (traz o caminho e os tokens do CDN).
import { chmodSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CDN_EXPIRY_MARGIN_MS, DOWNLOAD_FILE_TIMEOUT_MS, DOWNLOAD_MAX_BYTES, DOWNLOAD_NETWORK_RETRIES, isCdnExpired, isCdnUrl } from '@insta/shared';

/** User-Agent genérico do download (nunca o do Chrome da conta). */
export const DOWNLOAD_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
/** Redirecionamentos seguidos, no máximo. */
export const DOWNLOAD_MAX_REDIRECTS = 5;
/** Sufixo do arquivo parcial. */
export const PART_SUFFIX = '.part';
/**
 * Sufixo do sidecar do parcial (<dest>.part.json): o pathname da URL (sem a query, que traz os tokens do CDN), o total esperado e
 * o Content-Type. Retomar só quando o pathname é o mesmo e o total do Content-Range bate; senão o .part é de outra versão e
 * recomeça do zero. O 416 (o .part já completo) usa o Content-Type guardado.
 */
export const PART_INFO_SUFFIX = '.part.json';

interface PartInfo {
  path: string;
  total: number | null;
  contentType: string | null;
}

/**
 * Por que um arquivo falhou: HOST_NOT_ALLOWED (URL fora da lista branca, também num redirect), HTTP_ERROR (status do CDN
 * fora de 200/206/403/410/416), SIZE_MISMATCH (bytes recebidos diferentes do anunciado), TOO_LARGE (acima do teto),
 * TIMEOUT (prazo do arquivo), NETWORK (erro de rede depois da nova tentativa), WRITE_ERROR (disco).
 */
export const DOWNLOAD_FAIL_CODES = ['HOST_NOT_ALLOWED', 'HTTP_ERROR', 'SIZE_MISMATCH', 'TOO_LARGE', 'TIMEOUT', 'NETWORK', 'WRITE_ERROR'] as const;
export type DownloadFailCode = (typeof DOWNLOAD_FAIL_CODES)[number];

export type DownloadResult =
  /** Baixado e renomeado para path. resumed: parte veio de um .part anterior (206). */
  | { status: 'ok'; path: string; bytes: number; contentType: string | null; resumed: boolean }
  /** URL vencida: oe (não pedida) ou http (403/410 do CDN). O .part é apagado (a URL nova pode servir outra versão). */
  | { status: 'expired'; reason: 'oe' | 'http'; httpStatus?: number }
  | { status: 'failed'; code: DownloadFailCode; httpStatus?: number };

export interface DownloadOptions {
  url: string;
  /** Caminho final (a pasta é criada com 700). O parcial fica em dest + '.part'. */
  dest: string;
  /** Signal do passo (cancelar, disjuntor, parar): lança o motivo do abort; o .part fica. */
  signal?: AbortSignal;
  /** URL aceita (a original e cada redirect). Padrão: isCdnUrl (https, host do CDN). Nos testes, 127.0.0.1/http. */
  allowUrl?: (url: URL) => boolean;
  /** Relógio para o oe (epoch ms). */
  now?: () => number;
  expiryMarginMs?: number;
  /** Prazo do arquivo, todas as tentativas (ms). */
  timeoutMs?: number;
  maxBytes?: number;
  /** Novas tentativas em erro de rede (retomando do .part). */
  retries?: number;
  fetch?: typeof globalThis.fetch;
}

const defaultAllow = (u: URL): boolean => isCdnUrl(u.href);

class Fail extends Error {
  constructor(readonly result: DownloadResult, readonly retry = false) {
    super(result.status);
  }
}

/** Tamanho do arquivo, ou 0 se não existe. */
async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

/** bytes start-end/total (total pode ser '*'). */
function parseContentRange(v: string | null): { start: number; end: number; total: number | null } | { unsatisfied: number } | null {
  if (v === null) return null;
  const all = /^bytes \*\/([0-9]{1,15})$/.exec(v.trim());
  if (all) return { unsatisfied: Number(all[1]) };
  const m = /^bytes ([0-9]{1,15})-([0-9]{1,15})\/([0-9]{1,15}|\*)$/.exec(v.trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}

function contentLength(res: Response): number | null {
  const v = res.headers.get('content-length');
  return v !== null && /^[0-9]{1,15}$/.test(v.trim()) ? Number(v.trim()) : null;
}

/**
 * Baixa url para dest (ver o cabeçalho do arquivo). Nunca lança por resposta do CDN, rede ou prazo: devolve o resultado.
 * Lança só no abort pelo signal (o motivo do abort) e em erro de programação.
 */
export async function downloadFile(opts: DownloadOptions): Promise<DownloadResult> {
  const allow = opts.allowUrl ?? defaultAllow;
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const maxBytes = opts.maxBytes ?? DOWNLOAD_MAX_BYTES;
  const part = opts.dest + PART_SUFFIX;
  const partInfo = opts.dest + PART_INFO_SUFFIX;
  opts.signal?.throwIfAborted();
  /** Apaga o parcial e o sidecar. */
  const dropPart = async (): Promise<void> => {
    await rm(part, { force: true });
    await rm(partInfo, { force: true });
  };
  const readInfo = async (): Promise<PartInfo | null> => {
    try {
      const o = JSON.parse(await readFile(partInfo, 'utf8')) as Record<string, unknown>;
      const total = o['total'];
      const ct = o['contentType'];
      if (typeof o['path'] !== 'string' || !(total === null || (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0))) return null;
      return { path: o['path'], total: total as number | null, contentType: typeof ct === 'string' ? ct.slice(0, 200) : null };
    } catch {
      return null;
    }
  };
  const writeInfo = (info: PartInfo): Promise<void> => writeFile(partInfo, JSON.stringify(info), { mode: 0o600 });

  let first: URL;
  try {
    first = new URL(opts.url);
  } catch {
    return { status: 'failed', code: 'HOST_NOT_ALLOWED' };
  }
  if (!allow(first)) return { status: 'failed', code: 'HOST_NOT_ALLOWED' };
  if (isCdnExpired(opts.url, now(), opts.expiryMarginMs ?? CDN_EXPIRY_MARGIN_MS)) {
    await dropPart();
    return { status: 'expired', reason: 'oe' };
  }

  // Prazo do arquivo: um signal próprio, junto com o do passo.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('timeout')), opts.timeoutMs ?? DOWNLOAD_FILE_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  try {
    await mkdir(dirname(opts.dest), { recursive: true, mode: 0o700 });
    let retriesLeft = opts.retries ?? DOWNLOAD_NETWORK_RETRIES;
    let resumed = false;
    for (;;) {
      try {
        return await attempt();
      } catch (err) {
        if (opts.signal?.aborted) throw opts.signal.reason;
        if (deadline.signal.aborted) return { status: 'failed', code: 'TIMEOUT' };
        if (err instanceof Fail) {
          if (err.retry && retriesLeft-- > 0) continue;
          return err.result;
        }
        if ((err as NodeJS.ErrnoException).code !== undefined && typeof (err as NodeJS.ErrnoException).syscall === 'string') {
          // Erro do disco (open/write/rename), não da rede.
          return { status: 'failed', code: 'WRITE_ERROR' };
        }
        if (retriesLeft-- > 0) continue;
        return { status: 'failed', code: 'NETWORK' };
      }
    }

    async function attempt(): Promise<DownloadResult> {
      let have = await sizeOf(part);
      // O .part só é retomado se veio desta mesma mídia (pathname da URL); sem sidecar ou de outra URL, recomeça do zero.
      let info = have > 0 ? await readInfo() : null;
      if (have > 0 && (info === null || info.path !== first.pathname)) {
        await dropPart();
        have = 0;
        info = null;
      }
      const res = await request(first, have);
      const st = res.status;
      if (st === 403 || st === 410) {
        await res.body?.cancel();
        await dropPart();
        return { status: 'expired', reason: 'http', httpStatus: st };
      }
      if (st === 416 && have > 0) {
        // O .part já pode estar completo (Content-Range: bytes */total); senão recomeça do zero.
        await res.body?.cancel();
        const cr = parseContentRange(res.headers.get('content-range'));
        if (cr !== null && 'unsatisfied' in cr && cr.unsatisfied === have && (info?.total ?? have) === have) {
          return finish(have, info?.contentType ?? null, resumed);
        }
        await dropPart();
        throw new Fail({ status: 'failed', code: 'HTTP_ERROR', httpStatus: st }, true);
      }
      let append = false;
      let expected: number | null;
      if (st === 206) {
        const cr = parseContentRange(res.headers.get('content-range'));
        // 206 que não continua o .part (outro início, ou outro total: outra versão do arquivo): recomeça do zero.
        const otherTotal = cr !== null && !('unsatisfied' in cr) && cr.total !== null && info?.total != null && cr.total !== info.total;
        if (have === 0 || cr === null || 'unsatisfied' in cr || cr.start !== have || otherTotal) {
          await res.body?.cancel();
          await dropPart();
          throw new Fail({ status: 'failed', code: 'HTTP_ERROR', httpStatus: st }, true);
        }
        append = true;
        resumed = true;
        const len = contentLength(res);
        expected = cr.total ?? (len === null ? null : have + len);
      } else if (st === 200) {
        have = 0;
        expected = contentLength(res);
      } else {
        await res.body?.cancel();
        // 5xx: transitório (nova tentativa); 4xx e outros: falha.
        throw new Fail({ status: 'failed', code: 'HTTP_ERROR', httpStatus: st }, st >= 500);
      }
      if (expected !== null && expected > maxBytes) {
        await res.body?.cancel();
        await dropPart();
        return { status: 'failed', code: 'TOO_LARGE' };
      }
      const contentType = res.headers.get('content-type') ?? (append ? (info?.contentType ?? null) : null);
      await writeInfo({ path: first.pathname, total: expected, contentType });
      const fh = await open(part, append ? 'a' : 'w', 0o600);
      let total = have;
      try {
        chmodSync(part, 0o600);
        if (res.body) {
          for await (const chunk of res.body) {
            total += chunk.byteLength;
            if (total > maxBytes) {
              await fh.close().catch(() => undefined);
              await dropPart();
              throw new Fail({ status: 'failed', code: 'TOO_LARGE' });
            }
            await fh.write(chunk);
          }
        }
      } finally {
        await fh.close().catch(() => undefined);
      }
      if (expected !== null && total !== expected) {
        if (total < expected) {
          // Corpo cortado (rede): o .part fica e a nova tentativa retoma.
          throw new Fail({ status: 'failed', code: 'SIZE_MISMATCH' }, true);
        }
        await dropPart();
        return { status: 'failed', code: 'SIZE_MISMATCH' };
      }
      // Sem Content-Length nem total (expected null): aceito, porque só se chega aqui com o corpo terminado normalmente. Uma
      // conexão cortada no meio de um corpo chunked faz o fetch do Node (undici) lançar no for await (vira NETWORK, nova
      // tentativa), e o .part fica. O CDN do Instagram manda Content-Length (visto ao vivo); um corpo delimitado só pelo fim
      // da conexão (HTTP/1.0) não tem como ser conferido.
      return finish(total, contentType, resumed);
    }

    async function finish(bytes: number, contentType: string | null, wasResumed: boolean): Promise<DownloadResult> {
      if ((await sizeOf(part)) !== bytes) return { status: 'failed', code: 'SIZE_MISMATCH' };
      await rename(part, opts.dest);
      await rm(partInfo, { force: true });
      return { status: 'ok', path: opts.dest, bytes, contentType, resumed: wasResumed };
    }

    /** GET com os cabeçalhos mínimos, seguindo redirect só para URL aceita. */
    async function request(start: URL, from: number): Promise<Response> {
      let url = start;
      for (let hop = 0; ; hop++) {
        const headers: Record<string, string> = { 'User-Agent': DOWNLOAD_USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity' };
        if (from > 0) headers['Range'] = 'bytes=' + from + '-';
        const res = await doFetch(url, { method: 'GET', headers, redirect: 'manual', signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (res.status < 300 || res.status >= 400 || res.status === 304) return res;
        await res.body?.cancel();
        const loc = res.headers.get('location');
        if (loc === null || hop >= DOWNLOAD_MAX_REDIRECTS) throw new Fail({ status: 'failed', code: 'HTTP_ERROR', httpStatus: res.status });
        let next: URL;
        try {
          next = new URL(loc, url);
        } catch {
          throw new Fail({ status: 'failed', code: 'HOST_NOT_ALLOWED' });
        }
        if (!allow(next)) throw new Fail({ status: 'failed', code: 'HOST_NOT_ALLOWED' });
        url = next;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

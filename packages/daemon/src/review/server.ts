// Página de revisão (sessão 6.4): os arquivos dela e as rotas que ela usa, no servidor do daemon (só 127.0.0.1, com o Host já conferido por ele).
//
// Não é um segundo jeito de aprovar nem de enviar: cada operação chama um método que já existe no /rpc (campaign_*, outbound_*), com o que é da página fixo
// aqui (quem aprova e por onde). Aprovar pede o review do que foi mostrado, como no chat; a página não tem como mandar enviar.
//
// O que protege as aprovações de outra página aberta no mesmo navegador:
//   - toda rota de dados é um POST em JSON com o Origin desta página, exato (com a porta), e nunca com CORS: nenhum outro site manda um pedido assim nem lê a resposta;
//   - fora a que dá a sessão, todas pedem o token dela (sessions.ts), que nunca é um cookie: o navegador não o manda sozinho;
//   - a página não abre num quadro, e a política dela só deixa rodar e buscar o que vem daqui.
import { readFileSync } from 'node:fs';
import type http from 'node:http';
import { join } from 'node:path';
import { CAMPAIGN_ENTRY_STATUSES, CAMPAIGN_MAX_LEADS, CAMPAIGN_PAGE_MAX, ErrorCode, JOB_ID_PATTERN, MESSAGE_MAX_CHARS, Method, REPORT_MAX_ROWS, REVIEW_PATH, isErrorCode, reviewHoldParamsSchema, rpcErr, rpcOk } from '@insta/shared';
import type { BreakerStatusResult, CampaignGetResult, CampaignView, LimitsResult, MessageStatus, RpcResponse, ReviewHoldResult } from '@insta/shared';
import { z } from 'zod';
import { entryStatus } from '../campaigns/campaigns';
import { campaignOf } from '../campaigns/rules';
import type { Store } from '../db/store';
import { bearerToken } from '../security';
import { overviewOf } from './overview';
import { ReviewSessions } from './sessions';
import type { ReviewOp, ReviewUndone } from './types';

/** Quem fica gravado como aprovador. */
const APPROVED_BY = 'usuário, na página de revisão';

const HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=()',
  'Cache-Control': 'no-store',
};

/** Os arquivos da página, por nome fixo: nenhum caminho vem do pedido. */
const FILES: Record<string, { file: string; type: string }> = {
  '': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
};

const id = z.string().regex(JOB_ID_PATTERN);
const ids = z.array(id).min(1).max(CAMPAIGN_MAX_LEADS).transform((x) => [...new Set(x)]);
const onCampaign = z.object({ campaign: id }).strict();
const onMessage = z.object({ id }).strict();
const messagesSchema = z.object({ campaign: id, show: z.enum(CAMPAIGN_ENTRY_STATUSES), offset: z.number().int().min(0).max(CAMPAIGN_MAX_LEADS) }).strict();
const approveSchema = z.object({ campaign: id, reviews: z.array(z.string().max(64)).min(1).max(CAMPAIGN_MAX_LEADS), ids }).strict();
const editSchema = z.object({ id, text: z.string().max(MESSAGE_MAX_CHARS * 4) }).strict();
const resolveSchema = z.object({ id, sent: z.boolean() }).strict();
const reportSchema = z.object({ campaign: id.nullable() }).strict();
const undoSchema = z.object({ ids }).strict();

const NOT_FOUND = rpcErr(ErrorCode.NOT_FOUND, 'Mensagem não encontrada nas campanhas.');

export interface ReviewPageOptions {
  /** A pasta com os arquivos da página (dist/review); null ou incompleta = a página diz que falta o build. */
  dir: string | null;
  store: Store;
  /** Os métodos do daemon. */
  dispatch: (method: string, params: unknown) => Promise<RpcResponse>;
  extensionConnected: () => boolean;
  /** Só o nome da operação e o código do resultado. */
  log: (msg: string) => void;
  now?: () => number;
}

/** O corpo do pedido, já lido pelo daemon com o limite dele. */
type Body = { text: string } | 'too_large' | 'error';

export class ReviewPage {
  readonly #o: ReviewPageOptions;
  readonly #sessions: ReviewSessions;
  readonly #files = new Map<string, Buffer>();
  readonly #ops: Record<ReviewOp, (body: unknown) => Promise<RpcResponse>>;
  /** As que só leem: não vão para o log a cada poucos segundos. */
  static readonly #QUIET: readonly string[] = ['overview', 'messages', 'message', 'report'] satisfies ReviewOp[];

  constructor(o: ReviewPageOptions) {
    this.#o = o;
    this.#sessions = new ReviewSessions(o.now);
    if (o.dir !== null) {
      for (const { file } of Object.values(FILES)) {
        try {
          this.#files.set(file, readFileSync(join(o.dir, file)));
        } catch {
          // Falta o build: get responde isso.
        }
      }
    }
    const op = <T>(schema: z.ZodType<T>, run: (p: T) => Promise<RpcResponse>) => async (body: unknown) => {
      const p = schema.safeParse(body);
      return p.success ? run(p.data) : rpcErr(ErrorCode.BAD_REQUEST, 'Pedido fora do formato.');
    };
    this.#ops = {
      overview: op(z.object({}).strict(), () => this.#overview()),
      messages: op(messagesSchema, (p) => o.dispatch(Method.campaign_get, { ...p, limit: CAMPAIGN_PAGE_MAX })),
      message: op(onMessage, (p) => this.#message(p.id)),
      approve: op(approveSchema, (p) => o.dispatch(Method.campaign_approve, { campaign: p.campaign, reviews: p.reviews, select: { ids: p.ids }, by: APPROVED_BY, via: 'page' })),
      edit: op(editSchema, (p) => this.#change(p.id, Method.outbound_edit, p)),
      reject: op(onMessage, (p) => this.#change(p.id, Method.outbound_cancel, p)),
      undo: op(undoSchema, (p) => this.#undo(p.ids)),
      resolve: op(resolveSchema, async (p) => {
        const r = await o.dispatch(Method.outbound_resolve, p);
        return r.ok ? rpcOk({}) : r;
      }),
      pause: op(onCampaign, (p) => o.dispatch(Method.campaign_pause, p)),
      resume: op(onCampaign, (p) => o.dispatch(Method.campaign_resume, p)),
      report: op(reportSchema, (p) => o.dispatch(Method.campaign_report, { ...(p.campaign !== null ? { campaign: p.campaign } : {}), rows: REPORT_MAX_ROWS })),
    };
  }

  /** review_hold: só chega aqui quem tem o token do daemon. */
  hold(params: unknown): RpcResponse {
    const p = reviewHoldParamsSchema.safeParse(params);
    if (!p.success) return rpcErr(ErrorCode.BAD_REQUEST, 'Parâmetros inválidos.');
    this.#sessions.hold(p.data.holder, p.data.on);
    const result: ReviewHoldResult = { path: REVIEW_PATH, ready: this.#built };
    return rpcOk(result);
  }

  get #built(): boolean {
    return Object.values(FILES).every((f) => this.#files.has(f.file));
  }

  /** path: o caminho pedido, sem a query, já começando por REVIEW_PATH. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, path: string, readBody: () => Promise<Body>): Promise<void> {
    const rest = path.slice(REVIEW_PATH.length);
    if (rest.startsWith('/api/')) return this.#api(req, res, rest.slice('/api/'.length), readBody);
    const f = Object.hasOwn(FILES, rest) ? FILES[rest]! : undefined;
    if (f === undefined) return this.#send(res, 404, 'text/plain; charset=utf-8', 'Rota inexistente.');
    if (req.method !== 'GET') return this.#send(res, 405, 'text/plain; charset=utf-8', 'Use GET.');
    if (!this.#built) return this.#send(res, 503, 'text/plain; charset=utf-8', 'A página de revisão não foi compilada: rode pnpm build e reinicie o daemon.');
    this.#send(res, 200, f.type, this.#files.get(f.file)!);
  }

  /** close: o resto do corpo não interessa, e a conexão fecha depois da resposta. */
  #send(res: http.ServerResponse, status: number, type: string, body: string | Buffer, close = false): void {
    res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...(close ? { Connection: 'close' } : {}) });
    if (close) res.end(body, () => res.socket?.destroy());
    else res.end(body);
  }

  async #api(req: http.IncomingMessage, res: http.ServerResponse, name: string, readBody: () => Promise<Body>): Promise<void> {
    const reply = (status: number, body: RpcResponse, close = false) => {
      this.#send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), close);
    };
    if (req.method !== 'POST') return reply(405, rpcErr(ErrorCode.METHOD_NOT_ALLOWED, 'Use POST.'));
    // O daemon já conferiu que o Host é ele mesmo: o Origin tem de ser o deste Host, com a porta (outro programa em 127.0.0.1 é outro site).
    const site = req.headers['sec-fetch-site'];
    if (req.headers.origin !== 'http://' + req.headers.host || (site !== undefined && site !== 'same-origin')) {
      return reply(403, rpcErr(ErrorCode.FORBIDDEN, 'Só a própria página usa esta rota.'));
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return reply(415, rpcErr(ErrorCode.BAD_REQUEST, 'O corpo é JSON.'));
    if (!this.#sessions.open) return reply(403, rpcErr('REVIEW_CLOSED', 'A revisão está fechada: abra pelo card do Jarvis ou com pnpm review.'));
    if (name === 'session') return reply(200, rpcOk({ token: this.#sessions.start() }));
    if (!this.#sessions.valid(bearerToken(req.headers.authorization))) return reply(401, rpcErr(ErrorCode.UNAUTHORIZED, 'Sessão ausente ou vencida.'));
    if (!Object.hasOwn(this.#ops, name)) return reply(404, rpcErr(ErrorCode.UNKNOWN_METHOD, 'Operação desconhecida.'));
    const body = await readBody();
    if (body === 'too_large') return reply(413, rpcErr(ErrorCode.PAYLOAD_TOO_LARGE, 'Corpo grande demais.'), true);
    let json: unknown;
    try {
      json = body === 'error' ? undefined : JSON.parse(body.text);
    } catch {
      // Cai na recusa do schema.
    }
    let out: RpcResponse;
    try {
      out = await this.#ops[name as ReviewOp](json);
    } catch (err) {
      this.#o.log('erro interno na revisão (' + name + '): ' + (err instanceof Error ? err.name : 'desconhecido'));
      out = rpcErr(ErrorCode.INTERNAL, 'Erro interno do daemon.');
    }
    if (!out.ok || !ReviewPage.#QUIET.includes(name)) this.#o.log('revisão ' + name + ' -> ' + (out.ok ? 'ok' : isErrorCode(out.error.code) ? out.error.code : '(erro desconhecido)'));
    // Uma recusa das regras é uma resposta como as outras: o corpo diz o que houve.
    return reply(200, out);
  }

  async #overview(): Promise<RpcResponse> {
    const [campaigns, limits, breaker] = await Promise.all([this.#o.dispatch(Method.campaign_list, {}), this.#o.dispatch(Method.limits, {}), this.#o.dispatch(Method.breaker_status, {})]);
    if (!campaigns.ok) return campaigns;
    if (!limits.ok) return limits;
    if (!breaker.ok) return breaker;
    return rpcOk(overviewOf(this.#o.store, this.#o.extensionConnected(), {
      campaigns: (campaigns.result as { campaigns: CampaignView[] }).campaigns, limits: limits.result as LimitsResult, breaker: breaker.result as BreakerStatusResult,
    }));
  }

  /** Uma mensagem como campaign_get a mostra agora, com o review só dela quando é um rascunho. */
  async #message(messageId: string): Promise<RpcResponse> {
    // Entre achar o lugar dela e ler a página, a lista pode andar: confere, e procura de novo.
    for (let i = 0; i < 3; i++) {
      const found = campaignOf(this.#o.store, messageId);
      if (found === null) return NOT_FOUND;
      const rows = this.#o.store.db.sql
        .prepare('SELECT e.message_id AS id, e.code AS code, m.status AS m_status, m.code AS m_code FROM campaign_entries e LEFT JOIN messages m ON m.id = e.message_id WHERE e.campaign_id = ? ORDER BY e.id')
        .all(found.campaign.id) as { id: string | null; code: string | null; m_status: MessageStatus | null; m_code: string | null }[];
      const show = entryStatus(rows.find((r) => r.id === messageId)!);
      const offset = rows.filter((r) => entryStatus(r) === show).findIndex((r) => r.id === messageId);
      const r = await this.#o.dispatch(Method.campaign_get, { campaign: found.campaign.id, show, offset, limit: 1 });
      if (!r.ok || (r.result as CampaignGetResult).entries[0]?.messageId === messageId) return r;
    }
    return NOT_FOUND;
  }

  /** Só mensagens de campanha: as avulsas têm a CLI. */
  async #change(messageId: string, method: string, params: unknown): Promise<RpcResponse> {
    if (campaignOf(this.#o.store, messageId) === null) return NOT_FOUND;
    const r = await this.#o.dispatch(method, params);
    return r.ok ? this.#message(messageId) : r;
  }

  async #undo(messageIds: readonly string[]): Promise<RpcResponse> {
    const out: ReviewUndone = { messages: [], failures: [] };
    for (const m of messageIds) {
      const r = await this.#change(m, Method.outbound_reopen, { id: m });
      if (r.ok) out.messages.push(r.result as CampaignGetResult);
      else out.failures.push({ id: m, code: r.error.code, message: r.error.message });
    }
    return rpcOk(out);
  }
}

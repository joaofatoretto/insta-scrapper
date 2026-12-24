// Agendador das campanhas (sessão 6.2): escolhe quando sai a próxima mensagem aprovada e cria, para ela, um job 'outbound'. Não envia nem aprova nada: o job
// e o Outbox são os mesmos de send_approved, com todas as conferências antes do clique.
//
// Uma coisa por vez: enquanto um job dele não termina, nada novo começa. Entre dois envios passa um intervalo sorteado (CAMPAIGN_GAP), de todas as campanhas
// juntas, guardado no banco (campaigns.next_at), e no meio dele, se a fila está vazia, um job 'browse'. Antes de criar um job confere, sem gastar nada, o
// horário ativo, o descanso e o orçamento de dm_new (governor.check), a aba e a conta ativa: se algo falta, espera e diz o quê (waiting). A fila de jobs é
// por ordem de chegada, então uma leitura em andamento termina antes do envio, e uma leitura pedida depois dele espera só por ele.
//
// O que aconteceu com cada envio é lido da mensagem, nunca do job: só uma que continua approved pode ser tentada de novo, e nenhuma volta a esse estado
// depois de um clique. Por isso cair, reiniciar, pausar e retomar não repetem ninguém.
//   - uncertain (pode ter ido) ou SEND_REFUSED (o Instagram recusou): a campanha pausa, e o usuário decide;
//   - o disjuntor abriu: todas as campanhas pausam, e nenhuma volta sozinha;
//   - um erro da página, com certeza sem envio: nova tentativa depois; na CAMPAIGN_MAX_ATTEMPTS ela é pulada, e CAMPAIGN_MAX_FAILS seguidos pausam a campanha;
//   - a aba, o login ou a conta faltando: espera.
import {
  BROWSE_JOB, CAMPAIGN_GAP, CAMPAIGN_MAX_ATTEMPTS, CAMPAIGN_MAX_FAILS, CAMPAIGN_WARMUP_LEAD_MS, ENGAGE_JOB, ErrorCode, OUTBOUND_JOB, igStatusResultSchema, randomDelay,
} from '@insta/shared';
import type { CampaignView, ErrorCodeValue, MessageStatus, RpcResponse } from '@insta/shared';
import type { Store } from '../db/store';
import type { Clock } from '../governor/clock';
import type { Governor } from '../governor/governor';
import type { JobQueue } from '../jobs/queue';
import { FINAL_STATUSES } from '../jobs/types';
import type { JobRecord } from '../jobs/types';
import { suppressionOf } from '../leads/suppression';
import { Outbox } from '../outbound/outbox';
import { Campaigns } from './campaigns';
import { contactRefusal, followUpDueAt } from './rules';
import type { CampaignRow, EntryRow } from './rules';

/** De quanto em quanto tempo confere de novo o que não avisa quando muda: a aba, a conta, um envio terminando. */
const POLL_MS = 60_000;
/** Teto de uma espera (acorda e confere de novo). */
const MAX_SLEEP_MS = 3_600_000;
/** Chance de abrir, além da página inicial, um ou dois perfis de criadores. */
const PROFILE_CHANCE = 0.6;

type Waiting = NonNullable<CampaignView['waiting']>;
type Pending = EntryRow & { m_status: MessageStatus | null; m_code: string | null };

export interface SchedulerOptions {
  store: Store;
  jobs: JobQueue;
  governor: Governor;
  breaker: { status(now: number): { open: false } | { open: true; code: string }; onOpen(listener: (cause: { code: string }) => void): () => void };
  /** ig_status pelo registro do daemon: só pergunta. */
  igStatus: () => Promise<RpcResponse>;
  clock: Clock;
  rng?: () => number;
  /** Só ids e códigos. */
  log?: (msg: string) => void;
}

export class CampaignScheduler {
  readonly #o: SchedulerOptions;
  readonly #campaigns: Campaigns;
  readonly #box: Outbox;
  readonly #rng: () => number;
  readonly #waiting = new Map<string, Waiting>();
  readonly #off: (() => void)[] = [];
  #loop: Promise<void> | null = null;
  #stopping = false;
  #wake: AbortController | null = null;
  #kicked = false;
  #browse: { at: number; jobId: string | null } | null = null;

  constructor(opts: SchedulerOptions) {
    this.#o = opts;
    this.#campaigns = new Campaigns(opts.store);
    this.#box = new Outbox(opts.store);
    this.#rng = opts.rng ?? Math.random;
  }

  /** Liga (idempotente). Só depois de Outbox.recover: um envio que ficou no meio já está em uncertain. */
  start(): void {
    if (this.#loop !== null || this.#stopping) return;
    this.#off.push(this.#o.breaker.onOpen((cause) => this.#onBreaker(cause.code)), this.#o.jobs.onChange((j) => void (j.status !== 'running' && this.kick())));
    // O que ficou de uma navegação de antes não interessa mais.
    for (const j of this.#o.jobs.list({ status: ['queued', 'running', 'waiting', 'paused'], limit: 1_000 })) if (j.type === BROWSE_JOB) this.#o.jobs.cancel(j.id);
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    for (const off of this.#off.splice(0)) off();
    this.#wake?.abort();
    // Uma pergunta à aba pode estar no ar: não segura o daemon, e nada começa depois dela.
    await Promise.race([this.#loop, new Promise<void>((r) => void setTimeout(r, 2_000).unref())]);
  }

  /** Algo mudou (uma aprovação, uma pausa): confere já. */
  kick(): void {
    this.#kicked = true;
    this.#wake?.abort();
  }

  /** O que o próximo envio desta campanha espera; null = nada, ou ainda não se sabe. */
  waitingOf(campaignId: string): Waiting | null {
    return this.#waiting.get(campaignId) ?? null;
  }

  /** Os jobs do que não deve mais sair param já, sem esperar o laço. */
  release(): void {
    this.#reconcile();
    this.kick();
  }

  async #run(): Promise<void> {
    while (!this.#stopping) {
      this.#kicked = false;
      let ms: number | null;
      try {
        ms = await this.#tick();
      } catch (err) {
        if (this.#stopping) break;
        this.#log('campanhas: erro no agendador (' + ((err as Error)?.name ?? 'erro') + ')');
        ms = POLL_MS;
      }
      if (this.#stopping || this.#kicked) continue;
      const wake = new AbortController();
      this.#wake = wake;
      // Sem nenhuma campanha, só um aviso acorda: nenhum relógio fica correndo.
      if (ms === null) await new Promise<void>((resolve) => wake.signal.addEventListener('abort', () => resolve(), { once: true }));
      else if (ms > 0) await this.#o.clock.sleep(Math.min(ms, MAX_SLEEP_MS), wake.signal);
      this.#wake = null;
    }
  }

  #log(msg: string): void {
    this.#o.log?.(msg);
  }

  #sql<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.#o.store.db.sql.prepare(sql).all(...params) as T[];
  }

  #set(sql: string, ...params: (string | number | null)[]): void {
    this.#o.store.db.sql.prepare(sql).run(...params);
  }

  #pause(id: string, code: string): void {
    if (this.#campaigns.pause(id, code)) this.#log('campanha ' + id + ' pausada (' + code + ')');
  }

  #pauseAll(code: string): void {
    for (const c of this.#campaigns.list()) if (c.status === 'active') this.#pause(c.id, code);
  }

  #onBreaker(code: string): void {
    try {
      this.#pauseAll(code);
    } catch {
      // Banco indisponível: com o disjuntor aberto nada sai, e o laço pausa depois.
      this.#log('campanhas: falha ao pausar pelo disjuntor');
    }
    this.kick();
  }

  /** O intervalo até o próximo envio, de qualquer campanha, conta de agora. */
  #space(campaignId: string): void {
    const now = this.#o.clock.now();
    const gap = randomDelay(CAMPAIGN_GAP, this.#rng);
    this.#set('UPDATE campaigns SET next_at = ?, updated_at = ? WHERE id = ?', now + gap, now, campaignId);
    this.#browse = { at: now + Math.round(gap * (0.2 + 0.6 * this.#rng())), jobId: null };
  }

  /** Lê o que aconteceu com cada job começado aqui. true = um ainda anda. */
  #reconcile(): boolean {
    let live = false;
    const rows = this.#sql<Pending & { c_status: CampaignRow['status'] }>(
      `SELECT e.*, m.status AS m_status, m.code AS m_code, c.status AS c_status FROM campaign_entries e JOIN campaigns c ON c.id = e.campaign_id
       LEFT JOIN messages m ON m.id = e.message_id WHERE e.job_id IS NOT NULL OR e.warm_job_id IS NOT NULL`,
    );
    for (const e of rows) {
      const on = e.c_status === 'active' && e.m_status === 'approved';
      if (e.warm_job_id !== null && this.#warmed(e, on)) live = true;
      if (e.job_id !== null && this.#sent(e, on)) live = true;
    }
    return live;
  }

  /** Um job que já não vale: para, se ainda anda. */
  #drop(job: JobRecord | null): void {
    if (job !== null && !FINAL_STATUSES.includes(job.status)) this.#o.jobs.cancel(job.id);
  }

  /** O toque de aquecimento terminou? true = ainda anda. Ele é opcional: como quer que acabe, a DM segue. */
  #warmed(e: Pending, on: boolean): boolean {
    const job = this.#o.jobs.get(e.warm_job_id!);
    // Esperando o orçamento dele, seguraria todas as campanhas: fica sem o toque.
    if (on && (job?.status === 'queued' || job?.status === 'running')) return true;
    const result = job?.status === 'done' ? 'done' : (job?.errorCode ?? job?.pauseReason ?? 'CANCELLED');
    this.#set('UPDATE campaign_entries SET warm_job_id = NULL, warmup = ?, warmed_at = ? WHERE id = ?', result, this.#o.clock.now(), e.id);
    this.#space(e.campaign_id);
    this.#drop(job);
    return false;
  }

  /** O envio terminou? true = ainda anda. */
  #sent(e: Pending, on: boolean): boolean {
    // O clique saiu, ou está saindo: o job dele termina sozinho e diz.
    if (e.m_status === 'sending') return true;
    const job = this.#o.jobs.get(e.job_id!);
    if (on && job !== null && (job.status === 'queued' || job.status === 'running' || job.status === 'waiting')) return true;
    // Já se sabe o fim, e o job está gravando o que leu: é esperar.
    if (job?.status === 'running' && (e.m_status === 'sent' || e.m_status === 'uncertain' || e.m_status === 'failed')) return true;
    const id = e.campaign_id;
    this.#set('UPDATE campaign_entries SET job_id = NULL WHERE id = ?', e.id);
    if (e.m_status === 'sent') {
      this.#set('UPDATE campaigns SET fails = 0 WHERE id = ?', id);
      this.#space(id);
    } else if (e.m_status === 'uncertain') {
      this.#space(id);
      this.#pause(id, ErrorCode.SEND_UNCERTAIN);
    } else if (e.m_status === 'failed') {
      // Um follow-up que parou antes de escrever a alguém não atrasa os envios de ninguém.
      if (e.m_code !== ErrorCode.REPLY_UNKNOWN) this.#space(id);
      if (e.m_code === ErrorCode.SEND_REFUSED) this.#pause(id, ErrorCode.SEND_REFUSED);
    } else if (on) this.#notSent(e, job);
    this.#drop(job);
    return false;
  }

  /** O job acabou ou parou com a mensagem ainda aprovada: é certo que nada foi enviado. */
  #notSent(e: Pending, job: JobRecord | null): void {
    const id = e.campaign_id;
    if (job?.status === 'cancelled') return this.#pause(id, 'JOB_CANCELLED');
    const code = job?.errorCode ?? null;
    // O daemon reiniciou, ou a campanha parou e voltou no meio: não foi uma falha.
    if (job === null || code === ErrorCode.CAMPAIGN_STOPPED || (job.status === 'paused' && code === null)) return;
    // Pausado = falta algo do usuário (a aba, o login, a conta): o laço confere isso antes de tentar de novo, e a mensagem não tem culpa.
    if (job.status !== 'paused') {
      this.#set('UPDATE campaign_entries SET attempts = attempts + 1 WHERE id = ?', e.id);
      if (e.attempts + 1 >= CAMPAIGN_MAX_ATTEMPTS) this.#box.cancel(e.message_id!, code);
    }
    this.#set('UPDATE campaigns SET fails = fails + 1 WHERE id = ?', id);
    this.#space(id);
    if ((this.#sql<{ fails: number }>('SELECT fails FROM campaigns WHERE id = ?', id)[0]?.fails ?? 0) >= CAMPAIGN_MAX_FAILS) this.#pause(id, code ?? ErrorCode.INTERNAL);
  }

  /** Prazos vencidos, também das pausadas, e campanhas em que não sobrou ninguém. */
  #finish(now: number): void {
    for (const c of this.#campaigns.list()) {
      if (c.status === 'done') continue;
      let code: string | null = now >= c.deadline ? 'DEADLINE' : null;
      if (code === null) {
        const { counts } = this.#campaigns.view(c);
        if (counts.to_write + counts.draft + counts.approved + counts.sending === 0) code = 'COMPLETED';
      }
      if (code === null) continue;
      this.#campaigns.end(c.id, code);
      this.#log('campanha ' + c.id + ' terminou (' + code + ')');
    }
  }

  /** Um passo. Devolve quanto dormir; null = até alguém avisar. */
  async #tick(): Promise<number | null> {
    const { clock, governor, breaker, jobs } = this.#o;
    const now = clock.now();
    const b = breaker.status(now);
    // Já estava aberto quando o daemon subiu, ou abriu sem aviso.
    if (b.open) this.#pauseAll(b.code);
    this.#finish(now);
    const live = this.#reconcile();
    this.#waiting.clear();
    const open = this.#campaigns.list().filter((c) => c.status !== 'done');
    if (open.length === 0) {
      this.#stopBrowse(true);
      return null;
    }
    const untilDeadline = Math.max(1, Math.min(...open.map((c) => c.deadline)) - now);
    const idle = (ms: number) => Math.min(Math.max(1, ms), untilDeadline);
    const active = open.filter((c) => c.status === 'active');
    this.#stopBrowse(active.length === 0);
    const wait = (list: readonly CampaignRow[], code: string, until: number | null) => {
      for (const c of list) this.#waiting.set(c.id, { code, until });
    };
    if (live) {
      const waitingJob = jobs.list({ status: 'waiting', limit: 1_000 }).find((j) => this.#sql('SELECT 1 FROM campaign_entries WHERE job_id = ?1 OR warm_job_id = ?1', j.id).length > 0);
      wait(active, waitingJob?.errorCode ?? 'IN_PROGRESS', waitingJob?.retryAt ?? null);
      return idle(POLL_MS);
    }
    const ready: { c: CampaignRow; entries: Pending[] }[] = [];
    for (const c of active) {
      const entries = this.#sql<Pending>("SELECT e.*, m.status AS m_status, m.code AS m_code FROM campaign_entries e JOIN messages m ON m.id = e.message_id WHERE e.campaign_id = ? AND m.status = 'approved' ORDER BY e.attempts, e.id", c.id);
      if (entries.length === 0) wait([c], ErrorCode.NOT_APPROVED, null);
      else ready.push({ c, entries });
    }
    if (ready.length === 0) return untilDeadline;
    const mine = ready.map((r) => r.c);

    const nextAt = this.#sql<{ at: number | null }>('SELECT MAX(next_at) AS at FROM campaigns')[0]?.at ?? null;
    if (nextAt !== null && now < nextAt) {
      wait(mine, 'GAP', nextAt);
      const br = this.#browse;
      if (br !== null && br.jobId === null) {
        if (now < br.at) return idle(Math.min(br.at, nextAt) - now);
        br.jobId = await this.#startBrowse(mine);
      }
      return idle(nextAt - now);
    }
    const denied = governor.check('dm_new');
    if (denied !== null) {
      wait(mine, denied.code, denied.retryAt);
      return idle(denied.retryAt === null ? MAX_SLEEP_MS : denied.retryAt - now);
    }
    const tab = await this.#tab();
    if (this.#stopping) return null;
    if ('code' in tab) {
      wait(mine, tab.code, null);
      return idle(POLL_MS);
    }
    const here = ready.filter((r) => r.c.account_id === tab.accountId);
    wait(ready.filter((r) => r.c.account_id !== tab.accountId).map((r) => r.c), ErrorCode.ACCOUNT_CHANGED, null);
    if (here.length === 0) return idle(POLL_MS);
    // Uma campanha de cada vez: a que espera há mais tempo desde o último envio dela.
    here.sort((x, y) => (x.c.next_at ?? 0) - (y.c.next_at ?? 0) || x.c.created_at - y.c.created_at);
    let later: number | null = null;
    for (const { c, entries } of here) {
      const r = this.#startNext(c, entries);
      if (r === 'started') return idle(POLL_MS);
      if (r === 'again') return 0;
      wait([c], c.follow_up_of === null ? 'WARMUP' : ErrorCode.TOO_EARLY, r);
      later = later === null ? r : Math.min(later, r);
    }
    return idle((later ?? now + POLL_MS) - now);
  }

  /** A conta ativa, com a aba pronta para agir; ou o que falta. */
  async #tab(): Promise<{ accountId: string } | { code: ErrorCodeValue }> {
    const r = await this.#o.igStatus();
    const s = r.ok ? igStatusResultSchema.safeParse(r.result).data : undefined;
    if (s === undefined) return { code: ErrorCode.CONTENT_SCRIPT_UNAVAILABLE };
    if (!s.extensionConnected) return { code: ErrorCode.EXTENSION_NOT_CONNECTED };
    if (!s.tabOpen) return { code: ErrorCode.NO_IG_TAB };
    if (!s.loggedIn) return { code: ErrorCode.NOT_LOGGED_IN };
    if (!s.account) return { code: ErrorCode.ACCOUNT_UNKNOWN };
    return s.visible ? { accountId: s.account.id } : { code: ErrorCode.TAB_HIDDEN };
  }

  /** Começa o próximo passo desta campanha. 'again' = alguém foi pulado, escolha de novo; um número = só depois dessa hora. */
  #startNext(c: CampaignRow, entries: readonly Pending[]): 'started' | 'again' | number {
    const now = this.#o.clock.now();
    const { store } = this.#o;
    // A partir de quando cada uma pode sair; null = falta o toque. Num follow-up, os dias desde a primeira (sem ela, é pulado abaixo).
    const from = (e: Pending) => (c.follow_up_of !== null ? (followUpDueAt(store, c, e.user_id) ?? 0) : c.warmup === 'none' ? 0 : e.warmed_at === null ? null : e.warmed_at + CAMPAIGN_WARMUP_LEAD_MS);
    const due = (e: Pending) => (from(e) ?? Infinity) <= now;
    const e = entries.find(due) ?? entries.find((x) => from(x) === null);
    if (e === undefined) return Math.min(...entries.map((x) => from(x)!));
    return store.transaction(() => {
      // Enquanto a aba respondia, tudo pode ter mudado.
      const m = this.#box.get(e.message_id!);
      if (this.#campaigns.find(c.id)?.status !== 'active' || m === null || m.status !== 'approved') return 'again';
      // O que se sabe só pelo banco se resolve aqui, sem abrir o perfil de ninguém. O job confere tudo de novo.
      const handle = store.getUser(e.user_id)?.username ?? m.handle ?? undefined;
      const skip = suppressionOf(store, { userId: e.user_id, ...(handle !== undefined ? { handle } : {}) }).length > 0 ? ErrorCode.SUPPRESSED
        : (contactRefusal(store, c, e.user_id, m.id)?.code ?? null);
      if (skip !== null) {
        this.#box.failed(m.id, skip);
        return 'again';
      }
      if (!due(e)) return this.#startWarmup(c, e, handle);
      const started = this.#o.jobs.start(OUTBOUND_JOB, { id: m.id, action: 'send' }, c.account_id);
      if (!started.ok) return now + POLL_MS;
      this.#set('UPDATE campaign_entries SET job_id = ? WHERE id = ?', started.job.id, e.id);
      return 'started';
    });
  }

  #startWarmup(c: CampaignRow, e: Pending, handle: string | undefined): 'started' | 'again' {
    const { store, governor, jobs, clock } = this.#o;
    const like = c.warmup === 'like';
    const shortcode = like ? (store.postsOfOwner(e.user_id, 1)[0]?.shortcode ?? null) : null;
    let code: string | null = like && shortcode === null ? 'NO_POST' : !like && handle === undefined ? ErrorCode.NOT_FOUND : (governor.check(like ? 'like' : 'follow')?.code ?? null);
    if (code === null) {
      const started = jobs.start(ENGAGE_JOB, like ? { action: 'like', shortcode, person: e.user_id } : { action: 'follow', handle, person: e.user_id }, c.account_id);
      if (started.ok) {
        this.#set('UPDATE campaign_entries SET warm_job_id = ? WHERE id = ?', started.job.id, e.id);
        return 'started';
      }
      code = started.code;
    }
    // Sem o toque, a DM não precisa esperar por ele.
    this.#set('UPDATE campaign_entries SET warmup = ?, warmed_at = ? WHERE id = ?', code, clock.now() - CAMPAIGN_WARMUP_LEAD_MS, e.id);
    return 'again';
  }

  /** A navegação que parou à espera de algo não vale a pena; e, sem campanha enviando, nenhuma vale. */
  #stopBrowse(all: boolean): void {
    const id = this.#browse?.jobId;
    const j = id == null || id === '' ? null : this.#o.jobs.get(id);
    if (j !== null && !FINAL_STATUSES.includes(j.status) && (all || j.status === 'paused' || j.status === 'waiting')) this.#o.jobs.cancel(j.id);
  }

  /** Só com a fila vazia (outro job já é navegação) e a aba pronta. Devolve o job, ou '' = desta vez não. */
  async #startBrowse(campaigns: readonly CampaignRow[]): Promise<string> {
    const { jobs, governor } = this.#o;
    const busy = () => jobs.list({ status: ['queued', 'running'], limit: 1 }).length > 0;
    if (busy() || governor.check('page_view') !== null || 'code' in (await this.#tab()) || this.#stopping || busy()) return '';
    const creators = this.#sql<{ id: string }>(
      `SELECT DISTINCT COALESCE(p.owner_id, s.target_id) AS id FROM campaign_entries e JOIN lead_sources s ON s.lead_id = e.user_id LEFT JOIN posts p ON p.id = s.target_id
       JOIN users u ON u.id = COALESCE(p.owner_id, s.target_id) WHERE e.campaign_id IN (SELECT value FROM json_each(?)) AND s.interaction <> 'manual' AND u.username IS NOT NULL ORDER BY 1`,
      JSON.stringify(campaigns.map((c) => c.id)),
    ).map((r) => r.id);
    const profiles: string[] = [];
    while (creators.length > 0 && profiles.length < 2 && this.#rng() < PROFILE_CHANCE) profiles.push(...creators.splice(Math.floor(this.#rng() * creators.length), 1));
    const r = jobs.start(BROWSE_JOB, { profiles }, campaigns[0]!.account_id);
    return r.ok ? r.job.id : '';
  }
}

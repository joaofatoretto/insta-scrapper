// Página de revisão (sessão 6.4): quem revisa vê a pessoa ao lado da mensagem, e aprova, rejeita ou edita sem sair do teclado.
//
// O que esta tela promete:
//   - só aprova o que apareceu nela, com o review de cada texto mostrado: se um texto mudou desde então, o daemon recusa, e a tela mostra o novo para ler de novo;
//   - uma decisão é de uma mensagem que está na tela: segurar a tecla ou clicar duas vezes não repete, e a que acabou de aparecer espera um instante;
//   - um pedido sem resposta nunca vira "feito": fica marcado, e é conferido quando o daemon volta;
//   - nada aqui envia. Um envio sem resposta certa só tem um caminho: olhar a conversa e dizer o que se viu.
import type { ActionClass, CampaignEntry, CampaignEntryStatus, CampaignGetResult, CampaignReport, CampaignView, LeadView } from '@insta/shared';
import type { ReviewOp, ReviewOps, ReviewOverview, ReviewUncertain } from '../src/review/types';
import { Closed, Offline, call } from './api';
import type { Answer } from './api';
import { $, foreign, h, paint } from './dom';
import type { Child } from './dom';
import { LEAD_STATUS, STATUS_LABEL, SUPPRESSION, blockReason, campaignState, clock, date, jobLabel, moment, originText, plural, reason, short, until } from './labels';
import { reportView } from './report';

const POLL_MS = 4_000;
/** Uma decisão só vale depois de a mensagem estar escolhida por este tempo: um toque duplo não decide sobre a seguinte. */
const SETTLE_MS = 350;
/** O teto da primeira mensagem (COLD_MESSAGE_MAX_CHARS): só para o contador; quem recusa é o daemon. */
const MAX_CHARS = 500;
/** A partir daqui a bio aparece cortada, com o resto na ficha. */
const BIO_SHOWN = 180;

// As visões de uma campanha. O relatório (sessão 6.5) não tem cartões: nele, nenhuma tecla, nem a barra de baixo, age sobre uma mensagem.
type View = 'draft' | 'approved' | 'sent' | 'trouble' | 'skipped' | 'to_write' | 'report';
const VIEWS: readonly { id: View; label: string; show: readonly CampaignEntryStatus[]; empty: string }[] = [
  { id: 'draft', label: 'Para revisar', show: ['draft'], empty: '' },
  { id: 'approved', label: 'Aprovadas', show: ['sending', 'approved'], empty: 'Nenhuma mensagem aprovada à espera de envio.' },
  { id: 'sent', label: 'Enviadas', show: ['sent'], empty: 'Nada foi enviado ainda nesta campanha.' },
  { id: 'trouble', label: 'Com problema', show: ['uncertain', 'failed'], empty: 'Nenhum envio com problema.' },
  { id: 'skipped', label: 'Rejeitadas e puladas', show: ['skipped'], empty: 'Ninguém foi rejeitado nem pulado.' },
  { id: 'to_write', label: 'Sem texto', show: ['to_write'], empty: 'Todos os leads já têm uma mensagem escrita.' },
  { id: 'report', label: 'Relatório', show: [], empty: '' },
];

interface Card {
  readonly key: string;
  readonly el: HTMLElement;
  entry: CampaignEntry;
  review: string | null;
  /** Quando o fim deste texto apareceu na tela (performance.now()); null = ainda não: sem isso, nem A nem o lote o aprovam. */
  seenAt: number | null;
  /** O pedido que está no ar, em palavras. */
  busy: string | null;
  /** O pedido saiu e a resposta não veio: conferir antes de qualquer outra coisa. */
  unsure: boolean;
  note: { tone: 'warn' | 'info'; text: string } | null;
  /** O texto na caixa de edição; null = não está sendo editada. */
  editing: string | null;
}

let mode: 'loading' | 'ok' | 'down' | 'closed' = 'loading';
let over: ReviewOverview | null = null;
let campaignId = sessionStorage.getItem('campanha');
let view: View = 'draft';
let cards: Card[] = [];
/** Cresce a cada lista nova: uma resposta de uma lista que já saiu da tela não vale. */
let list = 0;
let loading = false;
let selected: string | null = null;
let selectedAt = 0;
let said: string | null = null;
/** O que foi dito com o relatório aberto, e não é de uma mensagem: só isso aparece na barra dele. */
let told: string | null = null;
const undoable: { ids: string[]; what: string }[] = [];

const campaign = (): CampaignView | null => over?.campaigns.find((c) => c.id === campaignId) ?? null;
/** O nome no meio de uma frase da página: isolado, para um caractere que inverte a escrita não alcançar o resto dela. */
const named = (e: CampaignEntry): string => String.fromCodePoint(0x2068) + nameOf(e) + String.fromCodePoint(0x2069);
/** Quem nunca pode receber: o daemon recusaria, então a tela nem oferece. */
const barred = (c: Card): boolean => (c.entry.lead?.suppressed.length ?? 0) > 0;
const viewOf = (id: View) => VIEWS.find((v) => v.id === id)!;
const countOf = (c: CampaignView, v: View): number => viewOf(v).show.reduce((n, s) => n + c.counts[s], 0);
const nameOf = (e: CampaignEntry): string => e.lead?.person.fullName?.trim() || (e.lead?.person.username ? '@' + e.lead.person.username : 'pessoa sem perfil no banco');
/** Um rascunho pronto para uma decisão, com o review do texto mostrado. */
const ready = (c: Card): boolean => c.entry.status === 'draft' && c.busy === null && !c.unsure && c.editing === null && c.review !== null;
const seenOnes = (): Card[] => cards.filter((c) => ready(c) && c.seenAt !== null && !barred(c));
/** Quantas há no daemon além das que estão na tela. */
const beyond = (): number => {
  const c = campaign();
  return c === null ? 0 : Math.max(0, countOf(c, view) - cards.filter((x) => viewOf(view).show.includes(x.entry.status)).length);
};

/** page: é da campanha ou da página, não de uma mensagem. */
function say(text: string, page = false): void {
  said = text;
  if (page && view === 'report') told = text;
  $('live').textContent = text;
  paintBar();
}

/** Uma operação; a resposta, ou null se ela não veio (a tela já mostra por quê). */
async function ask<K extends ReviewOp>(op: K, body: ReviewOps[K]['in']): Promise<Answer<ReviewOps[K]['out']> | null> {
  try {
    const r = await call(op, body);
    setMode('ok');
    return r;
  } catch (err) {
    if (err instanceof Closed) setMode('closed');
    else if (err instanceof Offline) setMode('down');
    else throw err;
    return null;
  }
}

function setMode(next: typeof mode): void {
  if (mode === next) return;
  const back = next === 'ok' && (mode === 'down' || mode === 'closed');
  mode = next;
  paintAll();
  for (const c of cards) paintCard(c);
  if (back) void recheck();
}

// O painel -------------------------------------------------------------------------------------------------------------------------

/** O que muda quando uma aprovada deixa de ser só isso: saiu, está saindo, ou alguém mexeu nela por outro caminho. */
const MOVES: readonly CampaignEntryStatus[] = ['approved', 'sending', 'sent', 'uncertain', 'failed', 'skipped'];
let polling = false;
async function refresh(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const r = await ask('overview', {});
    if (r?.ok !== true) return;
    const was = campaign();
    const before = reportCounts();
    over = r.result;
    const c = campaign();
    if (view === 'report' && before !== reportCounts()) void loadReport();
    if (was !== null && c !== null && was.id === c.id && MOVES.some((s) => was.counts[s] !== c.counts[s])) {
      // Uma resposta no inbox, ou uma supressão, pula também rascunhos que estão na tela.
      const live = was.counts.skipped !== c.counts.skipped ? ['approved', 'sending', 'draft'] : ['approved', 'sending'];
      for (const x of cards.filter((y) => live.includes(y.entry.status))) if (x.busy === null && x.editing === null) void reread(x);
    }
    if (campaign() === null) {
      // A que tem o que revisar vem primeiro.
      const first = over.campaigns.find((c) => c.counts.draft > 0 && c.status !== 'done') ?? over.campaigns[0];
      if (first !== undefined) return open(first.id);
    }
    paintAll();
  } finally {
    polling = false;
  }
}

function paintAll(): void {
  document.title = (over && drafts() > 0 ? '(' + drafts() + ') ' : '') + 'Revisão de mensagens';
  paintSide();
  paintAlerts();
  paintHead();
  if (view === 'report') paintReport();
  else paintFoot();
  paintBar();
}
const drafts = (): number => over?.campaigns.reduce((n, c) => n + (c.status === 'done' ? 0 : c.counts.draft), 0) ?? 0;

const LIMITS: Partial<Record<ActionClass, string>> = {
  dm_new: 'Primeiras mensagens e follow-ups', dm_reply: 'Respostas', follow: 'Seguir', like: 'Curtir', comment: 'Comentar', page_view: 'Páginas abertas', list_scroll: 'Rolagens', connections_scroll: 'Listas de seguidores',
};

function paintSide(): void {
  if (over === null) return paint($('side'), h('h1', null, 'Revisão de mensagens'));
  const { at, campaigns, limits, breaker, queue, queued, errors, extensionConnected } = over;
  const dm = limits.classes.dm_new;
  const held = campaigns.reduce((n, c) => n + (c.status === 'paused' ? c.counts.approved : 0), 0);
  paint(
    $('side'),
    h('h1', null, 'Revisão de mensagens'),
    campaigns.length > 0 && h('nav', { 'aria-label': 'Campanhas' }, campaigns.map((c) => {
      const s = campaignState(c, at);
      return h('button', { type: 'button', class: 'camp', 'data-k': 'camp-' + c.id, 'aria-current': c.id === campaignId ? 'true' : null, click: () => open(c.id) },
        h('span', { class: 'camp-name' }, c.name),
        h('span', { class: 'camp-meta' }, c.counts.uncertain > 0 && h('strong', { class: 'tone-doubt' }, c.counts.uncertain + ' para conferir'), c.status !== 'done' && c.counts.draft > 0 && h('strong', null, c.counts.draft + ' para revisar'), h('span', { class: 'tone-' + s.tone }, s.label)));
    })),
    h('section', { 'aria-labelledby': 's-queue' },
      h('h2', { id: 's-queue' }, 'Próximos envios'),
      !extensionConnected && [h('p', { class: 'warnline' }, 'O Chrome do Instagram não está conectado: nada sai até ele abrir.'), h('p', { class: 'quiet' }, 'Para abrir, rode ', h('code', null, 'pnpm chrome'), '.')],
      queue.length === 0 ? h('p', { class: 'quiet' }, held > 0 ? plural(held, 'aprovada espera', 'aprovadas esperam') + ' em campanha pausada.' : 'Nenhuma mensagem aprovada à espera.') : [
        over.nextAt !== null && h('p', null, 'O próximo só sai depois das ' + clock(over.nextAt, at) + '.'),
        h('ol', { class: 'queue' }, queue.map((q) => h('li', null, foreign(q.name?.trim() || '@' + (q.handle ?? '?')), h('span', { class: 'quiet' }, q.sending ? 'enviando agora' : q.campaign)))),
        queued > queue.length && h('p', { class: 'quiet' }, 'e mais ' + (queued - queue.length) + '.'),
      ]),
    h('section', { 'aria-labelledby': 's-limits' },
      h('h2', { id: 's-limits' }, 'Limites'),
      h('p', { class: breaker.breaker.open ? 'warnline' : null }, breaker.breaker.open ? 'Envios bloqueados até ' + until(breaker.breaker.closesAt!, at) + ' (disjuntor aberto).' : 'Nenhum bloqueio do Instagram (disjuntor fechado).'),
      h('div', { class: 'meter' },
        h('p', { id: 'dm-label' }, h('strong', null, dm.day.used + ' de ' + dm.day.cap), ' primeiras mensagens e follow-ups em 24 h'),
        h('progress', { max: Math.max(1, dm.day.cap), value: Math.min(dm.day.used, Math.max(1, dm.day.cap)), 'aria-labelledby': 'dm-label' }),
        !breaker.breaker.open && h('p', { class: 'quiet' }, 'Restam ' + dm.day.remaining + ' nas 24 h e ' + dm.hour.remaining + ' nesta hora.')),
      limits.activeHours.window !== null && h('p', { class: 'quiet' }, 'Horário ativo: das ' + limits.activeHours.window.start + ' às ' + limits.activeHours.window.end + (limits.activeHours.inside ? '.' : ' (agora fora dele).')),
      h('details', { 'data-k': 'limits' }, h('summary', { 'data-k': 'limits-s' }, 'Todos os limites'),
        h('table', null,
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Ação'), h('th', { scope: 'col' }, '1 hora'), h('th', { scope: 'col' }, '24 h'))),
          h('tbody', null, (Object.entries(LIMITS) as [ActionClass, string][]).map(([cls, label]) => {
            const c = limits.classes[cls];
            return h('tr', null, h('th', { scope: 'row' }, label), h('td', null, short(c.hour.used) + ' de ' + short(c.hour.limit)), h('td', null, short(c.day.used) + ' de ' + short(c.day.cap)));
          }))))),
    h('section', { 'aria-labelledby': 's-errors' },
      h('h2', { id: 's-errors' }, 'Últimos erros'),
      errors.length === 0 ? h('p', { class: 'quiet' }, 'Nenhum nos últimos 7 dias.')
        : h('ul', { class: 'errors' }, errors.map((e) => h('li', null,
          h('p', null, e.job !== null ? jobLabel(e.job) + ': ' : e.handle !== null ? [foreign('@' + e.handle), ': '] : null, e.job !== null ? lower(reason(e.code)) : reason(e.code)),
          h('p', { class: 'quiet' }, moment(e.at, at), e.campaign !== null && ', em ' + e.campaign))))),
  );
}
const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

// Os avisos ------------------------------------------------------------------------------------------------------------------------

function paintAlerts(): void {
  const b = over?.breaker.breaker;
  paint(
    $('alerts'),
    mode === 'down' && h('section', { class: 'alert stop', role: 'alert' },
      h('h2', null, 'O daemon não está respondendo'),
      h('p', null, 'Nada pode ser aprovado agora, e nada do que já estava gravado se perdeu. Abra a página de novo pelo card do Jarvis, ou rode ', h('code', null, 'pnpm review'), '. Esta tela volta sozinha.')),
    mode === 'closed' && h('section', { class: 'alert stop', role: 'alert' },
      h('h2', null, 'A revisão está fechada'),
      h('p', null, 'Por segurança, esta página só funciona enquanto o card do Jarvis (ou ', h('code', null, 'pnpm review'), ') está rodando. Abra por lá, e esta tela volta sozinha.')),
    mode === 'ok' && b?.open === true && h('section', { class: 'alert stop' },
      h('h2', null, 'Envios parados: o Instagram sinalizou um bloqueio'),
      h('p', null, 'Motivo: ' + blockReason(b.code) + ', ' + moment(b.openedAt!, over!.at) + '. Nada sai até ' + until(b.closesAt!, over!.at) + ', e as campanhas ficam pausadas até você retomar cada uma. Você pode continuar revisando.')),
    mode === 'ok' && over?.uncertain.map(uncertainBlock),
  );
}

function uncertainBlock(u: ReviewUncertain): HTMLElement {
  // Fora da campanha dele, o aviso é uma linha: está sempre à vista, e não empurra a revisão das outras.
  if (u.campaignId !== null && u.campaignId !== campaignId) {
    return h('section', { class: 'alert doubt', 'aria-label': 'Envio não confirmado' },
      h('p', null, h('strong', null, 'Um envio não foi confirmado'), ' em ' + u.campaign + ', para ', person(u), '. Nada mais sai para essa pessoa até você conferir.'),
      h('button', { type: 'button', 'data-k': 'see-' + u.id, click: () => open(u.campaignId!, 'trouble') }, 'Conferir'));
  }
  const who = u.kind === 'dm' ? [' a conversa com ', u.handle === null ? 'esta pessoa' : foreign('@' + u.handle)] : [' o post ', u.shortcode ?? '', u.handle !== null && [' de ', foreign('@' + u.handle)]];
  return h('section', { class: 'alert doubt', 'aria-label': 'Envio não confirmado' },
    h('div', null,
      h('h2', null, u.kind === 'dm' ? ['Confira a conversa com ', person(u)] : 'Confira o comentário', ': esta mensagem pode ter ido'),
      h('blockquote', null, u.text === null ? '(o texto já foi apagado)' : foreign(u.text)),
      h('p', null, 'O clique saiu ', moment(u.at, over!.at), ' e o Instagram não confirmou. No Chrome do Instagram, abra', who, ' e veja se ela está lá. Até você responder, nada mais sai para esta pessoa.')),
    uncertainActs(u));
}
const person = (u: ReviewUncertain): HTMLElement => foreign(u.name?.trim() || (u.handle === null ? 'uma pessoa' : '@' + u.handle));
const uncertainActs = (u: ReviewUncertain): HTMLElement => h('div', { class: 'acts' },
  h('button', { type: 'button', 'data-k': 'yes-' + u.id, disabled: mode !== 'ok', click: () => void resolve(u, true) }, 'Está lá: marcar como enviada'),
  h('button', { type: 'button', 'data-k': 'no-' + u.id, disabled: mode !== 'ok', click: () => void resolve(u, false) }, 'Não está lá'));

async function resolve(u: ReviewUncertain, sent: boolean): Promise<void> {
  const ok = await confirm(
    sent ? 'Marcar como enviada?' : 'Marcar como não enviada?',
    [h('p', null, 'Para ', h('strong', null, person(u)), u.handle !== null && u.name?.trim() ? [' (', foreign('@' + u.handle), ')'] : null, ': “', foreign(u.text ?? '(texto apagado)'), '”'),
      sent ? 'A pessoa conta como contatada, e não recebe outra primeira mensagem.'
        : 'Só confirme se você abriu a conversa e a mensagem não está nela. Esta não é mandada de novo, mas a pessoa volta a poder receber outra: se esta tiver ido, ela recebe duas.'],
    sent ? 'Olhei, e está lá' : 'Olhei, e não está lá',
  );
  if (!ok) return;
  const r = await ask('resolve', { id: u.id, sent });
  if (r === null) return say('Sem resposta do daemon: confira se este aviso ainda aparece.', true);
  say(r.ok ? (sent ? 'Marcada como enviada.' : 'Marcada como não enviada.') : r.message, true);
  await refresh();
  if (view === 'trouble' || view === 'sent') void load(true);
}

// A campanha -----------------------------------------------------------------------------------------------------------------------

function paintHead(): void {
  const c = campaign();
  if (c === null) return paint($('head'));
  const at = over!.at;
  const s = campaignState(c, at, over!.extensionConnected);
  const blocked = over!.breaker.breaker.open;
  const scrolled = $('head').querySelector('.views')?.scrollLeft ?? 0;
  paint(
    $('head'),
    h('div', { class: 'title' },
      h('h2', null, c.name),
      c.status === 'active' && h('button', { type: 'button', 'data-k': 'pause', disabled: mode !== 'ok', click: () => void toggle('pause') }, 'Pausar envios'),
      c.status === 'paused' && h('button', { type: 'button', class: 'main', 'data-k': 'resume', disabled: mode !== 'ok' || blocked, title: blocked ? 'O disjuntor está aberto' : null, click: () => void toggle('resume') }, 'Retomar envios')),
    h('p', { class: 'state' }, h('strong', { class: 'tone-' + s.tone }, s.label), s.detail !== null && ' ' + s.detail,
      c.status === 'paused' && blocked && ' Dá para retomar quando o bloqueio acabar, ' + moment(over!.breaker.breaker.closesAt!, at) + '.',
      h('span', { class: 'quiet' }, ' Conta: ', c.account.handle === null ? 'sem nome no banco' : foreign('@' + c.account.handle), '. Prazo: ', date(c.deadline, at).replace(/\.$/, ''), '.')),
    c.followUp !== null && h('p', null, 'Follow-up de ', h('strong', null, foreign(c.followUp.of.name)), ': cada um sai ' + plural(c.followUp.afterDays, 'dia', 'dias') + ' ou mais depois da primeira mensagem da pessoa.'),
    h('div', { class: 'views', role: 'group', 'aria-label': 'O que mostrar' }, VIEWS.filter((v) => v.id !== 'to_write' || c.counts.to_write > 0 || view === 'to_write').map((v) =>
      h('button', { type: 'button', 'data-k': 'view-' + v.id, 'aria-pressed': String(v.id === view), class: v.id === 'trouble' && c.counts.uncertain > 0 ? 'hot' : null, click: () => show(v.id) }, v.label, v.id !== 'report' && [' ', h('span', { class: 'n' }, countOf(c, v.id) + '')]))),
  );
  // Numa tela estreita as abas rolam: repintar não as move, e a que acabou de ser escolhida fica à vista.
  const views = $('head').querySelector('.views')!;
  if (views.scrollLeft !== scrolled) views.scrollLeft = scrolled;
  if (shown === c.id + view) return;
  shown = c.id + view;
  const tab = views.querySelector('[aria-pressed="true"]')!.getBoundingClientRect();
  const box = views.getBoundingClientRect();
  if (tab.left < box.left || tab.right > box.right) views.scrollLeft += tab.left - box.left;
}
/** A campanha e a aba que o alto da página mostrou por último. */
let shown = '';

async function toggle(op: 'pause' | 'resume'): Promise<void> {
  const c = campaign();
  if (c === null) return;
  if (op === 'resume' && c.counts.approved > 0) {
    const ok = await confirm('Retomar os envios?', [plural(c.counts.approved, 'mensagem aprovada volta', 'mensagens aprovadas voltam') + ' para a fila e sai' + (c.counts.approved === 1 ? '' : 'em') + ' aos poucos, dentro dos limites.', campaignState(c, over!.at).tone === 'stop' ? campaignState(c, over!.at).detail : null], 'Retomar envios');
    if (!ok) return;
  }
  const r = await ask(op, { campaign: c.id });
  if (r === null) return;
  say(r.ok ? (op === 'pause' ? 'Envios pausados.' : 'Envios retomados.') : r.message, true);
  await refresh();
}

function open(id: string, at: View = 'draft'): void {
  if (!leaveEdit()) return;
  campaignId = id;
  sessionStorage.setItem('campanha', id);
  view = at;
  reportAll = false;
  told = null;
  paintAll();
  void load(true);
}
function show(v: View): void {
  if (!leaveEdit()) return;
  view = v;
  told = null;
  paintAll();
  void load(true);
}
const dirty = (c: Card): boolean => c.editing !== null && c.editing.trim() !== (c.entry.text ?? '');
/** Um texto pela metade não se perde por um clique ao lado. */
function leaveEdit(): boolean {
  const c = cards.find(dirty);
  if (c === undefined) return true;
  say('Salve ou cancele a edição de ' + named(c.entry) + ' antes de sair.');
  select(c);
  c.el.querySelector('textarea')?.focus();
  return false;
}

// A lista --------------------------------------------------------------------------------------------------------------------------

async function load(reset: boolean): Promise<void> {
  const c = campaign();
  if (c === null) return paintFeed();
  if (view === 'report') {
    list++;
    cards = [];
    selected = null;
    loading = false;
    paintFeed();
    return loadReport();
  }
  if (loading && !reset) return;
  const mine = reset ? ++list : list;
  if (reset) {
    cards = [];
    selected = null;
    loading = true;
    paintFeed();
  }
  loading = true;
  paintFoot();
  const before = cards.length;
  let failed: string | null = null;
  for (const s of viewOf(view).show) {
    if (!reset && c.counts[s] === 0) continue;
    const r = await ask('messages', { campaign: c.id, show: s, offset: cards.filter((x) => x.entry.status === s).length });
    if (mine !== list) return;
    if (r === null) break;
    if (!r.ok) {
      failed = r.message;
      break;
    }
    for (const e of r.result.entries) if (!cards.some((x) => x.key === keyOf(e))) cards.push(newCard(e, r.result.review));
  }
  loading = false;
  // Uma que entrou antes das que estão na tela empurrou as outras: só a lista inteira a mostra.
  if (!reset && failed === null && mode === 'ok' && cards.length === before && beyond() > 0 && !cards.some((x) => x.editing !== null)) return load(true);
  if (failed !== null) say(failed);
  paintFeed();
  const next = cards.slice(before).find((x) => x.entry.status === 'draft') ?? cards[before];
  if (next !== undefined && (reset || selected === null || !decidable(find(selected)))) select(next, !reset);
}

const keyOf = (e: CampaignEntry): string => e.messageId ?? 'lead-' + e.leadId;
const find = (key: string | null): Card | undefined => cards.find((c) => c.key === key);
const decidable = (c: Card | undefined): boolean => c !== undefined && c.entry.status === 'draft' && !c.unsure;

function newCard(entry: CampaignEntry, review: string | null): Card {
  const key = keyOf(entry);
  const el = h('article', { class: 'card', tabindex: '-1', 'data-key': key, 'aria-label': 'Mensagem para ' + nameOf(entry) });
  const card: Card = { key, el, entry, review, seenAt: null, busy: null, unsure: false, note: null, editing: null };
  // Um clique no cartão também lhe dá o foco (tabindex), antes de o botão clicado agir.
  el.addEventListener('focusin', () => select(card, false, false));
  paintCard(card);
  return card;
}

function paintFeed(): void {
  const feed = $('feed');
  if (view === 'report') {
    if (reportEl.parentNode !== feed) feed.replaceChildren(reportEl);
    paintReport();
    return paintBar();
  }
  // Os cartões ficam: só entra ou sai o que mudou.
  const foot = feed.querySelector('.foot') ?? h('div', { class: 'foot' });
  feed.replaceChildren(...cards.map((c) => c.el), foot);
  paintFoot();
  paintBar();
}

/** O fim da lista: o que falta mostrar, ou por que não há nada. */
function paintFoot(): void {
  const foot = $('feed').querySelector<HTMLElement>('.foot');
  if (foot === null) return;
  const c = campaign();
  const more = beyond();
  if (mode !== 'ok' && cards.length > 0) return paint(foot);
  if (over === null) return paint(foot, mode === 'loading' && h('p', { class: 'quiet' }, 'Carregando…'));
  if (c === null) {
    return paint(foot, h('div', { class: 'empty' }, h('h3', null, 'Nenhuma campanha ainda'), h('p', null, 'Peça ao Claude para criar uma a partir de uma lista de leads. As mensagens que ele escrever aparecem aqui para você revisar.')));
  }
  if (loading) return paint(foot, h('p', { class: 'quiet' }, 'Carregando mensagens…'));
  if (more > 0) return paint(foot, h('button', { type: 'button', 'data-k': 'more', disabled: mode !== 'ok', click: () => void load(false) }, cards.length === 0 ? 'Mostrar ' + plural(more, 'mensagem', 'mensagens') : 'Mostrar mais ' + more));
  if (view !== 'draft') return paint(foot, cards.length === 0 && h('div', { class: 'empty' }, h('p', null, viewOf(view).empty)));
  if (c.counts.draft > 0) return paint(foot);
  const { to_write, approved, sending } = c.counts;
  paint(foot, h('div', { class: 'empty' },
    h('h3', null, c.status === 'done' ? 'Esta campanha terminou' : cards.length > 0 ? 'Tudo revisado nesta campanha' : 'Nada para revisar agora'),
    h('p', null,
      c.status === 'done' ? 'Veja o que saiu em Enviadas.'
        : to_write > 0 ? plural(to_write, 'lead ainda está sem texto', 'leads ainda estão sem texto') + '. Peça ao Claude para escrever as mensagens.'
        : approved + sending > 0 ? plural(approved + sending, 'mensagem aprovada espera', 'mensagens aprovadas esperam') + ' a vez de sair.' : 'As mensagens novas aparecem aqui.')));
}

// O relatório ----------------------------------------------------------------------------------------------------------------------

const reportEl = h('div', { class: 'report' });
let reportAll = false;
/** O relatório que está na tela, e de quem é (o id da campanha; '' = todas). Fica à vista enquanto o novo não chega. */
let report: { of: string; data: CampaignReport | null; error: string | null } = { of: '', data: null, error: null };
let reportAsked = 0;

/** As contas das campanhas que entram no relatório aberto: quando mudam, ele é lido de novo. Uma primeira e o follow-up dela são um relatório só. */
function reportCounts(): string {
  const root = (c: CampaignView) => c.followUp?.of.id ?? c.id;
  const c = campaign();
  return JSON.stringify(over?.campaigns.filter((x) => reportAll || (c !== null && root(x) === root(c))).map((x) => [x.id, x.status, x.counts, x.lastSentAt]));
}

async function loadReport(): Promise<void> {
  const c = campaign();
  if (c === null) return;
  const of = reportAll ? '' : c.id;
  if (report.of !== of) report = { of, data: null, error: null };
  const mine = ++reportAsked;
  paintReport();
  const r = await ask('report', { campaign: reportAll ? null : c.id });
  // Outro pedido saiu depois deste: vale o mais novo.
  if (mine !== reportAsked || r === null) return;
  report = r.ok ? { of, data: r.result, error: null } : { ...report, error: r.message };
  if (view === 'report') paintReport();
}

function paintReport(): void {
  const c = campaign();
  if (c === null) return;
  const { data, error } = report.of === (reportAll ? '' : c.id) ? report : { data: null, error: null };
  const pick = (k: string, label: string, all: boolean) => h('button', { type: 'button', 'data-k': k, 'aria-pressed': String(reportAll === all), click: () => {
    if (reportAll === all) return;
    reportAll = all;
    void loadReport();
  } }, label);
  const again = (label: string) => h('button', { type: 'button', class: 'link', 'data-k': 'rep-again', disabled: mode !== 'ok', click: () => void loadReport() }, label);
  paint(
    reportEl,
    h('div', { class: 'scope' },
      h('div', { class: 'pick', role: 'group', 'aria-label': 'De que campanhas' }, pick('rep-one', 'Esta campanha', false), pick('rep-all', 'Todas as campanhas', true)),
      data !== null && h('p', { class: 'quiet' }, 'Contado ' + moment(data.at, over!.at) + '.', again('Contar de novo'))),
    !reportAll && c.followUp !== null && h('p', null, 'Este é o relatório de ', h('strong', null, foreign(c.followUp.of.name)), ': um follow-up conta junto com a primeira mensagem dele.'),
    error !== null && h('p', { class: 'warnline', role: 'alert' }, 'Não deu para ler o relatório. ' + error + ' ', data === null && again('Tentar de novo')),
    data !== null ? reportView(data) : error === null && mode === 'ok' && h('p', { class: 'quiet' }, 'Carregando o relatório…'),
  );
}

// Um cartão ------------------------------------------------------------------------------------------------------------------------

/** Um texto conta como visto quando o fim dele, com os botões, aparece acima da barra de baixo. */
const watcher = new IntersectionObserver((entries) => {
  let changed = false;
  for (const x of entries) {
    const card = find((x.target.closest('.card') as HTMLElement | null)?.dataset.key ?? null);
    if (!x.isIntersecting || card === undefined || card.seenAt !== null) continue;
    card.seenAt = performance.now();
    changed = true;
  }
  if (changed) paintBar();
}, { rootMargin: '0px 0px -64px 0px', threshold: 1 });

function paintCard(card: Card): void {
  const { entry: e, el } = card;
  el.dataset.state = card.busy !== null ? 'busy' : e.status === 'skipped' ? 'skipped' : e.status;
  // A caixa de edição não é refeita enquanto se escreve nela.
  if (card.editing !== null && el.querySelector('textarea') !== null) return paintEditor(card);
  const inside = el.contains(document.activeElement);
  const k = inside ? document.activeElement!.getAttribute('data-k') : null;
  const opened = el.querySelector('details[open]') !== null;
  el.querySelectorAll('.acts').forEach((x) => watcher.unobserve(x));
  el.replaceChildren(who(e, opened), h('div', { class: 'msg' }, card.editing !== null ? editor(card) : message(card)));
  if (card.editing !== null) paintEditor(card);
  else if (card.seenAt === null && e.status === 'draft') watcher.observe(el.querySelector('.acts')!);
  if (inside) (k === null ? null : el.querySelector<HTMLElement>('[data-k="' + CSS.escape(k) + '"]:not([disabled])') ?? el)?.focus({ preventScroll: true });
}

function who(e: CampaignEntry, opened: boolean): HTMLElement {
  const lead = e.lead;
  if (lead === null) return h('div', { class: 'who' }, h('h3', null, 'Perfil apagado'), h('p', { class: 'quiet' }, 'Os dados desta pessoa já saíram do banco.'));
  const p = lead.person;
  const at = over!.at;
  const bio = p.biography?.trim() ?? '';
  const facts = [p.followers !== null && short(p.followers) + (p.followers === 1 ? ' seguidor' : ' seguidores'), p.category && foreign(p.category), p.isPrivate === true && 'perfil privado', p.isVerified === true && 'verificado'].filter((x) => !!x) as Child[];
  const [first, ...others] = lead.origins;
  return h('div', { class: 'who' },
    h('h3', null, foreign(p.fullName?.trim() || '@' + (p.username ?? '?'))),
    p.username !== null && h('p', { class: 'handle' }, foreign('@' + p.username)),
    lead.suppressed.length > 0 && h('p', { class: 'flag' }, 'Na lista de supressão: ' + lead.suppressed.map((s) => SUPPRESSION[s] ?? s).join(', ') + '. Não recebe mensagem.'),
    e.lastDmAt !== null && h('p', { class: 'flag' }, 'Já recebeu uma mensagem sua ' + moment(e.lastDmAt, at) + '; o histórico foi corrigido depois.'),
    facts.length > 0 && h('p', null, facts.map((f, i) => [i > 0 && ', ', f])),
    bio !== '' && h('p', { class: 'bio' }, foreign(bio.length > BIO_SHOWN ? bio.slice(0, BIO_SHOWN).trimEnd() + '…' : bio)),
    first !== undefined && h('p', null, foreign(originText(first)), ' ', h('span', { class: 'quiet' }, date(first.lastSeenAt, at))),
    lead.tags.length > 0 && h('ul', { class: 'tags', 'aria-label': 'Etiquetas' }, lead.tags.map((t) => h('li', null, t))),
    lead.notes[0] !== undefined && h('p', { class: 'note' }, h('span', { class: 'quiet' }, 'Nota: '), foreign(lead.notes[0].text)),
    h('details', { open: opened }, h('summary', { 'data-k': 'more' }, 'Ficha completa'), record(lead, bio, others, at)));
}

function record(lead: LeadView, bio: string, others: LeadView['origins'], at: number): Child {
  const p = lead.person;
  const row = (label: string, ...value: Child[]) => [h('dt', null, label), h('dd', null, value)];
  return h('dl', null,
    row('Etapa', LEAD_STATUS[lead.status] ?? lead.status),
    bio.length > BIO_SHOWN && row('Bio inteira', foreign(bio)),
    p.externalUrl !== null && row('Link no perfil', foreign(p.externalUrl)),
    p.following !== null && row('Segue', plural(p.following, 'conta', 'contas')),
    p.posts !== null && row('Publicou', plural(p.posts, 'post', 'posts')),
    others.length > 0 && row('Outras origens', others.map((o) => h('p', null, foreign(originText(o)), ' ', h('span', { class: 'quiet' }, date(o.lastSeenAt, at))))),
    lead.lists.length > 0 && row('Listas', lead.lists.join(', ')),
    lead.notes.length > 1 && row('Outras notas', lead.notes.slice(1).map((n) => h('p', null, foreign(n.text), ' ', h('span', { class: 'quiet' }, date(n.at, at))))),
    row('Histórico', lead.history.map((x) => h('p', null, (LEAD_STATUS[x.to] ?? x.to) + ' ', h('span', { class: 'quiet' }, date(x.at, at)), x.reason !== '' && [': ', foreign(x.reason)]))),
    p.readAt !== null && row('Perfil lido', date(p.readAt, at)));
}

function message(card: Card): Child[] {
  const { entry: e } = card;
  const c = campaign()!;
  const at = over!.at;
  const off = mode !== 'ok' || card.busy !== null || card.unsure;
  const btn = (k: string, label: string, act: () => void, key?: string, cls?: string) => h('button', { type: 'button', 'data-k': k, class: cls, disabled: off, click: (ev) => (ev as MouseEvent).detail > 1 || act(), 'aria-keyshortcuts': key }, label, key !== undefined && h('kbd', { 'aria-hidden': 'true' }, key));
  const mine = e.status === 'skipped' && e.code === 'CANCELLED';
  const doubt = over!.uncertain.find((u) => u.id === e.messageId);
  const status = card.busy ?? (mine ? 'Rejeitada' : e.status === 'draft' ? null : STATUS_LABEL[e.status]);
  const from = e.first !== null && (e.status === 'draft' || e.status === 'approved') && e.first.dueAt > at ? e.first.dueAt : null;
  const when = e.status === 'sent' && e.sentAt !== null ? moment(e.sentAt, at) : e.status === 'approved' && e.approval !== null ? moment(e.approval.at, at) : null;
  return [
    earlier(e),
    e.text !== null ? h('p', { class: 'bubble' }, foreign(e.text)) : h('p', { class: 'quiet' }, e.status === 'to_write' ? 'Ainda sem mensagem. Peça ao Claude para escrever.' : 'Sem texto.'),
    e.status === 'draft' && barred(card) && h('p', { class: 'status' }, h('strong', null, 'Não pode receber'), ': está na lista de supressão.'),
    status !== null && h('p', { class: 'status' }, h('strong', null, status), when !== null && ' ' + when),
    from !== null && h('p', { class: 'quiet' }, 'Só sai ' + moment(from, at) + ' ou depois.'),
    card.note !== null && h('p', { class: 'cardnote ' + card.note.tone }, card.note.text),
    card.unsure && h('p', { class: 'cardnote warn' }, 'O daemon não respondeu: não dá para saber se gravou. A tela confere quando ele voltar.'),
    (e.status === 'skipped' || e.status === 'failed') && e.code !== null && !mine && h('p', null, e.first !== null && e.code === 'WRONG_STATUS' ? 'O lead não está mais em “contatado” no funil: o follow-up não sai.' : reason(e.code)),
    e.status === 'uncertain' && doubt !== undefined && uncertainActs(doubt),
    h('div', { class: 'acts' },
      e.status === 'draft' && c.status !== 'done' && [!barred(card) && [btn('approve', 'Aprovar', () => void approve(card), 'A', 'main'), btn('edit', 'Editar', () => edit(card), 'E')], btn('reject', 'Rejeitar', () => void reject(card), 'R', 'no')],
      e.status === 'approved' && [btn('undo', 'Desfazer aprovação', () => void undo([card.key], 'Aprovação desfeita')), view === 'approved' && [btn('edit', 'Editar', () => edit(card), 'E'), btn('reject', 'Rejeitar', () => void reject(card), 'R', 'no')]],
      mine && (c.status !== 'done' || c.code === 'COMPLETED') && btn('undo', 'Voltar para revisão', () => void undo([card.key], 'De volta para revisão'))),
  ];
}

/** Num follow-up, o que a pessoa já recebeu: quem aprova lê os dois textos, e não confunde um com o outro. */
function earlier(e: CampaignEntry): Child {
  if (e.first === null) return null;
  return [
    h('div', { class: 'earlier' }, h('p', { class: 'quiet' }, 'Primeira mensagem, já enviada ' + moment(e.first.sentAt, over!.at)), h('blockquote', null, e.first.text === null ? '(o texto já foi apagado pela retenção)' : foreign(e.first.text))),
    e.text !== null && h('p', { class: 'which' }, e.status === 'draft' ? 'Follow-up para aprovar' : 'Follow-up'),
  ];
}

// Decidir --------------------------------------------------------------------------------------------------------------------------

/** O cartão com o que o daemon tem agora. */
function put(card: Card, r: CampaignGetResult): void {
  const e = r.entries[0];
  if (e === undefined) return;
  if (e.text !== card.entry.text) card.seenAt = null;
  card.entry = e;
  card.review = r.review;
}

/** Pede uma mudança num cartão; false = não foi, e o cartão diz por quê. */
async function change<K extends 'approve' | 'reject' | 'edit'>(card: Card, busy: string, op: K, body: ReviewOps[K]['in']): Promise<ReviewOps[K]['out'] | null> {
  card.busy = busy;
  card.note = null;
  paintCard(card);
  paintBar();
  const r = await ask(op, body);
  card.busy = null;
  card.unsure = r === null && mode === 'down';
  if (card.unsure && card.editing !== null) card.note = { tone: 'warn', text: 'O daemon não respondeu: o texto pode ter sido salvo. Quando ele voltar, salve de novo ou cancele para ver o que ficou.' };
  else if (r?.ok === false) card.note = { tone: 'warn', text: r.message };
  paintCard(card);
  return r?.ok === true ? r.result : null;
}

async function reread(card: Card): Promise<void> {
  const before = card.entry;
  const asked = card.unsure || card.note !== null;
  const r = await ask('message', { id: card.key });
  if (r === null || card.busy !== null || card.editing !== null) return;
  card.unsure = false;
  if (!r.ok) card.note = { tone: 'warn', text: r.message };
  else {
    const review = card.review;
    put(card, r.result);
    if (card.entry.text !== before.text) {
      card.note = { tone: 'warn', text: card.entry.status === 'draft' ? 'O texto mudou desde que esta página abriu. Leia de novo antes de aprovar.' : 'O texto mudou por outro caminho desde que esta página abriu: o que vale é este.' };
    } else if (!asked && card.review === review && JSON.stringify(card.entry) === JSON.stringify(before)) return;
  }
  paintCard(card);
}

/** Aprova estes cartões, com os textos que a tela mostrou. */
async function approve(...these: Card[]): Promise<void> {
  const chosen = these.filter((x) => ready(x) && !barred(x));
  const c = campaign();
  if (these.length === 1 && barred(these[0]!)) return say('Não foi aprovada: ' + named(these[0]!.entry) + ' está na lista de supressão.');
  if (chosen.length === 0 || c === null) return;
  const body = { campaign: c.id, reviews: [...new Set(chosen.map((x) => x.review!))], ids: chosen.map((x) => x.key) };
  const [one] = chosen;
  for (const x of chosen) Object.assign(x, { busy: 'Aprovando…', note: null });
  chosen.forEach(paintCard);
  // A próxima vem já: a resposta deste chega enquanto se lê a outra.
  if (chosen.length === 1) advance(one!);
  const r = await ask('approve', body);
  for (const x of chosen) {
    x.busy = null;
    if (r === null) x.unsure = mode === 'down';
  }
  if (r === null) return chosen.forEach(paintCard);
  if (!r.ok) {
    // Um texto mudou, ou a mensagem já não é um rascunho: nada foi aprovado. A tela mostra o que há agora.
    for (const x of chosen) await reread(x);
    chosen.forEach(paintCard);
    const changed = chosen.some((x) => x.note !== null);
    if (!changed) chosen.forEach((x) => ((x.note = { tone: 'warn', text: r.message }), paintCard(x)));
    say(changed ? 'Nada foi aprovado: um texto mudou desde que a página abriu.' : 'Nada foi aprovado. ' + r.message);
    return void refresh();
  }
  const { approved, already, failures } = r.result;
  const refused = new Map(failures.map((f) => [f.leadId, f]));
  // Só se sabe quem foi aprovada com o texto da tela se ninguém já estava aprovada (com outro texto, talvez) e a lista de recusas veio inteira.
  const sure = already === 0 && r.result.failed === failures.length;
  const done: Card[] = [];
  for (const x of chosen) {
    const f = refused.get(x.entry.leadId);
    if (f === undefined && sure) {
      x.entry = { ...x.entry, status: 'approved', approval: { by: 'você', at: over!.at, via: 'page' } };
      x.review = null;
    } else {
      // Quem foi recusada pode já ter saído, ou sido pulada, por outro caminho: a tela mostra isso, em vez de um rascunho.
      await reread(x);
      if (f !== undefined && x.entry.status === 'draft') x.note = { tone: 'warn', text: 'Não foi aprovada. ' + (reason(f.code).startsWith('Código') ? f.message : reason(f.code)) };
    }
    if (x.entry.status === 'approved') done.push(x);
    paintCard(x);
  }
  if (done.length > 0) undoable.push({ ids: done.map((x) => x.key), what: 'Aprovação desfeita' });
  const name = named(one!.entry);
  const said = chosen.length === 1 ? [approved === 1 ? 'Aprovada: ' + name : already === 1 ? 'Já estava aprovada por outro caminho, confira o texto: ' + name : 'Não foi aprovada: ' + name] : [
    approved === 0 ? 'Nenhuma aprovada agora' : plural(approved, 'aprovada', 'aprovadas'),
    already > 0 && plural(already, 'já estava aprovada', 'já estavam aprovadas') + ' por outro caminho (confira o texto)',
    r.result.failed > 0 && plural(r.result.failed, 'não pôde ser aprovada', 'não puderam ser aprovadas'),
  ];
  say(said.filter((x) => x !== false).join('; ') + '.');
  await refresh();
  more();
}

async function approveAll(): Promise<void> {
  // O que se confirma é exatamente o que tinha aparecido ao perguntar, mesmo que outra chegue no meio.
  if (cards.some((x) => x.editing !== null)) return say('Salve ou cancele o texto aberto antes de aprovar várias.');
  const these = seenOnes();
  if (these.length === 0) return;
  const c = campaign()!;
  const out = cards.filter((x) => ready(x) && barred(x));
  const left = c.counts.draft - these.length - out.length;
  const ok = await confirm('Aprovar ' + (these.length === 1 ? 'esta mensagem?' : 'estas ' + these.length + ' mensagens?'), [
    'Cada pessoa recebe uma vez o texto que você viu, ' + (c.status === 'active' ? 'aos poucos, dentro dos limites.' : 'só depois de você retomar a campanha.'),
    h('ul', { class: 'names' }, these.map((x) => h('li', null, h('strong', null, foreign(nameOf(x.entry))), h('p', null, foreign(x.entry.text!))))),
    out.length > 0 && h('p', null, 'Não ' + (out.length === 1 ? 'entra ' : 'entram '), out.map((x, i) => [i > 0 && ', ', foreign(nameOf(x.entry))]), ': na lista de supressão.'),
    left > 0 && (left === 1 ? 'Fica de fora 1 rascunho que ainda não apareceu na tela.' : 'Ficam de fora ' + left + ' rascunhos que ainda não apareceram na tela.'),
  ], 'Aprovar ' + plural(these.length, 'mensagem', 'mensagens'));
  if (ok) await approve(...these);
}

async function reject(card: Card): Promise<void> {
  if (!['draft', 'approved'].includes(card.entry.status) || card.busy !== null || card.unsure || mode !== 'ok') return;
  const from = card.entry.status;
  if (from === 'draft') advance(card);
  const r = await change(card, 'Rejeitando…', 'reject', { id: card.key });
  if (r === null) return say(card.unsure ? 'Sem resposta do daemon: a tela confere quando ele voltar.' : 'Não foi rejeitada: ' + named(card.entry) + '.');
  put(card, r);
  paintCard(card);
  undoable.push({ ids: [card.key], what: 'Rejeição desfeita' });
  say('Rejeitada: ' + named(card.entry) + '.');
  await refresh();
  more();
}

async function undo(ids: string[], what: string): Promise<void> {
  const r = await ask('undo', { ids });
  if (r === null) {
    for (const x of cards.filter((y) => ids.includes(y.key))) {
      x.unsure = mode === 'down';
      paintCard(x);
    }
    return say('Sem resposta do daemon: a tela confere quando ele voltar.');
  }
  if (!r.ok) return say(r.message);
  const { messages, failures } = r.result;
  let first: Card | undefined;
  for (const m of messages) {
    const card = find(m.entries[0]?.messageId ?? null);
    if (card === undefined) continue;
    put(card, m);
    card.note = null;
    paintCard(card);
    first ??= card;
  }
  for (const f of failures) {
    const card = find(f.id);
    if (card === undefined) continue;
    await reread(card);
    card.note = { tone: 'warn', text: 'Não deu para desfazer. ' + f.message };
    paintCard(card);
  }
  for (const u of undoable) u.ids = u.ids.filter((id) => !ids.includes(id));
  say(messages.length === 0 ? 'Não deu para desfazer. ' + (failures[0]?.message ?? '') : what + (messages.length > 1 ? ' em ' + messages.length + ' mensagens' : ': ' + named(messages[0]!.entries[0]!)) + '.' + (failures.length > 0 ? ' ' + plural(failures.length, 'não voltou', 'não voltaram') + ': já saiu ou está saindo.' : ''));
  if (first !== undefined) select(first, true);
  await refresh();
}

function undoLast(): void {
  while (undoable.length > 0) {
    const u = undoable.pop()!;
    if (u.ids.length > 0) return void undo(u.ids, u.what);
  }
  say('Nada para desfazer.');
}

function edit(card: Card): void {
  if (!['draft', 'approved'].includes(card.entry.status) || card.busy !== null || card.unsure || mode !== 'ok') return;
  if (campaign()?.status === 'done') return;
  card.editing = card.entry.text ?? '';
  card.note = null;
  paintCard(card);
  select(card);
  const box = card.el.querySelector('textarea')!;
  box.focus({ preventScroll: true });
  box.setSelectionRange(box.value.length, box.value.length);
  paintBar();
}

function editor(card: Card): Child[] {
  const box = h('textarea', { rows: '6', 'aria-label': 'Texto da mensagem', 'data-k': 'text' });
  box.value = card.editing!;
  box.addEventListener('input', () => {
    card.editing = box.value;
    paintEditor(card);
  });
  return [
    earlier(card.entry),
    box,
    h('p', { class: 'count' }),
    card.entry.status === 'approved' && h('p', { class: 'quiet' }, 'Mudar o texto desfaz a aprovação: você aprova de novo depois.'),
    h('p', { class: 'cardnote warn', role: 'alert' }),
    h('div', { class: 'acts' },
      h('button', { type: 'button', class: 'main save', 'data-k': 'save', click: () => void save(card) }, 'Salvar rascunho', h('kbd', { 'aria-hidden': 'true' }, 'Ctrl Enter')),
      h('button', { type: 'button', 'data-k': 'cancel', click: () => stopEdit(card) }, 'Cancelar', h('kbd', { 'aria-hidden': 'true' }, 'Esc'))),
  ];
}
function paintEditor(card: Card): void {
  const n = card.editing!.trim().length;
  const count = card.el.querySelector('.count')!;
  count.textContent = n + ' de ' + MAX_CHARS + ' caracteres';
  count.classList.toggle('over', n > MAX_CHARS);
  card.el.querySelector('.msg .cardnote')!.textContent = card.note?.text ?? '';
  card.el.querySelector<HTMLButtonElement>('.save')!.disabled = mode !== 'ok' || card.busy !== null || n === 0 || n > MAX_CHARS;
}
function stopEdit(card: Card): void {
  card.editing = null;
  card.note = null;
  paintCard(card);
  card.el.focus({ preventScroll: true });
  paintBar();
  // O salvamento que ficou sem resposta: agora que a caixa fechou, dá para mostrar o que o daemon tem.
  if (card.unsure) void reread(card);
}
async function save(card: Card): Promise<void> {
  if (card.editing === null || card.busy !== null) return;
  if (!dirty(card)) return stopEdit(card);
  const was = card.entry.status;
  const r = await change(card, 'Salvando…', 'edit', { id: card.key, text: card.editing });
  if (r === null) return;
  put(card, r);
  stopEdit(card);
  for (const u of undoable) u.ids = u.ids.filter((id) => id !== card.key);
  if (was === 'approved') {
    card.note = { tone: 'info', text: 'O texto mudou, e a aprovação caiu. Aprove de novo para ela sair.' };
    paintCard(card);
  }
  say('Texto salvo: ' + named(card.entry) + '.');
  await refresh();
}

/** Depois de o daemon voltar: confere o que ficou sem resposta e, se a lista não chegou, pede de novo. */
async function recheck(): Promise<void> {
  await refresh();
  if (cards.length === 0) return load(true);
  for (const c of cards.filter((x) => x.unsure)) await reread(c);
}

// Andar ----------------------------------------------------------------------------------------------------------------------------

function select(card: Card, scroll = true, focus = true): void {
  if (selected !== card.key) {
    if (selected !== null) find(selected)?.el.removeAttribute('aria-current');
    selected = card.key;
    selectedAt = performance.now();
    card.el.setAttribute('aria-current', 'true');
  }
  if (focus && !card.el.contains(document.activeElement)) card.el.focus({ preventScroll: true });
  if (scroll) card.el.scrollIntoView({ block: card.el.offsetHeight > innerHeight * 0.6 ? 'start' : 'center' });
}

/** A próxima por decidir, para baixo; no fim, a primeira que ficou para trás. */
function advance(from: Card): void {
  const at = cards.indexOf(from);
  const next = [...cards.slice(at + 1), ...cards.slice(0, at)].find((c) => decidable(c) && c.busy === null);
  if (next !== undefined) select(next);
}
function step(by: 1 | -1): void {
  const at = cards.findIndex((c) => c.key === selected);
  const next = cards[at + by];
  if (next !== undefined) select(next);
  else if (by === 1 && beyond() > 0) void load(false);
}
/** Decidiu tudo o que estava na tela: as próximas vêm sozinhas. */
function more(): void {
  if (view === 'draft' && mode === 'ok' && !cards.some((c) => c.entry.status === 'draft') && beyond() > 0) void load(false);
}

/** Os atalhos que não têm um botão com a letra ao lado de cada mensagem. */
const KEYS: readonly [string, string][] = [['J', 'próxima'], ['K', 'anterior']];

function paintBar(): void {
  const bar = $('bar');
  bar.hidden = campaign() === null || mode !== 'ok' || (view === 'report' && told === null);
  if (bar.hidden) return;
  if (view === 'report') return paint(bar, h('div', { class: 'said' }, h('p', { title: told }, told)));
  // Com um texto aberto na caixa, o lote espera: quem edita ainda não decidiu.
  const n = view === 'draft' && !cards.some((x) => x.editing !== null) ? seenOnes().length : 0;
  const last = undoable.findLast((u) => u.ids.length > 0);
  paint(
    bar,
    h('div', { class: 'said' }, h('p', { title: said }, said), last !== undefined && said !== null && h('button', { type: 'button', class: 'link', 'data-k': 'undo-last', click: undoLast }, 'Desfazer', h('kbd', { 'aria-hidden': 'true' }, 'Z'))),
    h('p', { class: 'keys' }, KEYS.map(([k, what]) => h('span', null, h('kbd', null, k), ' ' + what))),
    n > 0 && h('button', { type: 'button', class: 'all', 'data-k': 'all', 'aria-keyshortcuts': 'Shift+A', click: () => void approveAll() }, n === 1 ? 'Aprovar a que apareceu na tela' : 'Aprovar as ' + n + ' que apareceram na tela', h('kbd', { 'aria-hidden': 'true' }, 'Shift A')),
  );
}

/** Uma pergunta; true = confirmou. O foco começa em Voltar: um Enter a mais não confirma nada. */
function confirm(title: string, body: Child[], yes: string): Promise<boolean> {
  const d = $('dialog') as HTMLDialogElement;
  if (d.open) return Promise.resolve(false);
  return new Promise((resolve) => {
    const answer = (ok: boolean) => {
      d.removeEventListener('close', cancelled);
      d.close();
      resolve(ok);
    };
    const cancelled = () => answer(false);
    d.addEventListener('close', cancelled);
    d.setAttribute('aria-labelledby', 'dialog-t');
    d.replaceChildren(h('h2', { id: 'dialog-t' }, title), ...body.filter((b) => !!b).map((b) => (typeof b === 'string' ? h('p', null, b) : (b as Node))),
      h('div', { class: 'acts' }, h('button', { type: 'button', class: 'main', click: () => answer(true) }, yes), h('button', { type: 'button', autofocus: true, click: cancelled }, 'Voltar')));
    d.showModal();
  });
}

document.addEventListener('keydown', (e) => {
  // Enter ou espaço segurado aperta um botão atrás do outro, até o de uma pergunta que acabou de abrir.
  if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target instanceof HTMLButtonElement) return e.preventDefault();
  // No relatório não há mensagem para decidir, nem para desfazer sem ver.
  if (view === 'report') return;
  const card = find(selected);
  if (e.target instanceof HTMLTextAreaElement) {
    if (card === undefined || card.editing === null) return;
    if (e.key === 'Escape') stopEdit(card);
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.repeat) void save(card);
    else return;
    return e.preventDefault();
  }
  if (e.ctrlKey || e.metaKey || e.altKey || ($('dialog') as HTMLDialogElement).open || mode !== 'ok') return;
  const key = e.key.toLowerCase();
  if (key === 'j') step(1);
  else if (key === 'k') step(-1);
  // Daqui para baixo, uma tecla decide algo: segurada, vale uma vez.
  else if (e.repeat) return;
  else if (key === 'a' && e.shiftKey) {
    if (view === 'draft') void approveAll();
  } else if (key === 'z') undoLast();
  else if (card === undefined || card.editing !== null) return;
  else if (key === 'e') edit(card);
  else if (key !== 'a' && key !== 'r') return;
  // Fora da visão das aprovadas, R só rejeita um rascunho: no fim da lista, quem está no ritmo não derruba a que acabou de aprovar.
  else if (card.entry.status !== 'draft' && (key === 'a' || view !== 'approved')) return;
  else if (key === 'a' && card.seenAt === null && !barred(card)) {
    card.el.querySelector('.acts')?.scrollIntoView({ block: 'end' });
    say('Leia a mensagem até o fim e aperte A de novo.');
  } else if (performance.now() - Math.max(selectedAt, card.seenAt ?? 0) < SETTLE_MS) say('Rápido demais: olhe a mensagem e decida de novo.');
  else if (key === 'a') void approve(card);
  else void reject(card);
  e.preventDefault();
});
addEventListener('beforeunload', (e) => {
  if (cards.some(dirty)) e.preventDefault();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
// Voltar para esta janela com uma tecla já no caminho não decide nada. O relatório é lido de novo: uma resposta anotada não mexe nas contas do painel.
addEventListener('focus', () => {
  selectedAt = performance.now();
  if (view === 'report' && mode === 'ok') void loadReport();
});

setInterval(() => {
  if (!document.hidden) void refresh();
}, POLL_MS);
paintAll();
paintFeed();
void refresh();

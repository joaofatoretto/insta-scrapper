// Página de revisão (sessão 6.4): as mensagens de uma campanha, todas numa folha ou uma por vez; quem revisa aprova, rejeita ou edita sem sair do teclado.
//
// O que esta tela promete:
//   - só aprova o que foi lido nela, do começo ao fim (reading.ts), com o review de cada texto mostrado: se um texto mudou desde então, o daemon recusa, e a
//     tela mostra o novo para ler de novo;
//   - "Aprovar todas" só pergunta depois de todas carregadas e lidas, e aprova exatamente essas;
//   - uma decisão é de uma mensagem que está na tela: segurar a tecla ou clicar duas vezes não repete, e a que acabou de aparecer espera um instante;
//   - um pedido sem resposta nunca vira "feito": fica marcado, e é conferido quando o daemon volta;
//   - nada aqui envia. Um envio sem resposta certa só tem um caminho: olhar a conversa e dizer o que se viu.
import type { CampaignEntry, CampaignEntryStatus, CampaignGetResult, CampaignReport, CampaignView } from '@insta/shared';
import type { ReviewOp, ReviewOps, ReviewOverview, ReviewUncertain } from '../src/review/types';
import { Closed, Offline, call } from './api';
import type { Answer } from './api';
import { $, foreign, h, icon, linesOf, paint, sun, sunDefs } from './dom';
import type { Child } from './dom';
import { CAMPAIGN_STATUS, STATUS_LABEL, blockReason, campaignState, clock, moment, plural, reason, until } from './labels';
import { again, nameOf, suppression, title, who, whoLine } from './person';
import { SETTLE_MS, follow, inside, lose, unread } from './reading';
import type { Reading, Span } from './reading';
import { reportView } from './report';
import { sendsView } from './sends';

const POLL_MS = 4_000;
/** O teto da primeira mensagem (COLD_MESSAGE_MAX_CHARS): só para o contador; quem recusa é o daemon. */
const MAX_CHARS = 500;
/** Um texto mais longo que isto aparece em letra menor, uma por vez. */
const LONG_CHARS = 260;
/** Até aqui, o progresso tem um pedaço por mensagem; depois, uma barra só. */
const MAX_SEGMENTS = 20;
// As visões de uma campanha. A revisão tem dois modos (layout); as outras são listas. O relatório (sessão 6.5) não tem cartões: nele, nenhuma tecla age sobre uma mensagem.
type View = 'draft' | 'approved' | 'sent' | 'trouble' | 'skipped' | 'to_write' | 'report';
const VIEWS: readonly { id: View; label: string; show: readonly CampaignEntryStatus[]; empty: string }[] = [
  { id: 'draft', label: 'Revisar', show: ['draft'], empty: '' },
  { id: 'approved', label: 'Aprovadas', show: ['sending', 'approved'], empty: 'Nenhuma mensagem aprovada à espera de envio.' },
  { id: 'sent', label: 'Enviadas', show: ['sent'], empty: 'Nada foi enviado ainda nesta campanha.' },
  { id: 'trouble', label: 'Não enviadas', show: ['uncertain', 'failed'], empty: 'Nenhum envio com problema.' },
  { id: 'skipped', label: 'Rejeitadas e puladas', show: ['skipped'], empty: 'Ninguém foi rejeitado nem pulado.' },
  { id: 'to_write', label: 'Sem mensagem', show: ['to_write'], empty: 'Todos os leads já têm uma mensagem escrita.' },
  { id: 'report', label: 'Relatório', show: [], empty: '' },
];
/** O histórico abre na primeira destas que tem algo. */
const HISTORY: readonly View[] = ['approved', 'sent', 'trouble', 'skipped', 'to_write'];

interface Card extends Reading {
  readonly key: string;
  readonly el: HTMLElement;
  entry: CampaignEntry;
  review: string | null;
  /** O pedido que está no ar, em palavras. */
  busy: string | null;
  /** O pedido saiu e a resposta não veio: conferir antes de qualquer outra coisa. */
  unsure: boolean;
  note: { tone: 'warn' | 'info'; text: string } | null;
  /** O texto na caixa de edição; null = não está sendo editada. */
  editing: string | null;
  /** Quando os botões dela mudaram por uma decisão ou por desfazer: um segundo clique no mesmo lugar espera. */
  turnedAt: number;
}

let mode: 'loading' | 'ok' | 'down' | 'closed' = 'loading';
let over: ReviewOverview | null = null;
let campaignId = sessionStorage.getItem('campanha');
let view: View = 'draft';
/** Como a revisão mostra as mensagens: todas numa folha, ou uma por vez. Não se guarda: a página sempre abre em todas. */
let layout: 'all' | 'one' = 'all';
let cards: Card[] = [];
/** Cresce a cada lista nova: uma resposta de uma lista que já saiu da tela não vale. */
let list = 0;
let loading = false;
/** Por que a lista não veio inteira; null = veio, ou ainda está vindo. */
let broken: string | null = null;
/** Cresce a cada pedido que muda algo: um painel lido antes dele já não vale. */
let writes = 0;
let selected: string | null = null;
let selectedAt = 0;
/** Quando esta janela voltou a ter o foco: uma tecla que já vinha no caminho não decide. */
let wokeAt = 0;
/** O painel aberto ao lado. */
let panel: 'queue' | 'sends' | null = null;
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
/** Um rascunho pronto para uma decisão, com o review do texto mostrado. */
const ready = (c: Card): boolean => c.entry.status === 'draft' && c.busy === null && !c.unsure && c.editing === null && c.review !== null;
/** Há um painel, um menu ou uma pergunta por cima: nada passa a contar como visto, e nenhuma tecla decide. */
const covered = (): boolean => document.querySelector('dialog[open], :popover-open') !== null;
const seenOnes = (): Card[] => cards.filter((c) => ready(c) && c.seenAt !== null && !barred(c));
/** Um rascunho de quem pode receber: falta decidir. */
const owed = (c: Card): boolean => c.entry.status === 'draft' && !barred(c);
/** O que o palco mostra. */
const kind = (): 'all' | 'one' | 'end' | 'history' | 'report' => (view === 'report' ? 'report' : view !== 'draft' ? 'history' : selected === null ? 'end' : layout);
/** Quantas faltam decidir nesta campanha, sem quem está na supressão. */
const left = (c: CampaignView): number => Math.max(0, c.counts.draft - (view === 'draft' ? cards.filter((x) => x.entry.status === 'draft' && barred(x)).length : 0));
/** O cartão é da lista de agora e está na tela: só sobre ele se decide. */
const shown = (c: Card): boolean => cards.includes(c) && c.el.getClientRects().length > 0;
/** Nomes numa frase: até três, e quantos mais. */
const names = (these: readonly CampaignEntry[]): string => these.slice(0, 3).map(named).join(', ') + (these.length > 3 ? ' e mais ' + (these.length - 3) : '');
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

const READS: readonly ReviewOp[] = ['overview', 'messages', 'message', 'report'];
/** Uma operação; a resposta, ou null se ela não veio (a tela já mostra por quê). */
async function ask<K extends ReviewOp>(op: K, body: ReviewOps[K]['in']): Promise<Answer<ReviewOps[K]['out']> | null> {
  const change = !READS.includes(op);
  if (change) writes++;
  try {
    const r = await call(op, body);
    setMode('ok');
    return r;
  } catch (err) {
    if (err instanceof Closed) setMode('closed');
    else if (err instanceof Offline) setMode('down');
    else throw err;
    return null;
  } finally {
    if (change) writes++;
  }
}
/** As contas de uma campanha, como vieram na resposta de outro pedido: a tela não espera o próximo painel para saber quantas faltam. */
function tally(now: CampaignView): void {
  if (over !== null) over.campaigns = over.campaigns.map((c) => (c.id === now.id ? { ...c, status: now.status, code: now.code, counts: now.counts } : c));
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
    let r: Answer<ReviewOverview> | null;
    let asked: number;
    do {
      asked = writes;
      r = await ask('overview', {});
      // Algo mudou enquanto ele vinha: as contas são de antes.
    } while (r !== null && asked !== writes);
    if (r?.ok !== true) return;
    const was = campaign();
    const before = reportCounts();
    over = r.result;
    const c = campaign();
    if (view === 'report' && before !== reportCounts()) void loadReport();
    // Menos rascunhos lá do que aqui: um deles foi decidido por outro caminho.
    const lost = c !== null && view === 'draft' && cards.filter((x) => x.entry.status === 'draft' && x.busy === null).length > c.counts.draft;
    if (was !== null && c !== null && was.id === c.id && (lost || MOVES.some((s) => was.counts[s] !== c.counts[s]))) {
      // Uma resposta no inbox, ou uma supressão, pula também rascunhos que estão na tela.
      const live = lost || was.counts.skipped !== c.counts.skipped ? ['approved', 'sending', 'draft'] : ['approved', 'sending'];
      for (const x of cards.filter((y) => live.includes(y.entry.status))) if (x.busy === null && x.editing === null) void reread(x);
    }
    if (campaign() === null) {
      // A que tem o que revisar vem primeiro.
      const first = over.campaigns.find((c) => c.counts.draft > 0 && c.status !== 'done') ?? over.campaigns[0];
      if (first !== undefined) return open(first.id);
    }
    paintAll();
    // A página abriu de novo com esta campanha já escolhida: a lista ainda não foi pedida.
    if (was === null && c !== null) return void load(true);
    // Um rascunho que voltou enquanto a tela dizia "Tudo revisado".
    const back = view === 'draft' && selected === null && !loading ? cards.find(free) : undefined;
    if (back !== undefined) select(back, true, false);
    more();
  } finally {
    polling = false;
  }
}

function paintAll(): void {
  document.title = (over && drafts() > 0 ? '(' + drafts() + ') ' : '') + 'Revisão de mensagens';
  document.body.dataset.view = view === 'draft' || view === 'report' ? view : 'history';
  paintHead();
  paintAlerts();
  paintContext();
  if (view === 'report') paintReport();
  else paintFoot();
  paintBar();
}
const drafts = (): number => over?.campaigns.reduce((n, c) => n + (c.status === 'done' ? 0 : c.counts.draft), 0) ?? 0;

// O alto do palco e, numa tela estreita, a faixa que faz o papel da lateral ----------------------------------------------------------

function paintHead(): void {
  const k = kind();
  document.body.dataset.kind = k;
  // A cena do fim é de quando não há mensagem escolhida: paintFoot diz qual.
  if (k !== 'end') document.body.dataset.scene = '';
  const c = campaign();
  $('head').hidden = c === null;
  if (c === null) return paint($('mob'), sun(32), h('h1', { class: 'camp' }, 'Revisão de mensagens'));
  const tab = (id: string, label: string, on: boolean, go: () => void) => h('button', { type: 'button', 'data-k': id, 'aria-current': on ? 'page' : null, click: go }, label);
  const how = (id: string, label: string, to: typeof layout) => h('button', { type: 'button', 'data-k': id, 'aria-pressed': String(layout === to), click: () => setLayout(to) }, label);
  paint(
    $('head'),
    h('nav', { class: 'views', 'aria-label': 'Visões' },
      tab('view-draft', 'Revisar', view === 'draft', () => show('draft')),
      tab('history', 'Histórico', k === 'history', () => show(HISTORY.find((v) => countOf(campaign()!, v) > 0) ?? 'approved')),
      tab('view-report', 'Relatório', k === 'report', () => show('report'))),
    (k === 'all' || k === 'one') && h('div', { class: 'switch', role: 'group', 'aria-label': 'Como revisar' }, how('mode-one', 'Uma por vez', 'one'), how('mode-all', 'Todas', 'all')),
  );
  paint(
    $('mob'),
    sun(32),
    h('h1', { class: 'camp' }, over!.campaigns.length > 1 ? h('button', { type: 'button', 'data-k': 'camps', popovertarget: 'camps' }, h('span', null, foreign(c.name)), icon('down')) : h('span', null, foreign(c.name))),
    c.status !== 'active' && h('p', { class: 'small' }, CAMPAIGN_STATUS[c.status]),
    h('button', { type: 'button', 'data-k': 'sends-m', 'aria-haspopup': 'dialog', click: () => openPanel('sends') }, 'Envios'),
  );
  paint($('camps'), over!.campaigns.map((x) => campaignButton(x, 'camp-' + x.id, () => $('camps').hidePopover())));
}
/** Uma campanha, na lateral ou no menu: o que falta nela e o estado. */
function campaignButton(x: CampaignView, k: string, before?: () => void): HTMLElement {
  const { to_write, uncertain, draft, ...rest } = x.counts;
  const written = draft + uncertain + Object.values(rest).reduce((n, i) => n + i, 0);
  const what = x.status === 'done' ? 'Terminada' : draft > 0 ? draft + ' para revisar' : written === 0 ? 'Sem mensagens' : 'Tudo revisado';
  return h('button', { type: 'button', class: 'other', 'data-k': k, 'aria-current': x.id === campaignId ? 'true' : null, click: () => {
    before?.();
    open(x.id);
  } }, h('span', { class: 'other-name' }, foreign(x.name)), h('span', { class: 'meta' }, uncertain > 0 && h('strong', { class: 'check' }, uncertain + ' para conferir'), h('span', null, what + (x.status === 'paused' ? ', pausada' : ''))));
}

// A lateral ------------------------------------------------------------------------------------------------------------------------

const leftText = (c: CampaignView): string => {
  const n = left(c);
  return n === 0 ? (c.status === 'done' ? 'Terminada' : c.counts.to_write > 0 && cards.length === 0 && view === 'draft' ? 'Sem mensagens' : 'Tudo revisado') : n === 1 ? 'Falta 1 mensagem' : 'Faltam ' + n + ' mensagens';
};

function paintSide(): void {
  const c = campaign();
  $('open').hidden = c === null;
  if (over === null) return;
  if (c !== null) {
    const here = view === 'draft' ? cards : [];
    paint($('now'), h('h1', null, foreign(c.name)), h('p', null, leftText(c) + (c.status === 'paused' ? ', pausada' : '')), progress(here.filter((x) => x.entry.status !== 'draft' || !barred(x))));
    paint($('names'), here.map(nameRow));
    const now = $('names').querySelector<HTMLElement>('[aria-current]');
    // A escolhida fica à vista na lista, sem mexer na página.
    if (now !== null && now.dataset.k !== shownName) {
      const [box, row] = [$('names').getBoundingClientRect(), now.getBoundingClientRect()];
      if (row.top < box.top || row.bottom > box.bottom) $('names').scrollTop += row.top - box.top - (box.height - row.height) / 2;
      shownName = now.dataset.k ?? null;
    }
    const n = layout === 'one' ? batch() : 0;
    paint($('some'), n > 1 && h('button', { type: 'button', class: 'some', 'data-k': 'some', 'aria-keyshortcuts': 'Shift+A', disabled: mode !== 'ok', click: () => void approveAll() }, h('span', null, 'Aprovar as ' + n + ' já vistas'), key('Shift A')));
  }
  paint($('others'), over.campaigns.filter((x) => x.id !== campaignId).map((x) => campaignButton(x, 'side-' + x.id)));
  paint($('sidenote'), chromeOff() && mode === 'ok' && chromeNote(''));
  const s = sending();
  paint($('sending'),
    resumeAt() === 'side' && h('button', { type: 'button', class: 'side-act', 'data-k': 'resume', click: () => void toggle('resume') }, 'Retomar envios'),
    h('button', { type: 'button', class: 'send' + (s.halt ? ' halt' : ''), 'data-k': 'sends', 'aria-haspopup': 'dialog', 'aria-label': 'Envios: ' + s.text + (s.more === null ? '' : '. ' + s.more), click: () => openPanel('sends') }, h('i', { class: 'dot' }), h('span', null, s.text, s.more !== null && h('span', { class: 'small' }, s.more))));
}
let shownName: string | null = null;

/** Um pedaço por mensagem, na ordem da lista; com muitas, uma barra só. O número está escrito ao lado. */
function progress(these: readonly Card[]): Child {
  if (these.length === 0) return null;
  const state = (x: Card): string => (x.entry.status === 'draft' ? 'draft' : rejected(x.entry) || x.entry.status === 'skipped' ? 'no' : 'yes');
  if (these.length <= MAX_SEGMENTS) return h('div', { class: 'segs', 'aria-hidden': 'true' }, these.map((x) => h('i', { class: state(x) })));
  const part = (s: string) => {
    const el = h('i', { class: s });
    el.style.setProperty('flex-grow', String(these.filter((x) => state(x) === s).length));
    return el;
  };
  return h('div', { class: 'segs whole', 'aria-hidden': 'true' }, part('yes'), part('no'), part('draft'));
}

function nameRow(x: Card): HTMLElement {
  const mark = queueMark(x);
  const sign = x.busy !== null ? h('i', { class: 'pip busy' })
    : x.unsure || x.note?.tone === 'warn' ? icon('look', 16)
    : x.entry.status === 'draft' ? (barred(x) ? icon('stop', 16) : h('i', { class: 'pip' + (x.seenAt !== null ? ' seen' : '') }))
    : icon(x.entry.status === 'skipped' || x.entry.status === 'failed' ? 'x' : 'check', 16);
  return h('button', { type: 'button', class: 'name-row ' + x.entry.status, 'data-k': 'n-' + x.key, 'aria-current': x.key === selected ? 'true' : null, title: mark, 'aria-label': nameOf(x.entry) + (mark === null ? ', por ver' : ', ' + mark.toLowerCase()), click: () => pick(x.key) }, h('span', { class: 'sign' }, sign), foreign(nameOf(x.entry)));
}
/** Escolhe pelo nome. A lista pode ter sido lida de novo desde que a linha foi desenhada: vale o cartão de agora. */
function pick(k: string): void {
  const now = find(k);
  if (now !== undefined && (now.key === selected || leaveEdit())) select(now);
}

/** A linha do pé: o que os envios estão fazendo agora. */
function sending(): { text: string; more: string | null; halt: boolean } {
  const { breaker, queued, nextAt, at, extensionConnected } = over!;
  const c = campaign();
  if (mode !== 'ok') return { text: 'Envios sem conexão', more: null, halt: true };
  if (breaker.breaker.open) return { text: 'Envios parados', more: 'Bloqueio do Instagram até ' + until(breaker.breaker.closesAt!, at), halt: true };
  if (!extensionConnected && queued > 0) return { text: 'Envios parados', more: plural(queued, 'mensagem espera', 'mensagens esperam') + ' o Chrome', halt: true };
  if (queued > 0) return { text: queued + ' na fila', more: nextAt === null ? 'Saem aos poucos' : 'Próxima depois das ' + clock(nextAt, at), halt: false };
  if (c?.status === 'paused' && c.counts.approved > 0) return { text: 'Envios pausados', more: plural(c.counts.approved, 'aprovada espera', 'aprovadas esperam'), halt: true };
  return { text: 'Nada na fila', more: null, halt: true };
}

/** Onde fica o "Retomar envios" desta campanha, num lugar só: junto do problema que a parou, no fim da revisão, ou no pé da lateral. null = só no painel. */
function resumeAt(): 'alert' | 'end' | 'side' | null {
  const c = campaign();
  if (c === null || c.status !== 'paused' || mode !== 'ok' || over!.breaker.breaker.open || over!.uncertain.some((u) => u.campaignId === c.id)) return null;
  if (stoppedBy(c) !== null) return 'alert';
  if (c.counts.approved === 0) return null;
  return view === 'draft' && ended(c) ? 'end' : 'side';
}
const resumeButton = (cls: string): HTMLElement => h('button', { type: 'button', class: cls, 'data-k': 'resume', click: () => void toggle('resume') }, 'Retomar envios');

/** O problema que pausou a campanha, se nenhum outro aviso já o explica. */
function stoppedBy(c: CampaignView): string | null {
  const s = campaignState(c, over!.at);
  if (c.status !== 'paused' || s.tone !== 'stop' || over!.breaker.breaker.open) return null;
  if (c.code === 'SEND_UNCERTAIN' && over!.uncertain.some((u) => u.campaignId === c.id)) return null;
  if (chromeOff() && (c.code === 'EXTENSION_NOT_CONNECTED' || c.code === 'EXTENSION_DISCONNECTED')) return null;
  return s.detail;
}
/** O Chrome fechado só é um aviso quando há algo esperando por ele. */
const chromeOff = (): boolean => over !== null && !over.extensionConnected && (over.queued > 0 || over.uncertain.length > 0);

// O menu de campanhas abre embaixo do nome.
$('camps').addEventListener('beforetoggle', () => {
  const at = $('mob').querySelector('[data-k="camps"]')?.getBoundingClientRect();
  if (at === undefined) return;
  $('camps').style.left = Math.max(16, at.left) + 'px';
  $('camps').style.top = at.bottom + 4 + 'px';
});

/** No alto da folha: de quem este follow-up é a continuação; no histórico, o título e os filtros. */
function paintContext(): void {
  const c = campaign();
  if (c === null || view === 'report') return paint($('context'));
  paint(
    $('context'),
    view !== 'draft' && h('div', { class: 'plainhead' }, h('h2', null, 'Histórico'), h('div', { class: 'filters', role: 'group', 'aria-label': 'O que mostrar' }, HISTORY.filter((v) => v === view || countOf(c, v) > 0).map((v) =>
      h('button', { type: 'button', 'data-k': 'view-' + v, 'aria-pressed': String(v === view), click: () => show(v) }, viewOf(v).label + ' ' + countOf(c, v))))),
    c.followUp !== null && h('p', { class: 'follow' }, 'Follow-up de ', h('strong', null, foreign(c.followUp.of.name)), '. Sai ' + plural(c.followUp.afterDays, 'dia', 'dias') + ' ou mais depois da primeira mensagem.'),
  );
}

// Os painéis -----------------------------------------------------------------------------------------------------------------------

function openPanel(which: 'queue' | 'sends'): void {
  if (covered()) return;
  const d = $('panel') as HTMLDialogElement;
  panel = which;
  d.className = 'panel ' + which;
  d.setAttribute('aria-labelledby', 'panel-t');
  paintPanel();
  d.showModal();
  const now = d.querySelector<HTMLElement>('.rows [aria-current]');
  (now ?? $('panel-t')).focus({ preventScroll: true });
  now?.scrollIntoView({ block: 'center' });
}
const closePanel = (): void => ($('panel') as HTMLDialogElement).close();
$('panel').addEventListener('close', () => {
  // O aviso de um painel que já se fechou pode chegar com outro aberto.
  if (($('panel') as HTMLDialogElement).open) return;
  panel = null;
  look();
});
// Um clique fora do painel o fecha.
$('panel').addEventListener('click', (e) => {
  const b = $('panel').getBoundingClientRect();
  if (e.target === $('panel') && (e.clientX < b.left || e.clientX > b.right)) closePanel();
});

function paintPanel(): void {
  if (panel === null || over === null) return;
  const c = campaign();
  const head = (text: string) => h('header', null, h('h2', { id: 'panel-t', tabindex: '-1' }, text), h('button', { type: 'button', class: 'close', 'data-k': 'close', 'aria-label': 'Fechar', click: closePanel }, icon('x')));
  if (panel === 'sends') {
    const stuck = mode !== 'ok' || over.breaker.breaker.open;
    paint($('panel'), head('Envios'), sendsView(over, c, c === null || c.status === 'done' ? null
      : c.status === 'active' ? h('button', { type: 'button', class: 'fill', 'data-k': 'pause', disabled: mode !== 'ok', click: () => void toggle('pause') }, 'Pausar envios')
      : h('button', { type: 'button', class: 'fill', 'data-k': 'resume', disabled: stuck, click: () => void toggle('resume') }, 'Retomar envios')));
    return;
  }
  const n = batch();
  const more = beyond();
  paint($('panel'), head('Mensagens'),
    h('ul', { class: 'rows' }, cards.map((x) => {
      const mark = queueMark(x);
      return h('li', null, h('button', { type: 'button', 'data-k': 'q-' + x.key, 'aria-current': x.key === selected ? 'true' : null, click: () => {
        closePanel();
        pick(x.key);
      } }, h('span', { class: 'row-name' }, foreign(nameOf(x.entry))), mark !== null && h('span', { class: 'mark-text' }, mark), h('span', { class: 'row-text' }, x.entry.text === null ? 'Sem mensagem' : foreign(x.entry.text))));
    })),
    more > 0 && h('p', { class: 'small rest' }, 'Carregando mais ' + more + '…'),
    n > 1 && h('footer', null, h('button', { type: 'button', class: 'fill', 'data-k': 'all', 'aria-keyshortcuts': 'Shift+A', disabled: mode !== 'ok', click: () => void approveAll() }, 'Aprovar as ' + n + ' já vistas', key('Shift A'))));
}
/** O que a fila diz de cada mensagem, além do nome e do texto. */
function queueMark(x: Card): string | null {
  if (x.busy !== null) return x.busy;
  if (x.unsure || x.note?.tone === 'warn') return 'Olhe de novo';
  if (x.entry.status !== 'draft') return rejected(x.entry) ? 'Rejeitada' : STATUS_LABEL[x.entry.status];
  return barred(x) ? 'Na supressão' : x.seenAt !== null ? 'Vista' : null;
}
/** Quantas o lote aprovaria agora. Com um texto aberto na caixa, ele espera: quem edita ainda não decidiu. */
const batch = (): number => (view === 'draft' && !cards.some((x) => x.editing !== null) ? seenOnes().length : 0);
const key = (k: string): HTMLElement => h('kbd', { 'aria-hidden': 'true' }, k);

// Os avisos ------------------------------------------------------------------------------------------------------------------------

/** Cada fato uma vez, do que para tudo ao que para uma pessoa. */
function paintAlerts(): void {
  const b = over?.breaker.breaker;
  const c = campaign();
  const stopped = c === null ? null : stoppedBy(c);
  paint(
    $('alerts'),
    mode === 'down' && h('section', { class: 'alert stop', role: 'alert' },
      h('h2', null, 'O daemon não está respondendo'),
      h('p', null, 'Nada pode ser aprovado agora, e nada do que já estava gravado se perdeu. Abra a página de novo pelo card do Jarvis, ou rode ', h('code', null, 'pnpm review'), '. Esta tela volta sozinha.')),
    mode === 'closed' && h('section', { class: 'alert stop', role: 'alert' },
      h('h2', null, 'A revisão está fechada'),
      h('p', null, 'Por segurança, esta página só funciona enquanto o card do Jarvis (ou ', h('code', null, 'pnpm review'), ') está rodando. Abra por lá, e esta tela volta sozinha.')),
    mode === 'ok' && b?.open === true && h('section', { class: 'alert stop' },
      h('h2', null, 'O Instagram sinalizou um bloqueio'),
      h('p', null, 'Motivo: ' + blockReason(b.code) + ', ' + moment(b.openedAt!, over!.at) + '. Nada sai até ' + until(b.closesAt!, over!.at) + ', e depois você retoma cada campanha. Enquanto isso, dá para continuar revisando.')),
    // Numa tela larga este fica na lateral, junto dos envios.
    mode === 'ok' && chromeOff() && chromeNote(' narrow'),
    mode === 'ok' && stopped !== null && h('section', { class: 'alert' }, h('p', null, h('strong', null, 'Campanha pausada.'), ' ' + stopped), resumeAt() === 'alert' && resumeButton('')),
    // Com o daemon fora do ar, continuam à vista, sem os botões.
    over !== null && [...over.uncertain.filter(here), ...over.uncertain.filter((u) => !here(u))].map(uncertainBlock),
  );
}
const chromeNote = (cls: string): HTMLElement => h('section', { class: 'alert chrome' + cls }, h('strong', null, 'O Chrome do Instagram está fechado'), h('p', null, 'Nada sai até ele abrir. Rode ', h('code', null, 'pnpm chrome'), ' no terminal.'));
/** Desta campanha, ou de nenhuma: o aviso vem inteiro. */
const here = (u: ReviewUncertain): boolean => u.campaignId === null || u.campaignId === campaignId;

function uncertainBlock(u: ReviewUncertain): HTMLElement {
  const off = mode !== 'ok';
  // Fora da campanha dele, o aviso é uma linha: está sempre à vista, e não empurra a revisão das outras.
  if (!here(u)) {
    return h('section', { class: 'alert', 'aria-label': 'Envio não confirmado' },
      h('p', null, 'Um envio para ', person(u), ', em ', foreign(u.campaign ?? 'outra campanha'), ', não foi confirmado.'),
      h('button', { type: 'button', 'data-k': 'see-' + u.id, disabled: off, click: () => open(u.campaignId!, 'trouble') }, 'Conferir'));
  }
  const dm = u.kind === 'dm';
  const it = dm ? 'A mensagem' : 'O comentário';
  return h('section', { class: 'alert whole', 'aria-label': 'Envio não confirmado' },
    h('div', null,
      h('h2', null, dm ? 'Não sabemos se esta mensagem foi enviada' : 'Não sabemos se este comentário foi publicado'),
      h('p', null, 'Para ', h('strong', null, person(u)), u.handle !== null && !!u.name?.trim() && [' ', foreign('@' + u.handle)], ', ' + moment(u.at, over!.at)),
      h('blockquote', null, u.text === null ? '(o texto já foi apagado)' : foreign(u.text))),
    h('div', null, h('p', null, dm ? 'Abra a conversa no Instagram e procure a mensagem.' : ['Abra o post ', foreign(u.shortcode ?? ''), ' no Instagram e procure o comentário.'], ' Nada mais sai para essa pessoa até você responder.'),
    h('div', { class: 'answers' },
      h('button', { type: 'button', 'data-k': 'yes-' + u.id, disabled: off, click: () => void resolve(u, true) }, it + ' está lá'),
      h('button', { type: 'button', 'data-k': 'no-' + u.id, disabled: off, click: () => void resolve(u, false) }, it + ' não está lá'))));
}
const person = (u: ReviewUncertain): HTMLElement => foreign(u.name?.trim() || (u.handle === null ? 'uma pessoa' : '@' + u.handle));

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

async function toggle(op: 'pause' | 'resume'): Promise<void> {
  const c = campaign();
  if (c === null) return;
  if (op === 'resume' && c.counts.approved > 0) {
    const ok = await confirm('Retomar os envios?', [plural(c.counts.approved, 'mensagem aprovada volta', 'mensagens aprovadas voltam') + ' para a fila e sai' + (c.counts.approved === 1 ? '' : 'em') + ' aos poucos, dentro dos limites.', campaignState(c, over!.at).tone === 'stop' ? campaignState(c, over!.at).detail : null], 'Retomar envios');
    if (!ok) return;
  }
  const r = await ask(op, { campaign: c.id });
  if (r === null) return;
  // O painel cobre a linha onde o motivo aparece.
  if (!r.ok && panel !== null) closePanel();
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
  said = null;
  scrollTo(0, 0);
  paintAll();
  void load(true);
}
function show(v: View): void {
  if (!leaveEdit()) return;
  view = v;
  told = null;
  said = null;
  scrollTo(0, 0);
  paintAll();
  void load(true);
}
/** Muda como a revisão mostra as mensagens. O que já foi lido, a escolhida e um texto aberto continuam; uma leitura pela metade recomeça, porque as linhas são outras. */
function setLayout(next: typeof layout): void {
  if (layout === next || !leaveEdit()) return;
  layout = next;
  said = null;
  for (const c of cards) {
    if (c.seenAt === null) Object.assign(c, unread());
    paintCard(c);
  }
  paintAll();
  scrollTo(0, 0);
  selectedAt = performance.now();
  const card = find(selected);
  if (card !== undefined) layout === 'one' ? arrive(card) : reveal(card);
}
const dirty = (c: Card): boolean => c.editing !== null && c.editing.trim() !== (c.entry.text ?? '');
/** Um texto pela metade não se perde por um clique ao lado, nem fica aberto numa mensagem que saiu da tela. stay: leva a ele, mudado ou não. */
function leaveEdit(stay = false): boolean {
  const c = cards.find(stay ? (x) => x.editing !== null : dirty);
  if (c === undefined) {
    for (const x of cards) if (x.editing !== null) stopEdit(x);
    return true;
  }
  say('Salve ou cancele a edição de ' + named(c.entry) + ' antes de ' + (stay ? 'aprovar.' : 'sair.'));
  select(c);
  c.el.querySelector('textarea')?.focus();
  return false;
}

// A lista --------------------------------------------------------------------------------------------------------------------------

/** A lista da visão aberta. Na revisão vêm todas as que faltam decidir, página por página; no histórico, uma página por vez. reset: começa de novo; senão, só acrescenta. */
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
  loading = true;
  broken = null;
  if (reset) {
    cards = [];
    selected = null;
    paintHead();
    paintFeed();
  } else {
    paintFoot();
    paintBar();
  }
  const all = view === 'draft';
  const before = cards.length;
  for (const s of viewOf(view).show) {
    if (!reset && !all && c.counts[s] === 0) continue;
    // Uma que entrou no meio das que estão na tela só aparece passando por todas.
    let offset = all ? 0 : cards.filter((x) => x.entry.status === s).length;
    for (let last = false; !last; ) {
      const at = writes;
      const r = await ask('messages', { campaign: c.id, show: s, offset });
      if (mine !== list) return;
      if (r === null) break;
      // Algo mudou enquanto esta página vinha: ela pode ser de antes.
      if (at !== writes) continue;
      if (!r.ok) {
        broken = r.message;
        break;
      }
      tally(r.result.campaign);
      for (const e of r.result.entries) {
        const known = find(keyOf(e));
        if (known === undefined) cards.push(newCard(e, r.result.review));
        else if (all) renew(known, e, r.result.review);
      }
      offset += r.result.entries.length;
      last = !all || r.result.entries.length === 0 || offset >= r.result.total;
      if (!last) settleList(reset, before);
    }
    if (broken !== null || mode !== 'ok') break;
  }
  loading = false;
  // No histórico, uma que entrou antes das que estão na tela empurrou as outras: só a lista inteira a mostra.
  if (!all && !reset && broken === null && mode === 'ok' && cards.length === before && beyond() > 0 && !cards.some((x) => x.editing !== null)) return load(true);
  if (broken !== null) say(broken);
  settleList(reset, before);
}
/** Por decidir, e nada impede. */
const free = (x: Card): boolean => owed(x) && !x.unsure;
/** Mostra o que já veio e, se nada está escolhido, escolhe a primeira por decidir. */
function settleList(reset: boolean, before: number): void {
  paintFeed();
  const now = find(selected);
  // Em todas, uma mensagem que chega entra no fim da folha: quem está lendo fica onde está.
  if (now !== undefined && (decidable(now) || (view === 'draft' && layout === 'all'))) return;
  const next = cards.slice(before).find(free) ?? (now === undefined ? (cards.find(free) ?? (reset ? cards[before] : undefined)) : undefined) ?? (view !== 'draft' ? cards[before] : undefined);
  if (next !== undefined) select(next, !reset);
}

const keyOf = (e: CampaignEntry): string => e.messageId ?? 'lead-' + e.leadId;
const find = (key: string | null): Card | undefined => cards.find((c) => c.key === key);
const decidable = (c: Card | undefined): boolean => c !== undefined && c.entry.status === 'draft' && !c.unsure;

function newCard(entry: CampaignEntry, review: string | null): Card {
  const key = keyOf(entry);
  const el = h('article', { class: 'card', tabindex: '-1', 'data-key': key, 'aria-label': 'Mensagem para ' + nameOf(entry) });
  const card: Card = { key, el, entry, review, ...unread(), busy: null, unsure: false, note: null, editing: null, turnedAt: 0 };
  // Um clique no cartão também lhe dá o foco (tabindex), antes de o botão clicado agir.
  // Logo depois de uma decisão, o segundo toque no mesmo lugar não a escolhe de volta.
  el.addEventListener('focusin', () => card.busy !== null || performance.now() - card.turnedAt < SETTLE_MS || select(card, false, false));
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
  // Tirar e pôr de novo um cartão que fica tiraria o foco dele.
  const next = [...cards.map((c) => c.el), foot];
  for (const x of [...feed.children]) if (!next.includes(x as HTMLElement)) x.remove();
  next.forEach((x, i) => feed.children[i] === x || feed.insertBefore(x, feed.children[i] ?? null));
  paintFoot();
  paintBar();
}

/** Não sobrou nada para revisar, nem uma decidida que se foi rever. */
const ended = (c: CampaignView): boolean => !loading && selected === null && beyond() === 0 && left(c) === 0;

/** No histórico, o fim da lista; na revisão, o que aparece quando não há uma mensagem escolhida. */
function paintFoot(): void {
  const foot = $('feed').querySelector<HTMLElement>('.foot');
  if (foot === null) return;
  const c = campaign();
  const more = beyond();
  const scene = (name: 'dawn' | 'wait' | null): void => void (document.body.dataset.scene = name ?? '');
  scene(null);
  const quiet = (text: string) => paint(foot, h('p', { class: 'empty quiet' }, text));
  /** Uma cena: o horizonte, uma frase, e o que dá para fazer. */
  const empty = (title: string, ...text: Child[]) => paint(foot, h('div', { class: 'empty fin' }, h('div', { class: 'horizon' }, sun(280)), h('div', { class: 'end' }, h('h3', null, title), text, saidLine())));
  /** O lugar das mensagens, enquanto elas não chegam. */
  const waiting = () => {
    scene('wait');
    paint(foot, h('p', { class: 'sr' }, 'Carregando mensagens…'), h('div', { class: 'ghost', 'aria-hidden': 'true' }, [0, 1, 2, 3].map(() => h('div', null, h('i', null), h('span', null), h('b', null)))));
  };
  if ((mode !== 'ok' && cards.length > 0) || (view === 'draft' && selected !== null)) return paint(foot);
  if (over === null) return mode === 'loading' ? waiting() : paint(foot);
  if (c === null) return empty('Nenhuma campanha ainda', h('p', null, 'Peça ao Claude para criar uma a partir de uma lista de leads. As mensagens que ele escrever aparecem aqui para você revisar.'));
  if (loading) return cards.length > 0 ? quiet('Carregando…') : view === 'draft' ? waiting() : quiet('Carregando mensagens…');
  if (view !== 'draft') return more > 0 ? paint(foot, h('button', { type: 'button', class: 'fill', 'data-k': 'more', disabled: mode !== 'ok', click: () => void load(false) }, 'Mostrar mais ' + more)) : cards.length === 0 ? quiet(viewOf(view).empty) : paint(foot);
  if (more > 0) {
    return broken === null && mode === 'ok' ? waiting()
      : empty('As mensagens não vieram', h('p', null, broken ?? 'O daemon não respondeu.'), h('div', { class: 'go' }, h('button', { type: 'button', class: 'main', 'data-k': 'more', disabled: mode !== 'ok', click: () => void load(false) }, 'Tentar de novo')));
  }
  if (!ended(c)) return paint(foot);
  const { to_write, approved, sending } = c.counts;
  const going = approved + sending;
  const write = to_write > 0 && plural(to_write, 'lead ainda está', 'leads ainda estão') + ' sem mensagem. Peça ao Claude para escrever.';
  // Um botão cheio só: retomar esta, ou revisar outra.
  const other = over.campaigns.find((x) => x.id !== c.id && x.status !== 'done' && x.counts.draft > 0);
  const resume = resumeAt() === 'end';
  const go = h('div', { class: 'go' },
    resume && resumeButton('main'),
    other !== undefined && h('button', { type: 'button', class: resume ? null : 'main', 'data-k': 'other', disabled: mode !== 'ok', click: (ev) => (ev as MouseEvent).detail > 1 || open(other.id) }, h('span', null, 'Revisar ', foreign(other.name))),
    going > 0 && h('button', { type: 'button', 'data-k': 'see-approved', disabled: mode !== 'ok', click: (ev) => (ev as MouseEvent).detail > 1 || show('approved') }, 'Ver aprovadas'));
  if (c.status === 'done') return empty('Esta campanha terminou', h('p', null, 'O que saiu está no Histórico.'), go);
  if (going === 0 && write !== false && cards.length === 0) return empty('Falta escrever as mensagens', h('p', null, write), go);
  const next = over.nextAt !== null && approved > 0 ? ' A próxima, só depois das ' + clock(over.nextAt, over.at) + '.' : '';
  const out = cards.filter((x) => x.entry.status === 'draft' && barred(x));
  scene('dawn');
  paint(foot, h('div', { class: 'empty finale' },
    h('h3', null, 'Tudo revisado'),
    h('p', null, going === 0 ? 'As mensagens novas aparecem aqui.'
      : c.status === 'paused' ? plural(going, 'mensagem aprovada espera', 'mensagens aprovadas esperam') + ' você retomar os envios.'
      : plural(going, 'mensagem aprovada sai sozinha', 'mensagens aprovadas saem sozinhas') + ', aos poucos.' + next, write !== false && ' ' + write, out.length > 0 && [' ', outText(out)]),
    go,
    saidLine()));
}
/** Quem não entra, e por quê. */
const outText = (out: readonly Card[]): Child[] => [out.map((x, i) => [i > 0 && ', ', foreign(nameOf(x.entry)), ' (' + suppression(x.entry.lead!) + ')']), (out.length === 1 ? ' fica' : ' ficam') + ' de fora: ' + (out.length === 1 ? 'está' : 'estão') + ' na lista de supressão.'];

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
  const again = (label: string) => h('button', { type: 'button', class: 'link', 'data-k': 'rep-again', disabled: mode !== 'ok', click: () => void loadReport() }, h('span', null, label));
  paint(
    reportEl,
    h('div', { class: 'plainhead' }, h('h2', null, 'Relatório'),
      h('div', { class: 'filters', role: 'group', 'aria-label': 'De que campanhas' }, pick('rep-one', 'Esta campanha', false), pick('rep-all', 'Todas', true))),
    data !== null && h('p', { class: 'small counted' }, 'Contado ' + moment(data.at, over!.at) + '.', again('Atualizar')),
    !reportAll && c.followUp !== null && h('p', null, 'Este é o relatório de ', h('strong', null, foreign(c.followUp.of.name)), ': um follow-up conta junto com a primeira mensagem dele.'),
    error !== null && h('p', { class: 'flag', role: 'alert' }, 'Não deu para ler o relatório. ' + error + ' ', data === null && again('Tentar de novo')),
    data !== null ? reportView(data) : error === null && mode === 'ok' && h('p', { class: 'quiet' }, 'Carregando o relatório…'),
  );
}

// Um cartão ------------------------------------------------------------------------------------------------------------------------

/**
 * O que está sendo lido agora: toda mensagem exibida e por decidir, escolhida ou não. As regras de cada linha estão em reading.ts; aqui se diz qual é a área
 * livre, e quando nada conta: com algo por cima, com a aba escondida, ou sem os botões da mensagem funcionando.
 */
let settle = 0;
/** Com o zoom de dois dedos, a janela mostra só um pedaço da área que se mede aqui: nada conta até ele voltar. */
const pinched = (): boolean => (visualViewport?.scale ?? 1) > 1.01;
function watch(): void {
  clearTimeout(settle);
  const k = kind();
  const chosen = find(selected);
  const acts = k === 'one' ? chosen?.el.querySelector<HTMLElement>('.acts') : null;
  // Numa tela estreita, a frase do que acabou de acontecer fica em cima da barra de ações.
  setPx('--over-acts', acts?.offsetHeight ?? 0);
  if (acts != null) acts.classList.toggle('lifted', chosen!.el.querySelector('.msg')!.getBoundingClientRect().bottom > acts.getBoundingClientRect().top + 1);
  if (k !== 'all' && k !== 'one') return;
  const blind = covered() || document.hidden || mode !== 'ok' || pinched();
  const now = performance.now();
  let next = Infinity;
  let done = false;
  for (const c of cards) {
    if (c.seenAt !== null || !owed(c)) continue;
    const m = blind || c.editing !== null || !near(c) ? null : measure(c);
    if (m === null) {
      lose(c);
      if (!blind) c.away = true;
      continue;
    }
    next = Math.min(next, follow(c, m.lines, m.size, m.area, now) ?? Infinity);
    done ||= c.seenAt !== null;
  }
  // Sem nada mais se mover, é o relógio que confere.
  if (next !== Infinity) settle = setTimeout(watch, Math.max(1, Math.ceil(next)));
  const label = acts?.querySelector('[data-k="approve"] span');
  if (label != null && label.textContent !== approveLabel(chosen!)) label.textContent = approveLabel(chosen!);
  if (done) paintBar();
}
/** Alguma parte dela está na janela: só dessas vale a pena medir as linhas. */
const near = (card: Card): boolean => {
  const b = card.el.getBoundingClientRect();
  return b.height > 0 && b.bottom > 0 && b.top < innerHeight;
};
const approveLabel = (card: Card): string => (card.seenAt === null && card.away ? 'Ler até o fim' : 'Aprovar');
function setPx(name: string, px: number): void {
  const root = document.documentElement.style;
  if (root.getPropertyValue(name) !== px + 'px') root.setProperty(name, px + 'px');
}

/** O que fica preso no alto da janela cobre até aqui. */
const headroom = (): number => Math.max(0, $('head').getBoundingClientRect().bottom, $('mob').getBoundingClientRect().bottom);
/** A área livre para esta mensagem: abaixo do alto fixo; acima da barra de baixo, da barra de ações, e da frase que numa tela estreita fica em cima dela. */
function areaOf(card: Card): Span {
  const tops = [innerHeight];
  if (!$('all').hidden) tops.push($('all').getBoundingClientRect().top);
  if (kind() === 'one') tops.push(card.el.querySelector('.acts')!.getBoundingClientRect().top);
  const said = $('bar').hidden ? null : $('bar').querySelector('.said');
  if (said !== null && getComputedStyle(said).position === 'fixed' && said.getClientRects().length > 0) tops.push(said.getBoundingClientRect().top);
  return { top: headroom(), bottom: Math.min(...tops) };
}
/** As linhas do texto e onde podem ser lidas; null = a mensagem não está exibida. Em todas, os botões dela contam como a última linha: quem lê os alcança. */
function measure(card: Card): { lines: Span[]; size: string; area: Span } | null {
  const bubble = card.el.querySelector('.bubble');
  const node = bubble?.querySelector('bdi')?.firstChild;
  if (!shown(card) || !bubble || !(node instanceof Text)) return null;
  const area = areaOf(card);
  const lines = linesOf(node);
  if (lines.length === 0) return null;
  if (kind() === 'all') lines.push(card.el.querySelector('.acts')!.getBoundingClientRect());
  const { width, height } = bubble.getBoundingClientRect();
  return { lines, size: Math.round(width) + 'x' + Math.round(height), area };
}
/** Leva à primeira linha que falta ler, para baixo ou para cima; sem falta fora da tela, não sai do lugar. */
function readOn(card: Card, smooth = false): void {
  const m = measure(card);
  if (m === null) return;
  const { lines, area } = m;
  const line = lines[Math.min(card.read, lines.length - 1)]!;
  const last = lines.at(-1)!;
  let by: number;
  if (kind() === 'one') {
    // No máximo uma área livre menos uma linha, para nada ser pulado.
    const pitch = lines.length > 1 ? lines[1]!.top - lines[0]!.top : line.bottom - line.top;
    const most = Math.max(pitch, area.bottom - stuck() - pitch);
    by = Math.max(-most, Math.min(most, line.top - stuck() - 8));
  } else if (lines.slice(card.read).every((l) => inside(l, area))) return look();
  else {
    // Começando, a pessoa vem junto; no meio do texto, só o que falta.
    const top = card.el.getBoundingClientRect().top;
    const head = card.read === 0 && inside({ top: line.top - top + stuck(), bottom: line.bottom - top + stuck() }, { top: stuck(), bottom: area.bottom });
    by = head ? top - stuck() : line.top - stuck() - 8;
    if (!head && by > 0) by = Math.min(by, Math.max(1, last.bottom - area.bottom + 16));
  }
  scrollBy({ top: by, behavior: smooth && !calm.matches ? 'smooth' : 'instant' });
  look();
}
const calm = matchMedia('(prefers-reduced-motion: reduce)');
/** O que continua no alto da janela depois de rolar. */
const stuck = (): number => (getComputedStyle($('head')).position === 'sticky' ? $('head').offsetHeight : 0);
/** Em todas: põe a mensagem à vista, se não está. */
function reveal(card: Card): void {
  const area = areaOf(card);
  const b = card.el.getBoundingClientRect();
  if (inside(b, area)) return;
  const room = area.bottom - stuck();
  // Uma baixa deixa à vista um pedaço da de cima: dá para ver de onde se veio.
  scrollBy({ top: b.top - stuck() - (b.height < room / 2 ? Math.min(80, room - b.height) : 0), behavior: 'instant' });
  look();
}
/** Metade da mensagem, ou da tela, está à vista: quem aperta uma tecla sabe de quem é. */
function inView(card: Card): boolean {
  const area = areaOf(card);
  const b = card.el.getBoundingClientRect();
  return Math.min(b.bottom, area.bottom) - Math.max(b.top, area.top) >= Math.min(b.height, area.bottom - area.top) / 2;
}
/** Confere no próximo quadro: com a aba escondida não há quadro, e nada conta como visto. */
let looking = false;
function look(): void {
  if (looking) return;
  looking = true;
  requestAnimationFrame(() => {
    looking = false;
    watch();
  });
}
/** O texto mudou, ou vai mudar: o que se leu já não vale. */
const unseen = (card: Card): void => void Object.assign(card, unread());

function paintCard(card: Card): void {
  const { entry: e, el } = card;
  el.dataset.state = card.busy !== null ? 'busy' : e.status === 'skipped' ? 'skipped' : e.status;
  look();
  // A caixa de edição não é refeita enquanto se escreve nela.
  if (card.editing !== null && el.querySelector('textarea') !== null) return paintEditor(card);
  const inside = el.contains(document.activeElement);
  const k = inside ? document.activeElement!.getAttribute('data-k') : null;
  const opened = el.querySelector('details[open]') !== null;
  el.classList.remove('enter');
  el.replaceChildren(...(view !== 'draft' ? row(card) : layout === 'one' ? focused(card, opened) : item(card)));
  if (card.editing !== null) paintEditor(card);
  if (inside) (k === null ? null : el.querySelector<HTMLElement>('[data-k="' + CSS.escape(k) + '"]:not([disabled])') ?? el)?.focus({ preventScroll: true });
}

/** Uma por vez: a pessoa de um lado; do outro a mensagem, com as ações presas embaixo. */
function focused(card: Card, opened: boolean): HTMLElement[] {
  const { entry: e } = card;
  return [
    who(e, over!.at, opened),
    h('div', { class: 'letter' + ((e.text?.length ?? 0) > LONG_CHARS ? ' long' : '') },
      h('div', { class: 'msg' }, card.editing !== null ? editor(card) : message(card)),
      h('div', { class: 'acts' }, card.editing !== null ? editorActs(card) : [aside(card), actions(card)])),
  ];
}
/** Todas: uma linha da folha. Decidida, ela fica no lugar e com a mesma altura: nada troca de lugar embaixo do ponteiro. */
function item(card: Card): HTMLElement[] {
  const { entry: e } = card;
  return [
    whoLine(e, over!.at),
    h('div', { class: 'itext' },
      h('div', { class: 'msg' }, card.editing !== null ? editor(card) : message(card)),
      h('div', { class: 'acts' }, card.editing !== null ? editorActs(card) : [aside(card), actions(card)])),
  ];
}
/** No histórico: uma linha da lista. */
function row(card: Card): HTMLElement[] {
  const { entry: e } = card;
  return [
    h('header', { class: 'row' }, title(e), h('p', { class: 'small status' }, statusOf(card))),
    h('div', { class: 'msg' }, card.editing !== null ? editor(card) : message(card), again(e, over!.at)),
    h('div', { class: 'acts' }, card.editing !== null ? editorActs(card) : actions(card)),
  ];
}

/** A situação e a hora dela; null = um rascunho à espera. */
function statusOf(card: Card): string | null {
  const { entry: e } = card;
  const at = over!.at;
  if (card.busy !== null) return card.busy;
  if (rejected(e)) return 'Rejeitada';
  if (e.status === 'draft') return null;
  const when = e.status === 'sent' ? e.sentAt : e.status === 'approved' ? (e.approval?.at ?? null) : null;
  return STATUS_LABEL[e.status] + (when !== null ? ' ' + moment(when, at) : '');
}
const rejected = (e: CampaignEntry): boolean => e.status === 'skipped' && e.code === 'CANCELLED';

/** Junto das ações: o que já se decidiu, por que não dá para aprovar, ou quando pode sair. */
function aside(card: Card): Child {
  const { entry: e } = card;
  if (e.status === 'draft' && barred(card)) return h('p', { class: 'mark' }, icon('stop'), h('span', null, 'Fica de fora: está na lista de supressão (' + suppression(e.lead!) + ').'));
  const status = card.busy === null ? statusOf(card) : null;
  const due = dueText(e);
  return [
    due !== null && h('p', { class: 'aside' }, due),
    status !== null && h('p', { class: 'mark' }, icon(['skipped', 'failed'].includes(e.status) ? 'x' : e.status === 'uncertain' ? 'look' : 'check'), h('span', null, status)),
  ];
}
/** Num follow-up, o dia a partir do qual ele pode sair. */
const dueText = (e: CampaignEntry): string | null =>
  e.first !== null && (e.status === 'draft' || e.status === 'approved') && e.first.dueAt > over!.at ? 'Só sai ' + moment(e.first.dueAt, over!.at) + ' ou depois.' : null;

function message(card: Card): Child[] {
  const { entry: e } = card;
  const due = view === 'draft' ? null : dueText(e);
  return [
    earlier(e),
    e.text !== null ? h('p', { class: 'bubble' }, foreign(e.text)) : h('p', { class: 'quiet' }, e.status === 'to_write' ? 'Ainda sem mensagem. Peça ao Claude para escrever.' : 'Sem texto.'),
    due !== null && h('p', { class: 'small' }, due),
    view !== 'draft' && barred(card) && e.status === 'approved' && h('p', { class: 'flag' }, 'Está na lista de supressão (' + suppression(e.lead!) + '): não sai.'),
    card.note !== null && h('p', { class: 'cardnote ' + card.note.tone }, card.note.text),
    card.unsure && h('p', { class: 'cardnote warn' }, 'O daemon não respondeu: não dá para saber se gravou. A tela confere quando ele voltar.'),
    e.status === 'uncertain' && h('p', { class: 'small' }, 'Confira a conversa e responda no aviso do alto.'),
    (e.status === 'skipped' || e.status === 'failed') && e.code !== null && !rejected(e) && h('p', { class: 'small' }, e.first !== null && e.code === 'WRONG_STATUS' ? 'O lead não está mais em “contatado” no funil: o follow-up não sai.' : reason(e.code)),
  ];
}

function actions(card: Card): Child[] {
  const { entry: e } = card;
  const c = campaign()!;
  const off = mode !== 'ok' || card.busy !== null || card.unsure;
  // O segundo clique de um clique duplo nunca age.
  const btn = (k: string, label: string, act: () => void, letter?: string, cls?: string) => h('button', { type: 'button', 'data-k': k, class: cls, disabled: off, click: (ev) => (ev as MouseEvent).detail > 1 || act(), 'aria-keyshortcuts': letter }, h('span', null, label), letter !== undefined && key(letter));
  const change = () => btn('edit', 'Editar', () => edit(card), 'E');
  const no = () => btn('reject', 'Rejeitar', () => decide(card, 'reject', false), 'R', 'no');
  const all = view === 'draft' && layout === 'all';
  // Desfazer aparece onde estava Rejeitar: o mesmo dedo, no mesmo lugar, espera.
  const back = (label: string, what: string) => btn('undo', all ? 'Desfazer' : label, () => performance.now() - card.turnedAt < SETTLE_MS || void undo([card.key], what));
  return [
    e.status === 'draft' && c.status !== 'done' && [!barred(card) && [!all && btn('approve', approveLabel(card), () => decide(card, 'approve', false), 'A', 'main'), change()], no(),
      all && !barred(card) && h('p', { class: 'small hint' }, key('A'), ' aprova só esta')],
    e.status === 'approved' && [view === 'approved' && [change(), no()], back('Desfazer aprovação', 'Aprovação desfeita')],
    rejected(e) && (c.status !== 'done' || c.code === 'COMPLETED') && back('Voltar para revisão', 'De volta para revisão'),
  ];
}

/** Num follow-up, o que a pessoa já recebeu: quem aprova lê os dois textos, e não confunde um com o outro. */
function earlier(e: CampaignEntry): Child {
  if (e.first === null) return null;
  return [
    h('div', { class: 'earlier' }, h('p', { class: 'small' }, 'Primeira mensagem, já enviada ' + moment(e.first.sentAt, over!.at)), h('blockquote', null, e.first.text === null ? '(o texto já foi apagado pela retenção)' : foreign(e.first.text))),
    e.text !== null && h('p', { class: 'small which' }, e.status === 'draft' ? 'Follow-up para aprovar' : 'Follow-up'),
  ];
}

// Decidir --------------------------------------------------------------------------------------------------------------------------

/** Aprovar ou rejeitar, pelo botão ou pela tecla: a mesma regra. */
function decide(card: Card, what: 'approve' | 'reject', byKey: boolean): void {
  if (mode !== 'ok' || card.busy !== null || card.unsure || card.editing !== null || !shown(card)) return;
  const all = view === 'draft' && layout === 'all';
  // Em todas a página rola sem a escolhida: a tecla não decide sobre quem ficou fora da tela.
  if (all && byKey && !inView(card)) {
    reveal(card);
    selectedAt = performance.now();
    return say('A mensagem escolhida estava fora da tela: olhe e decida de novo.');
  }
  // O que a tela mostra agora, e não no último quadro.
  watch();
  const early = 'Rápido demais: olhe a mensagem e decida de novo.';
  if (what === 'approve' && card.seenAt === null && !barred(card)) {
    // Está toda à vista, e só falta o tempo de ler.
    if (!card.away) return say(early);
    // A frase antes: numa tela estreita ela ocupa parte da área livre.
    say('Leia a mensagem até o fim e aprove de novo.');
    return readOn(card);
  }
  // Uma por vez, o botão da próxima fica no mesmo lugar, e por isso o clique também espera. Numa lista a linha não troca de lugar: ali, só a tecla.
  const moves = card.entry.status === 'draft' && !all;
  const since = Math.max(moves || byKey ? selectedAt : 0, byKey ? wokeAt : 0, card.turnedAt);
  if (performance.now() - since < SETTLE_MS) return say(early);
  void (what === 'approve' ? approve([card]) : reject(card, byKey || !all));
}

/** O cartão com o que o daemon tem agora. */
function put(card: Card, e: CampaignEntry | undefined, review: string | null): void {
  if (e === undefined) return;
  if (e.text !== card.entry.text) unseen(card);
  if (e.status !== card.entry.status) card.turnedAt = performance.now();
  card.entry = e;
  card.review = review;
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
  if (r?.ok === true) tally(r.result.campaign);
  paintCard(card);
  return r?.ok === true ? r.result : null;
}

async function reread(card: Card): Promise<void> {
  const asked = card.unsure || card.note !== null;
  let r: Answer<CampaignGetResult> | null;
  let at: number;
  do {
    at = writes;
    r = await ask('message', { id: card.key });
    // Algo mudou enquanto ela vinha: a resposta pode ser de antes.
  } while (r !== null && at !== writes);
  if (r === null || card.busy !== null || card.editing !== null) return;
  card.unsure = false;
  if (r.ok) return renew(card, r.result.entries[0], r.result.review, asked);
  card.note = { tone: 'warn', text: r.message };
  paintCard(card);
}
/** O que o daemon tem agora de uma mensagem que já está na tela: se mudou por outro caminho, a tela diz. */
function renew(card: Card, e: CampaignEntry | undefined, review: string | null, asked = false): void {
  if (card.busy !== null || card.unsure || card.editing !== null) {
    // O texto já é outro, e a página que o trouxe vale para ele: sem review, esta não é aprovada antes de a tela mostrar o novo.
    if (e?.text !== card.entry.text) card.review = null;
    return;
  }
  const before = card.entry;
  const same = JSON.stringify(e) === JSON.stringify(before);
  if (same && !asked) return void (card.review = review);
  put(card, e, review);
  if (card.entry.text !== before.text) {
    card.note = { tone: 'warn', text: card.entry.status === 'draft' ? 'O texto mudou desde que esta página abriu. Leia de novo antes de aprovar.' : 'O texto mudou por outro caminho desde que esta página abriu: o que vale é este.' };
  }
  paintCard(card);
  paintBar();
}

/** Aprova estes cartões, com os textos que a tela mostrou. */
async function approve(these: Card[], left = ''): Promise<void> {
  const chosen = these.filter((x) => ready(x) && !barred(x));
  const c = campaign();
  if (these.length === 1 && barred(these[0]!)) return say('Não foi aprovada: ' + named(these[0]!.entry) + ' está na lista de supressão.');
  if (chosen.length === 0 || c === null) return;
  const body = { campaign: c.id, reviews: [...new Set(chosen.map((x) => x.review!))], ids: chosen.map((x) => x.key) };
  const [one] = chosen;
  const texts = new Map(chosen.map((x) => [x, x.entry.text]));
  const single = chosen.length === 1;
  for (const x of chosen) Object.assign(x, { busy: 'Aprovando…', note: null });
  chosen.forEach(paintCard);
  // A próxima vem já: a resposta deste chega enquanto se lê a outra.
  if (chosen.length === 1) advance(one!);
  const r = await ask('approve', body);
  if (r?.ok === true) tally(r.result.campaign);
  for (const x of chosen) {
    x.busy = null;
    if (r === null) x.unsure = mode === 'down';
  }
  const all = names(chosen.map((x) => x.entry));
  if (r === null) {
    chosen.forEach(paintCard);
    return say(chosen.some((x) => x.unsure) ? 'Sem resposta do daemon sobre ' + all + ': a tela confere quando ele voltar.' : (single ? 'Não foi aprovada: ' : 'Não foram aprovadas: ') + all + '.');
  }
  if (!r.ok) {
    // Um texto mudou, ou a mensagem já não é um rascunho: nada foi aprovado. A tela mostra o que há agora.
    for (const x of chosen) await reread(x);
    chosen.forEach(paintCard);
    if (!chosen.some((x) => x.note !== null)) chosen.forEach((x) => ((x.note = { tone: 'warn', text: r.message }), paintCard(x)));
    const changed = chosen.filter((x) => x.entry.text !== texts.get(x)).map((x) => x.entry);
    const why = changed.length > 0 ? 'O texto mudou, leia de novo.' : r.message;
    say(single ? 'Não foi aprovada: ' + all + '. ' + why : 'Nenhuma foi aprovada. ' + (changed.length > 0 ? names(changed) + ': o texto mudou, leia de novo.' : why));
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
      Object.assign(x, { entry: { ...x.entry, status: 'approved', approval: { by: 'você', at: over!.at, via: 'page' } }, review: null, turnedAt: performance.now() });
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
  const said = chosen.length === 1 ? [approved === 1 ? 'Aprovada: ' + name : already === 1 ? 'Já estava aprovada por outro caminho, confira o texto: ' + name : 'Não foi aprovada: ' + name + '. ' + (one!.entry.text !== texts.get(one!) ? 'O texto mudou, leia de novo' : refusal(one!, failures[0]))] : [
    approved === 0 ? 'Nenhuma aprovada agora' : plural(approved, 'aprovada', 'aprovadas'),
    already > 0 && plural(already, 'já estava aprovada', 'já estavam aprovadas') + ' por outro caminho (confira o texto)',
    r.result.failed > 0 && plural(r.result.failed, 'não pôde ser aprovada', 'não puderam ser aprovadas') + (failures.length > 0 ? ' (' + names(chosen.filter((x) => refused.has(x.entry.leadId)).map((x) => x.entry)) + ')' : ''),
  ];
  say(said.filter((x) => x !== false).join('; ') + '.' + left);
  await refresh();
  onward(done);
}

/** Por que uma só não foi aprovada, sem o ponto no fim. */
const refusal = (x: Card, f: { code: string; message: string } | undefined): string =>
  (x.entry.status !== 'draft' ? 'Agora ela está assim: ' + (statusOf(x) ?? '').toLowerCase() : f === undefined ? 'Tente de novo' : reason(f.code).startsWith('Código') ? f.message : reason(f.code)).replace(/\.$/, '');

/** O que falta para "Aprovar todas" perguntar: todas carregadas, nenhuma em edição nem à espera do daemon, e todas lidas. */
function gate(): 'off' | 'loading' | 'editing' | 'waiting' | 'reading' | 'go' {
  if (mode !== 'ok') return 'off';
  if (loading || beyond() > 0) return 'loading';
  if (cards.some((x) => x.editing !== null)) return 'editing';
  const those = cards.filter(owed);
  if (those.some((x) => !ready(x))) return 'waiting';
  return those.length > 0 && those.every((x) => x.seenAt !== null) ? 'go' : 'reading';
}
/** O botão de baixo: antes do fim, leva ao que falta; no fim, pergunta. */
function approveOrRead(): void {
  watch();
  const g = gate();
  if (g === 'go') return void approveAll();
  if (g === 'editing') return void leaveEdit(true);
  const next = cards.find((x) => owed(x) && x.seenAt === null);
  if (g !== 'reading' || next === undefined) return;
  said = null;
  // O foco fica no botão: apertar de novo continua a leitura.
  select(next, false, false);
  readOn(next, true);
  $('live').textContent = 'Mensagem para ' + named(next.entry) + ', ainda não lida.';
}

/** O lote: todas, com uma pergunta curta, se todas foram lidas em "Todas"; senão, as que já foram lidas, com o texto de cada uma na pergunta. */
async function approveAll(): Promise<void> {
  if (panel !== null) closePanel();
  // O que se confirma é exatamente o que tinha aparecido ao perguntar, mesmo que outra chegue no meio.
  if (cards.some((x) => x.editing !== null)) return say('Salve ou cancele o texto aberto antes de aprovar várias.');
  watch();
  const these = seenOnes();
  if (these.length === 0) return;
  const whole = layout === 'all' && gate() === 'go';
  const asked = these.map((x) => ({ key: x.key, text: x.entry.text, entry: x.entry }));
  const c = campaign()!;
  const out = cards.filter((x) => x.entry.status === 'draft' && barred(x));
  const left = c.counts.draft - these.length - out.length;
  const paused = c.status !== 'active';
  const cap = over!.limits.classes.dm_new.day.cap;
  const ok = await confirm(whole ? 'Aprovar ' + plural(these.length, 'mensagem?', 'mensagens?') : 'Aprovar ' + (these.length === 1 ? 'esta mensagem?' : 'estas ' + these.length + ' mensagens?'), whole ? [
    h('p', null, 'Você leu ' + (these.length === 1 ? 'a que falta' : 'todas') + '. ' + (paused ? 'A campanha está pausada: ' + (these.length === 1 ? 'ela só sai' : 'elas só saem') + ' depois de você retomar os envios.' : (these.length === 1 ? 'Ela sai' : 'Elas saem') + ' aos poucos, no máximo ' + cap + ' por dia. Enquanto uma não sai, dá para desfazer.')),
    out.length > 0 && h('p', null, outText(out)),
  ] : [
    'Cada pessoa recebe uma vez o texto que você viu, ' + (paused ? 'só depois de você retomar a campanha.' : 'aos poucos, dentro dos limites.'),
    h('ul', { class: 'names' }, these.map((x) => h('li', null, title(x.entry), h('p', null, foreign(x.entry.text!))))),
    out.length > 0 && h('p', null, outText(out)),
    left > 0 && (left === 1 ? 'A mensagem que você ainda não viu fica de fora.' : 'As ' + left + ' mensagens que você ainda não viu ficam de fora.'),
  ], 'Aprovar ' + plural(these.length, 'mensagem', 'mensagens'));
  if (!ok) return;
  // Com a pergunta aberta, um texto pode ter mudado por outro caminho: só vai quem ainda tem o texto que ela mostrou.
  const still: Card[] = [];
  const changed: CampaignEntry[] = [];
  const gone: CampaignEntry[] = [];
  for (const x of asked) {
    const now = find(x.key);
    if (now !== undefined && ready(now) && now.seenAt !== null && !barred(now) && now.entry.text === x.text) still.push(now);
    else (now !== undefined && now.entry.text !== x.text ? changed : gone).push(x.entry);
  }
  const leftOut = (who: CampaignEntry[], why: string) => (who.length === 0 ? '' : ' ' + (who.length === 1 ? 'Ficou' : 'Ficaram') + ' de fora: ' + names(who) + '. ' + why);
  const missing = leftOut(changed, 'O texto mudou, leia de novo.') + leftOut(gone, 'Confira de novo.');
  if (still.length === 0) return say(missing.trim());
  await approve(still, missing);
}

/** scroll: leva à próxima. Em todas, um clique deixa a folha parada: senão, outra linha viria para baixo do ponteiro. */
async function reject(card: Card, scroll: boolean): Promise<void> {
  if (!['draft', 'approved'].includes(card.entry.status) || card.busy !== null || card.unsure || mode !== 'ok') return;
  const from = card.entry.status;
  if (from === 'draft') advance(card, scroll);
  const r = await change(card, 'Rejeitando…', 'reject', { id: card.key });
  if (r === null) return say(card.unsure ? 'Sem resposta do daemon sobre ' + named(card.entry) + ': a tela confere quando ele voltar.' : 'Não foi rejeitada: ' + named(card.entry) + '.');
  put(card, r.entries[0], r.review);
  paintCard(card);
  undoable.push({ ids: [card.key], what: 'Rejeição desfeita' });
  say('Rejeitada: ' + named(card.entry) + '.');
  await refresh();
  onward([card]);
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
  // O botão Aprovar volta para onde estava o de desfazer: um segundo clique ali espera, como numa mensagem nova.
  selectedAt = performance.now();
  for (const m of messages) {
    const card = find(m.entries[0]?.messageId ?? null);
    if (card === undefined) continue;
    tally(m.campaign);
    put(card, m.entries[0], m.review);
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
  // Quem está com um texto aberto continua nele.
  if (first !== undefined && !cards.some((x) => x.editing !== null)) select(first, true);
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
  if (campaign()?.status === 'done' || !shown(card)) return;
  card.editing = card.entry.text ?? '';
  card.note = null;
  unseen(card);
  paintCard(card);
  select(card, false);
  if (kind() === 'all') reveal(card);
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
    card.entry.status === 'approved' && h('p', { class: 'small' }, 'Mudar o texto desfaz a aprovação: você aprova de novo depois.'),
    h('p', { class: 'cardnote warn', role: 'alert' }),
  ];
}
const editorActs = (card: Card): Child[] => [
  h('button', { type: 'button', class: 'main save', 'data-k': 'save', click: () => void save(card) }, 'Salvar texto', key('Ctrl Enter')),
  h('button', { type: 'button', 'data-k': 'cancel', click: () => stopEdit(card) }, 'Cancelar', key('Esc')),
  h('p', { class: 'small count' }),
];
function paintEditor(card: Card): void {
  const n = card.editing!.trim().length;
  const count = card.el.querySelector('.count')!;
  count.textContent = n + ' de ' + MAX_CHARS;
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
  // Ou o texto que mudou por outro caminho enquanto ela estava aberta.
  if (card.unsure || stale(card)) void reread(card);
}
/** Um rascunho sem review: o que está na tela já não é o que o daemon tem. */
const stale = (card: Card): boolean => card.entry.status === 'draft' && card.review === null;
async function save(card: Card): Promise<void> {
  if (card.editing === null || card.busy !== null) return;
  if (!dirty(card)) return stopEdit(card);
  const was = card.entry.status;
  const r = await change(card, 'Salvando…', 'edit', { id: card.key, text: card.editing });
  if (r === null) return;
  put(card, r.entries[0], r.review);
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
  if (cards.length === 0) return loading ? undefined : load(true);
  const lost = cards.filter((x) => x.unsure);
  for (const c of cards.filter((x) => x.unsure || (stale(x) && x.editing === null))) await reread(c);
  if (lost.length === 0) return;
  // A resposta que não veio: a tela diz como ficou, e o que ficou aprovado pode ser desfeito junto.
  const done = lost.filter((x) => x.entry.status === 'approved');
  if (done.length > 0) undoable.push({ ids: done.map((x) => x.key), what: 'Aprovação desfeita' });
  say(done.length > 0 ? 'O daemon voltou: ' + plural(done.length, 'mensagem ficou aprovada', 'mensagens ficaram aprovadas') + '.' : 'O daemon voltou, e a tela está em dia.');
}

// Andar ----------------------------------------------------------------------------------------------------------------------------

function select(card: Card, scroll = true, focus = true): void {
  if (!cards.includes(card)) return;
  const other = selected !== card.key;
  if (other) {
    const from = kind();
    if (selected !== null) find(selected)?.el.removeAttribute('aria-current');
    selected = card.key;
    selectedAt = performance.now();
    card.el.setAttribute('aria-current', 'true');
    if (view === 'draft') {
      if (layout === 'one') card.el.classList.add('enter');
      // Do fim de volta às mensagens, ou a primeira de todas: o palco é outro.
      if (from === 'end') paintAll();
    }
    paintBar();
  }
  if (focus && !card.el.contains(document.activeElement)) card.el.focus({ preventScroll: true });
  if (scroll && view !== 'draft') card.el.scrollIntoView({ block: 'nearest' });
  else if (scroll && layout === 'all') reveal(card);
  else if (scroll && other) arrive(card);
  look();
}
/** Uma por vez: leva a rolagem ao começo da mensagem. Ao alto da página, se dali ela se lê; senão, ao começo do cartão. */
function arrive(card: Card): void {
  scrollTo(0, 0);
  const m = measure(card);
  const fits = m !== null && inside(m.lines[0]!, m.area) && (inside(m.lines.at(-1)!, m.area) || $('alerts').childElementCount === 0);
  if (!fits) scrollTo(0, card.el.getBoundingClientRect().top - stuck());
  look();
}
/** Nada mais por decidir: as mensagens saem da tela, e fica a frase do fim. */
function rest(): void {
  find(selected)?.el.removeAttribute('aria-current');
  selected = null;
  scrollTo(0, 0);
  paintAll();
  $('main').focus({ preventScroll: true });
}
/** Depois de decidir: a próxima; sem nenhuma, o fim. Quem já está em outra mensagem fica nela. */
function onward(done: readonly Card[]): void {
  if (view !== 'draft') return;
  const now = find(selected);
  if (now !== undefined && !cards.some((x) => x.editing !== null)) {
    // Do lote, a escolhida pode ser uma que já estava decidida.
    if (finished() && (done.includes(now) || done.length > 1)) return rest();
    if (done.includes(now)) advance(now);
  }
  more();
}
/** Nada por decidir sobrou, nem aqui nem no daemon. Quem está na supressão não segura o fim. */
const finished = (): boolean => beyond() === 0 && !cards.some(owed);

/** A próxima por decidir, para baixo; no fim, a primeira que ficou para trás. */
function advance(from: Card, scroll = true): void {
  const at = cards.indexOf(from);
  const next = [...cards.slice(at + 1), ...cards.slice(0, at)].find((c) => free(c) && c.busy === null);
  if (next !== undefined) select(next, scroll);
}
function step(by: 1 | -1): void {
  const at = cards.findIndex((c) => c.key === selected);
  // Da frase do fim, "anterior" volta à última; e da última, "próxima" volta ao fim.
  const next = at < 0 ? (by === -1 ? cards.at(-1) : undefined) : cards[at + by];
  if (view === 'draft' && !leaveEdit()) return;
  if (next !== undefined) return select(next);
  if (by === 1 && view === 'draft' && at >= 0 && finished()) return rest();
  if (by === 1 && view !== 'draft' && beyond() > 0) void load(false);
}
/** Há rascunhos que a tela não tem: vêm sozinhos. */
function more(): void {
  if (view === 'draft' && mode === 'ok' && !loading && beyond() > 0) void load(false);
}

/** O que acabou de acontecer, com Desfazer: aparece num lugar só, conforme o que o palco mostra. */
function saidLine(): HTMLElement {
  const text = view === 'report' ? told : said;
  const last = view === 'report' ? undefined : undoable.findLast((u) => u.ids.length > 0);
  return h('div', { class: 'said' }, h('p', { title: text }, text), last !== undefined && text !== null && h('button', { type: 'button', class: 'link', 'data-k': 'undo-last', disabled: mode !== 'ok', click: (ev) => (ev as MouseEvent).detail > 1 || undoLast() }, h('span', null, 'Desfazer'), key('Z')));
}

/** A linha de apoio e a barra de baixo: o que acabou de acontecer, e andar ou aprovar todas. */
function paintBar(): void {
  const c = campaign();
  const k = kind();
  $('bar').hidden = c === null || k === 'all' || k === 'end' || (k === 'report' && told === null);
  $('all').hidden = c === null || k !== 'all';
  paintSide();
  paintPanel();
  look();
  if (c === null) return;
  if (k === 'end') return paintFoot();
  if (k === 'all') return paintSheetBar();
  if (k !== 'one') return paint($('bar'), saidLine());
  const at = cards.findIndex((x) => x.key === selected);
  $('feed').dataset.stack = String(Math.min(2, Math.max(0, cards.filter(owed).length - 1)));
  const go = (id: string, label: string, letter: string, by: 1 | -1, on: boolean) => h('button', { type: 'button', 'data-k': id, 'aria-keyshortcuts': letter, disabled: !on || mode !== 'ok', click: () => step(by) }, label, key(letter));
  paint(
    $('bar'),
    h('button', { type: 'button', class: 'queue', 'data-k': 'queue', 'aria-haspopup': 'dialog', click: () => openPanel('queue') }, h('span', null, left(c) === 0 ? 'Mensagens' : leftText(c)), icon('down')),
    saidLine(),
    h('div', { class: 'steps' }, go('prev', 'Anterior', 'K', -1, at > 0), go('next', 'Próxima', 'J', 1, at >= 0 && (at < cards.length - 1 || finished()))),
  );
}

/** A barra de baixo de Todas. O botão é sempre o mesmo elemento: trocado no meio de um clique, ele perderia o clique. */
const big = h('button', { type: 'button', 'data-k': 'approve-all', 'aria-describedby': 'readn', click: (ev) => (ev as MouseEvent).detail > 1 || (cards.some(owed) || gate() === 'loading' ? approveOrRead() : rest()) }, h('span', null));
const readn = { now: h('strong', null), why: h('span', null) };
const saidSlot = h('div', { class: 'slot' });
/** Um botão que lê até o fim e então aprova, e quanto falta. */
function paintSheetBar(): void {
  const those = cards.filter(owed);
  const n = those.length;
  const read = those.filter((x) => x.seenAt !== null).length;
  const g = gate();
  const count = read + ' de ' + n + (n === 1 ? ' lida' : ' lidas');
  // Só decididas na folha, a rever: o caminho de volta ao fim.
  const over = n === 0 && g !== 'loading';
  const [now, why] = over ? ['Tudo revisado', 'Nenhuma mensagem falta nesta campanha.'] : ({
    off: [count, 'O daemon não está respondendo.'],
    loading: [n + ' de ' + (n + beyond()), 'O botão libera quando todas chegarem.'],
    editing: [count, 'Há um texto aberto: salve ou cancele.'],
    waiting: [count, 'Conferindo com o daemon.'],
    reading: [count, pinched() ? 'Volte o zoom ao normal para a leitura contar.' : 'O botão leva à próxima não lida.'],
    go: [count, n === 1 ? 'Você leu. Pode aprovar.' : 'Você leu tudo. Pode aprovar.'],
  }[g] as [string, string]);
  const write = (el: Element, text: string): void => void (el.textContent === text || (el.textContent = text));
  big.className = 'big ' + (over ? 'fill' : g === 'go' ? 'main' : 'main reading');
  big.disabled = !over && (g === 'off' || g === 'loading' || g === 'waiting');
  if (g === 'go') big.setAttribute('aria-keyshortcuts', 'Shift+A');
  else big.removeAttribute('aria-keyshortcuts');
  big.style.setProperty('--r', String(n === 0 ? 0 : read / n));
  write(big.firstElementChild!, over ? 'Voltar ao resumo' : g === 'loading' ? 'Carregando mensagens…' : n === 1 ? 'Aprovar 1 mensagem' : 'Aprovar todas (' + n + ')');
  write(readn.now, now);
  write(readn.why, why);
  paint(saidSlot, saidLine());
}

/** Uma pergunta; true = confirmou. O foco começa em Voltar: um Enter a mais não confirma nada. */
function confirm(title: string, body: Child[], yes: string): Promise<boolean> {
  const d = $('dialog') as HTMLDialogElement;
  if (d.open) return Promise.resolve(false);
  return new Promise((resolve) => {
    const answer = (ok: boolean) => {
      d.removeEventListener('close', closed);
      d.close();
      resolve(ok);
    };
    const cancelled = () => answer(false);
    // O aviso de que a pergunta anterior fechou pode chegar com esta já aberta.
    const closed = () => d.open || cancelled();
    d.addEventListener('close', closed);
    d.setAttribute('aria-labelledby', 'dialog-t');
    // Numa janela muito baixa, a resposta nasce embaixo do ponteiro que abriu a pergunta: um clique (não uma tecla) espera, e o segundo de um duplo não vale.
    const opened = performance.now();
    const early = (e: Event) => (e as MouseEvent).detail > 1 || ((e as MouseEvent).detail === 1 && performance.now() - opened < SETTLE_MS);
    d.replaceChildren(h('h2', { id: 'dialog-t' }, title), ...body.filter((b) => !!b).map((b) => (typeof b === 'string' ? h('p', null, b) : (b as Node))),
      h('div', { class: 'acts' }, h('button', { type: 'button', class: 'main', click: (e) => early(e) || answer(true) }, yes), h('button', { type: 'button', autofocus: true, click: cancelled }, 'Voltar')));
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
  if (e.ctrlKey || e.metaKey || e.altKey || mode !== 'ok') return;
  const key = e.key.toLowerCase();
  // Com algo por cima da mensagem, nenhuma tecla decide; na fila, só o lote, que pergunta antes.
  if (covered()) {
    if (panel !== 'queue' || ($('dialog') as HTMLDialogElement).open || key !== 'a' || !e.shiftKey || e.repeat) return;
    void approveAll();
    return e.preventDefault();
  }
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
  else decide(card, key === 'a' ? 'approve' : 'reject', true);
  e.preventDefault();
});
addEventListener('beforeunload', (e) => {
  if (cards.some(dirty)) e.preventDefault();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  look();
  void refresh();
});
// O que muda o que está à vista: rolar, o tamanho da janela, um aviso que entra ou sai, "Mais sobre a pessoa".
addEventListener('scroll', look, { passive: true });
addEventListener('resize', look);
visualViewport?.addEventListener('resize', () => {
  look();
  paintBar();
});
const sizes = new ResizeObserver(look);
for (const id of ['head', 'mob', 'alerts', 'context', 'feed', 'bar', 'all']) sizes.observe($(id));
$('camps').addEventListener('toggle', look);
// Voltar para esta janela com uma tecla já no caminho não decide nada. O relatório é lido de novo: uma resposta anotada não mexe nas contas do painel.
addEventListener('focus', () => {
  wokeAt = performance.now();
  if (view === 'report' && mode === 'ok') void loadReport();
});

setInterval(() => {
  if (!document.hidden) void refresh();
}, POLL_MS);
document.body.append(sunDefs());
paint($('brand'), sun(40), h('span', null, 'insta-scrapper'));
$('dawn').append(sun(680));
$('all').append(h('div', { class: 'allbar' }, big, h('p', { class: 'readn', id: 'readn' }, readn.now, readn.why), saidSlot));
paintAll();
paintFeed();
void refresh();

// O painel Envios: o que sai agora, o que está na fila, o ritmo e o que não foi. Só mostra; quem pausa e retoma é app.ts.
import type { ActionClass, CampaignView } from '@insta/shared';
import type { ReviewError, ReviewOverview } from '../src/review/types';
import { foreign, h, icon } from './dom';
import type { Child } from './dom';
import { campaignState, clock, date, jobLabel, moment, plural, reason, short, until } from './labels';

const LIMITS: Partial<Record<ActionClass, string>> = {
  dm_new: 'Primeiras mensagens e follow-ups', dm_reply: 'Respostas', follow: 'Seguir', like: 'Curtir', comment: 'Comentar', page_view: 'Páginas abertas', list_scroll: 'Rolagens', connections_scroll: 'Listas de seguidores',
};
const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** O que acontece agora, em uma ou duas frases: primeiro o que para tudo. */
function now(over: ReviewOverview, c: CampaignView | null): Child[] {
  const { at, breaker, nextAt, queue, extensionConnected } = over;
  if (breaker.breaker.open) {
    return ['Nada sai até ' + until(breaker.breaker.closesAt!, at) + ', por causa do bloqueio do Instagram.', c?.status === 'paused' && ' Depois disso, dá para retomar esta campanha.'];
  }
  if (!extensionConnected) return ['O Chrome do Instagram está fechado, e nada sai até ele abrir. Rode ', h('code', null, 'pnpm chrome'), ' no terminal.'];
  const s = c === null ? null : campaignState(c, at);
  const next = queue.length > 0 && nextAt !== null && c?.waiting?.code !== 'GAP' && 'O próximo só sai depois das ' + clock(nextAt, at) + '.';
  if (c === null || s === null) return [next || 'Nenhuma mensagem aprovada à espera.'];
  const mine = c.status === 'active' ? (s.detail ?? (c.counts.approved > 0 ? 'As aprovadas saem sozinhas, aos poucos.' : 'Nenhuma mensagem aprovada à espera.')) : 'Esta campanha está ' + s.label.toLowerCase() + '. ' + (s.detail ?? '');
  return [mine, next && ' ' + next];
}

export function sendsView(over: ReviewOverview, c: CampaignView | null, toggle: Child): Child[] {
  const { at, campaigns, limits, queue, queued, errors } = over;
  const dm = limits.classes.dm_new;
  const held = campaigns.reduce((n, x) => n + (x.status === 'paused' ? x.counts.approved : 0), 0);
  const several = new Set(queue.map((q) => q.campaign)).size > 1;
  const pair = (label: string, ...value: Child[]) => h('div', { class: 'pair' }, h('dt', null, label), h('dd', null, value));
  const messages = errors.filter((e) => e.job === null || e.job === 'outbound');
  const others = errors.filter((e) => !messages.includes(e));
  const { window, inside } = limits.activeHours;
  return [
    h('section', null, h('p', { role: 'status' }, now(over, c)), toggle),
    (queue.length > 0 || held > 0) && h('section', null,
      h('h3', null, 'Na fila'),
      h('ol', null, queue.map((q) => h('li', { class: 'pair' }, h('span', null, foreign(q.name?.trim() || '@' + (q.handle ?? '?'))), (q.sending || several) && h('span', { class: 'quiet' }, q.sending ? 'enviando agora' : foreign(q.campaign))))),
      queued > queue.length && h('p', { class: 'quiet' }, 'e mais ' + (queued - queue.length) + '.'),
      held > 0 && h('p', { class: 'quiet held' }, plural(held, 'aprovada espera', 'aprovadas esperam') + ' em campanha pausada.')),
    h('section', null,
      h('h3', null, 'Ritmo'),
      h('dl', null,
        pair('Enviadas em 24 horas', dm.day.used + ' de ' + dm.day.cap),
        pair('Enviadas nesta hora', dm.hour.used + ' de ' + dm.hour.limit),
        window !== null && pair('Horário de envio', 'das ' + window.start + ' às ' + window.end + (inside ? '' : ', agora fora dele'))),
      h('details', { 'data-k': 'limits' }, h('summary', { 'data-k': 'limits-s' }, 'Todos os limites', icon('down', 16)),
        h('table', null,
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Ação'), h('th', { scope: 'col' }, '1 hora'), h('th', { scope: 'col' }, '24 horas'))),
          h('tbody', null, (Object.entries(LIMITS) as [ActionClass, string][]).map(([cls, label]) => {
            const x = limits.classes[cls];
            return h('tr', null, h('th', { scope: 'row' }, label), h('td', null, short(x.hour.used) + ' de ' + short(x.hour.limit)), h('td', null, short(x.day.used) + ' de ' + short(x.day.cap)));
          }))))),
    failed('Não foram enviadas', messages, at),
    failed('Outras falhas', others, at),
    c !== null && h('section', null,
      h('h3', null, 'Esta campanha'),
      h('dl', null, pair('Conta', c.account.handle === null ? 'sem nome no banco' : foreign('@' + c.account.handle)), pair('Prazo', date(c.deadline, at)))),
  ];
}

/** O que deu errado nos últimos 7 dias; sem nada, a parte some. */
function failed(title: string, errors: readonly ReviewError[], at: number): Child {
  return errors.length > 0 && h('section', null,
    h('h3', null, title),
    h('ul', { class: 'errors' }, errors.map((e) => h('li', null,
      h('p', null, e.job !== null ? jobLabel(e.job) + ': ' + lower(reason(e.code)) : [e.handle !== null && [foreign('@' + e.handle), ': '], reason(e.code)]),
      h('p', { class: 'quiet' }, moment(e.at, at), e.campaign !== null && [', em ', foreign(e.campaign)])))));
}

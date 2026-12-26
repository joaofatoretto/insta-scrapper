// O relatório das campanhas (sessão 6.5) na página: só contas e tabelas, sem gráfico e sem dizer qual linha é a melhor. O que cada número conta está em
// packages/daemon/src/campaigns/report.ts. Com pouca gente (small) aparece a conta em palavras, nunca uma porcentagem: "50%" de duas pessoas não quer dizer nada.
import type { CampaignReport, ReportNumbers } from '@insta/shared';
import { foreign, h, icon, sun } from './dom';
import type { Child } from './dom';
import { CAMPAIGN_STATUS, INTERACTION, RECENT_DAYS, SMALL_SAMPLE, conversions, date, moment, plural, replies } from './labels';

/** A partir daqui um texto-base aparece cortado, com o resto a um clique. */
const BASE_SHOWN = 180;

interface Row {
  name: Child;
  numbers: ReportNumbers;
}

export function reportView(r: CampaignReport): Child[] {
  const t = r.totals;
  if (t.sent === 0) {
    return [
      h('div', { class: 'empty fin' }, h('div', { class: 'horizon' }, sun(280)), h('div', { class: 'end' },
        h('h3', null, 'Nenhuma mensagem enviada ainda'),
        h('p', null, 'O relatório começa quando a primeira mensagem ' + (r.campaign === null ? '' : 'desta campanha ') + 'sair: quantas foram, quantas pessoas responderam e quantas converteram.'))),
      t.uncertain > 0 && h('ul', { class: 'facts' }, h('li', null, uncertainText(t.uncertain))),
    ];
  }
  return [
    totals(r),
    facts(r),
    h('details', { class: 'howto', 'data-k': 'howto' }, h('summary', { 'data-k': 'howto-s' }, 'Como ler estes números', icon('down', 16)), h('p', null, 'Com menos de ' + SMALL_SAMPLE + ' pessoas aparece só a conta, como “1 de 2”: uma resposta a mais ou a menos mudaria tudo, e não dá para comparar. A partir de ' + SMALL_SAMPLE
      + ' aparece também a taxa de resposta e, entre parênteses, a faixa em que a taxa de verdade deve estar. Se as faixas de duas linhas se cruzam, a diferença pode ser só acaso.')),
    r.campaign === null && part('Por campanha', 'Campanha', r.campaigns, r.campaigns.rows.map((c) => ({
      numbers: c,
      name: [foreign(c.name), h('p', { class: 'quiet' }, [
        CAMPAIGN_STATUS[c.status], 'criada ' + date(c.createdAt, r.at), plural(c.leads, 'lead', 'leads'), c.followUps.sent > 0 && plural(c.followUps.sent, 'follow-up', 'follow-ups'),
        c.uncertain > 0 && plural(c.uncertain, 'envio não confirmado', 'envios não confirmados'),
      ].filter((x) => x !== false).join(', '))],
    })), 'as mais novas'),
    part('Por texto', 'Texto', r.byText, r.byText.rows.map((x) => ({
      numbers: x,
      name: [x.kind === 'first' ? 'Primeira mensagem' : 'Follow-up', x.campaigns > 1 && h('span', { class: 'quiet' }, ' em ' + x.campaigns + ' campanhas'), baseText(x.kind, x.text)],
    })), 'os com mais envios', 'Cada resposta conta no texto da última mensagem que a pessoa tinha recebido.'),
    part('Por interação', 'De onde a pessoa veio', r.byInteraction, r.byInteraction.rows.map((x) => ({ numbers: x, name: INTERACTION[x.interaction] })), 'as com mais envios'),
    part('Por criador', 'Criador', r.byCreator, r.byCreator.rows.map((x) => ({ numbers: x, name: x.handle === null ? 'Criador sem nome no banco (id ' + x.creatorId + ')' : foreign('@' + x.handle) })), 'os com mais envios'),
    part('Por post', 'Post', r.byPost, r.byPost.rows.map((x) => ({
      numbers: x,
      name: [x.shortcode === null ? 'Post sem dados no banco' : foreign(x.shortcode), x.handle !== null && h('span', { class: 'quiet' }, ' de ', foreign('@' + x.handle))],
    })), 'os com mais envios'),
    (r.severalOrigins > 0 || r.unknownOrigin.sent > 0) && h('div', { class: 'origins' },
      r.severalOrigins > 0 && h('p', null, plural(r.severalOrigins, 'pessoa veio', 'pessoas vieram') + ' de mais de um post ou criador e ' + (r.severalOrigins === 1 ? 'conta' : 'contam') + ' em cada um: as linhas não somam o total.'),
      r.unknownOrigin.sent > 0 && h('p', null, plural(r.unknownOrigin.sent, 'pessoa está', 'pessoas estão') + ' fora das tabelas de origem, porque a origem não estava guardada ou já foi apagada. Entre elas, ' + sentence(r.unknownOrigin))),
  ];
}

/** Respostas e conversões, no meio de uma frase. */
function sentence(n: ReportNumbers): string {
  const { count, rate } = replies(n);
  return 'responderam ' + count + (rate === null ? '' : ', ' + rate + ',') + ' e converteram ' + conversions(n) + (n.small ? ' (amostra pequena).' : '.');
}

function totals(r: CampaignReport): Child[] {
  const t = r.totals;
  const { count, rate } = replies(t);
  const [from, to] = [date(t.firstSentAt!, r.at), date(t.lastSentAt!, r.at)];
  const figure = (label: string, value: string, more: string) => h('div', null, h('dt', null, label), h('dd', { class: 'num' }, value), h('dd', { class: 'small' }, more));
  return [
    h('dl', { class: 'figures' },
      figure('Enviadas', String(t.sent), from === to ? from : 'de ' + from + ' a ' + to),
      figure('Responderam', count, rate ?? 'amostra pequena'),
      figure('Converteram', conversions(t), 'marcadas por você como convertidas')),
    t.followUps.sent > 0 && h('p', null, plural(t.followUps.sent, 'pessoa recebeu', 'pessoas receberam') + ' também um follow-up.', ' Depois dele, ' + sentence(t.followUps)),
  ];
}

const uncertainText = (n: number): string => plural(n, 'envio não foi confirmado e fica', 'envios não foram confirmados e ficam') + ' fora da conta até você conferir a conversa.';

/** O que pode faltar ou sobrar nos números de cima, só quando é o caso. */
function facts(r: CampaignReport): Child {
  const { recent, uncertain } = r.totals;
  /** O que começa com um ponto de aviso: respostas que podem faltar nos números. */
  const alert = (start: Child, rest: string): Child => [h('i', { class: 'dot', 'aria-hidden': 'true' }), h('strong', null, start), rest];
  const list: Child[] = r.inbox.map(({ handle, checkedAt, lastSentAt }) => {
    const whose = ['O inbox ', handle === null ? 'de uma conta sem nome no banco' : ['de ', foreign('@' + handle)]];
    if (checkedAt === null) return alert([whose, ' nunca foi lido por inteiro.'], ' Pode haver respostas que não aparecem aqui.');
    return checkedAt < lastSentAt
      ? alert([whose, ' foi lido antes do último envio'], ' (leitura ' + moment(checkedAt, r.at) + ', envio ' + moment(lastSentAt, r.at) + '). Respostas mais novas ainda não aparecem aqui.')
      : [whose, ' foi lido ' + moment(checkedAt, r.at) + ', depois do último envio. O que chegou depois dessa leitura ainda não aparece aqui.'];
  });
  if (recent > 0) list.push(plural(recent, 'pessoa recebeu', 'pessoas receberam') + ' nos últimos ' + RECENT_DAYS + ' dias e não ' + (recent === 1 ? 'respondeu: ainda pode' : 'responderam: ainda podem') + ' responder.');
  if (uncertain > 0) list.push(uncertainText(uncertain));
  if (r.corrected > 0) list.push(plural(r.corrected, 'pessoa teve', 'pessoas tiveram') + ' o histórico corrigido depois da mensagem: o que é de antes da correção não conta como resposta nem conversão.');
  if (r.erased > 0) list.push(plural(r.erased, 'pessoa já saiu', 'pessoas já saíram') + ' do banco pela retenção: ' + (r.erased === 1 ? 'conta' : 'contam') + ' nas enviadas e, em respostas e conversões, pelo que ficou anotado.');
  return list.length > 0 && h('ul', { class: 'facts' }, list.map((x) => h('li', null, x)));
}

/** role em cada parte: numa tela estreita as linhas viram blocos, e o navegador deixaria de tratar isto como uma tabela. */
function part(title: string, what: string, all: { total: number }, rows: readonly Row[], which: string, note?: string): Child {
  if (rows.length === 0) return null;
  const cell = (label: string, ...value: Child[]) => h('td', { role: 'cell', 'data-label': label }, value);
  return h('section', { 'aria-label': title },
    h('h3', null, title),
    note !== undefined && h('p', { class: 'small' }, note),
    h('table', { role: 'table', 'aria-label': title },
      h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, [what, 'Enviadas', 'Responderam', 'Converteram'].map((x) => h('th', { scope: 'col', role: 'columnheader' }, x)))),
      h('tbody', { role: 'rowgroup' }, rows.map(({ name, numbers: n }) => {
        const { count, rate } = replies(n);
        return h('tr', { role: 'row' }, h('th', { scope: 'row', role: 'rowheader' }, name),
          n.sent === 0 ? [cell('Enviadas', '0'), cell('Responderam', '–'), cell('Converteram', '–')]
            : [cell('Enviadas', String(n.sent)), cell('Responderam', count, h('p', { class: 'small' }, rate ?? 'amostra pequena')), cell('Converteram', conversions(n))]);
      }))),
    all.total > rows.length && h('p', { class: 'small' }, 'Aparecem só ' + which + ': ' + rows.length + ' de ' + all.total + '.'));
}

function baseText(kind: string, text: string): Child {
  if (text.length <= BASE_SHOWN) return h('p', null, foreign(text));
  return [h('p', null, foreign(text.slice(0, BASE_SHOWN).trimEnd() + '…')), h('details', { 'data-k': 'base-' + kind + text }, h('summary', { 'data-k': 'base-s-' + kind + text }, 'Texto inteiro', icon('down', 16)), h('p', null, foreign(text)))];
}

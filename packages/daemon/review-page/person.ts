// Quem é a pessoa, na página de revisão: o motivo e os números numa linha, e o resto a um clique. Tudo o que ela escreveu entra por foreign().
import type { CampaignEntry, LeadView } from '@insta/shared';
import { foreign, h, icon, sun } from './dom';
import type { Child } from './dom';
import { LEAD_STATUS, SUPPRESSION, date, moment, originText, plural, short } from './labels';

/** A partir daqui a bio aparece cortada, com o resto em "Mais sobre a pessoa". */
const BIO_SHOWN = 180;

export const nameOf = (e: CampaignEntry): string => e.lead?.person.fullName?.trim() || (e.lead?.person.username ? '@' + e.lead.person.username : 'pessoa sem perfil no banco');

/** Até duas letras: da primeira e da última palavra do nome que têm uma; sem nome com letras, a primeira da @. null = nem isso. */
export function initials(name: string | null | undefined, handle: string | null | undefined): string | null {
  const letters = (text: string): string[] => text.normalize('NFKC').split(/\s+/).flatMap((w) => /\p{L}\p{M}*/u.exec(w)?.[0] ?? []);
  const big = (l: string): string => /\p{L}\p{M}*/u.exec(l.toLocaleUpperCase('pt-BR'))?.[0] ?? l;
  const found = letters(name ?? '');
  if (found.length > 1) return big(found[0]!) + big(found.at(-1)!);
  const [one] = found.length > 0 ? found : letters(handle ?? '');
  return one === undefined ? null : big(one);
}
const face = (e: CampaignEntry, size: number): SVGElement => sun(size, initials(e.lead?.person.fullName, e.lead?.person.username));

/** Nome e @. */
export function title(e: CampaignEntry): HTMLElement {
  const p = e.lead?.person;
  if (p === undefined) return h('div', { class: 'name' }, h('h3', null, 'Perfil apagado'));
  return h('div', { class: 'name' }, h('h3', null, foreign(p.fullName?.trim() || '@' + (p.username ?? '?'))), p.username !== null && h('p', { class: 'handle' }, foreign('@' + p.username)));
}

/** Por que esta pessoa não pode receber nada. */
export const suppression = (lead: LeadView): string => lead.suppressed.map((s) => SUPPRESSION[s] ?? s).join(', ');

const gone = (): HTMLElement => h('p', { class: 'quiet' }, 'Os dados desta pessoa já saíram do banco.');
/** O motivo: de onde a pessoa veio. */
const why = (lead: LeadView): Child => lead.origins[0] !== undefined && h('p', { class: 'why' }, foreign(originText(lead.origins[0])));

/** Uma por vez: tudo o que pesa na decisão, ao lado da mensagem. */
export function who(e: CampaignEntry, at: number, opened: boolean): HTMLElement {
  const lead = e.lead;
  if (lead === null) return h('header', { class: 'person' }, face(e, 104), title(e), h('div', { class: 'ctx' }, gone()));
  const p = lead.person;
  const numbers = [p.followers !== null && short(p.followers) + (p.followers === 1 ? ' seguidor' : ' seguidores'), p.category && foreign(p.category.toLocaleLowerCase('pt-BR')), p.isPrivate === true && 'conta privada', p.isVerified === true && 'conta verificada'].filter((x) => !!x) as Child[];
  const bio = p.biography?.trim() ?? '';
  return h('header', { class: 'person' },
    face(e, 104),
    title(e),
    h('div', { class: 'ctx' },
      why(lead),
      numbers.length > 0 && h('p', { class: 'facts-line' }, numbers.map((f, i) => [i > 0 && ', ', f])),
      again(e, at),
      bio !== '' && h('p', { class: 'bio' }, foreign(bio.length > BIO_SHOWN ? bio.slice(0, BIO_SHOWN).trimEnd() + '…' : bio)),
      lead.notes[0] !== undefined && note(lead.notes[0].text),
      h('details', { class: 'about', open: opened }, h('summary', { 'data-k': 'about' }, 'Mais sobre a pessoa', icon('down', 16)), record(lead, bio, at))));
}
const note = (text: string): HTMLElement => h('p', { class: 'mynote' }, h('strong', null, 'Sua nota'), ' ', foreign(text));

/** Todas: a pessoa, o motivo, e o que o usuário anotou sobre ela. */
export function whoLine(e: CampaignEntry, at: number): HTMLElement {
  const lead = e.lead;
  return h('header', { class: 'iwho' }, face(e, 56), h('div', null,
    h('h3', null, lead === null ? 'Perfil apagado' : foreign(nameOf(e))),
    lead?.person.username != null && lead.person.fullName?.trim() && h('p', { class: 'handle' }, foreign('@' + lead.person.username)),
    lead === null ? gone() : [why(lead), lead.notes[0] !== undefined && note(lead.notes[0].text)],
    again(e, at)));
}

/** Quem já recebeu algo, com o histórico corrigido depois: aparece em toda visão. */
export const again = (e: CampaignEntry, at: number): Child => e.lastDmAt !== null && h('p', { class: 'flag' }, 'Já recebeu uma mensagem sua ' + moment(e.lastDmAt, at) + '; o histórico foi corrigido depois.');

function record(lead: LeadView, bio: string, at: number): Child {
  const p = lead.person;
  const row = (label: string, ...value: Child[]) => [h('dt', null, label), h('dd', null, value)];
  return h('dl', null,
    bio.length > BIO_SHOWN && row('Bio inteira', foreign(bio)),
    p.externalUrl !== null && row('Link no perfil', foreign(p.externalUrl)),
    p.following !== null && row('Segue', plural(p.following, 'conta', 'contas')),
    p.posts !== null && row('Publicou', plural(p.posts, 'post', 'posts')),
    lead.tags.length > 0 && row('Etiquetas', lead.tags.join(', ')),
    lead.lists.length > 0 && row('Listas', lead.lists.join(', ')),
    lead.origins.length > 0 && row('De onde veio', lead.origins.map((o) => h('p', null, foreign(originText(o)), ' ', h('span', { class: 'quiet' }, date(o.lastSeenAt, at))))),
    lead.notes.length > 1 && row('Outras notas', lead.notes.slice(1).map((n) => h('p', null, foreign(n.text), ' ', h('span', { class: 'quiet' }, date(n.at, at))))),
    row('Etapa', LEAD_STATUS[lead.status] ?? lead.status),
    row('Histórico', lead.history.map((x) => h('p', null, (LEAD_STATUS[x.to] ?? x.to) + ' ', h('span', { class: 'quiet' }, date(x.at, at)), x.reason !== '' && [': ', foreign(x.reason)]))),
    p.readAt !== null && row('Perfil lido', date(p.readAt, at)));
}

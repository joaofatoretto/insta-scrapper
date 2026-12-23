// Fila de ações de um post na estrutura observada em /p/<shortcode>/ em 2026-12-23 (sessão 4.2), com a lista de comentários de
// comments-dom.ts em volta. Cada parte clicável tem um id, para os testes dizerem onde o clique caiu. Só dados inventados.
import { C1, C2, SC, postPage } from './comments-dom';

export interface ActionsSpec {
  /** Texto da contagem de curtidas; null = contagem oculta (não há elemento). */
  likes?: string | null;
  comments?: string | null;
  /** Rótulo do coração. */
  heart?: string;
  /** A linha "Curtido por X e outras pessoas" (contagem oculta): o texto do link; ausente = não há linha. */
  others?: string;
  /** href do link da lista. */
  href?: string;
  /** HTML a mais entre o coração e a contagem, e no lugar da contagem. */
  between?: string;
  countHtml?: string;
}

const icon = (label: string, size = 24): string => '<svg role="img" height="' + size + '" width="' + size + '" aria-label="' + label + '"><title>' + label + '</title></svg>';
const count = (id: string, text: string): string => '<span role="button" tabindex="0" id="' + id + '"><span>' + text + '</span></span>';

export function actionsRow(o: ActionsSpec = {}): string {
  const likes = o.likes === undefined ? '87' : o.likes;
  const comments = o.comments === undefined ? '12' : o.comments;
  return '<section id="acoes"><div><div>' +
    '<span><div role="button" tabindex="0" id="coracao"><span>' + icon(o.heart ?? 'Curtir') + '</span></div></span>' + (o.between ?? '') +
    (o.countHtml ?? (likes === null ? '' : count('contagem', likes))) +
    '<span><div role="button" tabindex="0" id="comentar">' + icon('Comentar') + '</div></span>' +
    (comments === null ? '' : count('n-comentarios', comments)) +
    '<div role="button" tabindex="0" id="repostar">' + icon('Repostar') + '<div role="none"></div></div><span><span>3</span></span>' +
    '<div role="button" tabindex="0" id="compartilhar" aria-label="Compartilhar com alguém">' + icon('Compartilhar') + '</div></div>' +
    '<div role="button" tabindex="0" aria-disabled="false"><div role="button" tabindex="0" id="salvar">' + icon('Salvar') + '</div></div></div></section>' +
    (o.others === undefined ? '' : '<section id="curtido-por"><div><div><span>Curtido por <a role="link" tabindex="0" href="/pessoa_exemplo/" id="pessoa"><span>pessoa_exemplo</span></a> e ' +
      '<a role="link" tabindex="0" href="' + (o.href ?? '/p/' + SC + '/liked_by/') + '" id="outras"><span>' + o.others + '</span></a></span></div></div></section>');
}

/** A página inteira: o autor com Seguir, os comentários (cada um com o coração de 16 e "3 curtidas") e a fila de ações do post. */
export function likesPage(o: ActionsSpec = {}, extra = ''): string {
  const commentLikes = '<div role="button" tabindex="0" id="curtidas-do-comentario"><span>3 curtidas</span></div>';
  return postPage([{ id: C1, text: '87' }, { id: C2, replies: null }], commentLikes + actionsRow(o)) + extra;
}

/** A lista aberta: uma linha por pessoa, cada uma com o Seguir. */
export const likersDialog = (n = 2): string =>
  '<div role="dialog" id="dialogo"><div role="button" id="fechar">' + icon('Fechar', 18) + '</div><h2>Curtidas</h2><div id="linhas">' +
  Array.from({ length: n }, (_, i) => '<div><a role="link" href="/pessoa_' + i + '/">pessoa_' + i + '</a><button id="seguir-' + i + '"><div>Seguir</div></button></div>').join('') + '</div></div>';

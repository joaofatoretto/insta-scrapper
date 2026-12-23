// Cabeçalho do perfil na estrutura observada ao vivo em 2026-12-23 (sessão 4.3), com a barra lateral e o diálogo das listas. Cada parte
// clicável tem um id, para os testes dizerem onde o clique caiu. Só dados inventados.

export const HANDLE = 'conta_exemplo';
/** A conta ativa (o link Perfil da barra lateral). */
export const ME = 'conta_teste';

export interface ProfileSpec {
  handle?: string;
  /** Texto do botão de seguir; null = não há (o perfil da conta ativa, que ganha o de editar). */
  follow?: string | null;
  /** O botão de seguir com o ícone de seta, como num perfil já seguido. */
  followIcon?: boolean;
  /** Os três contadores: o que vem antes da palavra e a palavra. */
  posts?: string;
  followers?: string;
  following?: string;
  /** href dos dois contadores (padrão "#"). */
  followersHref?: string;
  followingHref?: string;
  /** A linha "Seguido(a) por ..." com links. */
  mutual?: boolean;
}

const icon = (label: string, size = 16): string => '<svg aria-label="' + label + '" height="' + size + '" width="' + size + '"><title>' + label + '</title></svg>';

/** "31,3 mil seguidores" -> o número num span próprio e a palavra fora dele, como na página. */
function counterText(text: string): string {
  const at = text.lastIndexOf(' ');
  return at < 0 ? '<span dir="auto">' + text + '</span>' : '<span dir="auto"><span><span>' + text.slice(0, at) + '</span></span> ' + text.slice(at + 1) + '</span>';
}

const counter = (id: string, text: string, href: string): string =>
  '<div><a href="' + href + '" role="link" tabindex="0" id="' + id + '">' + counterText(text) + '</a></div>';

export function profileHeader(o: ProfileSpec = {}): string {
  const handle = o.handle ?? HANDLE;
  const follow = o.follow === undefined ? 'Seguir' : o.follow;
  return '<header><div><section><div role="button" tabindex="0" id="foto"><span role="link" tabindex="0"><img alt="Foto do perfil de ' + handle + '"></span></div></section></div>' +
    '<section><div><div><div><a href="#" role="link" tabindex="0" id="titulo"><h2 dir="auto"><span>' + handle + '</span></h2></a></div>' +
    '<div aria-expanded="false" aria-haspopup="dialog" role="button" tabindex="0" id="opcoes"><div>' + icon('Opções') + '</div></div></div>' +
    '<div><span dir="auto">Conta Exemplo</span></div>' +
    '<div id="fileira">' +
    '<div>' + counterText(o.posts ?? '11 posts') + '</div>' +
    counter('seguidores', o.followers ?? '31,3&nbsp;mil seguidores', o.followersHref ?? '#') +
    counter('seguindo', o.following ?? '770 seguindo', o.followingHref ?? '#') +
    '</div></div>' +
    '<div role="button" tabindex="0" id="bio"><span>Bio inventada</span></div><div role="button" tabindex="0" id="mais">mais</div>' +
    '<button type="button" id="link-da-bio">' + icon('Ícone de link', 12) + '<div>exemplo.invalid</div></button>' +
    (o.mutual
      ? '<div id="em-comum"><a role="link" href="/pessoa_1/"><span>Seguido(a) por </span><span>pessoa_1</span></a> e <a role="link" href="/' + handle + '/followers/mutualOnly"><span>outras 3 pessoas</span></a></div>'
      : '') +
    '</section>' +
    '<section id="acoes">' +
    (follow === null
      ? '<div><a role="link" href="/accounts/edit/" id="editar">Editar perfil</a></div>'
      : '<div><button type="button" id="seguir"><div><div dir="auto">' + follow + '</div>' + (o.followIcon ? icon('Ícone de seta para baixo') : '') + '</div></button></div>' +
        '<div><div role="button" tabindex="0" id="mensagem">Enviar mensagem</div></div>' +
        '<div><div role="button" tabindex="0" id="semelhantes">' + icon('Contas semelhantes') + '</div></div>') +
    '</section>' +
    '<section><a role="link" href="/stories/highlights/7000000001/"><div role="button" tabindex="0" id="destaque"><span>Destaque</span></div></a></section></header>';
}

export const sidebar = (me = ME): string =>
  '<nav><a role="link" href="/' + me + '/" id="meu-perfil"><img alt="Foto do perfil de ' + me + '"><span>Perfil</span></a></nav>';

export const profilePage = (o: ProfileSpec = {}): string => sidebar() + '<main>' + profileHeader(o) + '</main>';

/** O diálogo de uma lista: o título e uma linha por pessoa, cada uma com o link e um botão. A tag do título ainda não foi vista ao vivo. */
export function connectionsDialog(title = 'Seguidores', n = 3, heading = 'h1'): string {
  const labels = ['Seguir', 'Seguindo', 'Remover'];
  const open = heading === 'role' ? '<div role="heading">' : '<' + heading + '>';
  const close = heading === 'role' ? '</div>' : '</' + heading + '>';
  return '<div role="dialog" id="dialogo"><div>' + open + '<div>' + title + '</div>' + close + '<div role="button" tabindex="0" id="fechar">' + icon('Fechar', 18) + '</div></div>' +
    '<div id="linhas">' +
    Array.from({ length: n }, (_, i) => '<div><a role="link" href="/pessoa_' + i + '/">pessoa_' + i + '</a><button type="button" id="acao-' + i + '"><div>' + labels[i % 3] + '</div></button></div>').join('') +
    '</div></div>';
}

/** A confirmação de deixar de seguir: o que nunca pode receber um evento. */
export const unfollowDialog =
  '<div role="dialog" id="confirmacao"><div>Deixar de seguir @conta_exemplo?</div><button type="button" id="deixar">Deixar de seguir</button><button type="button" id="cancelar">Cancelar</button></div>';

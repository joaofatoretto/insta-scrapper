// Lista de comentários inventada na estrutura observada em /p/<shortcode>/ (sessão 4.1): um div cuja lista de filhos são os itens;
// cada item tem o bloco do comentário (link do autor, texto, a data que é o link permanente, o coração, Responder, Ver tradução) e,
// se houver respostas, um div com o botão delas. Só dados inventados.

export const SC = 'EXEMPLO01';
export const OTHER_SC = 'EXEMPLO02';
export const C1 = '7000000101';
export const C2 = '7000000102';
export const C3 = '7000000103';

export interface ItemSpec {
  id: string;
  shortcode?: string;
  text?: string;
  /** Rótulo do botão de respostas; null = o comentário não tem. */
  replies?: string | null;
  /** O HTML do bloco de respostas, no lugar do botão padrão. */
  repliesHtml?: string;
}

export const repliesButton = (id: string, label: string, attrs = ''): string =>
  '<div role="button" tabindex="0" id="respostas-' + id + '"' + attrs + '><span>' + label + '</span></div>';

export function commentItem(o: ItemSpec): string {
  const sc = o.shortcode ?? SC;
  const label = o.replies === undefined ? 'Ver 1 resposta' : o.replies;
  const below = o.repliesHtml ?? (label === null ? '' : repliesButton(o.id, label));
  return '<div id="item-' + o.id + '">' +
    '<div><a href="/conta_exemplo_' + o.id + '/">conta_exemplo_' + o.id + '</a><span>' + (o.text ?? 'comentário inventado') + '</span>' +
    '<a href="/p/' + sc + '/c/' + o.id + '/"><time datetime="2026-01-01T00:00:00.000Z">1 sem</time></a>' +
    '<div role="button" id="curtir-' + o.id + '"><svg aria-label="Curtir" height="16" width="16"></svg></div>' +
    '<div role="button" id="responder-' + o.id + '">Responder</div>' +
    '<div role="button" id="traducao-' + o.id + '">Ver tradução</div></div>' +
    (below === '' ? '' : '<div>' + below + '</div>') +
    '</div>';
}

/** A página do post: o autor com "Seguir" no cabeçalho e a lista de comentários dentro do main. */
export function postPage(items: readonly ItemSpec[], extra = ''): string {
  return '<main><header><a href="/autor_exemplo/">autor_exemplo</a><div role="button" id="seguir">Seguir</div></header>' +
    '<div id="lista">' + items.map(commentItem).join('') + '</div>' + extra + '</main>';
}

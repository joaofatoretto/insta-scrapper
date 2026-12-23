---
status: review
priority: P1
estimate: M
depends_on: [session-2.3]
order: 2
---
# Sessão 4.1 — Comentários e comentaristas

## Objetivo
get_comments lista os comentários de um post (com respostas, se pedido) e quem comentou, com texto, curtidas e data, gravando as arestas comentou.

## Contexto
Quem comenta é o público mais quente de um post. As arestas `comentou` alimentam os leads (épico 5).

Situação em 23/12/2026 (revisão do plano depois das sessões 2.9 a 3.6): o `get_post` já traz até N comentários de amostra (os mais curtidos da 1ª página) e os grava (`upsertComment`); `parseComments`, `parseCommentsMedia` e `parseChildComments` existem desde o mapeamento da sessão 1.3 (`docs/endpoints.md`, Comentários e Respostas). Falta paginar tudo, as respostas, a tool e o `engaged_audience`. Os reels lidos pela aba Reels não trazem comentários, então o `engaged_audience` abre cada post (um `page_view` por post; teto de 600 por hora desde 22/12/2026). O video-script também ganha: a exportação já grava `latest_comments` do banco, e hoje os reels do modo local saem sem comentários.

## Tarefas
- [x] **T1 — Paginação.** Abre o post e rola os comentários capturando as páginas; limite por job.
- [x] **T2 — Respostas.** Expande respostas só quando pedido.
- [x] **T3 — Tool get_comments.** Resposta compacta (contagem, amostra, comentaristas únicos); conteúdo marcado como não confiável.
- [x] **T4 — Audiência engajada.** engaged_audience(conta, n posts): soma comentaristas dos últimos n posts, com frequência por pessoa.

## Detalhes
### T1 — Paginação
- Classe `list_scroll` no governador.
- Reaproveita o caminho do `get_post` (abrir o post pela tela) e os parsers que já existem; nada de parser novo sem fixture.
### T2 — Respostas
- Cada resposta guarda o comentário-pai.
### T3 — Tool get_comments
- Comentário do próprio criador marcado.
### T4 — Audiência engajada
- Ordena por número de posts em que a pessoa comentou.

## Fora do escopo
- Responder ou curtir comentários.

## Pronto quando
- Testes verdes.
- `get_comments` de um post real com 200+ comentários traz a contagem certa (ou registra o corte) e `engaged_audience` de 5 posts devolve uma lista ordenada.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T4 feitas e validadas ao vivo.

#### O que foi feito
- **Sonda.** Na página `/p/<shortcode>/` carregada do zero, a lista de comentários é um contêiner com rolagem própria, e rolar pagina: `PolarisPostCommentsPaginationQuery`, 10 por página, com a mesma raiz da 1ª página e o id da mídia. O botão "Ver 1 resposta" ou "Visualizar todas as N respostas…" dispara `PolarisPostChildCommentsQuery`, que traz o id do comentário de cima. Mapas em `docs/endpoints.md` e `docs/dom-map.md`.
- **T1, Paginação.** Job `comments` (`packages/daemon/src/jobs/comments.ts`): abre o post, lê os 15 embutidos e rola, com `limit` até 1000 e teto de rolagens. Alvo novo `post_comments` no `scroll` (classe `list_scroll`).
- **T2, Respostas.** Só com `replies: true`, até `max_threads` comentários. Método novo `replies_open`, um `list_scroll` por clique. Cada resposta guarda o comentário-pai. Parser novo `parseCommentReplies`, com fixture.
- **T3, Tool `get_comments`** (`packages/mcp/src/comments-tool.ts`): contagens, comentários paginados, os 10 que mais comentaram e a `view` `commenters`. Comentário de quem publicou o post sai com `byCreator`.
- **T4, Tool `engaged_audience`** e job `audience`: os posts mais novos da conta (até 30), um por vez com o motor do job `comments`; ordena por número de posts em que a pessoa comentou, depois comentários e curtidas.
- **Banco, migração 10:** tabela `job_comments`, os comentários que cada job leu, na ordem. As pessoas distintas de um job saem de `Store.jobCommenters` e do método `comments_list` do `/rpc`: é daí que a 4.5 pode partir. Arestas `commented` (pessoa para post) com o job de origem.

#### Decisões e desvios
- **Carga sempre nova.** `navigate` ganhou `load: true`: o job nunca abre o post no modal da grade, que pagina por outro botão e por outra API. Uma forma só para manter. O desvio em relação ao plano: não reaproveita a navegação do `get_post`, só os ajudantes de captura e os parsers.
- **De quem é cada comentário.** A página de comentários é aceita só pelo id da mídia, e a de respostas só pelo id do comentário; antes de cada gesto o job confere se a aba está no post. Aqui não foi preciso copiar nada do pedido, como na 4.4.
- **O único clique** na área de comentários é o de `findRepliesButton`: parte do link permanente do comentário, fica no bloco dele e exige o texto inteiro do botão, sem ícone, link ou outro botão dentro. É achado de novo logo antes do clique.
- **Quem publicou o post** (dono e coautores) não ganha aresta nem entra na audiência; os comentários dele ficam, marcados.
- **`shown` conta as respostas.** O total do Instagram inclui respostas; a tool mostra `shown`, `collected`, `repliesShown` e `replies` em separado e diz a diferença. Nada é completado.
- **`engaged_audience` não abre respostas:** só comentários de primeiro nível. Abrir custaria um `list_scroll` por comentário.
- **Paginar as pessoas só com o job terminado:** a ordem muda enquanto ele lê, então a resposta parcial vem sem `nextOffset`.
- **Curtidas (4.2).** A ordem fica num lugar só (`Store.jobCommenters`): dá para somar `liked` com peso menor ali.
- `get_post` mudou num ponto: com a aba já no post e a mídia fora do buffer (depois de uma leitura longa de comentários), carrega a página de novo em vez de dar `POST_UNAVAILABLE`.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck`: código 0. Testes: shared 247, extension 640, daemon 558, todos verdes; mcp 117 verdes com `vitest run --testTimeout=30000`.
- **`pnpm -r test` saiu com código 1** nas duas vezes por um teste antigo do mcp, `jobs.test.ts`, `params e summary grandes`: 5083 e 5082 ms contra o limite de 5 s, com load de 11. O arquivo sozinho passou no limite normal (10 de 10). Não mexi nele.
- **Ao vivo**, pelo servidor MCP recém-compilado (`packages/mcp/dist/index.js` por stdio, com um cliente do SDK fora do repositório; o servidor `insta` desta sessão é o antigo) e o daemon novo:
  - `get_comments` de um post público que mostra 221: 121 comentários e 98 respostas declaradas neles, 219 de 221, parada `end`, 30 s;
  - outro post, que mostra 96: 44 comentários e 49 respostas declaradas (93 de 96, parada `end`); com `limit` 30 e 18 comentários abertos, 46 respostas lidas, nenhuma perdida, parada `limit`;
  - `engaged_audience` de 5 posts de um criador público: 56 pessoas em 61 comentários, em 34 s, ordenadas (3 pessoas em 2 posts, as outras em 1), todas as leituras com parada `end`;
  - num desses posts o Instagram mostra 38 e só entregou 5 comentários e 1 resposta, igual em três leituras: a tool diz a diferença;
  - a aba foi levada a outro post no meio de um job: ele recarregou o post certo uma vez e terminou com 70 comentários, todos do post pedido (os 70 estavam entre os 121 da leitura anterior).
- No banco: 238 arestas `commented`, todas com job de origem, nenhuma de quem publicou o post; 46 respostas, nenhuma com o pai em outro post.
- **Custo ao vivo, com as sondas:** 27 `page_view` e 68 `list_scroll` (41 rolagens e 27 pedidos de respostas, 4 deles recusados sem clicar porque o rótulo do botão ainda não era conhecido). Nenhuma recusa do governador, nenhum sinal de bloqueio, disjuntor fechado no fim. Nenhuma ação na conta.
- Revisão independente por um subagente, e outro escreveu os testes do daemon e do mcp: 7 problemas de código, todos corrigidos com teste. Os principais: a grade que parava de carregar passava por conta com poucos posts e valia como cache, e a paginação de pessoas com o job em andamento pulava gente. Nenhum caso de comentário creditado ao post errado.
- Varredura do que mudou contra o banco local (handles, nomes, ids, shortcodes, textos de comentários, caminhos): nada real.

#### Não visto ao vivo
- Respostas em mais de uma página (13 vieram numa só), o rótulo de "ver mais respostas" e a interface em inglês: cobertos só por teste com forma suposta. Se o rótulo for outro, nada é clicado e a contagem vai para `threadsMissed`.
- Post com comentários desligados e `engaged_audience` com mais de 12 posts (que rola a grade): só por teste.

#### Próximos passos (fora desta sessão)
- A lista de comentários não traz nome, conta privada nem seguidores de quem comentou: é o que a 4.5 precisa enriquecer.
- Dar um limite maior ao teste `params e summary grandes` do mcp (já anotado na 4.4).

#### Para o usuário
- O banco local subiu para a versão 10 ao ligar o daemon novo: o código de antes desta sessão não abre mais esse banco.
- O servidor MCP `insta` das sessões do Claude já abertas é o antigo: reinicie-as para ver `get_comments` e `engaged_audience`.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li o clique das respostas (`findRepliesButton`, `performReplies`), os jobs `comments` e `audience`, a migração 10, os métodos e as tools. O clique só acontece num botão com o texto inteiro conhecido, dentro do bloco do comentário pedido, achado de novo logo antes.
- **Mudança minha:** `packages/mcp/vitest.config.ts` ganhou `testTimeout: 30_000`. Na minha primeira execução outro teste antigo do mcp (`profile.test.ts`, 50 perfis) também passou dos 5 s sob carga: o problema era o limite do pacote, não um teste só. Isso resolve o próximo passo anotado aqui e na 4.4.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 247, extension 640, daemon 558, mcp 117), com load acima de 20.
- Ao vivo, com daemon e servidor MCP recém-compilados: `get_comments` de outro post público que mostra 311 trouxe 147 comentários com 146 respostas declaradas (293 de 311, parada `end`, a diferença dita na resposta), por 1 `page_view` e 15 `list_scroll`. `engaged_audience` de 5 posts de outro criador terminou com `end`; os 2 posts sem comentários não foram abertos. Era uma amostra fraca (6 pessoas), então refiz a conta por fora, a partir das linhas do banco, no job de 61 comentários da sessão: as 56 pessoas, os números de cada uma e a ordem batem.
- No banco: nenhuma aresta `commented` de dono do post, nenhuma sem job de origem, nenhuma resposta com o pai em outro post.
- Varredura do que entra no commit contra o banco local (handles, nomes, ids, shortcodes, textos de comentários, contas do usuário, caminhos): nada real. Disjuntor fechado.

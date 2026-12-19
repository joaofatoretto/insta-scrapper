---
status: done
priority: P0
estimate: M
depends_on: [session-1.2]
done_at: 2026-12-19T01:02:03-03:00
---
# Sessão 1.3 — Mapa de endpoints e da tela

## Objetivo
docs/endpoints.md e docs/dom-map.md descrevem, para cada tela usada pelo projeto, qual resposta da página traz cada dado e quais seletores servem às ações, com parsers testados em fixtures inventadas.

## Contexto
Com a captura pronta (sessão 1.2), mapear de onde sai cada dado. Os nomes de campos do video-script (`../video-script/scripts/fetch.py`, função `map_ig`) dizem o que precisamos ter. Endpoints internos mudam sem aviso: por isso tudo fica em um só módulo com testes.

## Tarefas
- [x] **T1 — Sondar as telas de leitura.** Perfil, aba de reels, grade de posts, post e reel, hashtag, busca, modal de curtidas, modal de seguidores e seguindo, comentários.
- [x] **T2 — Sondar as telas de ação.** Inbox, conversa, nova mensagem, solicitações de mensagem, botões seguir e curtir, avisos de bloqueio e checkpoint.
- [x] **T3 — docs/endpoints.md.** Para cada dado: tela, URL ou doc_id da resposta, caminho no JSON, paginação (cursor) e o que muda logado ou não.
- [x] **T4 — Módulo de parsers.** packages/shared/src/ig/ com um parser por tipo de resposta, normalizando para User, Post, Comment; único lugar que conhece o formato do Instagram.
- [x] **T5 — Fixtures e testes.** Fixtures com a forma real e dados inventados; testes que quebram quando o formato muda.
- [x] **T6 — Seletores.** packages/extension/src/selectors.ts com os seletores das ações, por rótulo e papel antes de classe.

## Detalhes
### T1 — Sondar as telas de leitura
- Uma navegação por tela, devagar, dentro do horário ativo.
### T2 — Sondar as telas de ação
- Só observar: nenhuma mensagem enviada, nenhum seguir ou curtir.
### T3 — docs/endpoints.md
- Incluir quais dados exigem estar logado e limites observados (ex.: listas cortadas).
### T4 — Módulo de parsers
- Entradas desconhecidas não quebram: campo ausente vira `null` e um aviso de formato.
### T5 — Fixtures e testes
- Gerar a partir da forma real trocando todos os valores; nunca handles reais.
### T6 — Seletores
- `docs/dom-map.md` explica cada seletor e como verificar quando a interface mudar.

## Fora do escopo
- Tools do MCP para os dados mapeados.
- Qualquer ação real (DM, seguir, curtir).

## Pronto quando
- `docs/endpoints.md` e `docs/dom-map.md` cobrem todas as telas das tarefas T1 e T2.
- Testes dos parsers verdes sobre as fixtures.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-18 — Claude

Subcoordenador da sessão (execução autônoma). T1 a T6 feitas e marcadas uma a uma, cada uma depois de revisada. Sondagem ao vivo feita por mim; T3 a T6 por subagentes, revisados por mim e por um revisor independente (só leitura).

#### O que foi feito
- **T1 — Telas de leitura (ao vivo).** Conta do usuário logada (conta profissional; interface pt-BR com alguns rótulos em inglês), aba do Instagram aberta pelo playwright-chrome e trazida para a frente (visível), daemon desta sessão no ar. Alvos genéricos: um perfil público grande, uma hashtag e uma busca comuns. Uma navegação por tela, pausas de 10 a 20 s, rolagem com a roda em passos de 700 a 1000 px. Telas: perfil, aba de reels (rolagem: 6 páginas), grade de posts (6 páginas), post (modal e carga do zero), reel (modal e carga do zero), comentários (mais comentários e respostas), curtidas, seguidores, seguindo (6 páginas), hashtag (3 páginas), busca (explorar e caixa). 34 sondas `pnpm net-probe`, cerca de 240 respostas capturadas, 0 puladas pelo hook.
- **T2 — Telas de ação (só observação).** Inbox, conversa (uma já lida e antiga), nova mensagem (aberta e fechada sem escolher ninguém), solicitações (lista, "Ver todos" e uma solicitação já lida aberta), botões seguir e curtir, caixa de comentário. Nada enviado, seguido, curtido, comentado, aceito, excluído ou digitado num compositor.
- **T3 — `docs/endpoints.md`.** Por dado: tela e ação, friendly name e doc_id (datado; o friendly name é a chave estável), variáveis observadas, caminho no JSON, cursor e paginação, tamanho de página, limites, logado ou não, HTML embutido, parsers, como atualizar e a lista do que não foi observado.
- **T4 — `packages/shared/src/ig/`** (subcaminho `@insta/shared/ig`, fora do `index.ts` para não entrar no hook nem no content script): modelos `User`, `Post`/`Media`, `Comment`, `Page`; 12 parsers (`parseProfilePage`, `parseUserHoverCard`, `parseUserTimeline`, `parseUserClips`, `parseMediaInfo`, `parseClipsFeed`, `parseKeywordSearch`, `parseTopSearch`, `parseLikers`, `parseFriendships`, `parseComments`, `parseChildComments`); registro `igKindOf`/`parseNetEntry` (friendly name, caminho REST ou chave `data.xdt_*`) e `parseEmbedded` para o JSON do HTML. Nunca lança: campo ausente ou de outro tipo vira `null` com aviso `{path, expected, got}`, sem valores; campos exigidos declarados por forma. `ENDPOINT_WORDS` ganhou `fxcal`, `ig_sso_users`, `topical_explore`.
- **T5 — Fixtures e testes.** 15 fixtures em `packages/shared/test/fixtures/ig/` com a forma observada e valores inventados (`conta_exemplo*`, `cdn.example`, ids `3000...`); `ig.test.ts` (55 testes): cada parser na sua fixture com zero avisos, campos removidos, tipos trocados, raiz errada, fim de página, mutações aleatórias, varredura de "nada com cara de real".
- **T6 — Seletores.** `packages/extension/src/selectors.ts`: rótulos em listas (observado e hipótese, pt-BR e en), `CONTROL_MAP` com seletor, papel e status por controle, funções puras para achar (`findPostLike`, `findThreadItems`, `findRequestItems`, `visibleText`...), sem clicar nem digitar; os seletores antigos ficaram iguais. `docs/dom-map.md` explica cada um, o que é hipótese e como verificar quando a interface mudar. `selectors.test.ts` com DOM inventado.

#### Achados da sondagem
- Carga do zero de `/p/<sc>/` e de `/reel/<sc>/` (que redireciona para `/reels/<sc>/`): a mídia vem embutida no HTML (`script type="application/json"`, `__bbox.result.data`), com a mesma forma da resposta GraphQL; a captura de rede não a vê. Perfil carregado do zero: nada embutido, tudo pela rede. Navegação pela SPA: sempre rede.
- `/explore/tags/<tag>/` redireciona para `/explore/search/keyword/?q=%23<tag>`.
- Limites: curtidas cortadas em 97 contas (post com ~180 mil) sem cursor; seguidores de perfil não seguido cortados em 45 (`should_limit_list_of_followers`); seguindo pagina de 12 em 12 com `max_id`; comentários de 15 em 15 pelo botão "Carregar mais comentários" (rolar não pagina).
- Vídeo de reel tocou com o hook (blob/MSE) e a rolagem paginou com a aba visível: cobre o que a 1.2 deixou sem exercitar.
- Revisão da forma (follow-up da 1.2): as 1.038 chaves distintas das sondas são nomes de campo; o único mapa por chave de dado é `friendship_status` do `show_many` (ids numéricos, já viram `dataKeys`). Nenhuma chave com cara de handle.
- Interface com idioma misto: abas do inbox "Primary"/"General" e os botões "Accept" e "Delete all <N>" em inglês. Ícones svg têm `<title>`, que entra no `textContent`: a comparação usa só o texto visível.
- Solicitações: a visão padrão só mostra os últimos 30 dias; "Ver todos" expande; a lista expandida tem "Delete all <N>" (apaga todas): registrado como nunca clicar.

#### Decisões e desvios
- Fui eu o "governador" na sondagem; a extensão navegou por `navigate` (clique ou location) e os cliques em modais, abas e botões de leitura foram do Playwright.
- Para os nomes das variáveis GraphQL li o corpo de algumas requisições pelo log de rede do Playwright, guardando só os nomes. Os valores (ids, cursores) não foram gravados.
- Ao inspecionar o DOM, dois resultados meus trouxeram ao meu contexto nomes de contatos e a prévia de uma solicitação (rótulos do diálogo Nova mensagem e um snapshot das solicitações). Não foram gravados em arquivo nem entraram no repo; os snapshots que criei no cache do Playwright foram apagados. Depois disso passei a devolver só contagens e rótulos de interface.
- Deslogado não foi observado: o Chrome recusou criar contexto isolado (`Target.createBrowserContext: Not allowed`). Não deslogamos a conta do usuário.
- Avisos de bloqueio e checkpoint, "Seguindo"/"Solicitado"/"Descurtir" e o botão "Enviar" da conversa não foram observados (não dá para provocar com segurança): ficam como hipótese marcada no código e nos docs.
- O parser de cartão de perfil (`parseUserHoverCard`) entrou além da lista mínima; DMs, explorar, `show_many`, sugeridos e os comentários embutidos no HTML ficaram sem parser (só mapa).

#### Evidência (rodado por mim na raiz)
- `pnpm -r build`: ok. `pnpm -r typecheck`: ok nos 4 pacotes. `pnpm -r test`: 443 verdes (shared 108, extension 266, daemon 53, mcp 16); eram 338.
- Seletores conferidos ao vivo contra o código, por contagem de elementos: perfil (6 controles do cabeçalho, 1 cada), post do zero e em modal, inbox (lista é `div[role="navigation"]`, 13 itens), solicitações e solicitação aberta (Accept, Bloquear, Excluir 1 cada; sem compositor). A primeira checagem achou 2 problemas (texto com `<title>` dos ícones; "Fechar" do modal de post fora do `[role=dialog]`), corrigidos com teste e conferidos de novo ao vivo.
- Revisão independente dos parsers: sem bloqueante; 3 importantes (cursor das respostas descartado, campos sempre presentes marcados opcionais, shortcode com surrogate derrubando a página) e menores, todos corrigidos com teste. Conferi de novo, com os scripts do revisor, que todo caminho das fixtures existe nas formas observadas e que entradas estranhas não lançam.
- Repositório público: busca na árvore (sem node_modules, dist e .git) pelos handles das contas do usuário, os handles e nomes que apareceram na tela, os shortcodes visitados, domínios de CDN, caminhos de usuário e números longos: nada novo; só doc_ids (permitidos), ids inventados das fixtures, o nome do dono no README/LICENSE (já estava) e o `.mcp.json` (ignorado). Fixtures só com URLs `example`.
- Saídas de sonda, formas e notas ficaram no scratchpad, fora do repositório.

#### Próximos passos (follow-ups)
- Captura do JSON embutido no HTML (content script lendo `script[type="application/json"]` e mandando para `parseEmbedded`), ou a regra de sempre navegar pela SPA para post e reel. Hoje uma carga do zero de `/p/` ou `/reels/` não deixa nada na captura.
- Comentários embutidos no HTML de `/p/<sc>/` e grade relacionada: digerir a forma e cobrir no parser.
- Paginação de seguidores de um perfil seguido, fim real das listas, cursor das respostas a comentários com mais de uma página (a forma "há mais" foi suposta e está marcada nos testes).
- `navigate` dá TIMEOUT quando o Instagram redireciona (`/reel/` → `/reels/`, tag → busca, clique na grade → `/p/<sc>/`): devolver para onde a aba foi.
- `inboxUnreadMarker` via `findAll` calcula texto visível de todo `span`/`div` da página: usar só dentro de um item (`hasUnreadMarker`).
- Sessões de ação: decidir entrada confiável (cliques sintéticos têm `isTrusted: false`); conferir "Enviar", "Seguindo" e "Descurtir" na primeira ação real.
- Decisão de plano já registrada na 1.2: duas contas no mesmo Chrome (o daemon precisa saber qual está ativa).

#### Para o usuário
1. Conferir que nada mudou nas suas contas: nenhuma mensagem, seguida, curtida ou comentário; as 3 solicitações antigas continuam lá (conferido por mim depois de abrir uma).
2. A aba do Instagram que abri pelo Playwright ficou na página inicial; pode fechar.
3. Ler `docs/endpoints.md` e `docs/dom-map.md` e dizer se o nível de detalhe serve às próximas sessões.
4. Decidir se a captura deve ler o JSON embutido no HTML (follow-up acima) antes das sessões de leitura do épico 2.

### 2026-12-18 — Claude (coordenador da execução 2)

#### Revisão do coordenador
- Tarefas: 6 de 6 marcadas; conferi cada uma no que mudou: `docs/endpoints.md` (421 linhas, tabela dado → resposta com friendly name, doc_id datado, caminho, cursor, limites, HTML embutido, logado ou não, não observado), `docs/dom-map.md` (inbox, conversa, nova mensagem, solicitações, perfil, post, busca, diálogos, avisos de bloqueio como hipótese), `packages/shared/src/ig/` (12 parsers que nunca lançam, avisos só com caminho e tipos, subcaminho `@insta/shared/ig` fora do `index.ts`), 15 fixtures e `ig.test.ts`, `selectors.ts` só com funções de achar, sem clicar.
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 443 verdes (shared 108, extension 266, daemon 53, mcp 16).
- Repositório público: busquei nos arquivos novos e alterados os handles das contas do usuário, `@` seguidos de nomes, domínios de CDN e caminhos de usuário: só `@insta/shared` e o teste que proíbe CDN. Os valores de `username`, `full_name`, `text`, `biography` e `code` nas fixtures são todos inventados (`conta_exemplo*`, `Pessoa Exemplo N`, `EXEMPLO*`).
- Pronto quando: as telas de T1 e T2 estão nos dois docs; o que não dava para observar com segurança (deslogado, avisos de bloqueio, estados Seguindo/Descurtir, botão Enviar) está marcado como hipótese, o que aceito.
- Aceita por mim para esta execução; continua em `review`. Commit local.

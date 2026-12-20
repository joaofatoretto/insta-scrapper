---
status: review
priority: P1
estimate: M
depends_on: [session-2.3]
assignee: claude
---
# Sessão 2.4 — Busca

## Objetivo
ig_search acha contas, hashtags e lugares por texto, lista os posts de uma hashtag e os reels de uma busca por palavra-chave, como o video-script fazia com ig-tag.

## Contexto
Equivale a `ig-tag` do video-script, mais busca de contas e por palavra-chave, que o Apify não dava de graça.

## Tarefas
- [x] **T1 — Busca de contas.** Digita na busca como pessoa e captura a resposta; devolve handle, nome, seguidores quando houver, verificado.
- [x] **T2 — Hashtag.** Página da hashtag: principais e recentes, reels ou posts, com limite.
- [x] **T3 — Palavra-chave.** Busca de reels e posts por palavra-chave na página de resultados.
- [x] **T4 — Tool ig_search.** type accounts|hashtag|keyword, kind reels|posts, limit; resultados no banco ligados à busca.

## Detalhes
### T1 — Busca de contas
- Digitação humana na caixa de busca; não abre os perfis.
### T2 — Hashtag
- Respeitar o que a página mostra; registrar quando a hashtag estiver bloqueada ou vazia.
### T3 — Palavra-chave
- Registrar o tamanho real dos resultados (pode ser curto).
### T4 — Tool ig_search
- A busca fica no banco com data, para repetir e comparar.

## Fora do escopo
- Ranqueamento de viralidade (é do video-script).

## Pronto quando
- Testes verdes.
- As três buscas funcionam numa conta real e os resultados aparecem no banco ligados à busca.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude (subcoordenador, em andamento)

Notas de andamento (a entrada final vem no fim da sessão).

- Banco real copiado para o scratchpad antes de qualquer coisa; daemon desta sessão no ar; a aba estava na página inicial.
- Parte 1 (subagente, revisada): método da aba `search_type` (digita na caixa como pessoa: clique no ponto da caixa, foco, uma tecla por vez com pausas log-normais, setter nativo + evento input; um `page_view`; nunca o texto em log ou auditoria), código `NO_SEARCH_BOX`, alvo de rolagem `search_results` (só em `/explore/search/keyword/`). Testes verdes (shared 192, extension 399, daemon 262, mcp 64). `deploy:win` feito: a extensão recarregou pelo daemon.
- Ao vivo (só leitura, tudo pelo governador): a caixa de busca existe em `/explore/` e não na página de resultados por palavra (`NO_SEARCH_BOX` lá). Em `/explore/` a digitação funcionou (clique caiu na cobertura da caixa, foco pelo clique). `PolarisSearchBoxRefetchableQuery` tem debounce: 2 pedidos para 8 teclas, o último começou ~250 ms depois da última tecla. Texto comum: 5 usuários, `hashtags` e `places` vazios; `search_social_context` com tipo `typeahead_follow_count` traz seguidores aproximados ("N mi seguidores", "N mil seguidores") ou `typeahead_mutual_followers` (cita terceiros: não guardar). Texto com `#`: 0 usuários e 5 hashtags `{position, hashtag{name, media_count, search_result_subtitle, id}}` (o id vem como número JSON de ~17 dígitos: perde precisão). `places` nunca veio, nem com um texto de lugar.
- Página de resultados por palavra aberta por `location`: 1ª página pela rede (`PolarisKeywordSearchExplorePageRelayQuery`, 24 mídias), rolagem `search_results` trouxe 2 páginas de paginação (24 cada). Palavra comum: só reels; hashtag (`?q=%23tag`): mista (reels e carrosséis). `PolarisHashtagHeaderActionButtonsQuery`: `fetch__XDTTagInfo` null para palavra, `{id}` para hashtag. Uma lista só ("principais"); nenhuma lista de recentes vista.
- Parte 2 (job `search`, migração 6, `search_get`/`search_list`, tool `ig_search`) entregue a outro subagente com essas observações.

### 2026-12-19 — Claude (subcoordenador)

Sessão concluída: T1 a T4 marcadas, status review. **Nada commitado** (o coordenador commita depois da revisão dele). As notas de andamento acima têm o que foi visto ao vivo antes da implementação.

#### O que foi feito
- **T1, caixa de busca:** método da aba `search_type` (sem tool): extensão `search-type.ts` (service worker: aba, desafio = `BLOCKED`, deslogada, uma por aba `BUSY`, guarda local `page_view`) e `search-type-page.ts` (content script: acha a caixa `searchInput`, clica no ponto dela (a cobertura `div[role=button]`), espera o foco numa caixa de busca (outro campo focado nunca recebe o texto: `focus()` na caixa), apaga o texto anterior e digita uma tecla por vez, mediana 140 ms com hesitação ocasional; nunca Enter nem clique num resultado). Daemon: um `page_view` pelo governador, alvo de auditoria só `search_box`. Código novo `NO_SEARCH_BOX`. Parser `parseTopSearch` refeito: usuários em ordem com `followersApprox` (do texto "N mi/mil seguidores" do tipo `typeahead_follow_count`; o texto de seguidores em comum, que cita terceiros, é descartado), hashtags `{ name, mediaCount, position }` (o id numérico perde precisão e não é lido); `places` segue só contado.
- **T2, hashtag:** abre `/explore/search/keyword/?q=%23<tag>` direto (o `/explore/tags/` redireciona e o `navigate` não segue), lê a 1ª página e rola com o alvo novo `search_results` (só em `/explore/search/keyword/`); filtro `kind` (reels = `product_type` clips; posts = imagens, carrosséis e vídeos que não são clips). Parser novo `parseHashtagHeader` (`fetch__XDTTagInfo`): página vazia com a tag não resolvida = `HASHTAG_UNAVAILABLE`; vazia = `EMPTY`. A página só oferece a lista "principais" (nenhuma lista de recentes vista): registrado em endpoints.md.
- **T3, palavra-chave:** mesma página com `?q=<texto>`; o tamanho real fica em `searches.seen` e `result_count` e a tool avisa quando a página mostrou menos que o `limit`.
- **T4, tool `ig_search`:** `type` accounts|hashtag|keyword, `query`, `kind` reels|posts (padrão reels, como o `ig-tag`), `limit` (contas 1-50, padrão 10; mídias 1-200, padrão 40), `fields` (padrão `takenAt`, `likes`, `comments`, `duration`, `owner`: a busca não traz views), `offset`, `refresh` (cache de 6 h), `id` (relê uma busca gravada, para comparar), `wait_s`; resposta compacta com `history` (até 5 buscas iguais anteriores), aviso de não confiável e dicas. Job `search` (um passo por página, mecânica do job `posts`); migração 6: `searches` (id = id do job, tipo, texto normalizado, kind, limite, datas, code, stop, seen, result_count, tag_found, read_by) e `search_results` (posição, usuário, post ou hashtag, `followers_approx`); métodos `search_get` e `search_list` (só o banco). Códigos novos `EMPTY`, `HASHTAG_UNAVAILABLE`, `SEARCH_UNAVAILABLE`; `SEARCH_MAX_SCROLLS` = 40 em `limits.ts`.
- Docs: `docs/tools.md`, `docs/endpoints.md`, `docs/dom-map.md`.

#### Decisões
- Contas: a caixa só existe em `/explore/`; o job vai para lá se preciso. A resposta do texto completo é a `PolarisSearchBoxRefetchableQuery` que **começou** por último a partir da última tecla (folga de 50 ms); nenhuma = `SEARCH_UNAVAILABLE` (transitório, sem cache), nunca a de um prefixo.
- Hashtag e palavra-chave abertas pela URL da página de resultados (um `page_view`), não digitadas na caixa: a digitação humana ficou para a busca de contas, que é onde a caixa responde.
- `followersApprox` só em `search_results`, nunca em `users.follower_count`; `followers` exato sai quando um `get_profile` já leu a conta.
- O texto da busca nunca vai para log, auditoria ou resumo do job (só fica nos params do job e em `searches`, no banco local).

#### Revisão independente (subagente) e correções minhas
- Bug real corrigido: a escolha da resposta da caixa usava a que **chegou** por último (seq); um prefixo que chegasse depois do texto completo seria gravado como resultado. Agora escolhe pela hora de início, folga 50 ms; teste novo cobre o caso.
- `ig_search` com `id` de um job que ainda não gravou a busca: tipo, texto e kind agora vêm dos params do job.
- O texto nunca é digitado num campo focado que não seja a caixa de busca (teste novo).
- Campos padrão das mídias trocados (sem `views` e `pinned`, com `owner`).
- Dados de teste: troquei por inventados os termos e números que vieram das buscas ao vivo e tinham ido parar em testes, fixtures e docs.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` limpos; `pnpm -r test`: shared 197, extension 400, daemon 279, mcp 75 = 951 (eram 862).
- **Ao vivo** (banco real copiado antes para o scratchpad; a migração 6 rodou no banco real, que está na versão 6; `deploy:win` com a versão final; tool `ig_search` pelo MCP compilado por stdio): contas, 2 buscas: 5 contas cada, com `followersApprox` em 2 e em 1; contas com `#`: 5 hashtags com `mediaCount`; hashtag reels limit 30: 30 reels (42 vistos, `tagFound` true, `stop` limit); palavra reels limit 30: 30 reels (31 vistos); palavra posts limit 10: 10 (7 carrosséis, 3 imagens) depois de 145 mídias vistas; hashtag inventada: `HASHTAG_UNAVAILABLE` com `tagFound` false (cabeçalho nulo confirmado); a mesma hashtag de novo: `source` cache; `id` de uma busca gravada com `offset`: `source` stored. No banco, cada busca tem a linha em `searches` (com `read_by`) e os resultados em `search_results` ligados a `users` e `posts` existentes (5/5, 30/30, 30/30, 10/10, 5 hashtags). Nenhum texto buscado no log do daemon nem na auditoria. Ações nesta sessão (auditoria): 20 `page_view` (7 páginas de resultados, 7 digitações (1 `NO_SEARCH_BOX` na página de resultados), 4 `/explore/`, 2 a página inicial) e 9 `list_scroll`; nenhum follow, like, comentário ou DM; disjuntor fechado o tempo todo. Daemon desta sessão parado no fim; a aba voltou à página inicial, onde estava.

#### Próximos passos (fora do escopo)
- Repetir a mesma busca de contas na mesma carga de `/explore/` pode não pedir a resposta de novo (cache do Relay; não observado): daria `SEARCH_UNAVAILABLE` até a página recarregar. Se acontecer, abrir `/explore/` por `location` (carga nova) quando a caixa já tinha texto.
- `search_type` gasta um `page_view` mesmo quando responde `NO_SEARCH_BOX` (como o `scroll` recusado por página errada no governador): conferir a caixa antes de contar, se valer a pena.
- Lugares (`places`) nunca vieram na caixa: mapear quando aparecerem.

#### Para o usuário
1. A busca de hashtag e por palavra abre a página de resultados pela URL (não digita na caixa); só a de contas digita. Se quiser a digitação também nelas (Enter ou "ver todos os resultados"), é uma sessão a mais.
2. O banco local passou para a versão 6 (tabelas `searches` e `search_results`); a cópia de antes ficou no scratchpad desta sessão.

### 2026-12-19 — Claude (coordenador da execução)

#### Revisão do coordenador (aceita; fica em review)
- Li o diff inteiro do núcleo: job search (accounts pela caixa, hashtag e keyword pela página de resultados com rolagem), digitação humana na extensão (search-type.ts, search-type-page.ts: nunca Enter, nunca clique num resultado, só digita numa caixa de busca, guarda local e page_view no governador), migração 6 (searches, search_results), tool ig_search (cache de 6 h, histórico, leitura por id) e os docs (tools, endpoints, dom-map).
- Reexecutei: pnpm -r build e pnpm -r typecheck limpos; pnpm -r test verde (shared 197, extensão 400, daemon 279, mcp 75 = 951).
- Conferi o banco real (só contagens): versão 6; 7 buscas terminadas (3 accounts com 5 resultados cada, uma delas com 5 hashtags; hashtag reels 30/30; keyword reels 30/30; keyword posts 10/10; hashtag inventada = HASHTAG_UNAVAILABLE). Todo resultado aponta para um user ou post existente.
- Procurei no diff e nos arquivos novos todos os textos de busca, handles e hashtags gravados ao vivo: nenhum aparece no repositório. Fixtures só com dados inventados.
- Desvios aceitos: hashtag e keyword abrem a página de resultados pela URL (a caixa só existe em /explore/); só a lista "top" existe na página; lugares não vieram em nenhuma resposta (só contados).

### 2026-12-19 — Claude (coordenador da execução)

#### Decisão do usuário (19/12/2026)
- Hashtag e palavra-chave também devem ser digitadas na caixa: nova sessão 2.7 (Busca digitada para hashtag e palavra-chave).

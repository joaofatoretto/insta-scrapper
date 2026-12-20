---
status: review
priority: P2
estimate: M
depends_on: [session-2.4]
assignee: claude
---
# Sessão 2.7 — Busca digitada para hashtag e palavra-chave

## Objetivo
ig_search de hashtag e de palavra-chave chega à página de resultados como uma pessoa: digita o texto na caixa de busca de /explore/ e segue o caminho que a interface oferece (sugestão da hashtag, Enter ou ver todos os resultados), em vez de abrir a URL da página de resultados. Decisão do usuário em 19/12/2026, depois da 2.4.

## Contexto
<!-- Por que existe, como se encaixa, quais arquivos/docs ler primeiro (use @caminhos). -->

## Tarefas
- [x] **T1 — Sondagem do caminho pela caixa.** Ao vivo, pelo governador: digitar um texto com # e um texto comum na caixa de /explore/ e registrar o que leva à página de resultados (Enter, item de sugestão da hashtag, ver todos os resultados) e o que a rede traz; só a forma, saídas no scratchpad.
- [x] **T2 — Da caixa à página de resultados.** Extensão: depois de search_type, o gesto humano que abre a página de resultados (tecla ou clique no item certo), nunca num perfil; seletores só em selectors.ts e docs/dom-map.md.
- [x] **T3 — Job search pelo caminho digitado.** hashtag e keyword passam a digitar e seguir o caminho da caixa; a URL direta fica só como volta registrada no resumo quando a caixa não existir; mesmas regras de governador, disjuntor e rolagem da 2.4.
- [x] **T4 — Testes, docs e conferência ao vivo.** Aba simulada; docs/tools.md, docs/endpoints.md e docs/dom-map.md; ao vivo, uma hashtag e uma palavra pelo caminho digitado, com os resultados no banco ligados à busca.

## Detalhes
<!-- Por tarefa: critérios de aceite, casos de borda, caminhos de arquivos (bullets simples, não checkboxes). -->

## Fora do escopo
<!-- O que NÃO fazer nesta sessão. -->

## Pronto quando
<!-- As verificações que provam que a sessão terminou (testes verdes, saída de comando, screenshot). -->

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude (subcoordenador, em andamento)

Notas de andamento (a entrada final vem no fim da sessão).

- Banco real copiado para o scratchpad antes de tudo; daemon desta sessão no ar; o Chrome do insta-scrapper estava fechado e foi aberto com `pnpm chrome` (aba na página inicial).
- Parte 1 (subagente, revisada): método da aba `search_open` (sem tool): `inspect` (só conta o que a tela oferece, sem governador), `link` (clica só no link para a página de resultados do texto exato ou na hashtag exata), `enter` (Enter na caixa com o texto), `auto`; o gesto roda depois da resposta (defer, como o navigate) e o service worker espera a URL virar a página de resultados do texto (a da hashtag vale como caminho); sem chegar em 8 s: `SEARCH_NOT_OPENED` (ficou em /explore/) ou `WRONG_PAGE`. Códigos novos `NO_RESULTS_LINK` e `SEARCH_NOT_OPENED`; um `page_view` (alvo `search_results`) fora do inspect. Testes verdes (shared 216, extensão 577, daemon 353, mcp 82). `deploy:win` feito.
- Sondagem T1 (ao vivo, só contagens): depois de digitar um texto com `#` em /explore/: 1 caixa visível com o texto e o foco; links visíveis: 5 de hashtag (nenhuma a exata: a resposta da caixa para o texto completo não trouxe a hashtag exata, só variações; a de um prefixo trouxe), 0 para a página de resultados, 0 itens "ver todos". Texto comum: 0 links para a página de resultados, 12 de perfil (usuários sugeridos e navegação), 0 "ver todos"; `see_more` e `inform_module` vieram null na resposta da caixa. O Enter sintético (keydown, keypress, keyup) não abriu nada: `SEARCH_NOT_OPENED`, a aba ficou em /explore/ e nenhum pedido saiu.
- Próximo: diag mais rico (linha com o texto buscado, itens clicáveis perto da caixa, se o input está num form) e Enter com a submissão implícita do form (`requestSubmit`, como o navegador faz num Enter de verdade).

### 2026-12-19 — Claude (subcoordenador, em andamento)

Sondagem T1 concluída (só contagens; textos buscados ficaram no scratchpad):

- Com o diag novo (daemon reiniciado: o daemon antigo cortava os campos novos do resultado): o input da caixa **não está num form** (por isso não há submissão implícita); nenhum link para a página de resultados, nenhum "ver todos"; o único elemento com o texto exato do termo comum era um span dentro de um link de perfil (um nome de usuário). Enter de novo (com a emulação da submissão do form): `SEARCH_NOT_OPENED`, nenhum pedido. **Conclusão: para palavra-chave, a interface de 19/12/2026 não oferece gesto da caixa à página de resultados.**
- Hashtag cuja tag exata a caixa sugere: 1 link exato (`a[role=link]`, a 4 níveis do input, fora de diálogo), 4 outras hashtags. `search_open` `link` clicou: página de resultados em ~110 ms, troca de rota da SPA (mesmo pageId), e em seguida `PolarisHashtagHeaderActionButtonsQuery`, `usePolarisRegisterInRecentSearchesMutation` (o clique entra nas buscas recentes da conta), `QuickPromotionSupportIGSchemaBatchFetchQuery` e `PolarisKeywordSearchExplorePageRelayQuery` (1ª página). Em outra hashtag, a resposta da caixa para o texto completo não trouxe a tag exata (só variações): sem link exato, sem gesto.
- Decisão para T2/T3: o gesto é o clique no link da hashtag exata (ou num link de resultados do texto exato, se um dia aparecer); sem ele, a página abre pela URL (volta registrada no resumo do job com o motivo). O Enter fica no método (documentado como sem efeito hoje), mas o job não o usa. O modo `row` (clicar numa linha com o texto) sai: o job não o usaria e ele poderia cair num perfil.

### 2026-12-19 — Claude (subcoordenador)

Sessão concluída: T1 a T4 marcadas, status review. **Nada commitado** (o coordenador commita depois da revisão dele). As notas de andamento acima têm a sondagem.

#### O que foi feito
- **T1, sondagem:** ver as notas acima. Resumo: hashtag = clicar no item da hashtag exata das sugestões leva à página de resultados (troca de rota da SPA); palavra-chave = a caixa não oferece nenhum gesto (sem link de resultados, sem "ver todos", Enter sem efeito, input fora de form).
- **T2, extensão:** método da aba `search_open` (`search-open.ts` no service worker, `search-open-page.ts` no content script; mensagem, rota em `logic.ts`/`content.ts`): `inspect` (só contagens, sim/não e classes curtas: caixas, links visíveis por classe de href, itens "ver todos", forma do alvo, elementos com o texto buscado, clicáveis perto da caixa, form), `link` (pausa, lê de novo e clica só no link dos resultados do texto exato ou no item da hashtag exata), `enter` (keydown/keypress/keyup e `requestSubmit` se houver form; documentado como sem efeito hoje) e `auto`. O gesto roda depois da resposta (defer); o service worker espera a URL virar a página de resultados do texto (a da hashtag é caminho) por 8 s: `SEARCH_NOT_OPENED` ou `WRONG_PAGE`. Classificador de href, caminhos e o rótulo `searchSeeAll` (hipótese) em `selectors.ts`; `PAUSE_BEFORE_ENTER` em `pause.ts`. Daemon: método `search_open` (fora do inspect, um `page_view` com alvo `search_results`; inspect fora do governador, como `direct_status`), na lista de chamadas dos jobs. Códigos novos `NO_RESULTS_LINK` e `SEARCH_NOT_OPENED`.
- **T3, job `search`:** hashtag e keyword passam por `openThroughBox`: `/explore/` se preciso, digita (hashtag = `#` + nome), espera a resposta da caixa, `inspect` (de graça; sem alvo, 1 s e outra contagem), `link` com alvo. Volta pela URL (o caminho da 2.4) quando não há alvo (`NO_RESULTS_LINK`: hoje sempre numa palavra-chave), sem caixa (`NO_SEARCH_BOX`), clique que não abriu (`SEARCH_NOT_OPENED`, `TIMEOUT`), extensão velha (`UNKNOWN_METHOD`) ou hashtag de 60 caracteres (`QUERY_TOO_LONG`, sem digitar); `WRONG_PAGE` do clique para a busca (`stalled`), sem volta. Reabertura passa pela caixa de novo. Cursor com `via`/`viaCode` (cursor da 2.4 continua válido); resumo do job com `via` (`typed`/`url`) e `viaCode`. Sem migração. Accounts sem mudança.
- **T4:** testes (aba simulada com `search_open`; content script e service worker com página inventada), `docs/tools.md`, `docs/endpoints.md`, `docs/dom-map.md`.

#### Decisões e desvios
- **Desvio do plano:** a URL direta não ficou só para "a caixa não existe". Na interface de 19/12/2026 não há gesto da caixa até a página de resultados de uma palavra-chave (nem Enter), e numa hashtag só quando a caixa sugere a tag exata. Então: digita sempre (a pessoa digita), clica quando a interface oferece o item certo e, senão, abre a URL, com o motivo no resumo (`via` `url` + `viaCode`). Alternativa seria a palavra-chave parar sem resultado: descartada, porque a busca deixaria de funcionar.
- O Enter fica no método (pode servir se a interface mudar), mas o job nunca o tenta: custaria um `page_view` e 8 s sem efeito.
- O modo `row` (clicar numa linha com o texto) foi feito para a sondagem e retirado: o job não o usaria e ele poderia cair num perfil (div clicável sem href).
- `inspect` não passa pelo governador (só lê o DOM da aba; nenhum pedido ao Instagram), como `direct_status`.
- Sem bump de `PROTOCOL_VERSION` (como em scroll, search_type e direct_call): extensão velha responde `UNKNOWN_METHOD` e o job cai na URL.
- Custo: hashtag pela caixa = até 3 `page_view` antes da página de resultados (`/explore/`, digitação, clique) contra 1 na 2.4; palavra-chave = digitação + URL (até 3).

#### Revisão
- Revisei os diffs de todas as partes do subagente (Opus) e rodei de novo build, typecheck e testes a cada parte.
- Revisão independente (subagente revisor, só leitura): nada grave; 3 achados, corrigidos por mim: hashtag de 60 caracteres falharia o job (com o `#` passa do teto de `search_type`) → vai direto pela URL com `QUERY_TOO_LONG` (teste novo); `TIMEOUT` do clique falharia o job → volta pela URL (teste); comentário da espera curta corrigido.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` limpos; `pnpm -r test`: shared 216, extensão 589, daemon 362, mcp 82 = 1249 (eram shared 215, extensão 528, daemon 346, mcp 82 = 1171).
- **Ao vivo** (Chrome do insta-scrapper, extensão final com `deploy:win`, daemon desta sessão reiniciado com o build novo, tool `ig_search` pelo MCP compilado por stdio): hashtag com sugestão exata, reels limit 20: `via` `typed`, 20 reels, 1 página; palavra-chave, reels limit 20: `via` `url`, `viaCode` `NO_RESULTS_LINK`, 20 reels; outra hashtag, reels limit 40: `via` `typed`, 40 reels, 4 páginas, 4 rolagens, `tagFound` true. No banco (versão 7, sem migração nesta sessão): cada busca com a linha em `searches` (terminada, `read_by` preenchido) e os resultados em `search_results` ligados a `posts` existentes (20/20, 20/20, 40/40). Nenhum texto buscado na auditoria nem no log do daemon.
- Ações da sessão (auditoria, sondagem e jobs): `page_view` 17 (`/explore/` 4, digitação 6, `search_results` 5: 3 cliques que abriram a página e 2 testes de Enter que deram `SEARCH_NOT_OPENED`; a URL da palavra-chave 1; a volta à página inicial 1) e 1 recusa `PACING`; `list_scroll` 4. Nenhum follow, like, comentário ou DM; disjuntor fechado o tempo todo. Daemon desta sessão parado no fim. O Chrome do insta-scrapper estava fechado no começo: abri com `pnpm chrome`, e a aba ficou na página inicial.

#### Próximos passos (fora do escopo)
- `tagFound` fica `null` quando o cabeçalho da hashtag vem do cache do Relay (a mesma página de resultados já aberta no mesmo documento): uma hashtag vazia nesse caso daria `EMPTY` em vez de `HASHTAG_UNAVAILABLE`. Se importar, procurar o cabeçalho no buffer inteiro da página ou abrir a página numa carga nova.
- Hashtag cuja tag exata a caixa não sugere vai pela URL: dá para tentar ler o item exato numa resposta de prefixo (visto uma vez), mas exigiria digitar parando no meio; só se a volta pela URL incomodar.
- O rótulo `searchSeeAll` e os campos de sondagem do diag continuam para quando a interface ganhar a linha "buscar por este texto".

#### Para o usuário
1. Palavra-chave: o job digita na caixa, mas a página de resultados abre pela URL, porque a interface de hoje não oferece gesto (nem Enter) para ela; o resumo do job mostra `via: url` e o motivo. Hashtag abre pelo clique na sugestão quando a caixa sugere a tag exata. Se preferir que a palavra-chave não use a URL de jeito nenhum, a busca por palavra deixaria de funcionar: é uma decisão sua.
2. Clicar na hashtag sugerida faz o Instagram registrar a busca nas pesquisas recentes da conta (como numa busca de pessoa); as hashtags buscadas pelo job vão aparecer lá.
3. Cada busca de hashtag ou palavra gasta agora até 3 `page_view` antes da página de resultados (era 1).

### 2026-12-19 — Claude (coordenador da execução)

#### Revisão do coordenador (aceita; fica em review)
- Li o núcleo: search_open na extensão (inspect só conta; link clica só no link cujo href é o da página de resultados do texto exato ou o da hashtag exata, nunca perfil, post ou local; o Enter nunca é usado pelo job) e o job search pelo caminho digitado, com a volta pela URL registrada (via, viaCode).
- Reexecutei: pnpm -r build e pnpm -r typecheck limpos; pnpm -r test verde (shared 216, extensão 589, daemon 362, mcp 82).
- Banco real (só contagens): as 3 buscas da conferência ao vivo terminaram no limit (hashtag 20/20 e 40/40, keyword 20/20).
- Procurei no diff e nos arquivos novos os textos buscados, shortcodes, ids e handles do banco real: nenhum aparece (só uma palavra comum que já estava nos docs).
- Para o usuário: a palavra-chave hoje é digitada e depois aberta pela URL (a caixa não oferece gesto), o que custa até 3 page_view em vez de 1; se preferir, uma mudança pequena faz a palavra-chave ir direto pela URL.

### 2026-12-20 — Claude (coordenador da execução)

#### Decisão do usuário e mudança (20/12/2026)
- A palavra-chave vai direto pela URL de resultados (via url, viaCode KEYWORD_DIRECT), sem abrir /explore/ nem digitar: a caixa não oferece gesto para uma palavra, e digitar só gastava dois page_view antes da mesma URL. A hashtag continua pelo caminho digitado.
- Arquivos: packages/daemon/src/jobs/search.ts (VIA_KEYWORD_DIRECT), packages/daemon/test/search.test.ts (4 testes ajustados), docs/tools.md.
- Checado: pnpm -r build e pnpm -r typecheck limpos; pnpm -r test verde (shared 216, extensão 589, daemon 362, mcp 82). Sem conferência ao vivo nova: o caminho pela URL é o mesmo que a 2.4 e a 2.7 já usaram ao vivo.

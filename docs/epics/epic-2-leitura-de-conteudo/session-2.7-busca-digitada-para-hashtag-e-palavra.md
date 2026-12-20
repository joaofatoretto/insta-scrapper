---
status: todo
priority: P2
estimate: M
depends_on: [session-2.4]
---
# Sessão 2.7 — Busca digitada para hashtag e palavra-chave

## Objetivo
ig_search de hashtag e de palavra-chave chega à página de resultados como uma pessoa: digita o texto na caixa de busca de /explore/ e segue o caminho que a interface oferece (sugestão da hashtag, Enter ou ver todos os resultados), em vez de abrir a URL da página de resultados. Decisão do usuário em 19/12/2026, depois da 2.4.

## Contexto
<!-- Por que existe, como se encaixa, quais arquivos/docs ler primeiro (use @caminhos). -->

## Tarefas
- [ ] **T1 — Sondagem do caminho pela caixa.** Ao vivo, pelo governador: digitar um texto com # e um texto comum na caixa de /explore/ e registrar o que leva à página de resultados (Enter, item de sugestão da hashtag, ver todos os resultados) e o que a rede traz; só a forma, saídas no scratchpad.
- [ ] **T2 — Da caixa à página de resultados.** Extensão: depois de search_type, o gesto humano que abre a página de resultados (tecla ou clique no item certo), nunca num perfil; seletores só em selectors.ts e docs/dom-map.md.
- [ ] **T3 — Job search pelo caminho digitado.** hashtag e keyword passam a digitar e seguir o caminho da caixa; a URL direta fica só como volta registrada no resumo quando a caixa não existir; mesmas regras de governador, disjuntor e rolagem da 2.4.
- [ ] **T4 — Testes, docs e conferência ao vivo.** Aba simulada; docs/tools.md, docs/endpoints.md e docs/dom-map.md; ao vivo, uma hashtag e uma palavra pelo caminho digitado, com os resultados no banco ligados à busca.

## Detalhes
<!-- Por tarefa: critérios de aceite, casos de borda, caminhos de arquivos (bullets simples, não checkboxes). -->

## Fora do escopo
<!-- O que NÃO fazer nesta sessão. -->

## Pronto quando
<!-- As verificações que provam que a sessão terminou (testes verdes, saída de comando, screenshot). -->

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

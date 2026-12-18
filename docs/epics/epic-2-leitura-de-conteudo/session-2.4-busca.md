---
status: todo
priority: P1
estimate: M
depends_on: [session-2.3]
---
# Sessão 2.4 — Busca

## Objetivo
ig_search acha contas, hashtags e lugares por texto, lista os posts de uma hashtag e os reels de uma busca por palavra-chave, como o video-script fazia com ig-tag.

## Contexto
Equivale a `ig-tag` do video-script, mais busca de contas e por palavra-chave, que o Apify não dava de graça.

## Tarefas
- [ ] **T1 — Busca de contas.** Digita na busca como pessoa e captura a resposta; devolve handle, nome, seguidores quando houver, verificado.
- [ ] **T2 — Hashtag.** Página da hashtag: principais e recentes, reels ou posts, com limite.
- [ ] **T3 — Palavra-chave.** Busca de reels e posts por palavra-chave na página de resultados.
- [ ] **T4 — Tool ig_search.** type accounts|hashtag|keyword, kind reels|posts, limit; resultados no banco ligados à busca.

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

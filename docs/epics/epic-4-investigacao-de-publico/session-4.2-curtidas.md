---
status: todo
priority: P1
estimate: S
depends_on: [session-4.1]
order: 4
---
# Sessão 4.2 — Curtidas

## Objetivo
get_likers lista quem curtiu um post, até o que o Instagram mostra, e grava as arestas curtiu.

## Contexto
A lista de curtidas pode vir cortada ou oculta pelo criador; registrar o que o Instagram mostra, sem inventar.

Situação em 23/12/2026: `parseLikers` existe desde a sessão 1.3 (`docs/endpoints.md`, Curtidas); falta abrir a lista na tela, rolar, o job e a tool. Vem depois da 4.1 e da 4.5 na nova ordem do épico.

## Tarefas
- [ ] **T1 — Modal de curtidas.** Abre a lista e rola capturando; registra quando a lista vem cortada ou oculta.
- [ ] **T2 — Tool get_likers.** limit, job; contagem real versus contagem mostrada no post.
- [ ] **T3 — Somar ao engaged_audience.** Curtidas entram com peso menor que comentários.

## Detalhes
### T1 — Modal de curtidas
- Teto de rolagens por lista.
### T2 — Tool get_likers
- Resumo com `shown`, `collected`, `truncated`.
### T3 — Somar ao engaged_audience
- Pesos em config.

## Fora do escopo
- Curtidas de reels em outras superfícies.

## Pronto quando
- Testes verdes.
- `get_likers` de um post real devolve a lista e o motivo da parada.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

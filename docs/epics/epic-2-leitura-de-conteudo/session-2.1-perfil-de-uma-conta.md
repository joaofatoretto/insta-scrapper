---
status: todo
priority: P1
estimate: S
depends_on: [session-1.5, session-1.6]
---
# Sessão 2.1 — Perfil de uma conta

## Objetivo
get_profile devolve bio, nome, seguidores, seguindo, número de posts, categoria, link, conta business ou privada e os últimos posts, e grava no banco.

## Contexto
Primeira tool de leitura sobre a base do épico 1. Equivale ao `ig-profiles` do video-script.

## Tarefas
- [ ] **T1 — Leitura do perfil.** Abre o perfil (captura) ou faz a chamada direta quando o perfil foi visto há pouco; uma linha por conta no banco com data da coleta.
- [ ] **T2 — Tool get_profile.** Aceita @, handle ou URL e uma lista; em lote vira job; resposta compacta.
- [ ] **T3 — Casos de borda.** Conta inexistente, privada, restrita por idade, deslogado; erros com código.

## Detalhes
### T1 — Leitura do perfil
- Perfil lido há menos de 24 h vem do banco, a não ser com `refresh`.
### T2 — Tool get_profile
- Campos: handle, id, nome, bio, seguidores, seguindo, posts, categoria, link, business, verificado, privado, últimos posts (ids).
### T3 — Casos de borda
- Erros `NOT_FOUND`, `PRIVATE`, `NOT_LOGGED_IN`.

## Fora do escopo
- Paginação dos posts (sessão 2.2).

## Pronto quando
- Testes do parser e da tool verdes.
- `get_profile` de 3 contas públicas reais funciona e o governador registra as visitas.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

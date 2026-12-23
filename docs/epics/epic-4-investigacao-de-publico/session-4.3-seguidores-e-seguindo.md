---
status: todo
priority: P1
estimate: M
depends_on: [session-2.1]
order: 5
---
# Sessão 4.3 — Seguidores e seguindo

## Objetivo
get_followers e get_following listam seguidores e contas seguidas de uma conta pública até um teto, respeitando o que o Instagram deixa ver, e gravam as arestas segue.

## Contexto
Listas de seguidores são as mais vigiadas pelo Instagram e as mais cortadas: teto baixo e retomada em dias diferentes.

Situação em 23/12/2026: `parseFriendships` existe desde a sessão 1.3 (`docs/endpoints.md`, Seguidores e Seguindo). Os tetos de leitura subiram em 22/12/2026 (`list_scroll` 1800 por hora) para ler posts; estas listas **não** herdam esse ritmo: classe própria no governador, com teto baixo. Última do épico na nova ordem (decisão do usuário em 23/12/2026).

## Tarefas
- [ ] **T1 — Modal de seguidores.** Rola capturando; teto por job e por dia mais baixo que as outras listas.
- [ ] **T2 — Seguindo.** Mesmo fluxo para a lista de seguindo.
- [ ] **T3 — Retomada.** Cursor salvo no job para continuar outro dia sem repetir.
- [ ] **T4 — Tools.** get_followers e get_following com limit; avisa quando a lista é parcial.

## Detalhes
### T1 — Modal de seguidores
- Teto inicial conservador (ex.: 200 por job, 500 por dia) em config.
- Classe própria no governador e em `limits.ts` (com teto absoluto na extensão), separada de `list_scroll`.
### T2 — Seguindo
- Mesmo teto.
### T3 — Retomada
- Job `paused` com cursor ao bater o teto do dia.
### T4 — Tools
- Conta privada que você não segue: `PRIVATE`.

## Fora do escopo
- Seguir ou deixar de seguir.

## Pronto quando
- Testes verdes.
- 200 seguidores de uma conta real coletados, job pausado no teto e retomado depois sem repetir.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

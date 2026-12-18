---
status: todo
priority: P0
estimate: M
depends_on: [session-1.4]
---
# Sessão 1.5 — Banco local e jobs

## Objetivo
O daemon guarda tudo num SQLite (node:sqlite) e roda tarefas longas como jobs: a tool começa o job e devolve um id, e o Claude consulta o progresso e o resultado resumido sem estourar o timeout.

## Contexto
Tarefas longas (listas grandes, campanhas) não cabem numa chamada de tool. Ler @docs/arquitetura.md (pontos 3 e 4 do "O que muda").

## Tarefas
- [ ] **T1 — Esquema inicial.** Tabelas users, posts, media, edges (curtiu, comentou, segue), jobs, audit; migrações versionadas.
- [ ] **T2 — Fila de jobs.** Um job por vez na aba, com progresso, cursor salvo para retomar, cancelamento e respeito ao governador e ao disjuntor.
- [ ] **T3 — Tools de job.** get_job (status, progresso, resumo), cancel_job, list_jobs; resultados grandes ficam no banco e em arquivo, a resposta traz contagens e amostra.
- [ ] **T4 — Respostas compactas.** Convenção: parâmetro fields, limite de itens na resposta, textos cortados; documentada para todas as tools.

## Detalhes
### T1 — Esquema inicial
- Banco em `~/.local/share/insta/insta.db` (fora do repo); chaves pelo id numérico do Instagram, com handle atualizável.
### T2 — Fila de jobs
- Job interrompido (daemon reiniciado, disjuntor) fica `paused` e retoma do cursor.
### T3 — Tools de job
- `get_job` com `wait_s` opcional (até 20 s) para evitar polling seguido.
### T4 — Respostas compactas
- Teto padrão de itens e de caracteres por resposta; documentar em `docs/tools.md`.

## Fora do escopo
- Tabelas de leads e campanhas (épicos 5 e 6).

## Pronto quando
- Testes do banco e da fila verdes (criar, progredir, pausar, retomar, cancelar).
- Um job de teste com a extensão real roda, aparece em `list_jobs` e termina com resumo.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

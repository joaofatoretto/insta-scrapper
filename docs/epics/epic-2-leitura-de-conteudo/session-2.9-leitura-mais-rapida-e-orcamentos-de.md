---
status: todo
priority: P1
estimate: M
depends_on: [session-3.3]
---
# Sessão 2.9 — Leitura mais rápida e orçamentos de leitura maiores

## Objetivo
Uma run /viral de Instagram em modo local (cerca de 8 contas, 30 reels cada) lê tudo sem esbarrar no teto por hora do governador e bem mais rápido que na validação da sessão 3.3: menos páginas abertas por post, rolagem e abertura de página no ritmo de uma pessoa rápida, orçamentos de leitura maiores. Ações (seguir, curtir, comentar, DM) e o disjuntor ficam como estão.

## Contexto
Na validação da sessão 3.3 (22/12/2026), uma run /viral com 8 contas levou cerca de 45 min só lendo o Instagram: a grade de uma conta esgotou o orçamento de rolagens do job, o fetch.py completou 20 reels com um get_post cada, e isso passou do teto de 80 page_view por hora (espera de BUDGET_EXHAUSTED até a hora virar). O usuário (22/12/2026): bater o teto numa run só quer dizer que os limites estão apertados demais, e algumas ações (rolar) estão muito mais lentas que uma pessoa real. Ler `packages/shared/src/limits.ts`, `docs/arquitetura.md` (Ritmo e proteção), `packages/daemon/src/jobs/posts.ts` e o registro da sessão 3.3.

## Tarefas
- [ ] **T1 — Medir.** Pelo log de auditoria da run de validação da 3.3: quanto tempo foi pausa, espera de orçamento (BUDGET_EXHAUSTED), carga de página e get_post por post; registrar os números antes.
- [ ] **T2 — Menos páginas por leitura.** list_posts traz data, views e vídeo dos reels pela captura da grade e da aba de reels, sem um get_post por post; get_post vira exceção, com teto por conta.
- [ ] **T3 — Ritmo de rolagem e de página.** Pausas de list_scroll e page_view mais curtas e com rajadas, como uma pessoa rápida (proposta: rolagem mediana ~1,5 s, 0,6 a 6 s; página ~4 s, 2 a 15 s); pausa longa e blocos de uso continuam.
- [ ] **T4 — Orçamentos de leitura maiores.** page_view e list_scroll por hora e por dia maiores em limits.ts, com tetos absolutos acima (proposta: page_view 150/h e 1500/dia, list_scroll 400/h e 4000/dia); classes de ação intactas; docs/arquitetura.md atualizado.
- [ ] **T5 — Validação ao vivo.** Um fetch do tamanho de uma run /viral termina sem BUDGET_EXHAUSTED e com o disjuntor fechado; tempo medido antes e depois.

## Detalhes
### T1 — Medir
- Do log de auditoria e dos jobs da run da 3.3: tempo total de leitura, soma das pausas por classe, espera por orçamento, número de page_view e list_scroll por conta. Números no registro, sem handles.
### T2 — Menos páginas por leitura
- Descobrir por que a grade deixou reels sem data ou vídeo (orçamento de rolagens, endpoint que não foi capturado) e trazer isso da captura; o ganho maior vem de não abrir página por post.
### T3 — Ritmo de rolagem e de página
- Os números finais saem da medição (T1); a proposta é ponto de partida. Rajadas: várias rolagens seguidas curtas e de vez em quando uma parada, não um intervalo fixo.
### T4 — Orçamentos de leitura maiores
- Só as classes de leitura (page_view, list_scroll); direct_call continua desligada. LOCAL_HARD_CAPS da extensão sobem junto (a extensão precisa ser reimplantada com deploy:win).
### T5 — Validação ao vivo
- Contas pequenas, de preferência as mesmas da run da 3.3 (dados no banco), para comparar o tempo.

## Fora do escopo
- Mudar limites de ações (seguir, curtir, comentar, DM) ou o disjuntor.
- Religar a chamada direta.

## Pronto quando
- `pnpm -r typecheck`, `pnpm -r test` e `pnpm -r build` verdes.
- Um fetch ao vivo do tamanho de uma run /viral sem BUDGET_EXHAUSTED, com o disjuntor fechado e o tempo medido menor que o da run da 3.3.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

---
status: todo
priority: P1
estimate: L
depends_on: [session-2.9, session-3.3]
---
# Sessão 3.4 — Runs grandes no modo local

## Objetivo
Uma run /viral de Instagram em modo local olha milhares de posts (meta: 1.500 a 3.000, de 25 a 40 contas com 50 a 100 posts cada) em vez de cerca de 170, sem gasto no Apify, com o disjuntor fechado e em tempo razoável: a descoberta acha mais contas, o fetch lê mais posts por conta e só o que vai ser analisado é baixado.

## Contexto
Pedido do usuário (22/12/2026): 170 posts é estreito demais para tirar conclusão; a run precisa olhar muito mais posts. As regras de tamanho da skill viral e do vf-scout (5 a 8 criadores, 30 posts) vieram do orçamento do Apify; no modo local o custo é só tempo e o orçamento de leitura da conta, que subiu duas vezes no mesmo dia (sessão 2.9 e commit 8d1d8c7: page_view 600/h e 6000/dia, list_scroll 1800/h e 18000/dia). O usuário já aprovou mudar o pipeline do video-script para isso (regra de pedir antes do CLAUDE.md dele). Ler o registro das sessões 3.3 e 2.9, `../video-script/scripts/fetch.py`, `../video-script/.claude/skills/viral/SKILL.md`, `../video-script/.claude/agents/vf-scout.md`, `../video-script/config.json` (selection) e `docs/tools.md`.

## Tarefas
- [ ] **T1 — Tamanho da run no modo local.** Skill viral e vf-scout: no modo local a meta é de 1.500 a 3.000 posts (25 a 40 contas, 50 a 100 posts cada); o texto velho do governador (80 page views por hora) vai para os números novos.
- [ ] **T2 — Descoberta mais larga.** Mais candidatas por run: várias buscas e hashtags pelo ig_search, prescreen de 60 a 100 perfis em lotes com ig-profiles, e só as que passam ganham a linha de base.
- [ ] **T3 — Baixar só o que vai ser analisado.** No modo local, os metadados de todos os posts entram na biblioteca e o score roda sobre todos; a mídia é baixada só para os selecionados (outliers, contraste, pares) depois do score.
- [ ] **T4 — Limites por job e lotes.** fetch.py e o daemon aguentam run grande: lotes de contas, até 200 posts por conta, download e exportação em lotes de 200, retomada sem reler.
- [ ] **T5 — Validação ao vivo.** Uma run /viral de Instagram em modo local com pelo menos 1.500 posts lidos, disjuntor fechado, sem gasto no Apify; tempo de leitura e de download medidos.

## Detalhes
### T1 — Tamanho da run no modo local
- No Apify (`--source apify`) as regras de orçamento continuam como estão.
### T2 — Descoberta mais larga
- Contas que escondem curtidas ou privadas caem no prescreen, como hoje.
### T3 — Baixar só o que vai ser analisado
- O score usa só metadados (views, curtidas, comentários), então não precisa da mídia; o prep e a análise precisam. Baixar depois do score só os selecionados corta horas e gigas numa run de milhares de posts.
- As URLs do CDN vencem (vídeo ~32 a 36 h): baixar logo depois do score; vencida, a releitura da sessão 3.1 resolve.
### T4 — Limites por job e lotes
- Tetos atuais: 200 posts por job posts, download e exportação; `PROFILE_CHUNK` 16 no fetch.py.
### T5 — Validação ao vivo
- Nicho escolhido pelo coordenador ou pelo usuário; a run vai para runs/ do video-script como uma run normal.

## Fora do escopo
- Modos de TikTok, LinkedIn e X.
- Os reels escondidos da grade (um get_post cada): sessão própria se for preciso.

## Pronto quando
- Testes e checagens dos dois repositórios verdes (`pnpm -r typecheck`, `pnpm -r test`, `pnpm -r build`; `py_compile` e `check_run.py`).
- Uma run /viral em modo local com pelo menos 1.500 posts lidos, disjuntor fechado, `data/apify-spend.jsonl` sem mudança, tempos medidos no registro.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

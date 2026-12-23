---
status: todo
priority: P1
estimate: M
depends_on: [session-3.4]
---
# Sessão 3.5 — Reels fora da grade sem custo extra

## Objetivo
Os reels que o criador tira da grade entram na pontuação da run com data estimada pelo id do post, sem abrir uma página por reel durante a leitura; só os selecionados fora da grade são abertos com get_post, para ter a data real, a legenda e o vídeo.

## Contexto
Na run grande da sessão 3.4, 239 reels ficaram sem data e sem vídeo porque os criadores os tiraram da grade do perfil: contam na média da conta, mas nunca podem ser selecionados. Abrir cada um pelo visualizador de reels deixaria a run mais cara; o usuário pediu outra forma (23/12/2026). Medido no banco do daemon nesse dia: os 250 reels fora da grade têm views, curtidas e comentários (vêm da aba Reels), e a data pelo id do post, em 2.580 reels com data real, acerta no minuto em metade, erra menos de 30 min em 90% e menos de 1 dia em 95%; 22 erram mais de 7 dias (provável post agendado). Desde a 3.4 só os selecionados precisam de vídeo e legenda. O usuário aprovou mudar o pipeline do video-script para isso. Ler o registro das sessões 3.3 e 3.4, `packages/daemon/src/video-script/`, `packages/daemon/src/jobs/posts.ts`, `../video-script/scripts/fetch.py`, `download.py` e `score.py`.

## Tarefas
- [ ] **T1 — Data estimada pelo id.** Função pura no shared (testes com ids inventados); list_posts e a exportação dão a data estimada a reel sem data, marcada como estimada; o banco não ganha taken_at inventado.
- [ ] **T2 — Leitura sem preenchimento.** O fetch.py local para de completar até 10 reels por conta com get_post durante a leitura.
- [ ] **T3 — Selecionados completos.** download.py --selected abre com get_post só os selecionados fora da grade, reexporta (a data real troca a estimada) e baixa a mídia.
- [ ] **T4 — Score e relatório.** score.py aceita a data estimada; relatório e status mostram quantas datas são estimadas.
- [ ] **T5 — Validação sem reler contas.** Numa cópia da run 2026-12-22-web-freelancers-large: reexportar, pontuar de novo e baixar os selecionados; contar reels fora da grade elegíveis e selecionados e os page views gastos.

## Detalhes
### T1 — Data estimada pelo id
- Instagram: pk >> 23 = ms desde 1314220021721. Só para reel sem taken_at; o post nunca ganha taken_at falso no banco.
### T3 — Selecionados completos
- Um job post com os shortcodes selecionados sem vídeo, no máximo 30 por chamada; depois a exportação e o download dos selecionados.
### T5 — Validação sem reler contas
- A cópia da run fica em runs/ com outro nome; a run original não muda. Nenhum job posts ou profile: só os get_post dos selecionados.

## Fora do escopo
- Nova ação na tela (visualizador de reels).
- Mudar limites do governador.

## Pronto quando
- `pnpm -r typecheck`, `pnpm -r test` e `pnpm -r build` verdes; `py_compile` e `check_run.py` ok.
- Na cópia da run, os reels fora da grade entram na pontuação e só os selecionados custam page view; `data/apify-spend.jsonl` sem mudança.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

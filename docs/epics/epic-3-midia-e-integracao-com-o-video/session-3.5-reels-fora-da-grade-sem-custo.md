---
status: review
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
- [x] **T1 — Data estimada pelo id.** Função pura no shared (testes com ids inventados); list_posts e a exportação dão a data estimada a reel sem data, marcada como estimada; o banco não ganha taken_at inventado.
- [x] **T2 — Leitura sem preenchimento.** O fetch.py local para de completar até 10 reels por conta com get_post durante a leitura.
- [x] **T3 — Selecionados completos.** download.py --selected abre com get_post só os selecionados fora da grade, reexporta (a data real troca a estimada) e baixa a mídia.
- [x] **T4 — Score e relatório.** score.py aceita a data estimada; relatório e status mostram quantas datas são estimadas.
- [x] **T5 — Validação sem reler contas.** Numa cópia da run 2026-12-22-web-freelancers-large: reexportar, pontuar de novo e baixar os selecionados; contar reels fora da grade elegíveis e selecionados e os page views gastos.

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

### 2026-12-22 — Claude (subcoordenador)

Sessão feita pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado nem enviado em nenhum dos dois repositórios.

#### O que foi feito
- **T1 (insta-scrapper):** `packages/shared/src/ig/post-id.ts`: `IG_ID_EPOCH_MS` e `takenAtFromPostId` (pk antes do "_dono", BigInt, `pk >> 23` = ms desde 1314220021721; null para id inválido ou deslocado 0), testes com ids inventados. `postListItem` (list_posts, posts_list, get_post): reel sem `taken_at` ganha a data estimada e `takenAtEstimated: true` (campo novo nos schemas de lista e de detalhe; o MCP só mostra a chave quando vale). Exportação: `posted_at` estimado e `posted_at_estimated: true` logo depois (ordem do map_ig mantida); exportar de novo com a data real troca a data e a marca some; um `posted_at` real que já estava no meta nunca é trocado por estimado; no meta mais novo mantido, a real troca a estimada. O banco nunca recebe a estimativa (testado). Dica de list_posts sobre reels sem data e `docs/tools.md`/`docs/endpoints.md` atualizados. Feito por um subagente Sonnet; revisei o diff e ajustei a dica e uma linha do tools.md.
- **T2 (video-script):** `fetch.py` local não completa mais até 10 reels por conta com get_post durante a leitura (`complete_reels` e `COMPLETE_MAX` saíram); o resumo e o dry-run dizem quantos reels ficaram com data estimada e que só os selecionados serão abertos. Retomada pelos rastros continua igual.
- **T3:** `download.py` com `--selected` ou `--ids`: os reels do modo local sem data real ou sem URL de vídeo são abertos antes por jobs `post` (até 30 shortcodes cada, sem views), depois vêm os jobs de download e a exportação por shortcode (modo do meta mantido, nunca ig-urls), que troca a estimada pela real. `--run` sem seleção não abre nada (diz quantos ficaram). Job `post` parado não tira o download e a exportação dos outros (só daemon fora, disjuntor ou BLOCKED param tudo); os jobs de download ganham o próprio --max-wait. Mensagens de falha certas para reel sem URL.
- **T4:** `score.py` aceita a data estimada (já entrava por posted_at): linhas e seleção ganham `date_estimated` e uma linha diz quantas datas são estimadas, pontuadas e selecionadas. `status.py` (estimadas na run e na seleção), `check_run.py` (aviso para selecionado ainda estimado), relatório (`render.py` e template: "N dated from the post id" na faixa de números, "~" na data das linhas e no cartão, contagem lida do meta atual). Docs do video-script: CLAUDE.md, `insta-local-parity.md`, vf-scout e skill viral.
- **T5:** validação na cópia `runs/2026-12-22-web-freelancers-large-hidden-reels` (video-script), sem reler contas: só exportação do banco e get_post dos selecionados.

#### Medições (23/12, UTC)
- Antes: 239 reels da run sem data (7 contas), todos com views; idade 999 no score, então nunca elegíveis.
- Reexportação dos 239 pelo daemon (só o banco, nenhuma leitura): 239 com data estimada.
- score.py padrão (mín. 50 mil views, hit 3x): dos 239, 238 pontuados, 119 dentro dos 365 dias, 11 acima de 3x, **0 selecionados** (2 com 45,7 mil e 49,9 mil views ficaram abaixo do mínimo; 9 de contas micro perderam as vagas de pares para os 10 pares de nota maior, a menor 8,77). Seleção igual à da run original (74).
- score.py --min-views 40000 (o brief da run prevê um mínimo menor para nicho pequeno; usado para exercitar o T3 ao vivo): **2 reels fora da grade selecionados como outliers** (notas 16,25 e 17,69); seleção 76 (40 outliers, 26 contraste, 10 pares), 10 novos e 8 a menos que a original.
- download.py --selected: 1 job post com os 2 shortcodes, **2 page views** (auditoria: 574 → 576 page_view, list_scroll igual), 17 s no total; 6 posts baixados pelo daemon (12 arquivos), 0 falhas; data real a 3,2 min e 0,6 min da estimada; legenda, duração e vídeo presentes; modo continua ig-reels. Rodar de novo: 0 page view. Disjuntor fechado o tempo todo.
- Apify: `data/apify-spend.jsonl` com o mesmo sha256 antes e depois (f7cced60…9636, 36 linhas).
- A run original não mudou (sha256 de todos os arquivos conferido); check_run dela: 0 erros, 0 avisos.

#### Verificações (eu mesmo)
- `pnpm -r typecheck` ok; `pnpm -r test` verde: shared 233, extension 589, daemon 485, mcp 93; `pnpm -r build` ok.
- video-script: `py_compile` dos seis scripts; dry-run de ig-reels local; download.py com o daemon fora (INSTA_PORT=1) cai no CDN com a mensagem certa; render.py na cópia; status.py na cópia (237 de 2.337 estimadas, 0 selecionadas depois do download); check_run da cópia: 10 erros (breakdown faltando nos 10 selecionados novos, que não foram analisados: fora desta validação) e 1 aviso (sem entrada no run-learnings).
- Diff do insta-scrapper sem handles (conferido contra os 419 da run), shortcodes, token nem caminhos de usuário; os seis arquivos de sessão dos épicos 1 e 2 não foram tocados. Daemon que subi parado no fim.
- Revisão independente do diff do video-script (subagente Opus): nada bloqueante; corrigi os 5 pontos (job post parado não derruba o resto, relatório lê a marca do meta atual, mensagem de reel sem URL só no modo local, cabeçalho de falhas não manda reel fora da grade para ig-urls, nome da run na mensagem do check_run).

#### Decisões e desvios
- A abertura dos reels fora da grade fica no download.py só com --selected ou --ids; `download.py --run R` sem seleção não abre nenhum (custaria um page view por reel; na run grande, 239).
- Validação ao vivo do T3 com --min-views 40000 porque o score padrão não selecionou nenhum reel fora da grade; a cópia ficou com essa seleção.
- T2 não rodou ao vivo (a validação não relê contas, como pedido); conferido pelo código e pelo dry-run.

#### Em aberto
- Reels fora da grade não têm legenda até serem abertos: captions.md e os tópicos só veem as views deles.
- Post agendado: a data pelo id pode errar por dias (22 de 2.580 medidos acima de 7 dias), o que pode mudar a idade na borda de max_outlier_age_days.
- O mínimo de 50 mil views para outlier corta reels de contas pequenas (aqui, 2 de 45,7 mil e 49,9 mil com nota acima de 16x): mudar o padrão é decisão de pipeline do usuário.

#### Para o usuário
- No video-script, além do código: a cópia `runs/2026-12-22-web-freelancers-large-hidden-reels/` (scores, selection e report.html novos; os 10 selecionados novos não foram analisados) e cerca de 240 `library/reels/*/meta.json` com a data estimada (e a cópia na lista runs), 6 deles baixados.
- Fluxo novo: os reels fora da grade entram no score com data estimada; `download.py --run R --selected` abre só os selecionados (um page view cada).

### 2026-12-22 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Reli takenAtFromPostId (pk >> 23 + IG_ID_EPOCH_MS, só dígitos, null fora do formato) e o resumo dos diffs; o banco nunca recebe a data estimada.
- Rodei eu mesmo: pnpm -r typecheck ok; pnpm -r test verde (shared 233, extension 589, daemon 485, mcp 93); pnpm -r build ok; py_compile dos seis scripts do video-script ok; check_run.py da run original: 0 erros, 0 avisos; fetch.py não tem mais complete_reels nem COMPLETE_MAX; dry-run --source apify igual ao de antes; data/apify-spend.jsonl com o mesmo hash (f7cced60...).
- Com o mínimo padrão de 50 mil views nenhum reel fora da grade foi selecionado na cópia; com 40 mil, 2 foram, e abri-los custou 2 page views. A decisão sobre o mínimo para contas pequenas fica com o usuário.
- Aceita; fica em review para o usuário. Commits locais nos dois repositórios; nada enviado ao remoto.

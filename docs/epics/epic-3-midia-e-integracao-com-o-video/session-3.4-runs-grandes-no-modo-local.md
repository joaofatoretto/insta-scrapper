---
status: review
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
- [x] **T1 — Tamanho da run no modo local.** Skill viral e vf-scout: no modo local a meta é de 1.500 a 3.000 posts (25 a 40 contas, 50 a 100 posts cada); o texto velho do governador (80 page views por hora) vai para os números novos.
- [x] **T2 — Descoberta mais larga.** Mais candidatas por run: várias buscas e hashtags pelo ig_search, prescreen de 60 a 100 perfis em lotes com ig-profiles, e só as que passam ganham a linha de base.
- [x] **T3 — Baixar só o que vai ser analisado.** No modo local, os metadados de todos os posts entram na biblioteca e o score roda sobre todos; a mídia é baixada só para os selecionados (outliers, contraste, pares) depois do score.
- [x] **T4 — Limites por job e lotes.** fetch.py e o daemon aguentam run grande: lotes de contas, até 200 posts por conta, download e exportação em lotes de 200, retomada sem reler.
- [x] **T5 — Validação ao vivo.** Uma run /viral de Instagram em modo local com pelo menos 1.500 posts lidos, disjuntor fechado, sem gasto no Apify; tempo de leitura e de download medidos.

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

### 2026-12-22 — Claude (subcoordenador)

Sessão feita pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado nem enviado em nenhum dos dois repositórios.

#### O que foi feito
- **T1 (video-script):** skill `viral/SKILL.md`, `vf-scout.md` (também a descrição), `CLAUDE.md` e `docs/research/insta-local-parity.md`: no modo local a run olha de 1.500 a 3.000 posts (25 a 40 contas, 50 a 100 posts cada); orçamento novo (page_view 600/h e 6000/dia, list_scroll 1800/h e 18000/dia) no lugar dos 80 page views por hora; no Apify, TikTok, LinkedIn e X as regras antigas (5 a 8 criadores, 30 posts, dólares) ficam. Feito por um subagente Sonnet; revisei o diff e corrigi dois pontos (descrição do vf-scout, nota de mídia no parity).
- **T2:** `fetch.py ig-tag --search hashtag|keyword` (busca por palavra pelo job search, só local, 1 a 60 caracteres como o daemon); ig-profiles local exporta sem run e grava os ids em `runs/<run>/prescreen.txt`, fora do reels.txt (a pendência do registro da 3.3: posts da triagem entravam no score); skill e scout com 60 a 100 candidatas em lotes e linha de base só para as que passam.
- **T3:** `fetch.py --media all|none` (local): none é o padrão de ig-reels, ig-posts, ig-profiles e ig-tag (só metadados, sem job download; o complemento dos reels sem data continua); ig-urls fica com all. `download.py --run R --selected` baixa só a seleção do score.py (todos os papéis): posts do modo local vão pelo daemon (job download por shortcode em lotes de 200, depois video_script_export por `posts` em lotes de 200, agrupados por source.mode), com volta ao caminho do CDN se o daemon não responde, pausa ou falha; com --selected, também a capa (thumb.jpg) dos outros posts da run para as galerias.
- **T4:** `POSTS_MAX_SCROLLS` 150 → 400 (`packages/shared/src/limits.ts`; 200 reels numa conta de razão 8 pedem 354 pela fórmula da 2.9), testes e `docs/tools.md` atualizados; `fetch.py` max_scrolls = min(400, 2n + 10). Retomada sem reler: o rastro da run guarda os params de cada job, e uma nova execução do mesmo comando reusa o job terminado do rastro (sem limite de idade) e pula download, exportação e complemento já feitos; uma linha account k/N por conta; o --max-wait diz quais contas terminaram e quais faltam. Os erros do daemon viram exceção (DaemonStop) para o download.py poder cair no CDN; a saída de linha de comando do fetch.py é a mesma. Feito por um subagente Opus, testado contra um /rpc falso (sem o daemon real); revisei o diff.
- **T5:** run /viral completa, só Instagram, modo local, dirigida por um subagente Opus seguindo a skill viral (workers vf-* como subagentes): `runs/2026-12-22-web-freelancers-large/` no video-script. Nicho: freelancers e pequenos estúdios que fazem sites, Brasil primeiro, tamanhos de micro a médio.

#### Decisão do usuário durante a run (23:15 UTC)
- Os posts já lidos bastam (cerca de 1.800 de 32 contas, acima da meta de 1.500): nenhuma busca, triagem ou leitura de posts a mais; a run segue do score em diante. A coleta já tinha terminado às 23:09; repassei ao diretor e ficou no brief.md.

#### Medições da run (22/12, UTC)
| Etapa | Horário | Duração | Volume |
|---|---|---|---|
| Descoberta (8 hashtags e 6 buscas por palavra) | 22:20:44–22:24:56 | 4 min | 681 posts, ~400 contas |
| Triagem (ig-profiles, 5 lotes) | 22:25:26–22:33:25 | 8 min | 76 perfis (36 passaram), 813 posts em prescreen.txt |
| Linhas de base (ig-reels --limit 100, 4 lotes de 8) | 22:37:40–23:09:18 | 32 min | 32 contas, 1.780 reels com views (1.807 posts no banco) |
| score.py (padrão) | 23:14:38 | 3 s | 1.780 pontuados; 40 outliers, 24 contraste, 10 pares |
| download.py --selected | 23:15:32–23:17:35 | 2 min | 74 selecionados: 64 pelo daemon (128 arquivos, 0 parcial, 0 falho), 10 já na biblioteca, 0 pelo CDN; 2.059 capas |
| prep, análise (3 ondas Haiku), visual, agregação, padrões, tópicos, adapter, render, check_run | 23:17–00:24 | ~67 min | 74 preparados e analisados |

- **Leitura do Instagram:** 48,5 min (22:20:44 a 23:09:14, primeira e última licença). Run inteira: ~2 h 05.
- **Governador (log de auditoria, 22:19:40 a 23:18):** 316 page_view e 525 list_scroll licenciados; 6 recusas PACING (4 page_view, 2 list_scroll; pausa longa ou bloco de uso), cada uma de ~35 s (~3,5 min no total); **0 BUDGET_EXHAUSTED**; disjuntor fechado o tempo todo; nenhum job pausado. O download não usou page_view (nenhum link vencido).
- Ritmo: ~6 s por perfil na triagem; ~1 min por conta de 100 reels (~55 reels por minuto).
- **Apify:** `data/apify-spend.jsonl` com o mesmo sha256 antes e depois (f7cced60…9636, 36 linhas); status.py: USD 0,00 no ciclo.
- check_run: 0 erros, 0 avisos. Resultado: 3 formatos (1 forte e novo, 1 validado mas fino, 1 motor de um criador só), tópicos com saturados e frios, 6 roteiros; entrada nova no run-learnings do video-script.

#### Decisões
- Tetos de leitura não mudaram: o pico foi de 316 page_view em ~49 min, abaixo dos 600/h; nenhuma medida pede subir.
- Mídia só da seleção: a run leu 1.780 reels e baixou 64 (mais as capas), em 2 min.
- ig-profiles da triagem fica fora do reels.txt no modo local; no Apify ficou como estava (fora do escopo).

#### Verificações (eu mesmo)
- `pnpm -r typecheck` e `pnpm -r build` verdes; `pnpm -r test` verde: shared 227, extension 589, daemon 475, mcp 90.
- video-script: `py_compile` de fetch.py e download.py; dry-runs de ig-reels (--limit 100: maxScrolls 210), ig-tag --search keyword e ig-profiles (prescreen.txt); `check_run.py --run 2026-12-22-web-freelancers-large` 0 erros, 0 avisos; status.py: 74 selecionados, preparados e analisados.
- Diff do insta-scrapper sem handles, nomes, token nem caminhos de usuário; os seis arquivos de sessão já modificados dos épicos 1 e 2 não foram tocados. Daemon parado no fim.

#### Desvios
- Os posts das buscas (ig-tag) entram no reels.txt (comportamento de antes): 578 dos 2.337 da run são achados de descoberta sem views, que o score.py não pontua. Posts lidos de verdade nas linhas de base: 1.780.
- 239 reels ficaram sem data, legenda e vídeo depois do complemento de 10 por conta (reels fora da grade: 92 numa conta, 68 noutra). Eles entram na linha de base pelas views, mas nunca são selecionados (nenhum dos 74 selecionados estava sem data).
- O scout Haiku escolheu mal parte das contas (aprovou contas com 15 seguidores, reprovou estúdios maiores); o diretor fez a lista de linhas de base.

#### Em aberto (sugestões, nenhuma aplicada)
- ig-tag local exportar sem run (ou numa lista de descoberta), como a triagem.
- Reels fora da grade: completar só os candidatos a outlier antes da seleção, ou a leitura pelo modal da aba Reels (2.9).
- status.py e check_run.py não conhecem prescreen.txt nem runs em que a maior parte dos posts não tem mídia.
- Pendências do run-learnings da run (duplicatas por legenda, conta com menos de 8 reels tomando vagas de outlier pela 2ª vez, reels sem comentários pela 3ª vez, etc.).
- Apify ig-profiles ainda põe a triagem no reels.txt.

#### Para o usuário
- A run está em `runs/2026-12-22-web-freelancers-large/` no video-script (report.html; `npm run report` para ver com vídeos). Ela trouxe 2.059 capas e 64 vídeos novos na biblioteca e centenas de metas e contas novas ou atualizadas, além das mudanças de antes (run da 2.9) que já estavam lá.
- Novo fluxo local: `fetch.py` lê só metadados; depois do `score.py`, `download.py --run R --selected`. `--media all` volta ao comportamento antigo.

### 2026-12-22 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Decisão do usuário durante a run (22/12/2026, 23:15 UTC): os cerca de 1.800 posts lidos bastam; a coleta já tinha terminado às 23:09.
- Reli o diff do insta-scrapper (POSTS_MAX_SCROLLS 150 para 400, teste e docs/tools.md) e os números do fetch.py e do download.py no video-script (--media none no modo local, download.py --selected, prescreen em prescreen.txt, ig-tag --search keyword, retomada por run).
- Rodei eu mesmo: pnpm -r typecheck ok; pnpm -r test verde (shared 227, extension 589, daemon 475, mcp 90); pnpm -r build ok; py_compile de fetch.py e download.py ok; check_run.py --run 2026-12-22-web-freelancers-large: 0 erros, 0 avisos; data/apify-spend.jsonl com o mesmo hash (f7cced60...); dry-run --source apify igual ao de antes; dry-run local com --limit 100 mostra media none e o download dos selecionados depois do score.
- Pelo banco do daemon: 71 jobs entre 22:20 e 23:09 UTC, 1.807 posts de 32 contas, 316 page_view na hora, sem espera de orçamento.
- Aceita; fica em review para o usuário. Commits locais nos dois repositórios; nada enviado ao remoto.

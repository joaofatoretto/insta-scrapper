---
status: review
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
- [x] **T1 — Medir.** Pelo log de auditoria da run de validação da 3.3: quanto tempo foi pausa, espera de orçamento (BUDGET_EXHAUSTED), carga de página e get_post por post; registrar os números antes.
- [x] **T2 — Menos páginas por leitura.** list_posts traz data, views e vídeo dos reels pela captura da grade e da aba de reels, sem um get_post por post; get_post vira exceção, com teto por conta.
- [x] **T3 — Ritmo de rolagem e de página.** Pausas de list_scroll e page_view mais curtas e com rajadas, como uma pessoa rápida (proposta: rolagem mediana ~1,5 s, 0,6 a 6 s; página ~4 s, 2 a 15 s); pausa longa e blocos de uso continuam.
- [x] **T4 — Orçamentos de leitura maiores.** page_view e list_scroll por hora e por dia maiores em limits.ts, com tetos absolutos acima (proposta: page_view 150/h e 1500/dia, list_scroll 400/h e 4000/dia); classes de ação intactas; docs/arquitetura.md atualizado.
- [x] **T5 — Validação ao vivo.** Um fetch do tamanho de uma run /viral termina sem BUDGET_EXHAUSTED e com o disjuntor fechado; tempo medido antes e depois.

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

### 2026-12-22 — Claude (coordenador)

#### Já feito antes de a sessão começar (decisão do usuário, 22/12/2026)
- O usuário achou a proposta (150/h e 400/h) ainda apertada e pediu para mudar os tetos já. Commit 929a515: page_view 300/h e 3000/dia com pausa ~3 s (1,2 a 12 s); list_scroll 900/h e 9000/dia com pausa ~1,2 s (0,4 a 5 s); LOCAL_HARD_CAPS page_view 450/h e 4500/dia, list_scroll 1500/h e 15000/dia; docs/arquitetura.md atualizado; extensão reimplantada (recarga pendente até o daemon subir). Testes e build verdes.
- A sessão 3.3 já mudou o fetch.py (orçamento de rolagens maior nos jobs posts, no máximo 10 get_post por conta, reuso de leituras recentes). Falta o lado do daemon (T2), as rajadas (T3), a medição (T1) e a validação ao vivo (T5).

### 2026-12-22 — Claude (subcoordenador)

Sessão feita pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado nem enviado.

#### T1 — Medir (log de auditoria e jobs da run da 3.3, 22/12, 19:34:10 a 20:15:15 UTC, 41,1 min)
- Run: triagem de 9 perfis, reels de 5 contas (limit 30), 24 get_post de complemento, downloads. 48 page_view e 56 list_scroll concedidos.
- Os 52 page_view da run de paridade (19:06 a 19:33) estavam na mesma hora móvel: 80/80 às 19:48:02, e **nenhuma ação de 19:47:59 a 20:06:41 (18,7 min, 45% da run)**. O disjuntor ficou fechado.
- Pausas do governador: 204 s em page_view (4,3 s em média) e 126 s em list_scroll (2,25 s). Execução: 3,8 s por página e 0,84 s por rolagem. Downloads (CDN): ~244 s na mesma fila.
- Rolagens vazias: 6 esperas fixas de 10 s numa conta (a grade traz 12 posts, ~4 linhas, mais que um passo de roda de 700 a 1000 px). Mais uma volta à fila por PACING (39 s, pausa longa).
- Por conta (posts reels 30): 49, 54 e 56 s; 188 s na conta de carrosséis (24 rolagens, o teto padrão; 20 de 30 sem data e sem vídeo). get_post: ~8 s ativos por post.

#### T2 — Menos páginas por leitura
- A aba Reels não traz data, legenda, vídeo nem áudio (spec REELS_TAB): quem completa é a grade.
- **Achado:** na conta de carrosséis, 21 dos 30 reels **não estão na grade**. Três leituras confirmam (a da 3.3, a releitura que foi até o fim da grade com 25 rolagens e a de hoje): todas viram os mesmos 9. São reels fora da grade do perfil (opção da conta). O teto maior que a 3.3 deu ao fetch.py só fazia a grade rolar até o fim. Esses reels só ganham data e vídeo abrindo cada um: é a exceção do get_post, que o fetch.py já limita a 10 por conta.
- Data pelo pk (pk >> 23 mais a época do IG), testada em 646 posts com taken_at: mediana de -51 s, mas 5% erram por mais de 20 h e o pior por 87 dias. **Rejeitada** como fonte de data.
- Mudanças em `packages/daemon/src/jobs/posts.ts`:
  - **Regra "passou":** o complemento termina com `covered` quando uma página inteira (só os não fixados) é mais velha, por pk, que o mais velho dos esperados que ainda não apareceram. Na conta de carrosséis, 7 rolagens no lugar de 24 a 25.
  - **Teto do kind reels pelo perfil**, quando `maxScrolls` não vem: `ceil(limit/5)*2 + ceil(limit*razão/12)*2 + 6`, com razão = media_count / total_clips_count presa entre 1 e 8 (3 sem contagem). Fica no cursor; um cursor antigo usa a fórmula de antes; o `maxScrolls` explícito sempre vale.
  - **Grade rola 2 passos por pedido**; a aba Reels segue com 1.

#### T3 — Ritmo de rolagem e de página
- Governador (`limits.ts`, `config.ts`, `governor.ts`): rajadas por classe (`burst`) e pausa longa por classe (`longPause`), as duas mudáveis pelo `config.json` (`null` desliga).
  - **page_view:** 2,2 s (1–8 s) dentro da rajada; com chance de 0,2, parada de 5 s (2,5–15 s).
  - **list_scroll:** 0,6 s (0,25–2 s) dentro da rajada; com chance de 0,15, parada de 2,5 s (1,2–8 s).
  - **Pausa longa da leitura:** 1% das ações, 8 a 60 s (mediana 20 s). A global (2%, 15 s a 2 min) custava uns 0,9 s por ação de leitura, quase o intervalo inteiro de uma rolagem.
  - **Médias com a pausa longa:** ~3,4 s (page_view) e ~1,2 s (list_scroll). Com o 929a515 eram ~4,3 s e ~2,3 s. Medianas: ~2,5 s e ~0,7 s.
  - Ações, chamada direta, blocos de uso e disjuntor: sem mudança.
- Espera depois de uma rolagem: 3 s (`POSTS_PAGE_WAIT_MS`). Os 10 s (`POSTS_STALL_WAIT_MS`) ficam só para a rolagem que seria a 3ª vazia seguida. Uma página que chega depois dos 3 s é lida do buffer no passo seguinte, sem outra rolagem. Vale também para search e para as views do post.
- Pausas na página (`packages/extension/src/pause.ts`), na nova → antiga:
  - antes do clique: 550 ← 700 ms
  - depois de rolar até o link: 700 ← 900 ms
  - antes da URL: 800 ← 1100 ms
  - depois de chegar: 1000 ← 1500 ms
  - entre passos de roda: 350 ← 550 ms
  - fim da rolagem: 350 ← 500 ms
  - A digitação não mudou.
- Extensão reimplantada (`deploy:win`); ela recarregou ao conectar.

#### T4 — Orçamentos
- Ficam os de 929a515: page_view 300/h e 3000/dia, list_scroll 900/h e 9000/dia, tetos absolutos 450/h e 1500/h. Não subi nenhum teto, porque a validação usou 49 page_view e 43 list_scroll em ~6 min para 8 contas.
- `docs/arquitetura.md` em sincronia: a tabela ganhou a pausa na rajada, a chance e a parada; o parágrafo traz a pausa longa da leitura. `docs/tools.md` cobre posts, search, as views do post e o scroll.

#### T5 — Validação ao vivo (22/12, 21:39 a 21:46 UTC)
- Com o fetch.py `--source local` do video-script, na run descartável `2026-12-22-t29-validation`: os mesmos 9 perfis e as mesmas 5 contas da 3.3 (`--refresh`), depois 3 contas novas da triagem. Total de **8 contas de reels**.
- **0 BUDGET_EXHAUSTED, 0 PACING, disjuntor fechado o tempo todo.** 49 page_view e 43 list_scroll (já com 10 get_post medidos à parte).

| | 3.3 | 2.9 |
|---|---|---|
| Fetch da mesma run (9 perfis e 5 contas) | 41,1 min, dos quais 18,7 parados no teto | 2,9 min (37 s de perfis, 137 s de reels) |
| 9 perfis | 112 s | 35 s |
| Job posts por conta, contas comuns | 49 a 56 s | 16 a 34 s |
| Job posts, conta de carrosséis | 188 s, 24 rolagens | 28 s, 7 rolagens |
| get_post | ~8 s ativos cada | 10 em 37 s (3,7 s cada) |
| Esperas de 10 s por rolagem vazia | 6 | 0 (nenhuma espera acima de 2,5 s entre rolagens) |
| Pausa média do governador | page_view 4,3 s, list_scroll 2,25 s | page_view 0,65 s, list_scroll 1,0 s |

- O 0,65 s do page_view já desconta o tempo da ação anterior, porque o intervalo conta da última licença.
- **3 contas novas** (dados e mídia ainda fora do banco): 89 s no total, com 23 mídias baixadas e 6 get_post de complemento (25 s).
- **8 contas e 9 perfis** em ~5 min de fetch somados, contra 41 min na 3.3.
- **Ressalva:** os 5 relidos tinham as mídias e as datas dos get_post da 3.3 no banco, então os downloads foram pulados e o fetch.py não pediu get_post. Por isso medi à parte os 10 get_post que uma run nova faria na conta de carrosséis.

#### Verificações (eu mesmo, depois do subagente)
- `pnpm -r typecheck` verde.
- `pnpm -r test` verde: shared 227, extension 589, daemon 475, mcp 90 (1381).
- `pnpm -r build` verde.
- Nenhum handle, nome ou caminho de usuário no diff.

#### Desvios
- T2 não chega a "nenhum get_post" em contas com reels fora da grade: ali a grade não tem a informação. O ganho foi parar a grade cedo e deixar o get_post como a exceção medida.
- O teto pelo perfil não aparece nas runs /viral, porque o fetch.py passa `maxScrolls` (2 por post + 10). Vale para o `list_posts` do MCP e está coberto por testes.

#### Em aberto
- Ler os reels fora da grade sem um page_view por reel: abrir um reel da aba Reels e andar pelas setas do modal. É uma ação nova da extensão e precisa de sonda ao vivo e de seletores.
- Downloads correm na mesma fila da leitura (~4 min na 3.3), embora não usem a aba. Poderiam correr em paralelo.
- O fetch.py completa no máximo 10 reels sem data por conta. Numa conta como a de carrosséis (21 fora da grade), 11 ficam sem data e sem vídeo.

#### Para o usuário
- Ritmo novo da leitura: rajadas (rolagens a ~0,6 s com paradas de ~2,5 s; páginas a ~2,2 s com paradas de ~5 s) e pausa longa de 1% (8 a 60 s). Tudo ajustável em `config.json` (`governor.classes.page_view|list_scroll.burst|longPause`).
- A run de validação está em `runs/2026-12-22-t29-validation/` no video-script (descartável).

### 2026-12-22 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Reli o diff: limits.ts com rajadas (burst) e pausa longa própria da leitura, tetos sem mudança desde 929a515; extension/pause.ts só navegação e rolagem mais curtas (digitação igual); posts.ts com espera de 3 s depois da rolagem (10 s só antes de declarar a lista parada), 2 passos de roda na grade, teto de rolagens do kind reels pela razão posts/reels do perfil e a regra que encerra o complemento quando a página inteira é mais velha que os esperados que faltam (pk menor, fixados fora). Ações, disjuntor e chamada direta intactos.
- Rodei eu mesmo: pnpm -r typecheck ok; pnpm -r test verde (shared 227, extension 589, daemon 475, mcp 90); pnpm -r build ok.
- Medição do subcoordenador: o mesmo fetch da run da 3.3 caiu de 41,1 min (18,7 parados no teto) para 2,9 min, sem nenhuma espera de orçamento.
- Aceita; fica em review para o usuário. Commit local separado.

---
status: review
priority: P1
estimate: M
depends_on: [session-2.3]
---
# Sessão 2.5 — Views de reels no get_post

## Objetivo
get_post traz as views de cada reel: as que list_posts já gravou vêm do banco com a data da leitura (viewsReadAt), e com views: true os reels sem views (ou velhas) são completados numa visita à aba Reels de cada dono, agrupada por dono e com rolagem limitada, dentro do governador e sem risco extra para a conta.

## Contexto
Decidido com o usuário ao fim da 2.3: get_post já concilia com list_posts (o banco guarda o play_count da aba Reels e nunca o apaga); falta a data das views e um jeito de completar as que faltam. Ler @docs/tools.md (get_post, tipo post, tipo posts), @packages/daemon/src/jobs/post.ts e @packages/daemon/src/jobs/posts.ts (rolagem da aba Reels, orçamento, TAB_HIDDEN, WRONG_PAGE).

## Tarefas
- [x] **T1 — Data das views.** Migração com posts.views_read_at (gravada quando uma leitura traz play_count); post_get e get_post devolvem viewsReadAt.
- [x] **T2 — Parâmetro views.** get_post views: true (padrão false); exige a aba visível só quando há reel a completar; o resto da resposta não muda.
- [x] **T3 — Busca na aba Reels do dono.** No job post, um estágio por dono: abre /<handle>/reels/ uma vez, rola até achar os reels pedidos ou passar do pk mais velho (os ids crescem com o tempo), com teto de rolagens por dono e por job.
- [x] **T4 — Segurança.** Tudo pelo governador (page_view e list_scroll), disjuntor, pausa com TAB_HIDDEN; teto baixo e fixo de rolagens; resumo só com contagens.
- [x] **T5 — Reaproveitar o que o list_posts leu.** get_post não abre de novo um post que o list_posts (ou outra leitura) gravou há menos de 6 h: vem do banco, sem visita; a descrição da tool manda pedir muitos posts de um mesmo criador pelo list_posts.
- [x] **T6 — Testes, docs e conferência ao vivo.** Aba simulada; docs/tools.md; ao vivo, reels de um mesmo dono sem views no banco.

## Detalhes
### T1 — Data das views
- views_read_at = quando uma leitura trouxe play_count (ou view_count) não nulo; nunca apagada por leitura sem views.
### T2 — Parâmetro views
- Padrão false: nada muda no custo do get_post. Com true, só reels sem views (ou com views mais velhas que um limite, ex.: 24 h, com refresh) vão para a aba Reels.
- A aba precisa estar visível só nesse caso (rolagem); sem estar, TAB_HIDDEN só para essa parte e o resto da resposta vem.
### T3 — Busca na aba Reels do dono
- Agrupar por dono: N reels de um dono = **uma visita**, qualquer que seja N (50 posts do mesmo criador = uma ida à aba Reels dele, rolando até o mais velho pedido). Parar ao achar todos, ao passar do pk mais velho pedido (os ids crescem com o tempo), no fim da lista ou no teto.
- Reaproveitar a rolagem e as páginas do job posts (mesmas consultas e parsers).
### T5 — Reaproveitar o que o list_posts leu
- Hoje post_get dá status missing para um shortcode nunca consultado por get_post, e a tool abre o post mesmo que o list_posts o tenha lido agora. Passar a considerar fresco um post com posts.updated_at há menos de 6 h (o mesmo cache), com source cache; só os comentários de amostra faltam (commentsRead false), e eles só são lidos com refresh.
- 200 posts de um criador = list_posts (2 ou 3 páginas e ~80 rolagens), nunca 200 get_post (200 páginas abertas pela URL, o padrão mais parecido com robô).
### T4 — Segurança (anti-bloqueio)
- Toda navegação é page_view e toda rolagem é list_scroll, pelo governador (orçamentos por hora e por dia, pausa humana, descanso entre blocos) e pelo disjuntor; nenhum contorno.
- Teto de rolagens proporcional ao pedido, como o maxScrolls do list_posts (≈ 2 por página esperada de reels até o mais velho pedido, mais uma folga pequena; teto absoluto 100 por job), nunca fixo baixo a ponto de exigir várias visitas. O limite duro é o orçamento list_scroll do governador (por hora e por dia): se acabar no meio, o job espera (waiting) ou devolve o que achou com o motivo (budget), sem insistir nem abrir a aba de novo.
- Rolagem como pessoa (a do job posts: passos, pausas, aba visível); nada de rolagem em segundo plano.
- Qualquer sinal de bloqueio (HTTP 429, tela "tente mais tarde", checkpoint) abre o disjuntor e o job pausa.
- Log e resumo só com contagens.

## Fora do escopo
- Chamada direta (sessão 2.6).
- Views de posts que não são reels.

## Pronto quando
- Testes verdes; get_post views: true de 2+ reels de um mesmo dono sem views no banco traz as views numa só visita à aba Reels, dentro do teto, conferido ao vivo; ig_limits mostra só o uso esperado.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude (subcoordenador, em andamento)

Notas de andamento (a entrada final vem no fim da sessão).

- Status in-progress. Implementação de T1 a T5 (mais testes e docs/tools.md) entregue a um subagente com o desenho abaixo; eu reviso tarefa por tarefa e faço a conferência ao vivo.
- Desenho: migração 7 com `posts.views_read_at` (gravada quando a leitura traz play_count ou view_count; nunca apagada; sem backfill: o que veio antes fica null = data desconhecida). `get_post` ganha `views` (padrão false). Com `views: true` vão para a aba Reels os reels sem views; com `views: true` e `refresh: true`, também os de views com mais de 24 h (ou data desconhecida). Job `post` com params `{ shortcodes (a ler por /p/), views? (shortcodes cujas views completar), viewsMaxAgeMs? }`; depois das leituras, um estágio de views que resolve no banco quais são reels (clips) que ainda precisam, agrupa por dono e faz uma visita por dono a `/<handle>/reels/`, rolando com a mecânica do job `posts` até achar todos, passar do pk mais velho pedido (pk comparado como BigInt; fixados ignorados), o fim da lista ou o teto. Teto por dono estimado pelos pks da 1ª página (2 rolagens por 5 reels até o mais velho pedido, mais 4; sem estimativa, 6), teto absoluto 100 por job. Só os reels pedidos são gravados. Aba visível exigida pela tool só quando há reel a completar; sem ela, a parte das views fica de fora com dica TAB_HIDDEN e o resto vem.
- T5: `post_get` considera fresco o post sem consulta (ou com consulta velha) cujo `posts.updated_at` tem menos de 6 h, desde que a linha tenha data (`taken_at`) e não seja carrossel sem filhos (o reel visto só na aba Reels e o carrossel da grade sem filhos continuam indo a /p/, para o get_post seguir completando carrosséis).
- Banco real (contagens): versão 6; 3 donos com 2 reels cada sem views no banco, todos com data, lidos há menos de 6 h (da busca da 2.4): candidatos para a conferência ao vivo.

### 2026-12-19 — Claude (subcoordenador)

Sessão concluída: T1 a T6 marcadas, status review. **Nada commitado** (o coordenador commita depois da revisão dele). As notas de andamento acima têm o desenho.

#### O que foi feito
- **T1:** migração 7 (`posts.views_read_at`, sem backfill); `upsertPost` grava a data quando a leitura traz `play_count` ou `view_count` (`combined_view_count` sozinho não conta) e nunca a apaga; `viewsReadAt` em `post_get` (`PostDetail`) e na saída de `get_post` (ISO).
- **T2:** `get_post` com `views` (padrão false: nada muda). Com true, a tool manda ao job a lista de views (os que vão ser lidos e podem ser reel, e os reels do banco sem views; com `refresh`, também os de views com mais de 24 h ou sem data, `VIEWS_MAX_AGE_MS`). Aba visível exigida só com a lista não vazia; sem ela, a parte das views fica de fora com a dica `TAB_HIDDEN` e o resto vem. `coveringJob` também confere as views. Job `post` com params `{ shortcodes (0 a 30), views? (1 a 30), viewsMaxAgeMs? }`; o formato antigo vale.
- **T3/T4:** novo `packages/daemon/src/jobs/post-views.ts`: estágio das views depois das leituras por /p/; plano do banco (reel clips sem views, agrupado por dono), uma visita por dono a `/<handle>/reels/` e uma rolagem por passo, com a mesma rolagem do job `posts` (refatorado: `openList`/`scrollList` exportados de `posts.ts`, comportamento e testes dele iguais). Para por `covered`, `passed` (pk não fixado menor que o menor pk pedido ainda não achado, BigInt), `end`, `budget` (teto) ou `stalled`. Teto por dono estimado pelos pks da 1ª página (`ceil(reels/5)*2 + 4`; sem estimativa, 6) e teto absoluto 100 por job (`VIEWS_MAX_SCROLLS`). Tudo por `navigate`/`scroll` (governador e disjuntor); orçamento do dia ou `LOCAL_CAP` encerra o estágio sem reabrir a aba, o da hora espera; `scroll` escondido = pausa `TAB_HIDDEN`. Grava só os reels pedidos. Resumo com bloco `views` só de contagens.
- **T5:** `post_get` trata como fresco o post gravado há menos de 6 h por outra leitura (list_posts, busca) se tem data e não é carrossel sem filhos (`code` null, `readAt` = `updated_at`, `commentsRead` false salvo consulta antiga do mesmo post que os leu). Descrição da tool: muitos posts de um criador pelo `list_posts`, nunca por muitos `get_post`; `views: true` descrito.
- **T6:** testes novos `packages/daemon/test/post-views.test.ts` (migração, regra da data, fresco pelo banco, estágio: 1ª página sem rolagem, achado rolando, `passed` com fixado velho no topo, `end`, teto, dois donos, pulados, `viewsMaxAgeMs`, orçamento do dia e da hora, `TAB_HIDDEN`, params) e em `packages/mcp/test/post.test.ts` (7 casos de views); `fake-ig-tab.ts` com pk e dono por reel; `docs/tools.md` (get_post e tipo `post`).

#### Decisões
- `refresh` é o que faz views velhas (mais de 24 h, ou sem data) contarem; sem ele, só os reels sem views vão à aba Reels (leitura do "ex.: 24 h, com refresh" dos Detalhes, a que menos visita).
- Sem backfill de `views_read_at`: a data das views de antes da migração é desconhecida (null), e não a de `updated_at`, que pode ser de uma leitura sem views.
- T5 com a guarda de completude (data e carrossel completo) para o `get_post` continuar completando carrosséis da grade e reels vistos só na aba Reels.
- Implementação por um subagente; revisei o diff inteiro (migração, Store, `post_get`, job, estágio, refatoração do `posts.ts`, tool, docs) e rodei as checagens.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` limpos; `pnpm -r test`: shared 197, extension 400, daemon 293, mcp 82 = 972 (eram 951).
- Busca no diff por números longos (ids reais), URLs do Instagram com handle e caminhos com usuário: nada. Fixtures só inventados.
- **Ao vivo** (banco real copiado antes para o scratchpad; `pnpm daemon` rodou a migração 7 no banco real, agora na versão 7; extensão não mudou, sem `deploy:win`; Chrome do insta-scrapper já aberto, aba visível na página inicial; tool pelo MCP compilado por stdio): 2 reels de um mesmo dono sem views no banco (com data, gravados pela busca há menos de 6 h). `get_post` sem `views`: os 2 do banco (`source` cache, T5), sem job, views null. `get_post` com `views: true`: job só de views, 7,8 s, resumo `requested` 2, `owners` 1, `visits` 1, `found` 2, `scrolls` 2 (teto estimado 10), `pages` 4, `stops.covered` 1; resposta com `views` e `viewsReadAt` nos 2. No banco, só esses 2 posts mudaram (play_count e `views_read_at` gravados, legenda e data mantidas). Auditoria do job: 1 `page_view` e 2 `list_scroll`, nada mais. `ig_limits` antes/depois: `page_view` hora 12 → 13, `list_scroll` hora 7 → 9, `direct_call` 0; disjuntor fechado. O mesmo pedido de novo: do banco, sem job. Depois a aba voltou à página inicial (mais 1 `page_view`) e parei o daemon desta sessão.

#### Próximos passos (fora do escopo)
- Reel que a aba Reels não trouxe (fora da aba, além do teto) volta a ser procurado a cada `views: true`: não há registro de "procurado e não achado". Se incomodar, guardar a última busca por reel e esperar um prazo.
- Com o T5, um post lido por /p/ há muito tempo volta a ficar fresco quando outra leitura (o estágio das views, `list_posts`) mexe em `updated_at`: a legenda é a da leitura antiga. Aceitável (as métricas vêm da leitura nova), mas pode virar uma data por grupo de campos.
- O estágio das views não tem teste próprio de `WRONG_PAGE` nem de página trocada (usa o `scrollList` do job posts, que tem).

#### Para o usuário
1. O banco local está na versão 7 (`posts.views_read_at`); a cópia de antes está em /tmp/claude-1000/s/598680732727/scratchpad/s25/db-backup/insta.db.
2. Conferir a regra: views com mais de 24 h só são refeitas com `refresh: true` (sem ele, `views: true` só busca os reels sem views).

### 2026-12-19 — Claude (coordenador da execução)

#### Revisão do coordenador (aceita; fica em review)
- Li o diff do núcleo: estágio das views (post-views.ts: um dono = uma visita à aba Reels, parada em covered/passed/end/budget/stalled, teto por dono estimado pela 1ª página e teto absoluto por job, recusa de orçamento encerra sem reabrir a aba), job post com views e viewsMaxAgeMs, migração 7 (views_read_at, gravada só com play_count ou view_count e nunca apagada), post_get com o fresco por outra leitura (T5) e a tool get_post (views, TAB_HIDDEN só para essa parte, dicas).
- Reexecutei: pnpm -r build e pnpm -r typecheck limpos; pnpm -r test verde (shared 197, extensão 400, daemon 293, mcp 82 = 972).
- Banco real (só contagens): versão 7; 2 posts com views_read_at, os do teste ao vivo.
- Procurei no diff e nos arquivos novos os 550 shortcodes, ids e handles do banco real: nenhum aparece (só uma palavra comum que já estava nos docs).
- Para o usuário confirmar: views velhas (mais de 24 h) só são relidas com refresh: true.

### 2026-12-19 — Claude (coordenador da execução)

#### Decisão (19/12/2026)
- Confirmada a regra: views mais velhas que 24 h só são relidas com views: true e refresh: true (o caminho com menos visitas).

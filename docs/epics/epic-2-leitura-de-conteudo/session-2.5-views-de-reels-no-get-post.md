---
status: todo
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
- [ ] **T1 — Data das views.** Migração com posts.views_read_at (gravada quando uma leitura traz play_count); post_get e get_post devolvem viewsReadAt.
- [ ] **T2 — Parâmetro views.** get_post views: true (padrão false); exige a aba visível só quando há reel a completar; o resto da resposta não muda.
- [ ] **T3 — Busca na aba Reels do dono.** No job post, um estágio por dono: abre /<handle>/reels/ uma vez, rola até achar os reels pedidos ou passar do pk mais velho (os ids crescem com o tempo), com teto de rolagens por dono e por job.
- [ ] **T4 — Segurança.** Tudo pelo governador (page_view e list_scroll), disjuntor, pausa com TAB_HIDDEN; teto baixo e fixo de rolagens; resumo só com contagens.
- [ ] **T5 — Reaproveitar o que o list_posts leu.** get_post não abre de novo um post que o list_posts (ou outra leitura) gravou há menos de 6 h: vem do banco, sem visita; a descrição da tool manda pedir muitos posts de um mesmo criador pelo list_posts.
- [ ] **T6 — Testes, docs e conferência ao vivo.** Aba simulada; docs/tools.md; ao vivo, reels de um mesmo dono sem views no banco.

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

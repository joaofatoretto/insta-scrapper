---
status: done
priority: P1
estimate: M
depends_on: [session-2.1]
done_at: 2026-12-19T16:23:59-03:00
---
# Sessão 2.2 — Posts de uma conta

## Objetivo
list_posts lista os reels, os posts do feed (carrosséis e imagens) ou ambos de uma conta, até um limite, rolando a página como pessoa e guardando cada post normalizado.

## Contexto
Equivale a `ig-reels` e `ig-posts` do video-script, que usam a linha de base de cada criador para achar os posts acima da média.

## Tarefas
- [x] **T1 — Modelo Post.** Mesmos campos do map_ig do video-script: tipo, legenda, hashtags, menções, data, duração, views, curtidas, comentários, música, mídia, fixado, parceria paga.
- [x] **T2 — Aba de reels.** Rola /reels/ capturando as páginas de clips; para no limite, no fim ou no orçamento.
- [x] **T3 — Grade de posts.** Rola o perfil capturando o feed; ignora fixados quando pedido.
- [x] **T4 — Tool list_posts.** kind reels|posts|all, limit, since; vira job quando passa de uma tela; resposta com contagens e os campos pedidos.

## Detalhes
### T1 — Modelo Post
- Conferir campo a campo com `map_ig` em `../video-script/scripts/fetch.py`.
### T2 — Aba de reels
- Views (play count) vêm da aba de reels; registrar quando faltar.
### T3 — Grade de posts
- Carrosséis com todos os filhos quando a resposta trouxer; senão marcar para `get_post`.
### T4 — Tool list_posts
- Parar por `limit`, fim da lista, `since` ou orçamento; a parada vem no resumo.

## Fora do escopo
- Download de mídia (épico 3).

## Pronto quando
- Testes verdes.
- `list_posts` de uma conta real traz 30 reels com views, curtidas, comentários e legenda, comparáveis ao que o Apify trazia.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Subcoordenador da sessão (execução autônoma). Desenho meu; implementação em duas partes por dois subagentes (A: T1, migração 4 e o método `scroll`; B: job `posts`, `posts_list` e a tool `list_posts`); revisão independente (só leitura) por um terceiro; correções pelo implementador B; li o diff, rodei as checagens e fiz a conferência ao vivo eu mesmo. **T1 marcada; T2, T3 e T4 implementadas e testadas, mas não marcadas: falta a conferência ao vivo da rolagem (30 reels), que precisa da aba do Instagram visível. Status: blocked.**

#### O que foi feito
- **T1 — Modelo Post.** Conferido campo a campo com `map_ig`, `pick` e `_music_ig` do video-script: o `Post` já trazia tudo (tipo, legenda, hashtags, menções, data, duração, views, curtidas, comentários, compartilhamentos, música, mídia, fixado, parceria paga). Novo `packages/shared/src/ig/post-view.ts`: `postTypeOf` (reel/carousel/image como o map_ig), `viewsOf` (play_count, senão view_count, senão combined_view_count) e `childrenMissing` (carrossel a completar por `get_post`). Migração 4: `posts` ganha hashtags, mentions, video_duration, music, is_pinned, is_paid_partnership, combined_view_count, reshare_count e carousel_count, com COALESCE (hashtags e menções só mudam quando a legenda vem). Store: `postsByIds`, `jobPosts`; carrossel sem `carousel_media` não sobrescreve mais as linhas de mídia (bug antigo achado na revisão).
- **Rolagem humana (base do T2 e do T3).** Método novo `scroll` { target: profile_grid | profile_reels, steps 1–3 }: no daemon pede `list_scroll` ao governador antes de chegar à extensão (alvo na auditoria = o tipo de lista, nunca a URL); no service worker, aba como o navigate, desafio = sinal + BLOCKED, BUSY, página certa (`WRONG_PAGE` sem rolar nem contar), guarda local `list_scroll`; no content script, passos de 700 a 1000 px com `scrollBy` suave e pausas humanas, resposta { moved, atBottom, visible, steps }. Sem clique, tecla ou seletor.
- **T2 e T3 — job `posts`** (`packages/daemon/src/jobs/posts.ts`): um passo = uma página. kind posts: perfil → grade; all: perfil → grade → aba Reels (complemento: views dos reels); reels: perfil → aba Reels → grade (complemento: legenda, data, duração e música, porque a aba Reels não traz). Coleta na ordem dono → fixado/skip_pinned → since (fixado velho só é pulado) → limit; o complemento só regrava os já coletados (job_items = o resultado, na ordem). Paradas: limit, end, since, budget (maxScrolls; recusa do dia ou LOCAL_CAP; a do teto por hora espera como todo job), stalled (3 rolagens vazias com a aba visível), not_found/unavailable/private; a parada vem no resumo, só com números e códigos. Aba escondida = pausa `TAB_HIDDEN` na hora; página trocada = reabre a aba do estágio e segue sem contar duas vezes.
- **T4 — tool `list_posts`** (`packages/mcp/src/posts-tool.ts`) e método `posts_list` (só o banco): handle (@, handle ou URL), kind, limit (1–200, padrão 30), since (data ou ISO), skip_pinned, fields, offset, refresh, wait_s. Sempre um job; reaproveita job igual ativo; job igual terminado há menos de 6 h responde do banco; confere ig_status antes (inclusive aba visível); devolve contagens, os posts com os campos pedidos (legenda só quando pedida e cortada; nenhuma URL de CDN), parcial enquanto o job roda, paginação por offset e corte em 8000 caracteres, aviso de não confiável e dicas (views ausentes, carrosséis para `get_post`, parada).
- **Docs:** `docs/tools.md` (list_posts, tipo posts, posts_list, scroll, TAB_HIDDEN, WRONG_PAGE), `docs/arquitetura.md` (scroll), `docs/endpoints.md` (o que o job supõe e o que foi visto ao vivo).

#### Decisões e desvios
- Reels: views da aba Reels, legenda e data da grade, juntadas no banco pelo id (as duas formas trazem o mesmo id). Reel fora da grade fica sem legenda e data (contado em `undated`).
- `pinned` na resposta = o fixado da lista principal (guardado no cursor); `posts.is_pinned` no banco é o da última forma lida (documentado).
- Com kind reels e since, os reels que a grade não mostrou antes de since são tratados como mais velhos e saem do resultado.
- Teto de rolagens por hora: o job espera (waiting) e continua; só o teto do dia ou o da extensão terminam com 'budget' (assim um refresh não refaz do zero).
- A tool recusa com `TAB_HIDDEN` quando a aba não está visível (a rolagem não funciona nela; visto ao vivo), sem gastar navegação.
- Sem chamada direta (`direct_call`), como combinado.

#### Evidência
- Na raiz, depois da última mudança: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 830 verdes (shared 178, extension 353, daemon 243, mcp 56); eram 741.
- Revisão independente: sem bloqueante; 2 importantes (since no kind reels incluía reels velhos sem data; `pinned` mostrava o da outra aba) e 6 menores (teto por hora terminava o job; estágio fechava por orçamento sem ler o que já tinha chegado; `scroll` não conferia a página; dica de job pausado; tool começava job com a aba escondida; e o bug de carrossel no Store). Todos corrigidos, com testes. Fica de fora (menor, igual ao `get_profile`): a busca de job igual olha só os 100 jobs mais novos.
- **Ao vivo (Chrome do usuário, só leitura, tudo pelo governador; a janela do Chrome ficou escondida o tempo todo, `ig_status` `visible: false` de 04:52 a 05:28 UTC):** banco copiado para o scratchpad antes da migração; o banco real subiu da v3 para a v4. Daemon reiniciado antes de cada `deploy:win`; extensão recarregada pelo daemon.
  - Sonda do `scroll` num perfil público grande: `navigate` e as primeiras páginas da grade e da aba Reels chegaram; as 6 rolagens voltaram `moved: 0`, `visible: false`, e nenhuma página seguinte chegou. Daí a pausa/recusa `TAB_HIDDEN`.
  - `list_posts` pelo MCP compilado (stdio), kind reels, limit 30: recusa `TAB_HIDDEN` em 47 ms, sem job.
  - Job `posts` pelo `/rpc` (kind reels, limit 30), partindo da página inicial: perfil, aba Reels por clique (SPA), 17 reels coletados (12 da 1ª página e 5 de uma página que a própria aba pediu sem rolar), todos com views, curtidas e comentários; 6 com legenda e data (do banco); na 1ª rolagem, pausa `TAB_HIDDEN` em 19 s; job cancelado. Na 1ª tentativa, com a aba já no mesmo perfil e o content script recém-recarregado, o perfil não veio (cache do Relay, buffer vazio): `PROFILE_UNAVAILABLE` (ver follow-ups).
  - Auditoria do período: 7 `page_view` e 7 `list_scroll`, todos `action_granted` e `action_completed` ok. A aba voltou à página em que estava (conferido) e o daemon foi parado.
- **Falta (Pronto quando, item 2):** `list_posts` de 30 reels com views, curtidas, comentários e legenda, com a aba visível.
- Repositório público: busca nos 48 arquivos novos ou alterados pelo handle usado ao vivo, os handles e ids das contas e perfis do banco, `/home/`, `C:\Users`, domínios de CDN e hex de 64: nada (só o nome do próprio site).

#### Próximos passos (follow-ups)
- Conferência ao vivo com a aba visível: `list_posts` kind reels limit 30 (e um kind posts com skip_pinned e since), conferindo que o `scrollBy` suave dispara as páginas seguintes, o tempo por página e a parada; depois marcar T2, T3 e T4 e anotar em `docs/endpoints.md` o que ainda está "a conferir ao vivo".
- Perfil não achado quando a aba já está no mesmo perfil e o content script foi recarregado (cache do Relay): navegar com `location` (carga do zero) uma vez antes de dar `PROFILE_UNAVAILABLE`; vale para os jobs `posts` e `profile` (precisa do `navigate` aceitar o modo vindo do daemon, já previsto na 1.6).
- Duração e música dos reels só vêm da grade (a aba Reels não traz); um reel fora da grade fica sem elas: `get_post` (2.3) completa.
- Busca de job igual em `list_posts` e `get_profile` só olha os 100 jobs mais novos (`job_list` sem filtro de tipo).

#### Para o usuário
1. Para a conferência que falta: deixe a janela do Chrome do Instagram visível (não minimizada nem coberta por outras janelas), rode `pnpm daemon` e chame `list_posts` com um perfil público grande, kind reels, limit 30 (ou peça ao coordenador). A extensão no Chrome já está na versão desta sessão e o banco local na versão 4.
2. O MCP que está rodando no Claude Code é anterior a esta sessão: reinicie a sessão (ou o servidor `insta`) para ver a tool `list_posts`.
3. Nada mudou nas contas: nenhuma mensagem, seguida, curtida ou comentário; 7 navegações e 7 rolagens, todas pelo governador.

### 2026-12-19 — Claude

Conferência ao vivo que faltava (subcoordenador), depois que o usuário trouxe a janela do Chrome para a frente. T2, T3 e T4 marcadas; status review.

#### Evidência ao vivo
- `ig_status` antes de começar: extensão conectada, aba aberta, logada, `visible: true`, disjuntor fechado. Daemon novo no ar (mesma extensão já instalada; banco na v4).
- `list_posts` pelo MCP compilado (stdio), perfil público grande, kind reels, limit 30:
  - 1ª chamada devolveu do cache o job da tentativa anterior que tinha terminado em `PROFILE_UNAVAILABLE` (ver follow-up abaixo); repetida com `refresh: true`.
  - Com `refresh`: respondeu em 49 s com `source: partial` (30 coletados, 16 mostrados no limite de 8000 caracteres) e o job em `waiting` por `PACING` do governador; voltou sozinho e terminou em cerca de 4 min no total.
  - Resumo do job: collected 30, reels 30, withViews 30, withCaption 30, undated 0, childrenMissing 0, warnings 0, pages 12, scrolls 9 (de 24), stop `limit`, complementStop `covered`.
  - Lido de volta pela tool (cache, sem tocar no Instagram, 70 e 62 ms; offset 0 e 17): 30 reels distintos, todos com views (play count), curtidas, comentários, legenda, data, duração e música; nenhum fixado. Comparável ao que o Apify trazia (views, curtidas, comentários, legenda, duração, música).
- Rolagem: na aba Reels (3 rolagens) e na grade (6 rolagens, complemento), o `scrollBy` suave disparou as páginas seguintes com a aba visível.
- Auditoria do job: 3 `page_view` (perfil, aba Reels, volta à grade) e 9 `list_scroll` (3 `profile_reels`, 6 `profile_grid`), todos `action_granted` e `action_completed` ok; 1 `action_denied` de `list_scroll` (`PACING`, o job esperou). Disjuntor fechado o tempo todo.
- Log do daemon e auditoria sem o handle usado. A aba voltou à página em que estava (conferido) e o daemon foi parado.
- Não exercitado ao vivo: kind posts com `skip_pinned` e `since` (cobertos pelos testes).

#### Follow-up novo
- `list_posts` usa como cache (6 h) um job igual que terminou em `unavailable` (`PROFILE_UNAVAILABLE`): esse resultado é transitório e não deveria valer como cache (hoje é preciso `refresh`). Os follow-ups da entrada anterior continuam valendo.

### 2026-12-19 — Claude

Correção pedida na revisão do coordenador: o cache de 6 h da `list_posts` só responde de um job terminado com resultado de verdade. `findJob` (`packages/mcp/src/posts-tool.ts`) pede também o resumo no `job_list` e pula, como cache, o job cujo resumo traz `PROFILE_UNAVAILABLE` (transitório: estado da aba, como o cache do Relay depois de recarregar a extensão) ou parou por `budget` ou `stalled`, na coleta ou no complemento; um mais velho bom com os mesmos parâmetros ainda serve, e `NOT_FOUND` e `PRIVATE` continuam valendo (constantes `POSTS_TRANSIENT_CODES`, `POSTS_TRANSIENT_STOPS` e a função `cacheableSummary`, com o porquê no código). Testes novos: job terminado com `PROFILE_UNAVAILABLE` não é reaproveitado e outro começa; job parado por orçamento não é reaproveitado (o teste antigo que esperava o cache nesse caso foi reescrito); job normal continua vindo do cache, também quando o mais novo é transitório; e os casos de `cacheableSummary`. `docs/tools.md` atualizado. Na raiz: build e typecheck ok; `pnpm -r test` 833 verdes (shared 178, extension 353, daemon 243, mcp 59). Sem nova conferência ao vivo; status continua review.

### 2026-12-19 — Claude (coordenador da execução 3)

#### Revisão do coordenador
- Li o que mudou: rolagem humana de ponta a ponta (`scroll` no daemon conta um `list_scroll` no governador; a extensão confere a guarda local, recusa em desafio de segurança, em página errada e com outra rolagem em andamento; só `scrollBy` suave de 700 a 1000 px, sem clique, tecla ou seletor), job `posts` por estágios (grade, aba Reels e o complemento), migração 4, `posts_list` e a tool `list_posts`.
- Devolvi a sessão uma vez: o cache de 6 h do `list_posts` reaproveitava um job terminado sem resultado de verdade (`PROFILE_UNAVAILABLE`, visto ao vivo). Agora só serve como cache um job com resumo sem código ou parada transitórios (`cacheableSummary`), com testes.
- Rodei de novo na raiz depois da correção: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 833 verdes (shared 178, extension 353, daemon 243, mcp 59).
- Conferi o banco real só leitura: versão 4; o job `posts` da checagem ao vivo está `done`, e a auditoria dele tem 3 `page_view` e 9 `list_scroll` concedidos e completados, mais 1 `list_scroll` negado por `PACING` (o job esperou). O job do teste com a janela escondida ficou `cancelled` depois de pausar com `TAB_HIDDEN`. Bate com o relatado.
- Busca no diff e nos arquivos novos por `/home/`, `C:\Users` e domínios de CDN: nada além da frase do registro.
- Bloqueio de antes resolvido: o usuário pôs a janela do Chrome na frente e autorizou deixar a aba usada ativa.
- Aceita por mim para esta execução; continua em `review`. Commit local.

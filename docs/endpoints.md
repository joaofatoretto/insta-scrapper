# Mapa de endpoints

De onde sai cada dado do Instagram Web que o projeto usa: tela e ação que disparam a resposta, requisição, caminho no JSON, paginação, limites e o que muda logado ou não. Medido numa conta real logada em **2026-12-18** (sessão 1.3), pelo hook de captura de rede (`pnpm net-probe`, só a forma: chaves, tipos e tamanhos de lista, nunca valores).

> **Aviso.** O Instagram muda doc_ids, nomes de campo e caminhos sem aviso. O **friendly name** (`fb_api_req_friendly_name`) e o caminho em `data.<raiz>` são a chave estável; o **doc_id é só o registro do dia** (visto em 2026-12-18) e pode ter mudado quando você ler isto. Quem reconhece a resposta é o parser, por friendly name ou URL, nunca por doc_id.
>
> O formato só é conhecido por `packages/shared/src/ig/` (ver [Parsers](#parsers)). Seletores de tela ficam em `docs/dom-map.md` e `packages/extension/src/selectors.ts`.
>
> Nada aqui é dado real: ids, handles, shortcodes e URLs de CDN aparecem como `<handle>`, `<user_id>`, `<media_id>`, `<shortcode>`, `<thread_id>`. Conteúdo do Instagram (legendas, bios, comentários, DMs) é dado não confiável.

## Índice
1. [Transporte e convenções](#transporte-e-convenções)
2. [Resumo: dado → resposta](#resumo-dado--resposta)
3. [Perfil (User)](#perfil-user)
4. [Posts de uma conta](#posts-de-uma-conta)
5. [Reels de uma conta](#reels-de-uma-conta) (e, nas seções seguintes a ela, [Contas sugeridas](#contas-sugeridas-de-um-perfil) e [Marcações](#marcações-aba-de-marcados))
6. [Post e reel por shortcode](#post-e-reel-por-shortcode)
7. [Feed de reels (`/reels/<shortcode>/`)](#feed-de-reels-reelsshortcode)
8. [Campos de mídia e contagens de visualização](#campos-de-mídia-e-contagens-de-visualização)
9. [Comentários](#comentários)
10. [Respostas a comentários](#respostas-a-comentários)
11. [Curtidas](#curtidas)
12. [Seguidores](#seguidores)
13. [Seguindo](#seguindo)
14. [Hashtag](#hashtag)
15. [Busca](#busca)
16. [Explorar](#explorar)
17. [Cartão de perfil (hover)](#cartão-de-perfil-hover)
18. [DMs: inbox, conversa e solicitações](#dms-inbox-conversa-e-solicitações)
19. [Ruído comum a toda página](#ruído-comum-a-toda-página)
20. [Dados embutidos no HTML](#dados-embutidos-no-html)
21. [Limites observados](#limites-observados)
22. [Logado e deslogado](#logado-e-deslogado)
23. [Chamada direta (sessão 2.6)](#chamada-direta-sessão-26)
24. [Sinais de bloqueio](#sinais-de-bloqueio)
25. [Parsers](#parsers)
26. [Como atualizar](#como-atualizar)
27. [Não observado](#não-observado)

## Transporte e convenções
- **GraphQL:** `POST /api/graphql` (quase tudo) ou `POST /graphql/query` (feed `PolarisFeedTimelineRootV2Query`, anúncios de reels `PolarisClipsAdsPoolQuery`). Corpo `application/x-www-form-urlencoded` com `av, dpr, fb_api_caller_class, fb_api_req_friendly_name, server_timestamps, variables` (JSON), `doc_id` e tokens de sessão (`fb_dtsg`, `lsd`, `jazoest`, campos `__*`). O hook lê o doc_id e o friendly name (header `x-fb-friendly-name` e corpo).
- **Envelope GraphQL:** `{ data: {...}, extensions: { is_final, server_metadata: { request_start_time_ms, time_at_flush_ms } } }`. Todas as respostas vistas são JSON simples (sem ndjson, sem prefixo `for (;;);`).
- **REST:** `GET /api/v1/...` (comentários, respostas, seguidores, seguindo, explorar) e `POST /api/v1/friendships/show_many/`. Resposta com `status: "ok"`.
- **Ids:** `pk` e `id` são strings numéricas (`<user_id>`, `<media_id>`). Exceções vistas: `user.pk` e `user_id` em comentários podem vir como inteiro **ou** string, e `caption.user.pk` como inteiro. Parsers devem aceitar os dois e normalizar para string.
- **Data pelo id:** o `pk` da mídia (parte do `id` antes do `_<dono>`) carrega a hora de criação: `pk >> 23` são os milissegundos desde 1314220021721 (Unix ms). Medido em 2.580 reels com data real: metade acerta no minuto, 90% erram menos de 30 min, 95% menos de 1 dia; post agendado pode errar por dias. Em 2026-12-22 (posts do banco com data real): 296 carrosséis, 95% erram menos de 1 min; 107 imagens, 90% menos de 5 min e 95% menos de ~3 h. Serve só de estimativa para o reel sem `taken_at` (aba Reels) e para qualquer post da aba de marcados (sessão 4.4), sempre marcada como estimada (`takenAtEstimated`, `posted_at_estimated`); nunca vai para o banco. Código: `packages/shared/src/ig/post-id.ts`.
- **Datas:** `taken_at`, `created_at` e similares são inteiros (epoch; unidade não registrada na sondagem, conferir na fixture). Em DMs, `timestamp_ms` é **string** em milissegundos.
- **Abreviações nas tabelas:** `conn` = `data.xdt_api__v1__feed__user_timeline_graphql_connection`; `clips` = `data.fetch__XDTUserDict.clips_connection`; `web_info` = `xdt_api__v1__media__shortcode__web_info`; `[]` = lista; `{...}` = objeto. Campo `null` num lugar e objeto noutro é comum: todo campo é opcional para o parser.
- **Variáveis:** só os **nomes** foram registrados; os valores não (exceto onde escrito). A captura também só leva os nomes, com uma exceção: o id da conta das consultas de [contas sugeridas](#contas-sugeridas-de-um-perfil) e de [marcações](#marcações-aba-de-marcados) (`targetId`, sessão 4.4). Variável marcada "(inferido)" não foi vista na requisição.
- Nenhum handle aparece em caminho de API capturado: o handle só está na URL da página.

## Resumo: dado → resposta

| Dado | Tela e ação | Resposta (friendly name ou URL) | doc_id (2026-12-18) | Parser |
|---|---|---|---|---|
| Perfil (User) | abrir `/<handle>/` | `PolarisProfilePageContentQuery` | 29442174885450179 | `parseProfilePage` |
| Posts de uma conta, 1ª página | abrir `/<handle>/` | `PolarisProfilePostsQuery` | 29697783906507096 | `parseUserTimeline` |
| Posts, páginas seguintes | rolar a grade | `PolarisProfilePostsTabContentQuery_connection` | 29362587573390434 | `parseUserTimeline` |
| Reels de uma conta, 1ª página | clicar na aba Reels (`/<handle>/reels/`) | `PolarisProfileReelsTabContentQuery` | 29591637413831202 | `parseUserClips` |
| Reels, páginas seguintes | rolar a aba | `PolarisProfileReelsTabContentQuery_connection` | 30449546781305106 | `parseUserClips` |
| Contas sugeridas a partir de um perfil | abrir `/<handle>/` (vem sozinha, sem rolar nem clicar) | `PolarisProfileSuggestedUsersWithPreloadableQuery` | 27929823133325729 (2026-12-22) | `parseSuggestedUsers` |
| Posts em que a conta foi marcada, 1ª página | abrir `/<handle>/tagged/` | `PolarisProfileTaggedTabContentQuery` | 29227352333627053 (2026-12-22) | `parseUserTagged` |
| Marcações, páginas seguintes | rolar a aba | `PolarisProfileTaggedTabContentQuery_connection` | 29637387365873304 (2026-12-22) | `parseUserTagged` |
| Post por shortcode (modal) | clicar num item da grade (URL vira `/p/<shortcode>/`) | `PolarisPostActionLoadPostQueryShortcodeQuery` | 29435611339423810 | `parseMediaInfo` |
| Post por shortcode (carga do zero) | `goto`/F5 em `/p/<shortcode>/` | **embutido no HTML**: `xdt_api__v1__media__shortcode__web_info` | n/a | `parseMediaInfo` |
| Reel por shortcode (carga do zero) | `goto`/F5 em `/reel/<shortcode>/` (vira `/reels/<shortcode>/`) | **embutido no HTML**: `xdt_api__v1__clips__home__connection_v2` | n/a | `parseClipsFeed` |
| Mais reels do feed de reels | rolar `/reels/<shortcode>/` | `PolarisClipsTabDesktopPaginationQuery` | 29513735508236584 | `parseClipsFeed` |
| Comentários, 1ª página (carga do zero) | `goto`/F5 em `/p/<shortcode>/` | **embutido no HTML**: `comments_media` (`PolarisPostCommentsContainerQuery`) | n/a | `parseCommentsMedia` |
| Comentários, páginas seguintes (carga do zero) | rolar a lista de comentários de `/p/<shortcode>/` | `PolarisPostCommentsPaginationQuery` | 29439494625679595 (2026-12-23) | `parseCommentsMedia` |
| Respostas (carga do zero) | botão "Ver 1 resposta" ou "Visualizar todas as N respostas…" em `/p/<shortcode>/` | `PolarisPostChildCommentsQuery` | 29378384245117695 (2026-12-23) | `parseCommentReplies` |
| Comentários (modal da grade) | abrir o post; botão "Carregar mais comentários" | `GET /api/v1/media/<media_id>/comments/` | n/a | `parseComments` |
| Respostas (modal da grade) | botão "Ver respostas (N)" | `GET /api/v1/media/<media_id>/comments/<comment_id>/child_comments/` | n/a | `parseChildComments` |
| Curtidas | a contagem ao lado do coração, ou "outras pessoas" (contagem oculta), em `/p/<shortcode>/`; link "N curtidas" no modal | `PolarisPostLikedByListDialogQuery` | 28992206833783970 | `parseLikers` |
| Seguidores | link "N seguidores" no perfil | `GET /api/v1/friendships/<user_id>/followers/` | n/a | `parseFriendships` |
| Seguindo | link "N seguindo" no perfil | `GET /api/v1/friendships/<user_id>/following/` | n/a | `parseFriendships` |
| Estado de seguir de uma página de usuários | automático a cada página de seguidores/seguindo | `POST /api/v1/friendships/show_many/` | n/a | sem parser |
| Hashtag | abrir `/explore/tags/<tag>/` (redireciona), ou clicar no item da hashtag nas sugestões da caixa (troca de rota da SPA, mesmo `pageId`; sessão 2.7) | `PolarisKeywordSearchExplorePageRelayQuery` | 29404914069173580 | `parseKeywordSearch` |
| Registro da busca nas pesquisas recentes da conta | clicar no item da hashtag nas sugestões da caixa (sessão 2.7) | `usePolarisRegisterInRecentSearchesMutation` | não registrado | sem parser |
| Hashtag, páginas seguintes | rolar | `PolarisKeywordSearchExplorePageRelayPaginationQuery` | 30789496420650397 | `parseKeywordSearch` |
| Busca por palavra (página de resultados) | `/explore/search/keyword/?q=<termo>` | mesmas duas acima | idem | `parseKeywordSearch` |
| Busca (caixa, sugestões ao digitar) | digitar na caixa "Pesquisar" | `PolarisSearchBoxRefetchableQuery` | 27706427925724183 | `parseTopSearch` |
| A tag existe (cabeçalho da hashtag) | toda página de resultados (`/explore/search/keyword/`) | `PolarisHashtagHeaderActionButtonsQuery` | 35337906325853853 | `parseHashtagHeader` |
| Buscas recentes | focar a caixa | `PolarisSearchNullStateQuery` | 38466302779627407 | sem parser |
| Explorar | abrir `/explore/` | `GET /api/v1/discover/topical_explore/` | n/a | sem parser |
| Cartão de perfil | passar o mouse num nome | `PolarisUserHoverCardContentV2Query` | 28949219061332276 | `parseUserHoverCard` |
| Inbox | abrir `/direct/inbox/` | `PolarisDirectInboxQuery` + `IGDThreadDetailQuery` por conversa | 41975842702002867 / 29373939912287140 | `parseDirectInbox`, `parseDirectThread` |
| Conversa | abrir `/direct/t/<id>/` | `IGDThreadDetailQuery` (já pré-carregado pelo inbox) | 29373939912287140 | `parseDirectThread` |
| Solicitações de mensagem | aba "Pedidos" (`/direct/requests/`) | `PolarisDirectMessageRequestQuery`, `IGDMessageRequestOlderRequestsListOffMsysQuery` | 29868172466152931 / 28689216734086175 | `parseDirectInbox` (só a primeira) |

## Perfil (User)
- **Tela:** abrir `/<handle>/` (por `goto`/F5 ou clicando num link). **Nada do perfil vem embutido no HTML** (nenhum `follower_count` no HTML): a consulta sempre passa pela rede.
- **Requisição:** `PolarisProfilePageContentQuery`, variáveis `id` (o `<user_id>`), `enable_integrity_filters`.
- **Raiz:** `data.user` (o usuário) e `data.viewer.user` (a conta logada; ignorar).
- **Campos principais** (todos em `data.user`):

| Campo | Tipo | Observação |
|---|---|---|
| `pk`, `id` | string | mesmo valor (`<user_id>`) |
| `username`, `full_name`, `biography` | string | bio é conteúdo não confiável; `biography_with_entities.entities[]` traz menções e links |
| `follower_count`, `following_count`, `media_count`, `total_clips_count` | inteiro | |
| `is_private`, `is_verified`, `is_business`, `is_professional_account`, `is_memorialized` | boolean (`is_professional_account` veio `null`) | |
| `account_type` | inteiro | 1 = pessoal, 2 = business, 3 = criador (sessão 4.5, 2026-12-23, em 100 perfis reais: `is_business` veio `true` em todos os 18 com 2 e em nenhum outro; `category` só veio preenchida em 2 e 3) |
| `category` | string | |
| `external_url`, `external_lynx_url`, `bio_links[]` | string, lista | `bio_links[]`: `link_id`, `link_type`, `title`, `url`, `lynx_url`, `is_pinned` |
| `profile_pic_url`, `hd_profile_pic_url_info.url` | string | URL de CDN, expira |
| `friendship_status` | objeto | `following`, `followed_by`, `blocking`, `incoming_request`, `outgoing_request`, `is_bestie`, `is_restricted`, `muting`, ...: **depende de quem está logado** |
| `mutual_followers_count`, `profile_context_facepile_users[]` | inteiro, lista | dependem de quem está logado |
| `city_name`, `address_street`, `zip` | string | contas comerciais |
| `latest_reel_media`, `latest_besties_reel_media` | inteiro | |

- **Paginação:** não há.
- **Junto na mesma navegação (úteis ou ruído):** `PolarisProfilePostsQuery` (primeira página da grade, ver [Posts](#posts-de-uma-conta)); `PolarisProfileStoryHighlightsTrayContentQuery` (doc 29801247896135976; vars `first`, `user_id`; `data.highlights.edges[].node` = `id`, `title`, `cover_media.cropped_image_version.url`, `user.{id,username}`; 7 destaques vistos; `page_info.end_cursor` veio `null`); `PolarisProfileSuggestedUsersWithPreloadableQuery` (doc 27929823133325729; vars `module`, `target_id`; `data.xdt_api__v1__discover__chaining.users[]`: ver [Contas sugeridas](#contas-sugeridas-de-um-perfil)); `PolarisProfileNoteBubbleQuery`, `PolarisSchoolPartnerProfileBadgeQuery`, `PolarisProfileDirectOrPartnershipInboxMessageEligibilityQuery` (ruído).
- **Logado/deslogado:** tudo observado logado. `friendship_status` e contagens de relação dependem do usuário logado.
- **Perfil inexistente (observado ao vivo em 2026-12-19):** pela sonda de rede (net-probe), a URL continua `/<handle>/`, não vem nenhuma `PolarisProfilePageContentQuery` nem perfil embutido no HTML; a página só baixa as consultas de fundo de sempre (notificações, contadores de DMs, bandeja de stories, a timeline do feed inicial). No mesmo dia, com a extensão nova, o detector de página indisponível achou o aviso numa interface pt-BR (`ig_status` com `pageNotice: "unavailable"`, e `get_profile` devolveu `NOT_FOUND`), sem registrar qual rótulo casou nem o elemento (ver `docs/dom-map.md`, "Página indisponível"). O job `profile` (sessão 2.1) espera a consulta do perfil por 20 s e, sem ela, pergunta à aba: com o aviso = `NOT_FOUND`; sem o aviso = `PROFILE_UNAVAILABLE`.
- **Privado e restrito por idade: não observados.** Perfil privado: espera-se `is_private: true` e, se a conta logada não segue (`friendship_status.following` diferente de `true`), nenhuma grade; o job grava o perfil com o código `PRIVATE` e não espera `PolarisProfilePostsQuery`. Restrição de idade, bloqueio pelo dono e outros casos em que a consulta do perfil não vem e não há o aviso caem em `PROFILE_UNAVAILABLE` (nenhum deles foi visto: conferir quando aparecer).

## Posts de uma conta
- **Tela e ação:** abrir `/<handle>/` (aba Publicações, a padrão) traz a primeira página; **rolar a grade com a roda do mouse** (passos de 700 a 1000 px a cada 2 a 3,5 s) traz as seguintes. 6 rolagens = 6 páginas. Voltar à aba Publicações pela SPA **não refaz** a consulta (cache do Relay).
- **Requisições:**

| Página | Friendly name (doc_id) | Variáveis |
|---|---|---|
| 1ª | `PolarisProfilePostsQuery` (29697783906507096) | `username`, `data{count, include_reel_media_seen_timestamp, include_relationship_info, latest_besties_reel_media, latest_reel_media}` |
| seguintes | `PolarisProfilePostsTabContentQuery_connection` (29362587573390434) | `after`, `before`, `first`, `last`, `username`, `data{...}` (igual), `include_multi_captions`, `pass_links_in_media_enabled`, `pass_product_tag_indicator_enabled` |

- **Raiz:** `data.xdt_api__v1__feed__user_timeline_graphql_connection`.
- **Itens:** `<raiz>.edges[].node` (uma mídia, ver [Campos de mídia](#campos-de-mídia-e-contagens-de-visualização)); `edges[].cursor` vem `null`; `node.__typename` é string.
- **Cursor:** `<raiz>.page_info.end_cursor` (string) e `has_next_page` (boolean); `has_previous_page` e `start_cursor` também vêm. A próxima página usa a variável **`after`** = `end_cursor` (variável do pedido da tela; valores não registrados).
- **Tamanho de página:** 12 itens nas duas consultas.
- **Particularidades:** `node.timeline_pinned_user_ids[]` indica fixados; `node.associated_clip_medias[]` (quando existe) carrega `play_count` do reel associado; `node.clips_metadata` é objeto em reels e `null` em posts comuns; `node.longform_clip_metadata.longform_media` traz `code`, `id`, `longform_title`, `video_duration`.
- **Logado/deslogado:** observado só logado. Conta privada não seguida: não observado.

## Reels de uma conta
- **Tela e ação:** em `/<handle>/`, clicar na aba **Reels** (`/<handle>/reels/`) traz a primeira página; rolar traz as seguintes, **uma página por rolagem**.
- **Requisições:** `PolarisProfileReelsTabContentQuery` (29591637413831202) na 1ª; `PolarisProfileReelsTabContentQuery_connection` (30449546781305106) nas seguintes. Nomes das variáveis não registrados; por analogia com a grade, o cursor entra em `after` (inferido).
- **Raiz:** `data.fetch__XDTUserDict.clips_connection`.
- **Itens:** `clips_connection.edges[].node.media` (mídia). `edges[].cursor` vem `null`.
- **Cursor:** `clips_connection.page_info.end_cursor` e `has_next_page`.
- **Tamanho de página:** 12 itens na 1ª; 5 nas seguintes (valores vistos).
- **Contagem de visualizações:** `media.play_count` (inteiro). `view_count` e `combined_view_count` vêm `null` aqui.
- **Logado/deslogado:** só logado observado.
- **O que o job `posts` (sessão 2.2) supõe e ainda não foi observado (a conferir ao vivo):**
  - a rolagem por `scrollBy` (método `scroll`, passos de 700 a 1000 px) dispara as páginas seguintes da grade e da aba Reels como a roda do mouse;
  - a aba Reels, como a grade, vai do mais novo ao mais velho com os fixados no topo (o complemento para quando o último coletado não fixado aparece);
  - na aba Reels, só os itens `media_type` 2 aparecem (todo item é reel), e um reel com `is_in_profile_grid: false` não aparece na grade (fica sem data e legenda);
  - voltar de `/<handle>/reels/` para a aba Publicações pela SPA não refaz `PolarisProfilePostsQuery` (achada no buffer da mesma página);
  - depois de rolar a grade para baixo, o link da aba Reels sai da tela e o `navigate` usa `location` (carga do zero): não se sabe se a 1ª página da aba Reels então vem pela rede (`PolarisProfileReelsTabContentQuery`) ou embutida no HTML;
  - com a aba em segundo plano, `scroll` volta `visible: false` e `moved: 0` e nenhuma página chega (visto ao vivo em 2026-12-19; o job pausa com `TAB_HIDDEN`).
- **Visto ao vivo em 2026-12-19 (sessão 2.2, aba em segundo plano, perfil público grande):**
  - com a aba escondida (`ig_status` `visible: false`: a janela do Chrome estava atrás de outras), `navigate` funciona (por clique ou `location`) e as primeiras páginas chegam pela rede, mas `scroll` volta `moved: 0` em todos os pedidos e nenhuma página seguinte chega (3 rolagens na grade e 3 na aba Reels): a rolagem só funciona com a aba visível;
  - indo do perfil para `/<handle>/reels/`, o `navigate` clicou no link da aba (SPA) e veio `PolarisProfileReelsTabContentQuery` (12 itens, todos `media_type` 2, `product_type` `clips`, sem `caption`, `taken_at`, `video_duration` nem `clips_metadata`); logo depois, sem rolar, a própria página pediu uma `PolarisProfileReelsTabContentQuery_connection` (5 itens);
  - na 1ª página da grade, os reels (`product_type` `clips`) trazem `video_duration` numérico e `clips_metadata` com `original_sound_info`; carrosséis e fotos trazem os dois `null`;
  - com o content script recém-recarregado (`deploy:win`) e a aba já em `/<handle>/reels/`, ir para `/<handle>/` pela SPA não refez `PolarisProfilePageContentQuery` (cache do Relay) e o buffer novo estava vazio: o perfil não foi achado e o job terminou com `PROFILE_UNAVAILABLE` (vale também para o job `profile`); partindo de outra página, o perfil veio normalmente.

## Contas sugeridas de um perfil
Mapeado ao vivo em **2026-12-22** (sessão 4.4), em 6 perfis públicos de 28 mil a 470 mil seguidores.
- **Tela e ação:** abrir qualquer página do perfil (`/<handle>/`, `/<handle>/tagged/`). A página baixa a lista **sozinha**, junto com o perfil, para o carrossel de sugeridas: nada a rolar, nenhum clique (nem no botão de seguir, nem em "ver tudo").
- **Requisição:** `PolarisProfileSuggestedUsersWithPreloadableQuery`, variáveis `module`, `target_id`. Começa a poucos ms da `PolarisProfilePageContentQuery` (em qualquer ordem) e é a última a chegar (~1,5 s).
- **Raiz e itens:** `data.xdt_api__v1__discover__chaining.users[]`, na ordem do Instagram: de **76 a 80** contas em quatro perfis (de 38 mil a 330 mil seguidores) e **34** num de 470 mil. Lista única: sem cursor nem `page_info`. Na sonda de 2026-12-18 ela também veio com 0 itens (sem sugestões).
- **Campos de cada conta:** `pk`, `id`, `username`, `full_name`, `is_verified`, `is_private`, `profile_pic_url`, `hd_profile_pic_url_info.url`, `friendship_status` (os seis subcampos de sempre). **Não traz seguidores, bio nem categoria.** `social_context`, `supervision_info` e `live_broadcast_*` vieram `null`.
- **A resposta não diz de qual perfil é:** o id só está no pedido (`target_id`). Para estas consultas, e só estas (`NET_TARGET_VARIABLES` em `packages/shared/src/constants.ts`), o hook copia esse id numérico público para `targetId` na entrada capturada; quem lê (`findOfVisit` em `packages/daemon/src/jobs/capture.ts`) só aceita a resposta da conta visitada. Depois de um `deploy:win`, a página aberta segue com o hook antigo (sem `targetId`) até recarregar.
- **Particularidades:** trocar de aba no mesmo perfil (de `/<handle>/` para `/<handle>/tagged/`) refaz a consulta, com uma lista quase igual (78 e 79). Voltar a um perfil já visto no mesmo documento pode não refazê-la (cache do Relay).
- **Não observado:** a lista num perfil privado; um perfil que desligou as sugestões; o diálogo "ver tudo".

## Marcações (aba de marcados)
Mapeado ao vivo em **2026-12-22** (sessão 4.4), em 3 perfis públicos.
- **Tela e ação:** abrir `/<handle>/tagged/` (pelo link da aba ou direto pela URL: nos dois casos a 1ª página vem **pela rede**, nada embutido no HTML); rolar traz as seguintes. 3 rolagens de 2 passos trouxeram 4 páginas.
- **Requisições:** `PolarisProfileTaggedTabContentQuery` na 1ª (variáveis `count`, `user_id`); `PolarisProfileTaggedTabContentQuery_connection` nas seguintes (`after`, `before`, `count`, `first`, `last`, `user_id`). Na carga do zero vêm também `PolarisProfilePageContentQuery` e as contas sugeridas, mas **não** a grade (`PolarisProfilePostsQuery`).
- **Raiz e itens:** `data.xdt_api__v1__usertags__user_id__feed_connection.edges[].node` (uma mídia; `edges[].cursor` vem `null`), 12 por página, do mais novo ao mais velho (com pequenas inversões). O `user` do node é **quem postou**, não a conta marcada. Cursor: `page_info.end_cursor` e `has_next_page`.
- **O que falta em relação à grade:** `taken_at` (nenhum post traz data: usa-se a [data pelo id](#transporte-e-convenções)), contagem de visualização (`view_count` e `combined_view_count` vêm `null`; não há `play_count`), `video_versions`, `clips_metadata` e `usertags` no post (só nos filhos do carrossel, com `pk` e `id`). Os filhos vêm sem `original_width`/`original_height`. Traz legenda, curtidas, comentários, coautores e, em parte dos vídeos, `video_duration`.
- **A resposta não diz de qual conta é a lista:** `targetId` = o `user_id` do pedido, como nas sugeridas.
- **Não observado:** conta que esconde as marcações, conta privada seguida.

## Post e reel por shortcode
- **Dois caminhos para a mesma forma:**
  1. **Pela rede (modal da grade):** clicar num item da grade abre o modal e a URL vira `/p/<shortcode>/`. Dispara `PolarisPostActionLoadPostQueryShortcodeQuery` (doc 29435611339423810). Um reel aberto da grade do perfil também abre o modal `/p/<shortcode>/` com a **mesma consulta**. Variáveis não registradas.
  2. **Embutido no HTML (carga do zero):** `goto` ou F5 em `/p/<shortcode>/`: a mídia **não passa pela rede**, vem no HTML (ver [Dados embutidos](#dados-embutidos-no-html)). A forma é a mesma da resposta GraphQL.
- **Raiz:** `data.xdt_api__v1__media__shortcode__web_info.items[]`; **`items[0]`** é a mídia (lista de 1 item).
- **Campos:** os de [Campos de mídia](#campos-de-mídia-e-contagens-de-visualização), mais `owner` (`username`, `full_name`, `is_verified`, `is_private`, `profile_pic_url`) além de `user`; `carousel_media[]` (cada filho com `pk`, `id`, `media_type`, `image_versions2`, `video_versions`, `usertags`), `carousel_media_count`, `usertags.in[].user`, `coauthor_producers[]`, `location`, `clips_metadata`, `has_audio`, `accessibility_caption`.
- **Paginação:** não há. Os comentários vêm em outra chamada ([Comentários](#comentários)): ao abrir o post, a primeira página (`GET .../comments/?can_support_threading&permalink_enabled`) chega junto.
- **Atenção:** nas respostas vistas, `view_count` veio `null`, não houve `play_count` nem `video_duration`, e o item sondado era um carrossel. Contagem de visualização de um **reel** por esta consulta: não observada.
- **Visto ao vivo em 2026-12-19 (sessão 2.3, carga do zero de `/p/<sc>/` de uma imagem, um carrossel e um reel, e `/reels/<sc>/` do mesmo reel):** os três por `/p/<sc>/` trazem a mídia embutida (`PolarisPostRootQuery`), o reel também, **sem redirecionar**; nenhum comentário pela rede (a primeira página vem embutida, ver [Comentários](#comentários)). Reel por `/p/`: **sem `play_count` e sem `video_duration`**, `view_count` e `combined_view_count` `null`; traz `video_dash_manifest` (MPD, ~18 KB), `clips_metadata` e `reshare_count`. Por `/reels/<sc>/`: `view_count` `null` em todos os itens. **As views de um reel só vêm da aba Reels do perfil** (`play_count`). Carrossel: `carousel_media[]` completo (7 filhos no visto) e `carousel_media_count`; `reshare_count` `null`.
- **Duração pelo manifesto:** sem `video_duration`, o parser lê a duração de um vídeo do atributo `mediaPresentationDuration="PT…H…M…S"` do elemento `MPD` de `video_dash_manifest` (`dashDurationOf` em `packages/shared/src/ig/dash.ts`, só os primeiros 4 KB). **Conferido ao vivo em 2026-12-19** num reel aberto por `/p/<sc>/`: `mediaPresentationDuration="PT30.037333S"` deu 30.037 s, igual ao `video_duration` que a grade do perfil tinha gravado.
- **Logado/deslogado:** observado só logado (`has_liked` e `friendship_status` dependem de quem está logado). Chamada direta: ver [Chamada direta (sessão 2.6)](#chamada-direta-sessão-26).

## Feed de reels (`/reels/<shortcode>/`)
- **Tela:** `goto` ou F5 em `/reel/<shortcode>/` **redireciona para `/reels/<shortcode>/`** (feed vertical de reels, o reel pedido primeiro).
- **Primeiro lote:** **embutido no HTML**, raiz `data.xdt_api__v1__clips__home__connection_v2` (preloads `PolarisClipsTabDesktopContainerQuery` e `...SeedMediaQuery`); 2 itens na carga observada.
- **Lotes seguintes:** `PolarisClipsTabDesktopPaginationQuery` (doc 29513735508236584), mesma raiz e mesma forma; 13 itens por lote visto. Junto vem `PolarisClipsAdsPoolQuery` (doc 40678618108420449, `POST /graphql/query`, anúncios, ruído). A resposta de paginação traz `extensions.all_video_dash_prefetch_representations[]` (prefetch do player, ruído).
- **Itens:** `edges[].node.media` (mídia); aqui `edges[].cursor` vem **string** (na grade de perfil vem `null`).
- **Cursor:** `page_info.end_cursor`, `has_next_page`, `has_previous_page`, `start_cursor` (`null`). Variável que recebe o cursor: não registrada.
- **Contagem de visualizações:** `media.view_count` (número ou `null`); **não há `play_count`** neste feed. Também não há `video_duration`.
- **Campos próprios deste feed:** `media.user.{pk,id,username,full_name,is_verified,is_private,profile_pic_url,profile_pic_url_hd}`, `media.clips_metadata` (música e som original), `media.has_audio`, `media.video_dash_manifest`, `media.inventory_source` (distingue conteúdo de anúncio, valores não registrados).
- **Vídeo:** toca com o hook ativo (fonte `blob:`/MSE) com a aba visível; a URL baixável está em `media.video_versions[].url`.

## Campos de mídia e contagens de visualização
Uma "mídia" (post, reel, carrossel) tem quase sempre a mesma forma em todas as respostas acima. O parser normaliza para `Post`/`Media`.

| Campo | Caminho na mídia | Observação |
|---|---|---|
| id | `pk` (= `id`) | string |
| shortcode | `code` | string; é o que vai na URL |
| tipo | `media_type` (inteiro), `product_type` (string) | mapeamento dos valores não registrado; `product_type` distingue reel (clips) de post comum |
| data | `taken_at` | inteiro |
| legenda | `caption.text` | `caption` pode ser `null`; `caption.pk`, `caption.created_at` |
| curtidas | `like_count` | inteiro; `like_and_view_counts_disabled` (boolean) e `hidden_likes_string_variant` indicam contagem oculta (com o primeiro `true`, o `like_count` é 3, de enfeite: ver [Curtidas](#curtidas)) |
| comentários | `comment_count` | inteiro; `comments_disabled` costuma vir `null` |
| autor | `user.{pk,id,username,full_name,is_verified,is_private,profile_pic_url}` | em perfil: `owner_id.{id,pk}`; em shortcode também `owner` |
| co-autores | `coauthor_producers[].{pk,id,username,full_name,is_verified}` | |
| marcados | `usertags.in[].user.{pk,id,username,full_name}` | `usertags` pode ser `null` |
| imagem | `image_versions2.candidates[].{url,width,height}` | várias resoluções; URL de CDN expira |
| vídeo | `video_versions[].{url,type,width,height}`, `video_dash_manifest` | `null` em foto |
| carrossel | `carousel_media[]` (`pk`, `id`, `media_type`, `image_versions2`, `video_versions`), `carousel_media_count` | `carousel_media` é `null` fora de carrossel |
| dimensões | `original_width`, `original_height` | |
| áudio | `has_audio`, `clips_metadata.original_sound_info.{original_audio_title,ig_artist.username}`, `clips_metadata.music_info.music_asset_info.{title,display_artist}` | `clips_metadata` é `null` fora de reels |
| local | `location.{pk,name,lat,lng}` | `null` quando não há |
| acessibilidade | `accessibility_caption` | |
| parceria paga | `is_paid_partnership` | |
| estado do viewer | `has_liked` | depende de quem está logado |

**Contagem de visualizações varia por tela** (parser deve tentar na ordem e aceitar `null`):

| Resposta | Campo com a contagem | Notas |
|---|---|---|
| Aba de reels do perfil | `play_count` (inteiro) | `view_count` e `combined_view_count` vêm `null`; sem `video_duration` |
| Grade de posts do perfil | `view_count` (inteiro ou `null`), `combined_view_count` (inteiro ou `null`) | `video_duration` (número ou `null`); `associated_clip_medias[].play_count` |
| Feed de reels (embutido e paginação) | `view_count` (número ou `null`) | sem `play_count`, sem `video_duration` |
| Post por shortcode | `view_count` e `combined_view_count` `null`, também num reel (2026-12-19) | sem `play_count` nem `video_duration` (duração pelo manifesto DASH) |
| Busca por palavra/hashtag | `view_count` veio `null` | |
| Explorar | `play_count`, `ig_play_count`, `fb_play_count` (inteiros) | `video_duration` (número) |

**Arquivos de mídia no CDN (sessão 3.1, visto ao vivo em 20/12/2026):**
- **Vídeo progressivo com áudio:** as URLs de `video_versions` (o parser guarda a maior em `media.video_url`) são MP4 progressivos **com** a faixa de áudio: o ffprobe de um reel (720x1280) e de um filho de vídeo de carrossel (720x900) mostrou h264 + aac. O download usa essa versão; o `video_dash_manifest` (MPD, ~18 KB) só serve de reserva: o parser guarda a URL da maior `Representation` de vídeo (sem áudio) e da maior de áudio (`media.dash_video_url` e `media.dash_audio_url`, migração 8), para juntar com o ffmpeg quando não há progressiva ou ela vem sem áudio. `has_audio` `false` = vídeo mudo é o esperado (`posts.has_audio`).
- **Hosts:** `instagram.<pop>.fna.fbcdn.net` (também existe `*.cdninstagram.com`). O download aceita só https desses sufixos (`CDN_HOST_SUFFIXES`), segue redirect só para eles e manda só User-Agent genérico, `Accept` e `Accept-Encoding: identity` (mais `Range` na retomada): baixado sem cookie, 200 `video/mp4`. O CDN não vê a conta.
- **Expiração:** a query traz `_nc_*`, `oh` e `oe`; `oe` é a expiração em hexa (epoch em segundos; `cdnExpiry` em `packages/shared/src/media.ts`). Visto no banco em 19/12/2026: vídeo ~32–36 h depois da leitura, imagem ~4,4 dias. URL com `oe` até agora + 5 min não é pedida; 403/410 do CDN também conta como vencida (a releitura do criador traz URLs novas).

## Comentários
- **Tela e ação:** abrir o post (modal ou página). A primeira página chega com o post. **"Carregar mais comentários"** (botão com ícone de aria-label "Carregar mais comentários") pede as seguintes; **rolar dentro do modal não pagina**: é o botão.
- **Requisição:** `GET /api/v1/media/<media_id>/comments/`.

| Página | Parâmetros de query (nomes) |
|---|---|
| 1ª | `can_support_threading`, `permalink_enabled` |
| seguintes | `can_support_threading`, `min_id`, `sort_order` (valores não registrados) |

- **Itens:** `comments[]`; 15 por página (visto nas duas formas).
- **Cursor:** `next_min_id` (string) da resposta anterior vira o parâmetro **`min_id`**; `has_more_comments` (boolean) diz se há mais. `has_more_headload_comments` também vem.
- **Campos do comentário** (`comments[]`):

| Campo | Observação |
|---|---|
| `pk` | id do comentário (string) |
| `text` | conteúdo não confiável |
| `created_at`, `created_at_utc` | inteiros |
| `comment_like_count` | inteiro |
| `child_comment_count` | inteiro; quantas respostas existem |
| `user.{pk,id,username,full_name,is_verified,is_private,profile_pic_url}` | `user.pk`: inteiro ou string |
| `user_id` | inteiro ou string |
| `media_id` | string |
| `status`, `type`, `content_type` | |
| `has_liked_comment` | depende de quem está logado |
| `preview_child_comments[]` | prévia de respostas, mesma forma do comentário + `parent_comment_id`, `replied_to_comment_id` |
| `next_min_child_cursor`, `next_max_child_cursor`, `has_more_head_child_comments`, `has_more_tail_child_comments`, `num_head_child_comments`, `num_tail_child_comments` | usados para as respostas |

- **Topo da resposta:** `comments[]`, `comment_count`, `caption{...}` (a legenda como comentário, `caption.user.pk` é inteiro), `has_more_comments`, `next_min_id`, `status`, `threading_enabled`, `is_ranked`, `sort_options[]`, `filter_options[]`; a página de `min_id` também traz `sort_order`. O resto (`quick_response_emojis[]`, `ai_topic_filters[]`, ...) é ruído.
- **Logado/deslogado:** só logado observado.
- **Forma embutida (carga do zero de `/p/<sc>/`, vista em 2026-12-19):** a primeira página (15 comentários) vem no HTML, preload `PolarisPostCommentsContainerQuery`, raiz `data.comments_media` = `{ id (`POLARIS_<pk>` da mídia), user{id}, comments_connection{ edges[].node{ pk, id, text, created_at, comment_like_count, child_comment_count, parent_comment_id, user{pk,id,username,is_verified,profile_pic_url}, is_pinned, is_liked_by_media_owner, ... }, page_info{end_cursor, has_next_page, ...} } }`; `edges[].cursor` `null`. Sem `full_name` nem `is_private` no autor, sem prévia de respostas. `comments_media.id` é `POLARIS_<pk>` (visto ao vivo em 2026-12-19; o job compara pelo pk). Parser: `parseCommentsMedia` (tipo `commentsMedia`, pela chave `comments_media` do embutido ou pelo friendly name).
- **Paginação da página `/p/<sc>/` (vista ao vivo em 2026-12-23, sessão 4.1):** ali a lista de comentários é um contêiner com rolagem própria, e **rolar pagina**: `PolarisPostCommentsPaginationQuery` (POST `/api/graphql`, doc 29439494625679595), 10 comentários por página, **a mesma raiz `data.comments_media`** da 1ª página, com o `id` da mídia: a resposta diz de que post é. Variáveis: `after` (= `end_cursor`), `first`, `media_id`, `sort_order`, `is_mobile_web`, `liked_by_author_badge_enabled`, `withStoryRing`. A última página pode vir vazia com `has_next_page` `false`. Uma lista curta demais para rolar pede a próxima página sozinha.
- **Ordem e total:** a ordem é a do Instagram (relevância), não a da data. O `comment_count` do post **conta as respostas**: num post de 221, a lista acabou em 121 comentários com 98 respostas declaradas (219); noutro de 96, em 44 e 49 (93). O Instagram pode entregar bem menos do que mostra: num post de 38, só 5 comentários e 1 resposta, igual numa segunda leitura (o motivo não aparece na resposta: ocultos, filtrados ou apagados).

## Respostas a comentários
- **Na página `/p/<sc>/` (vista ao vivo em 2026-12-23, sessão 4.1):** o botão sob o comentário diz "Ver 1 resposta" ou "Visualizar todas as N respostas…" e dispara `PolarisPostChildCommentsQuery` (POST `/api/graphql`, doc 29378384245117695). Raiz `data.fetch__XIGComment` = `{ id (o comentário de primeiro nível), child_comments_connection{ edges[].node (a forma do comentário da página, com `child_comment_count` `null` e `parent_comment_id` preenchido), page_info } }`. Variáveis: `parent_comment_id`, `after`, `before`, `first`, `last`, `with_story_ring`. 13 respostas vieram numa página só; a paginação (`has_next_page` `true`) não foi vista. Parser: `parseCommentReplies`. O que segue é a forma do modal.
- **Tela e ação:** botão **"Ver respostas (N)"** sob um comentário com `child_comment_count > 0`.
- **Requisição:** `GET /api/v1/media/<media_id>/comments/<comment_id>/child_comments/`, parâmetros `is_chronological`, `min_id`, `paging_direction` (valores não registrados).
- **Itens:** `child_comments[]` (uma resposta vista na sondagem). Cada item tem a forma do comentário, mais `child_comment_index`, `parent_comment_id`, `replied_to_comment_id`.
- **Cursor:** a resposta traz `has_more_head_child_comments` e `has_more_tail_child_comments` e **não traz campo de cursor próprio** no que foi visto. O valor de `min_id` vem, ao que tudo indica, de `comments[].next_min_child_cursor` do comentário pai (inferido, não conferido ao paginar).
- **Topo:** `parent_comment{...}` (o pai), `child_comment_count`, `child_comments[]`, `is_ranked_replies`, `status`.
- **Logado/deslogado:** só logado observado.

## Curtidas
- **Curtir e descurtir (sessão 6.1, visto ao vivo em 2026-12-23):** `usePolarisLikeMediaXIGLikeMutation` → `data.xig_media_like.media.{id, has_liked}`; `usePolarisLikeMediaXIGUnlikeMutation` → `data.xig_media_unlike`. Seguir e deixar de seguir: `usePolarisFollowMutation` → `data.xdt_create_friendship.friendship_status`; `usePolarisUnfollowMutation` → `data.xdt_destroy_friendship`. Quem as lê é `engagementOk`.
- **Tela e ação (página `/p/<sc>/` carregada do zero, vista ao vivo em 2026-12-23, sessão 4.2):** clicar na **contagem ao lado do coração** ou, quando o criador esconde a contagem, no link **"outras pessoas"** (`href` `/p/<sc>/liked_by/`): os dois abrem um **diálogo "Curtidas" sem mudar a URL**. No modal da grade (sessão 1.3), o link "N curtidas" (mesmo `href`). Quais elementos: [dom-map.md](dom-map.md).
- **Requisição:** `PolarisPostLikedByListDialogQuery` (POST `/api/graphql`, doc 28992206833783970, o mesmo de 2026-12-18); variáveis `media_id` e `show_story_rings`: **nenhum cursor nem tamanho de página**. Reaberto no mesmo documento, não foi visto se pede de novo.
- **Raiz:** `data.fetch__XDTMediaDict`: `id` (`<pk>_<dono>`: **a resposta diz de qual post é a lista**) e `likers_connection`.
- **Itens:** `likers_connection.edges[].node`: `pk`, `id`, `username`, `full_name`, `is_verified`, `profile_pic_url`, `hd_profile_pic_url_info.url`, `friendship_status{...}` (depende de quem está logado), `is_unpublished`; `edges[].latest_reel_media`. Sem `is_private` nem seguidores. `likers_connection.fb_like_count` vem `null`. O dono do post aparece se curtiu o próprio post.
- **Paginação: não há.** Não existe `page_info` nem cursor, o diálogo já vem com todas as linhas e **rolar até o fim não dispara nova chamada** (conferido em 2 posts).
- **Limite observado: até 100 contas.** 97 num post de ~180 mil curtidas, 100 num de 202, 99 num de 115. Abaixo disso a lista costuma vir inteira (69 de 69, 62 de 62, 27 de 27), mas nem sempre: 97 de 102 e 93 de 95, sem motivo na resposta. O job registra `truncated` em vez de supor lista completa.
- **Contagem oculta:** `like_and_view_counts_disabled` `true` na mídia, e o `like_count` vem **3**, um número de enfeite (nunca é a contagem). A lista ainda abre: 89 contas num post assim, sem nada que diga o total.
- **Logado/deslogado:** só logado observado.

## Seguidores
- **Tela e ação (vista ao vivo em 2026-12-23, sessão 4.3):** clicar no contador **"N seguidores"** do cabeçalho do perfil (`a[role=link]`, `href="#"`) abre um diálogo, sem mudar a URL; rolar o diálogo pede as páginas seguintes, uma por rolagem de um passo.
- **Requisição:** `GET /api/v1/friendships/<user_id>/followers/`: 1ª página com `count=12` e `search_surface=follow_list_page`; seguintes com `count`, `max_id` e `search_surface`. **O caminho diz de quem é a lista.** O diálogo tem uma caixa de busca, que usa o mesmo caminho com `query` (inferido): o job a ignora.
- **Itens:** `users[]`: `pk`, `pk_id`, `id`, `username`, `full_name`, `is_private`, `is_verified`, `profile_pic_url`, `profile_pic_id`, `latest_reel_media`, `fbid_v2`, `strong_id__`, `has_anonymous_profile_picture`, `account_badges`, `third_party_downloads_enabled`.
- **Topo:** `status`, `big_list`, `page_size`, `has_more`, `next_max_id`, `should_limit_list_of_followers`, `should_limit_list_of_followings`, `follow_ranking_token`, `show_spam_follow_request_tab`, `use_clickable_see_more` (veio `true`, e rolar bastou).
- **Estado de seguir:** cada página dispara `POST /api/v1/friendships/show_many/` com `friendship_statuses{<user_id>: {following, incoming_request, outgoing_request, is_bestie, is_feed_favorite, is_private, is_restricted, text_post_app_pre_following}}`. **As chaves do objeto são os ids numéricos** (mapa por chave, não lista). Também vem `status`, `status_code`.
- **Cursor:** `next_max_id` da resposta vira o `max_id` da seguinte. É uma **posição** ("12", "24"...), e a ordem muda um pouco entre dois pedidos: uma página pode repetir as últimas pessoas da anterior (240 linhas trouxeram 196 pessoas distintas), e alguém pode passar de uma página para outra. O job tira as repetidas e não supõe que a soma das páginas é a lista inteira.
- **Tamanho de página:** 12.
- **Limite observado:** em 2026-12-18, um perfil que a conta **não segue** veio com `should_limit_list_of_followers: true`, `has_more: false`, **45 usuários** e sem `next_max_id`. Em 2026-12-23, um perfil não seguido (uns 9 mil seguidores) veio igual, com **49** numa resposta só; outro não seguido (uns 30 mil) veio com `should_limit_list_of_followers: false` e paginou (2 páginas lidas), e um seguido (uns 20 mil) paginou por 20 páginas. O que decide não se sabe: o job registra o que a resposta disser (`limited`).
- **Logado/deslogado:** só logado observado.


## Seguindo
- **Tela e ação:** link **"N seguindo"** no perfil; abre um diálogo; **rolar o diálogo** pede as páginas seguintes.
- **Requisição:** `GET /api/v1/friendships/<user_id>/following/`: 1ª página com `count`; seguintes com `count` e `max_id`. Cada página dispara um `show_many` (ver acima).
- **Itens:** `users[]`, mesma forma de seguidores, mais `is_favorite`.
- **Topo:** igual ao de seguidores, mais `next_max_id` (string curta) e `hidden_following_account_count`.
- **Cursor:** `next_max_id` da resposta anterior vira o parâmetro **`max_id`**; `has_more` diz se há mais.
- **Tamanho de página:** **12**. `has_more: true`, `big_list: true`; 6 páginas observadas (1ª + 5 com `max_id`). Uma lista de 30 foi lida até o fim em 2026-12-23 (sessão 4.3): 3 páginas, `has_more: false` na última.
- **Logado/deslogado:** só logado observado. `hidden_following_account_count` sugere que parte da lista pode não aparecer (significado exato não verificado).

## Hashtag
- **Tela e ação:** abrir `/explore/tags/<tag>/` **redireciona para `/explore/search/keyword/?q=%23<tag>`**. A hashtag é, portanto, uma busca por palavra.
- **Requisições:** `PolarisKeywordSearchExplorePageRelayQuery` (29404914069173580) na 1ª; **rolando**, `PolarisKeywordSearchExplorePageRelayPaginationQuery` (30789496420650397), 3 páginas vistas. Mais `PolarisHashtagHeaderActionButtonsQuery` (35337906325853853; `data.fetch__XDTTagInfo.id` só traz o id da tag, serve ao botão de seguir hashtag). Variáveis do pedido da busca: não registradas.
- **Raiz:** `data.xdt_fbsearch__top_serp_graphql`.
- **Itens:** `edges[].node.items[]` — **cada `edge` é um grupo** de mídias (3 por edge, 8 edges por página visto, ou seja 24 mídias), com `edges[].node.rank_token`, `edges[].node.__typename`, `edges[].cursor` (string ou `null`). Cada item é uma mídia reduzida: `pk`, `id`, `code`, `media_type`, `product_type`, `taken_at`, `caption.text`, `like_count`, `comment_count`, `image_versions2`, `video_versions`, `carousel_media[]`, `carousel_media_count`, `user.{pk,id,username,full_name,is_verified,is_private,profile_pic_url}`, `organic_tracking_token`.
- **Cursor:** `xdt_fbsearch__top_serp_graphql.page_info.end_cursor` e `has_next_page`. Variável que recebe o cursor: não registrada.
- **Não há** contagem de visualização aqui (`view_count: null`), nem `owner`. A lista é "top" (ranqueada), não cronológica.
- **Logado/deslogado:** só logado observado.
- **Visto ao vivo em 2026-12-19 (sessão 2.4, interface pt-BR):**
  - O `navigate` não segue o redirecionamento de `/explore/tags/<tag>/` (dá `TIMEOUT`): o job `search` abre direto `/explore/search/keyword/?q=%23<tag>` (carga nova, método `location`).
  - A 1ª página veio **pela rede** (`PolarisKeywordSearchExplorePageRelayQuery`, não embutida no HTML): 8 edges x 3 itens = 24 mídias, `page_info { end_cursor, has_next_page }`. Rolando (`scroll` `search_results`, 2 passos de roda por pedido), uma `...PaginationQuery` de 24 mídias por rolagem.
  - Mídias **misturadas** na hashtag (`product_type` de `clips` a `carousel_container`; `carousel_media_count` inteiro ou `null`); `view_count` `null` em todas.
  - `PolarisHashtagHeaderActionButtonsQuery` vem com **toda** página de resultados: `data.fetch__XDTTagInfo` é `{ id }` (string) numa hashtag (`q=%23tag`) e `null` numa palavra comum. O job usa isso para separar a hashtag sem mídia que não existe (`HASHTAG_UNAVAILABLE`) de uma lista vazia (`EMPTY`); que uma hashtag inexistente, escondida ou bloqueada dê `null` é suposição (não observado).
  - Só a lista "top" (ranqueada): nenhuma lista de recentes apareceu na página.
- **Visto ao vivo em 2026-12-19 (sessão 2.7), chegando pela caixa:**
  - O clique no item da hashtag nas sugestões (`search_open` `link`) é uma **troca de rota da SPA**: a aba vai a `/explore/search/keyword/?q=%23<tag>` em ~110 ms com o **mesmo `pageId`** (sem carga nova). Depois dele chegam, nesta ordem: `PolarisHashtagHeaderActionButtonsQuery`, `usePolarisRegisterInRecentSearchesMutation` (a página registra a busca nas pesquisas recentes da conta, como numa busca de pessoa), `QuickPromotionSupportIGSchemaBatchFetchQuery` (ruído) e `PolarisKeywordSearchExplorePageRelayQuery` (a 1ª página).
  - **Cache do Relay:** o cabeçalho e a 1ª página já baixados no mesmo documento (a página de resultados daquela tag aberta antes, sem recarregar) podem vir do cache do Relay, sem pedido novo. Visto: o cabeçalho não foi pedido de novo e o job ficou com `tagFound` `null`. Numa tag aberta pela primeira vez no documento, `tagFound` veio `true`.

## Busca
Duas telas diferentes:

1. **Página de resultados por palavra** (`/explore/search/keyword/?q=<termo>`): igual a [Hashtag](#hashtag) (mesmas duas consultas, `parseKeywordSearch`).
2. **Caixa "Pesquisar"** (topo da página; o `input` é coberto por um `div[role=button]` que precisa do clique):
   - ao **focar**: `PolarisSearchNullStateQuery` (doc 38466302779627407) → `data.xig_recent_searches.recent_searches[]` com `user{...}`, `hashtag`, `keyword`, `place` (os três últimos `null` no que foi visto);
   - ao **digitar**: `PolarisSearchBoxRefetchableQuery` (doc 27706427925724183), uma chamada por tecla ou pausa → `data.xdt_api__v1__fbsearch__topsearch_connection`: `users[]` (5 vistos; cada um `{position, user{pk,id,username,full_name,is_verified,profile_pic_url,hd_profile_pic_url_info.url,search_social_context,search_social_context_snippet_type,unseen_count}}`), `hashtags[]`, `places[]` (**vazios** na sondagem: forma de hashtag e lugar **não observada**), `rank_token`, `see_more` (`null`), `inform_module` (`null`).
   - **Paginação:** não há na caixa.
- **Logado/deslogado:** só logado observado.
- **Visto ao vivo em 2026-12-19 (sessão 2.4, interface pt-BR), pelo método `search_type`:**
  - **Onde fica a caixa:** em `https://www.instagram.com/explore/` (um `input` visível); **não** há caixa na página de resultados `/explore/search/keyword/` (`search_type` responde `NO_SEARCH_BOX` lá). O clique cai no elemento que cobre o input, o foco vem do clique, e digitar 8 a 19 caracteres levou 2,6 a 4,5 s.
  - **Debounce:** a caixa não busca a cada tecla. Digitando 8 caracteres saíram 2 `PolarisSearchBoxRefetchableQuery`; a última começou ~250 ms **depois** da última tecla, as outras antes dela. A resposta do texto completo é, portanto, a com `startedAt` a partir da última tecla (o job aceita 50 ms de folga antes dela e, havendo várias, escolhe a que começou por último, não a que chegou por último). A mesma resposta pode não ser pedida de novo se a página já a tem (cache do Relay; não observado): o job trata como `SEARCH_UNAVAILABLE`, nunca usa a de um prefixo.
  - **Texto comum:** `users[]` com 5 itens, `hashtags[]` e `places[]` vazios, `see_more` `null`, `rank_token`. Cada item: `{ position (inteiro), user: { pk, id (strings), username, full_name, is_verified, profile_pic_url, hd_profile_pic_url_info.url, search_social_context (string), search_social_context_snippet_type (string), unseen_count, is_unpublished, ai_agent_owner_username (null), aigm_account_label_info { is_enabled, attribution_label_text }, live_broadcast_id (null), live_broadcast_visibility (null) } }`. Sem `is_private` nem contagens.
  - **Tipos de `search_social_context_snippet_type` vistos:** `typeahead_follow_count`, com o contexto `"<n> seguidores"` em pt-BR (vírgula decimal, `mil` = milhar, `mi` = milhão: `"12,3 mi seguidores"`, `"381 mil seguidores"`, `"7 mi seguidores"`): vira `followersApprox` (`parseApproxCount`, que também lê o inglês `"2.6M followers"`, `"381K followers"`); e `typeahead_mutual_followers`, `"Seguido por <outra conta> e mais 1 pessoas"` (sem número; **nomeia terceiros: nunca é guardado nem devolvido**). O texto de contexto em si nunca sai do parser.
  - **Texto começando com `#`:** `users[]` vazio e `hashtags[]` com 5 itens, cada um `{ position (inteiro), hashtag: { name (sem #), media_count (número), search_result_subtitle (ex.: "8,2 mi posts"), id } }`. **O `id` da hashtag é um número JSON** (cerca de 17 dígitos, acima de `Number.MAX_SAFE_INTEGER`: perde precisão no `JSON.parse`) e por isso não é lido; o nome é a chave.
  - **`places[]`** veio vazio em toda busca, também com um texto de lugar: a forma continua não observada (o parser só conta e avisa).
  - **Tipos de mídia por busca:** palavra comum = todas reels (`clips`); hashtag = misturadas (ver [Hashtag](#hashtag)). Por isso `kind` `posts` numa palavra costuma trazer poucas.
- **Visto ao vivo em 2026-12-19 (sessão 2.7), da caixa à página de resultados (`search_open`, ver `docs/dom-map.md`, "Busca"):**
  - **Texto com `#`:** a resposta da caixa para o texto **completo** pode não trazer a tag exata, só variantes dela (outras tags que começam igual), enquanto a resposta de um prefixo a trouxe; aí não há item da hashtag exata nas sugestões e o job vai pela URL. Quando a tag exata vem, o item dela leva à página de resultados (ver [Hashtag](#hashtag)).
  - **Texto comum:** `see_more` e `inform_module` vieram `null`, e a caixa não ofereceu nenhum link para a página de resultados do texto nem item "ver todos os resultados": não há gesto da caixa até `/explore/search/keyword/?q=<texto>`, e o job abre a URL.
  - **Enter na caixa** (keydown, keypress e keyup sintéticos; o input não fica num `form`) **não abriu nada**: a aba ficou em `/explore/` e nenhum pedido saiu.

## Explorar
- **Tela e ação:** item "Pesquisa" da navegação leva a `/explore/` (grade do explorar).
- **Requisição:** `GET /api/v1/discover/topical_explore/`.

| Página | Parâmetros de query (nomes) |
|---|---|
| 1ª | `is_nonpersonalized_explore`, `is_prefetch`, `module` |
| seguintes | `is_nonpersonalized_explore`, `is_prefetch`, `max_id`, `module`, `session_paging_token` |

- **Itens:** `sectional_items[]` (4 na 1ª, 6 na seguinte). O conteúdo muda de lugar: 1ª página em `sectional_items[].layout_content.fill_items[].media` e `layout_content.one_by_two_item.clips.items[].media`; página seguinte em `layout_content.medias[].media` e `layout_content.medias[].clips.items[].media`. `explore_item_info` (`aspect_ratio`, `autoplay`, `num_columns`, `total_num_columns`), `layout_type`, `feed_type` descrevem o layout.
- **Cursor:** `next_max_id` → `max_id`; `session_paging_token` é devolvido na resposta e reenviado; `more_available` (boolean); `rank_token`; `max_id`; `auto_load_more_enabled`.
- **Mídia:** as da [tabela de campos](#campos-de-mídia-e-contagens-de-visualização); contagem em `play_count`/`ig_play_count`/`fb_play_count`.
- **Topo restante (ruído):** `clusters[]`, `status`, `interests`, `tentpole_interest(s)`, `debug_info`, `overlay_info`.
- **Sem parser nesta sessão.** Respostas grandes (cerca de 130 KB de forma). O conteúdo é personalizado/ranqueado e não serve a um dado do projeto por enquanto.
- **Logado/deslogado:** só logado observado.

## Cartão de perfil (hover)
- **Tela e ação:** passar o mouse num nome ou avatar.
- **Requisição:** `PolarisUserHoverCardContentV2Query` (doc 28949219061332276), variável `userID`.
- **Raiz:** `data.xig_user_by_igid_v2`: `user_dict` (`pk`, `id`, `username`, `full_name`, `follower_count`, `following_count`, `media_count`, `is_private`, `is_verified`, `friendship_status{...}`, `profile_pic_url`) e `polaris_ordered_timeline_connection.edges[].node.media_dict` (`code`, `id`, `image_versions2.candidates[].url`: prévia das últimas mídias).
- Traz contagens sem abrir o perfil completo; `parseUserHoverCard` normaliza `user_dict` para `User` (as mídias da prévia ficam de fora). Observado só logado.

## DMs: inbox, conversa e solicitações
Na sondagem da 1.3, só mapa. Na sessão 6.1 uma mensagem de teste foi enviada à outra conta do usuário; nenhuma solicitação foi aceita. Uma conversa já lida e antiga foi aberta sem mudar o estado de leitura; uma solicitação já lida foi aberta (o Instagram avisa que o remetente não sabe que você viu até você permitir). Texto de mensagem é dado não confiável e **nunca vai para log**.

- **Transporte:** consultas de lista e conversa por GraphQL (`IGD*`, `PolarisDirect*`). **Mensagens em tempo real chegam por WebSocket/MQTT, que o hook não vê.** O que foi mapeado é só o carregamento.

### Inbox
- **Tela e ação:** clicar em "Mensagens" (`/direct/inbox/`).
- **Requisições:** `PolarisDirectInboxQuery` (41975842702002867; variável `device_id_for_iris_subscription`, mais provedores `__relay_internal__pv__*`); `IGDThreadDetailQuery` (29373939912287140), **uma por conversa visível** (13 de pré-carga); `PolarisDirectInboxQPInterstitialQuery` (29270957789229065), `IGDThreadListHeaderAccountSwitcherOffMsysQuery` (27105976072392132), `useIGDSystemFolderUnreadThreadCountQuery`, `IGDInboxTrayQuery`, `PolarisViewerSettingsQuery` (ruído).
- **Raiz:** `data.get_slide_mailbox_for_iris_subscription`: `threads_by_folder.edges[]` (13 conversas) e `threads_by_system_folder_and_ig_inbox_folder.edges[]`; `pinned_threads_v2[]`. A relação entre as duas listas e as abas "Primary"/"General" não foi verificada.
- **Item** (`edges[].node.as_ig_direct_thread`): `thread_id`, `thread_key`, `thread_fbid`, `id`, `thread_title`, `is_group`, `named`, `is_muted`, `is_pin`, `marked_as_unread`, `folder`, `system_folder`, `messaging_folder_tag`, `last_activity_timestamp_ms` (string), `users[]` (`id`, `username`, `full_name`, `is_verified`, `profile_pic_url`, `friendship_status`), `usersWithoutViewer[].id`, `viewer.id`, `viewer_id`, `slide_read_receipts[]` (`participant_fbid`, `watermark_timestamp_ms`), e a última mensagem em `slide_messages.edges[].node`.
- **Cursor:** `threads_by_folder.page_info.{end_cursor,has_next_page}` e, por conversa, `slide_messages.page_info`. Paginar a lista de conversas **não foi exercitado** (variável não registrada).
- **Visto de novo em 2026-12-23 (sessão 6.3), ao carregar a página:** tudo vem pela rede, nada embutido. As duas listas trouxeram as mesmas 14 conversas (`has_next_page` `false`: todas as da conta), com 1 a 5 mensagens cada, da mais nova à mais velha, e uma `IGDThreadDetailQuery` para cada uma das 14.
- **Mensagem na lista:** `sender_fbid` sem `sender` (na conversa, `sender.igid` é o id do Instagram). O `interop_messaging_user_fbid` de `users[]` diz de quem é; numa conversa a dois, o que sobra é a conta. `content.__typename`: `SlideMessageText`, `SlideMessageXMAContent` (post, story, link) ou `SlideMessageAdminText` (um aviso do Instagram, que mesmo assim traz um remetente).
- **Não lida:** `marked_as_unread`, ou o `watermark_timestamp_ms` da conta em `slide_read_receipts[]` antes de `last_activity_timestamp_ms`. O recibo da conta é o que não é de ninguém de `users[]`. Visto numa conversa não lida e em 13 lidas.
- **Qual campo é o da URL:** `/direct/t/<id>/` com o `id` da conversa (igual a `thread_fbid`, 15 a 17 dígitos; é o que `messages.thread_id` guarda). Visto ao vivo em 2026-12-23. O id da conversa **não está no DOM da lista** (cada conversa é um `div[role=button]` sem link).

### Conversa
- **Tela e ação:** abrir `/direct/t/<thread_id>/`. Ao abrir uma conversa já pré-carregada **não há consulta nova de conteúdo**: ele veio no `IGDThreadDetailQuery` do inbox. Só chegam `IGDInboxHeaderOffMsysQuery`, `IGDSafetyNoticeOpportunityQuery`, `PolarisViewerSettingsQuery` (ruído).
- **Raiz:** `data.get_slide_thread_nullable.as_ig_direct_thread`: campos de conversa como acima mais `admin_user_ids[]`, `pinned_messages[]`, `ig_thread_capabilities`, `reachability_status`, `thread_subtype`, `input_mode`.
- **Mensagens:** `slide_messages.edges[].node` (1 a 11 por resposta visto): `id`, `message_id`, `offline_threading_id`, `timestamp_ms` (string), `sender_fbid`, `sender.{id,igid,name,user_dict.{username,full_name,id}}`, `text_body` (string ou `null`), `content.{__typename,text_body,text_fragments[]}`, `content_type`, `igd_snippet`, `reactions[]` (`reaction`, `sender_fbid`, `reaction_timestamp_ms`), `msg_reactions[]`, `replied_to_message_id`, `is_pinned`, `is_reported`, `igd_is_forwarded`, `is_ai_generated`, `tombstone_reason`.
- **Mídia compartilhada** (post/reel enviado numa DM): `content.xma` (`target_url`, `target_id`, `title_text`, `caption_body_text`, `preview_image.url`, `preview_layout_type`, `cta_buttons[]`).
- **Cursor de mensagens:** `slide_messages.page_info.{end_cursor,has_next_page,has_previous_page,start_cursor}`; carregar mensagens mais antigas não foi exercitado.
- **Janela sobre o perfil (sessão 6.1):** o botão "Enviar mensagem" faz `POST /api/v1/direct_v2/create_group_thread/` (cria ou acha a conversa: `users[]`, `thread_v2_id`, `pending`, `has_reached_message_request_limit`, `last_non_sender_item_at`, `items[]`) e depois `IGDChatTabRootOffMsysQuery`, com a mesma raiz e forma da `IGDThreadDetailQuery`.
- **Dá para escrever?** `reachability_status` `"REACHABLE"` em toda conversa vista; o código do Instagram tem valores `UNREACHABLE_*`. `system_folder` `"INBOX"`; `has_reached_message_request_limit` `true` nunca visto.
- **Enviar (sessão 6.1, visto ao vivo em 2026-12-23):** `IGDirectTextSendMutation` → `data.xig_direct_text_send_with_slide_messaging_response.{message_id, timestamp_ms, id}`. É HTTP, então o hook vê. Numa falha, pelo código do Instagram, o campo vem `null` com `errors[]` (nunca visto).
- **Estado de leitura:** `useIGDMarkThreadAsReadMutation` sai ao abrir. `marked_as_unread`, `slide_read_receipts[]`. Na lista, o texto "Não lido" aparece no DOM.

### Solicitações de mensagem
- **Tela e ação:** aba **"Pedidos"** (`/direct/requests/`, título "Pedidos de contato"); botão "Solicitações ocultas" leva às ocultas. A visão padrão só mostra pedidos dos **últimos 30 dias** (texto "Os pedidos feitos há mais de 30 dias não são exibidos."); o botão **"Ver todos"** expande os antigos. Na lista expandida aparece um botão **"Delete all <N>"** (em inglês) que apaga todas as solicitações: nunca clicar sem decisão do usuário (ver `docs/dom-map.md`).
- **Requisições:** abrir a aba dispara `PolarisDirectMessageRequestQuery` (29868172466152931); **"Ver todos"** dispara `IGDMessageRequestOlderRequestsListOffMsysQuery` (28689216734086175); abrir uma solicitação (`/direct/t/<thread_id>/`) dispara `IGDThreadDetailQuery`.
- **Raízes:** `PolarisDirectMessageRequestQuery` → `data.get_slide_mailbox_for_iris_subscription` **ou** `data.spamMailbox` (as duas raízes apareceram, a chave varia), cada uma com `threads_by_folder.edges[]` (**vazio** na sondagem), `older_requests.edges[].node.id` (1 no principal, 0 no spam). `IGDMessageRequestOlderRequestsListOffMsysQuery` → `data.fetch__SlideMailbox.threads_by_folder.edges[]` (3 conversas), mesma forma de conversa do inbox, com `page_info`.
- **Cursor:** `threads_by_folder.page_info.{end_cursor,has_next_page}` (`end_cursor` veio `null` na consulta principal).
- Solicitação aberta: sem compositor; botões "Bloquear", "Excluir" e "Accept" (em inglês).

## Ruído comum a toda página
Dispara em qualquer navegação; **ignorar** (o filtro do parser/captura não deve tratar como dado):

| Friendly name ou URL | Para que serve |
|---|---|
| `PolarisFeedTimelineRootV2Query` (`POST /graphql/query`, 30119249694430012) | feed da home |
| `PolarisStoriesV3TrayContainerQuery` (38657722893875056) | bandeja de stories |
| `IGDBadgeCountOffMsysQuery` (28939180542359933), `IGDChatTabsJewelOffMsysQuery` (30197608969842732), `IGDOmniPickerNullStateListQuery` (27657376130569675) | contadores e atalhos de DM (não são o inbox; `IGDBadgeCount...` e `IGDChatTabsJewel...` trazem 13 `threads_by_folder.edges[]` do mailbox) |
| `QuickPromotionSupportIGSchemaBatchFetchQuery` (28419746257701880) | promoções internas |
| `PolarisAPIGetFrCookieQuery` (27399811883030165) | cookie |
| `IGScreenTimeService3SyncCallback_syncMutation` (28932187919723925) | tempo de tela |
| `logPolarisDirectImmersiveViewerExposureMutation` (29092924643669044) | log de exposição |
| `POST /api/v1/web/<seg>/<seg>/` (ex.: `/api/v1/web/fxcal/ig_sso_users/`, contas do aparelho) | telemetria e contas vinculadas |
| `PolarisProfileNoteBubbleQuery`, `PolarisSchoolPartnerProfileBadgeQuery`, `PolarisProfileDirectOrPartnershipInboxMessageEligibilityQuery`, `PolarisClipsAdsPoolQuery` | perfil e reels, ruído |

Palavras de caminho novas vistas (para o filtro de endpoints da captura): `fxcal`, `ig_sso_users`, `topical_explore`; `discover`, `show_many` e `child_comments` já estavam.

## Dados embutidos no HTML
Em **carga do zero** (`goto`, F5 ou abrir o link em aba nova) alguns dados **não passam pela rede**: vêm no HTML em `<script type="application/json">`, na estrutura `require[...].__bbox.require[...].__bbox.result.data`, com a **mesma forma** da resposta GraphQL equivalente. O hook de rede **não vê** isso; é preciso ler o HTML (ou navegar pela SPA, que sempre usa a rede).

| Página (carga do zero) | O que vem embutido | Raiz em `data` | Preloads |
|---|---|---|---|
| `/p/<shortcode>/` | a mídia | `xdt_api__v1__media__shortcode__web_info.items[0]` | `PolarisPostRootQuery` |
| `/p/<shortcode>/` | primeira página de comentários (sessão 2.3) | `comments_media` | `PolarisPostCommentsContainerQuery` |
| `/p/<shortcode>/` | grade de mídias relacionadas | `xdt_api__v1__profile_timeline` | `PolarisDesktopPostPageRelatedMediaGridQuery`; forma **não digerida** |
| `/reel/<shortcode>/` → `/reels/<shortcode>/` | primeiros reels do feed | `xdt_api__v1__clips__home__connection_v2` | `PolarisClipsTabDesktopContainerQuery`, `PolarisClipsTabDesktopSeedMediaQuery` |
| `/<handle>/` (perfil) | **nada** | n/a | n/a |

- No JSON embutido os números são do JS (inteiro ou decimal): trate `number` sem supor inteiro.
- **Navegação pela SPA** (clicar num link) **sempre** usa a rede: perfil, grade, modal de post, comentários.
- Consequência para captura: para ler um post ou reel por shortcode, ou se **navega pela SPA** (clicando num link da grade ou da busca) e captura `PolarisPostActionLoadPostQueryShortcodeQuery`, ou se **lê o HTML** da carga do zero. A chamada direta (sessão 2.6) refaz a consulta da SPA quando a página a fez no mesmo documento: ver [Chamada direta](#chamada-direta-sessão-26).

### Captura do embutido (sessão 1.6)
Desde a 1.6 o content script lê esses blocos e põe no **buffer da captura** uma entrada por dado reconhecível, com `kind: 'embedded'`, na mesma forma das respostas de rede: `net_responses`, `net_wait` (filtro `{ kind: 'embedded' }`, combinável com `friendlyName` e `path`) e a sonda tratam igual.

- **Forma da entrada:** `method: 'GET'`, `status: 200`, `url` = URL da **página** na carga (só origem e caminho, sem query nem fragmento), `friendlyName` = nome da consulta do preloader (`adp_<Consulta>RelayPreloader_...` → `PolarisPostRootQuery`, `PolarisClipsTabDesktopContainerQuery`...) quando casa com o padrão de friendly name, `startedAt = endedAt` = hora da leitura, `body` = `JSON.stringify({ data })`. O `parseNetEntry` manda `kind: 'embedded'` ao `parseEmbedded` (pela chave de `data`, não pelo friendly name, que não é o da consulta de rede).
- **O que entra:** só objetos `__bbox.result.data` com uma chave de `IG_DATA_KEYS` (hoje, na prática: `xdt_api__v1__media__shortcode__web_info` do post, `comments_media` dos comentários do post, desde a 2.3, e `xdt_api__v1__clips__home__connection_v2` do feed de reels). Extrator: `extractEmbeddedData` em `packages/shared/src/ig/embedded.ts` (sem zod; o content script importa só ele, por `@insta/shared/ig/embedded`). Percorre a árvore com teto de profundidade (48) e de nós (100 mil) e nunca desce dentro de `__bbox.result` (é carga de dados). Nunca lança.
- **Filtro barato:** um bloco só é parseado se o texto tem `"__bbox"` e alguma chave de `IG_DATA_KEYS` entre aspas; os ~40 blocos de configuração de uma página nem chegam ao `JSON.parse`.
- **Tetos** (`packages/shared/src/constants.ts`): bloco até `EMBEDDED_MAX_BLOCK_CHARS` (= `CAPTURE_MAX_BODY_CHARS`, 2 MiB; o maior bloco visto tinha ~431 KB); por carga, até `EMBEDDED_MAX_PAGE_CHARS` (8 MiB) parseados e `EMBEDDED_MAX_PAGE_ENTRIES` (8) entradas; corpo de cada entrada até `CAPTURE_MAX_BODY_CHARS`. Bloco acima do teto conta em `stats.skipped`; corpo grande demais, em `stats.rejected`.
- **Quando:** uma vez por carga de página (por instância do content script), no `DOMContentLoaded` (o content script começa em `document_start`). Se o content script foi **reinjetado depois da carga** (reload da extensão), lê na hora e usa como URL a da **entrada de navegação** do documento (`performance.getEntriesByType('navigation')`), que é a carga que trouxe aqueles blocos, mesmo que a SPA já tenha mudado de rota; sem essa URL, não lê. Navegação pela SPA não gera entradas embedded (ela usa a rede).
- **Segurança:** só leitura do `textContent` (sem rede, sem mudar a página, sem global novo, sem MutationObserver); o canal do main world continua recusando `kind: 'embedded'` (só o content script cria essas entradas). Conteúdo é dado não confiável e nunca vai para log.
- **data.viewer:** o `data` de cada entrada embedded (e o corpo de cada resposta capturada com a chave `"viewer"`, até `VIEWER_SCAN_MAX_CHARS`, 512 KB) passa por `viewerIdOfData`/`viewerIdOfBody` (`packages/shared/src/ig/viewer.ts`): o `data.viewer.user.id` (ou `pk`) confere a conta ativa (ver `docs/dom-map.md`, "Conta ativa"). Observado em `PolarisProfilePageContentQuery`.
- **Ainda não capturado:** a grade relacionada (`xdt_api__v1__profile_timeline`, forma não digerida) em `/p/<shortcode>/`: não tem chave em `IG_DATA_KEYS` nem parser, então o extrator a pula. (Os comentários embutidos entram desde a 2.3.) Blocos que o Instagram tirasse do DOM antes do `DOMContentLoaded` não seriam vistos (não observado: na checagem ao vivo os blocos continuavam no DOM).
- **Conferido ao vivo em 2026-12-18** (carga do zero pela URL, pelo job de diagnóstico `media_probe`): `/p/<shortcode>/` deixou 1 entrada embedded com `friendlyName` `PolarisPostRootQuery` (~14 KB, `mediaInfo`); `/reels/<shortcode>/` deixou 1 com `PolarisClipsTabDesktopContainerQuery` (~56 KB, `clipsFeed`, o reel pedido entre os itens). 6 posts e reels lidos pelo embutido, 0 avisos de formato, `stats.skipped` e `stats.rejected` em 0; `net_wait` com `{ kind: 'embedded' }` achou a entrada. O `PolarisClipsTabDesktopSeedMediaQuery` do reel não virou entrada (o data dele não tem chave de `IG_DATA_KEYS`).

## Limites observados

| Dado | Limite | Como aparece |
|---|---|---|
| Curtidas | até 100 por post, numa só resposta (97 num post com ~180 mil curtidas, 100 num de 202) | sem `page_info`; rolar o diálogo não pede mais; lista cortada |
| Seguidores | 12 por página, paginável; perfis não seguidos vieram cortados em 45 (2026-12-18) e 49 (2026-12-23), e outro não | `next_max_id` → `max_id`; o corte, com `should_limit_list_of_followers: true`, `has_more: false` e sem `next_max_id` |
| Seguindo | 12 por página; paginável | `has_more: true`, `next_max_id` → `max_id`; 6 páginas lidas |
| Comentários | 15 por página; paginável | botão "Carregar mais comentários"; `next_min_id` → `min_id` |
| Posts de uma conta | 12 por página | `end_cursor` → `after` |
| Reels de uma conta | 12 na 1ª, 5 nas seguintes | `end_cursor` |
| Hashtag e busca por palavra | 8 grupos de 3 mídias por página (24); 3 páginas lidas; uma página por rolagem de 2 passos (2026-12-19) | `end_cursor`; esgotamento não observado |
| Caixa de busca | 5 usuários (texto comum) ou 5 hashtags (texto com `#`) por consulta; 1 a 2 consultas por texto digitado (debounce) | sem paginação |
| Feed de reels | 13 por lote | `end_cursor` |

Fim real das listas (`has_next_page: false`) e profundidade máxima de paginação de posts, reels, hashtag e seguindo **não foram levadas ao fim** (ritmo humano, poucas páginas por tela). O teto de uma lista grande é desconhecido.

## Logado e deslogado
- **Tudo foi observado logado** (conta profissional; interface em pt-BR com alguns rótulos em inglês). **Deslogado não observado**: o Chrome recusou criar o contexto isolado (`Target.createBrowserContext: Not allowed`). Nada aqui afirma o que um visitante deslogado recebe.
- **Dependem de quem está logado** (não são propriedades do alvo): `friendship_status` em qualquer `User`, `has_liked`, `has_liked_comment`, `mutual_followers_count`, `profile_context_facepile_users[]`, o corte de seguidores (`should_limit_list_of_followers`) e tudo de DMs.
- **Exigem estar logado por natureza:** DMs (inbox, conversa, solicitações), buscas recentes, estado de seguir (`show_many`).
- Conta privada, conta que bloqueou o usuário logado, mídia removida e post com comentários desligados: **não observados**.
- **Perfil inexistente** (logado, 2026-12-19): sem `PolarisProfilePageContentQuery` e sem perfil embutido; só as consultas de fundo (notificações, DMs, stories, feed inicial). O aviso de página indisponível foi detectado na tela pela extensão (ver [Perfil](#perfil-user)).

## Chamada direta (sessão 2.6)
Sondagem só de forma (nomes, nunca valores), em 2026-12-19, com a extensão registrando os nomes do pedido em cada captura (`request` da entrada; a sonda `net-probe` agrupa em `requestHeaders`, `requestFields`, `requestVariables`). Nenhum pedido novo na sondagem: só navegação pelo governador.

**O que a página pede para um post:**
| Fluxo | Pedidos da página |
|---|---|
| Carga do zero de `/p/<sc>/` | nenhum: mídia e 1ª página de comentários embutidas no HTML |
| Abrir uma **imagem** da grade do perfil (clique, SPA, modal) | só `GET /api/v1/media/<id>/comments/?can_support_threading&permalink_enabled` (XHR); a mídia vem do cache do Relay (a grade já a trouxe) |
| Abrir um **carrossel** da grade (clique, SPA, modal) | `POST /api/graphql` `PolarisPostActionLoadPostQueryShortcodeQuery` (XHR) e o mesmo GET de comentários (XHR) |

- **`/api/v1/media/<pk>/info/` não apareceu** em nenhum desses fluxos: fica fora da lista branca (`DIRECT_CALL_KINDS`). Só entra se um dia for visto a página usar.
- Todos os pedidos de interesse da página saem por **XMLHttpRequest** (nenhum `fetch`); as consultas Polaris vão a `/api/graphql`, o feed a `/graphql/query`.
- **Cabeçalhos da página nas consultas GraphQL** (todas, inclusive a do post): `content-type`, `x-asbd-id`, `x-csrftoken`, `x-fb-entry-nonce`, `x-fb-friendly-name`, `x-fb-lsd`, `x-ig-app-id`, `x-ig-max-touch-points` (o feed soma `x-bloks-version-id` e `x-root-field-name`).
- **Campos do corpo** da consulta do post (urlencoded, nesta ordem): `av, __d, __user, __a, __req, __hs, dpr, __ccg, __rev, __s, __hsi, __dyn, __csr, __hsdp, __hblp, __sjsp, __comet_req, fb_dtsg, jazoest, lsd, __spin_r, __spin_b, __spin_t, __crn, fb_api_caller_class, fb_api_req_friendly_name, server_timestamps, variables, doc_id`. **`variables`:** `shortcode` e quatro `__relay_internal__pv__Polaris…relayprovider` (booleanos de recurso).
- **Cabeçalhos do REST de comentários:** `accept`, `x-asbd-id`, `x-csrftoken`, `x-ig-app-id`, `x-ig-max-touch-points`, `x-ig-www-claim`, `x-requested-with`, `x-web-session-id`; query `can_support_threading`, `permalink_enabled` (1ª página). A resposta traz `comment_count` e a 1ª página, **sem curtidas nem views**.
- **Como a chamada direta usa isso:** refaz o último pedido da página daquele tipo neste documento (modelo de até 5 min, só depois de um 200), com os mesmos cabeçalhos e corpo, trocando só o alvo (o `shortcode` dentro de `variables`, ou o segmento da mídia no caminho). Ver [arquitetura](arquitetura.md#chamada-direta-sessão-26). Repete `__req` e os demais campos do modelo como estavam (é o pedido da página, de novo).
- **`x-fb-entry-nonce`:** vai em todo pedido GraphQL da página. Se o valor fosse por pedido, refazer o modelo repetiria um nonce usado; por isso o hook só aceita um modelo com cabeçalho cujo nome tem `nonce` se pelo menos dois pedidos da página neste documento trouxeram o mesmo valor e ele nunca variou (valor conferido só no main world, nunca registrado).
- **Visto ao vivo em 2026-12-19 (teto mínimo, 5/20):** depois de abrir um carrossel da grade de um perfil (o que cria o modelo), `direct_status` deu `post_shortcode` pronto (`ok`: o `x-fb-entry-nonce` teve o mesmo valor em todos os pedidos GraphQL do documento, então é da página, não do pedido) e `media_comments` **não pronto** (`rejected_user`: a página abre o XHR dos comentários com os argumentos de usuário/senha do `open` preenchidos de algum jeito, e o hook não aceita esse modelo). `get_post` com `refresh` em 3 posts já no banco (1 carrossel, 2 imagens): os 3 lidos pela chamada direta (`direct` 3, `directFallbacks` 0), 3 licenças `direct_call`, todas `ok`, ~0,3–0,4 s cada, com 20–32 s entre elas; nenhum `page_view` para esses posts, nenhum sinal de bloqueio, disjuntor fechado. Sem o modelo de comentários, a amostra veio vazia (`commentsRead` falso), como previsto.
- **Ainda não visto:** a forma de qualquer resposta suspeita a uma chamada direta (as regras estão em [Sinais de bloqueio](#sinais-de-bloqueio)); o que acontece com o modelo depois de horas (o teto de 5 min evita depender disso).

## Sinais de bloqueio
**Não observados** (não dá para provocar com segurança): o que segue é o formato que a arquitetura e as APIs web documentam, sem confirmação nesta sondagem. Detector único: `detectBlockInResponse` e `detectBlockInPath` em `packages/shared/src/block.ts` (sem zod; o content script usa). Um sinal é só `{ code, source, at }`: nunca conteúdo, nunca a URL. Qualquer um abre o disjuntor.

| Código | Regra | Status |
|---|---|---|
| `HTTP_429` | status HTTP 429 (qualquer corpo); ou `status: "fail"` com `error_type: "rate_limit_error"` | hipótese |
| `FEEDBACK_REQUIRED` | `message: "feedback_required"` no primeiro nível; ou `status: "fail"` com `error_type` `feedback_required` ou `sentry_block`; ou `errors[].message` igual a `feedback_required` (GraphQL) | hipótese |
| `SPAM` | `spam: true` no primeiro nível (quando não há `message` conhecida, que tem precedência) | hipótese |
| `CHECKPOINT_REQUIRED` | `message: "checkpoint_required"`; ou `checkpoint_url` não vazio no primeiro nível; ou `error_type` `checkpoint_required`/`checkpoint_challenge_required` | hipótese |
| `CHALLENGE_REQUIRED` | `message: "challenge_required"`; ou um objeto `challenge` no primeiro nível; ou `error_type: "challenge_required"` | hipótese |
| `CHALLENGE_URL` | a URL da **aba** em `/challenge` ou `/challenge/...` (origem `url`): é isso que pega o desafio, conferido no content script, no service worker (`ig_status`, `navigate`) e no daemon (`ig_status`). O detector de respostas também olha a URL da entrada, mas ela é a URL do **pedido** e o hook só captura caminhos de API/GraphQL, então na prática esse caso quase nunca dispara | hipótese |
| `HTTP_401`, `HTTP_403` | só na chamada direta (sessão 2.6): status 401 ou 403, qualquer corpo | hipótese |
| `LOGIN_REQUIRED` | só na chamada direta: `message: "login_required"` ou `require_login: true` no primeiro nível, ou o pedido terminou em `/accounts/login/` | hipótese |
| `NOT_JSON` | só na chamada direta: corpo que não é objeto JSON (HTML, vazio) ou `content-type` `text/html`, em qualquer status, ou resposta de outra origem | hipótese |
| `SCREEN_TRY_AGAIN_LATER`, `SCREEN_RESTRICTED` | avisos na tela: ver `docs/dom-map.md`, "Avisos de bloqueio e checkpoint" | hipótese |

- **Só o primeiro nível do JSON** (e o primeiro nível de cada item de `errors[]`): uma legenda, bio, comentário ou DM com essas palavras, aninhada em qualquer profundidade, nunca dispara.
- **Barato:** um filtro de texto (`feedback_required`, `checkpoint_required`, `challenge_required`, `checkpoint_url`, `"challenge"`, `"spam"`, `"fail"`) roda antes de parsear; corpos acima de `BLOCK_SCAN_MAX_CHARS` (256 KB) não são examinados (respostas de bloqueio são pequenas; o 429 vale sempre). O prefixo `for (;;);` é tirado. Nunca lança.
- **Onde é detectado:** no content script, em cada resposta que entra no buffer de captura; no daemon, em cada entrada de `net_responses` e na entrada de `net_wait` (sem mudar o resultado; cada `(pageId, seq)` é examinado uma vez só, para uma resposta antiga não reabrir o disjuntor depois de um reset ou do fechamento pelo prazo); a URL da aba no `ig_status` (extensão e daemon), antes e durante o `navigate`.
- **Caminho até o disjuntor:** content script → service worker (mensagem `insta:blockSignal`, aceita só do próprio content script numa aba do Instagram) → bloqueio local da extensão (24 h) e mensagem `signal` no WebSocket (protocolo 2; sem conexão, fica numa fila limitada no `chrome.storage.local` e sai depois da auth) → `Breaker.trip` no daemon.
- Quando um sinal real aparecer, anotar aqui o status HTTP, as chaves do primeiro nível e o endpoint redigido (nunca valores), e trocar o status para observado.

## Parsers
O formato das respostas do Instagram é conhecido **somente** por `packages/shared/src/ig/`: parsers que normalizam para `User`, `Post` e `Comment`, com fixtures de dados **inventados** (a forma é real, os valores não) e testes que quebram quando o formato muda. Campo ausente vira `null` com um aviso de formato; entrada desconhecida não quebra. Nenhum outro pacote deve ler `xdt_*`, `fetch__*`, `edges` ou `users` direto.

| Parser | Resposta que cobre | Seção |
|---|---|---|
| `parseProfilePage` | `PolarisProfilePageContentQuery` | [Perfil](#perfil-user) |
| `parseUserTimeline` | `PolarisProfilePostsQuery`, `PolarisProfilePostsTabContentQuery_connection` | [Posts](#posts-de-uma-conta) |
| `parseUserClips` | `PolarisProfileReelsTabContentQuery`, `..._connection` | [Reels](#reels-de-uma-conta) |
| `parseMediaInfo` | `PolarisPostActionLoadPostQueryShortcodeQuery` e o JSON embutido `xdt_api__v1__media__shortcode__web_info` (entrada `kind: 'embedded'`, via `parseEmbedded`) | [Post por shortcode](#post-e-reel-por-shortcode) |
| `parseComments` | `GET /api/v1/media/<media_id>/comments/` | [Comentários](#comentários) |
| `parseCommentsMedia` | JSON embutido `comments_media` (`PolarisPostCommentsContainerQuery`, entrada `kind: 'embedded'`) e `PolarisPostCommentsPaginationQuery` | [Comentários](#comentários) |
| `parseCommentReplies` | `PolarisPostChildCommentsQuery` | [Respostas](#respostas-a-comentários) |
| `parseChildComments` | `GET .../comments/<comment_id>/child_comments/` | [Respostas](#respostas-a-comentários) |
| `parseLikers` | `PolarisPostLikedByListDialogQuery` | [Curtidas](#curtidas) |
| `parseFriendships` | `GET /api/v1/friendships/<user_id>/followers/` e `.../following/` (com o sinal de lista limitada) | [Seguidores](#seguidores), [Seguindo](#seguindo) |
| `parseUserHoverCard` | `PolarisUserHoverCardContentV2Query` | [Cartão de perfil](#cartão-de-perfil-hover) |
| `parseTopSearch` | `PolarisSearchBoxRefetchableQuery`: usuários em ordem de `position` com `followersApprox` (do contexto `typeahead_follow_count`, por `parseApproxCount` em `ig/approx.ts`), hashtags (`name`, `mediaCount`, `position`; sem o id) e a contagem de `places` | [Busca](#busca) |
| `parseHashtagHeader` | `PolarisHashtagHeaderActionButtonsQuery` → `{ tagFound }` (`data.fetch__XDTTagInfo` `{ id }` ou `null`) | [Hashtag](#hashtag) |
| `parseKeywordSearch` | `PolarisKeywordSearchExplorePageRelayQuery`, `..._PaginationQuery` | [Hashtag](#hashtag), [Busca](#busca) |
| `parseSuggestedUsers` | `PolarisProfileSuggestedUsersWithPreloadableQuery` (lista única: `hasMore` sempre `false`; vazia = sem sugestões) | [Contas sugeridas](#contas-sugeridas-de-um-perfil) |
| `parseUserTagged` | `PolarisProfileTaggedTabContentQuery`, `..._connection` | [Marcações](#marcações-aba-de-marcados) |
| `parseDirectInbox` | `PolarisDirectInboxQuery` (o inbox) e `PolarisDirectMessageRequestQuery` (as solicitações, e as ocultas em `spamMailbox`): cada conversa com as últimas mensagens, quem escreveu e se está não lida (na dúvida, sim) | [Inbox](#inbox) |
| `parseDirectThread`, `parseCreatedThread` | `IGDThreadDetailQuery` e `IGDChatTabRootOffMsysQuery`; `POST /api/v1/direct_v2/create_group_thread/` | [Conversa](#conversa) |
| `parseDirectSend`, `parseCommentCreate` | `IGDirectTextSendMutation`, `usePolarisCommentCreateMutation` → `{ ok, id, at }`: sem id e sem um erro claro = `null`, nunca "não foi" | [Conversa](#conversa) |
| `parseClipsFeed` | JSON embutido `xdt_api__v1__clips__home__connection_v2` (entrada `kind: 'embedded'`) e `PolarisClipsTabDesktopPaginationQuery` | [Feed de reels](#feed-de-reels-reelsshortcode) |

**Entradas embedded (sessão 1.6):** `parseNetEntry` com `kind: 'embedded'` lê o corpo `{ data }` e chama `parseEmbedded` (escolhe o parser pela chave de `data`, em `IG_DATA_KEYS`). Sem zod, para o content script: `ig/embedded.ts` (`IG_DATA_KEYS`, `extractEmbeddedData`; o `registry.ts` reexporta a mesma lista) e `ig/viewer.ts` (`viewerIdOfBody`, `viewerIdOfData`), cada um num subpath próprio de `@insta/shared`. Testes: `packages/shared/test/embedded.test.ts` (blocos inventados em volta das fixtures `embedded-post` e `embedded-reels`).

**Sem parser:** solicitações com mais de 30 dias, explorar, `show_many`, buscas recentes, destaques, e a grade relacionada embutida em `/p/<shortcode>/`. Se o nome de um parser mudar, atualize a tabela junto com o código.

## Como atualizar
Quando uma tool devolver aviso de formato, um parser falhar, ou o Instagram parecer ter mudado:
1. Com o daemon no ar (`pnpm daemon`), a extensão carregada e uma aba logada do Instagram aberta, rodar a sonda **com a saída fora do repositório** (dentro dele a CLI recusa):
   `pnpm net-probe --navigate <url> --wait 15 --out <pasta fora do repo>`
   Use a URL da tela afetada (`https://www.instagram.com/<handle>/`, `/p/<shortcode>/`, `/explore/tags/<tag>/`, ...). A sonda grava **só a forma** (chaves, tipos, tamanhos de lista); mesmo assim o arquivo é de uso próprio e **não** entra no repositório. Para telas que dependem de rolagem ou clique, rolar/clicar na própria aba e rodar `pnpm net-probe` sem `--navigate` lê o que já está no buffer.
2. **Comparar a forma** com a fixture do parser e com esta página: friendly name e doc_id (o doc_id mudar sozinho **não** quebra nada), raiz em `data`, caminho até os itens, cursor, tipos (`null` onde antes havia valor, inteiro virando string, chave renomeada).
3. **Atualizar o parser** em `packages/shared/src/ig/` e a **fixture** (forma real, valores inventados; nunca handles, ids, URLs de CDN ou texto reais) e rodar `pnpm --filter @insta/shared test`; o teste que quebra com a mudança deve passar a cobrir o formato novo (manter o antigo se ainda circular).
4. **Atualizar este doc:** doc_id e a data em que foi visto, caminho e limites que mudaram.
5. Quando for tela de ação, conferir também `docs/dom-map.md` e `packages/extension/src/selectors.ts`.

## Não observado
- **Deslogado:** nenhuma resposta (contexto isolado recusado).
- **Avisos de bloqueio e checkpoint:** 429, `feedback_required`, `spam`, `checkpoint_required`, `/challenge/`, "Tente novamente mais tarde".
- **Paginação até o fim** de posts, reels, hashtag, busca por palavra, seguindo e explorar; tamanho máximo das listas.
- **Nomes das variáveis** que recebem o cursor em `PolarisProfileReelsTabContentQuery_connection`, `PolarisClipsTabDesktopPaginationQuery` e `PolarisKeywordSearchExplorePageRelayPaginationQuery`; **valores** de `sort_order`, `paging_direction`, `is_chronological` e das demais variáveis (só nomes foram registrados).
- **Cursor das respostas** a comentários (a origem de `min_id` nas respostas é inferida) e **paginação de conversas e de mensagens** em DMs.
- **Forma de `places[]`** na busca por caixa (veio vazio sempre, também com texto de lugar; `hashtags[]` foi visto em 2026-12-19, sessão 2.4).
- **O que `PolarisHashtagHeaderActionButtonsQuery` traz** para uma hashtag inexistente, escondida ou bloqueada (o job supõe `null`).
- **Contagem de visualização** de um reel pela consulta por shortcode (o item sondado era carrossel); significado dos valores de `media_type`, `messaging_folder_tag` e do mapeamento exato entre as abas "Primary"/"General" e as listas do inbox.
- **Conta privada, perfil restrito por idade, mídia removida, comentários desligados, perfil que bloqueou o usuário.** (Perfil inexistente foi visto em 2026-12-19: ver [Perfil](#perfil-user).)
- **Estado "Solicitado"** (ver `docs/dom-map.md`), `reachability_status` diferente de `REACHABLE`, o convite esgotado e um envio recusado.
- **A resposta de publicar um comentário** (`usePolarisCommentCreateMutation` → `data.xig_comment_create.comment.{pk, created_at, text}`): a forma vem do código do Instagram; nenhum comentário foi publicado.
- **Mensagens em tempo real** (WebSocket/MQTT; o hook de rede não as vê).
- **Resposta suspeita a uma chamada direta** (sessão 2.6): nenhuma vista; ver [Chamada direta](#chamada-direta-sessão-26).
- **Forma embutida** dos comentários e da grade relacionada em `/p/<shortcode>/` (existem, não foram digeridas; a captura do embutido as pula).

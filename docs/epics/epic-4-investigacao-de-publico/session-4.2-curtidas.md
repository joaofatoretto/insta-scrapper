---
status: review
priority: P1
estimate: S
depends_on: [session-4.1]
order: 4
---
# Sessão 4.2 — Curtidas

## Objetivo
get_likers lista quem curtiu um post, até o que o Instagram mostra, e grava as arestas curtiu.

## Contexto
A lista de curtidas pode vir cortada ou oculta pelo criador; registrar o que o Instagram mostra, sem inventar.

Situação em 23/12/2026: `parseLikers` existe desde a sessão 1.3 (`docs/endpoints.md`, Curtidas); falta abrir a lista na tela, rolar, o job e a tool. Vem depois da 4.1 e da 4.5 na nova ordem do épico.

## Tarefas
- [x] **T1 — Modal de curtidas.** Abre a lista e rola capturando; registra quando a lista vem cortada ou oculta.
- [x] **T2 — Tool get_likers.** limit, job; contagem real versus contagem mostrada no post.
- [x] **T3 — Somar ao engaged_audience.** Curtidas entram com peso menor que comentários.

## Detalhes
### T1 — Modal de curtidas
- Teto de rolagens por lista.
### T2 — Tool get_likers
- Resumo com `shown`, `collected`, `truncated`.
### T3 — Somar ao engaged_audience
- Pesos em config.

## Fora do escopo
- Curtidas de reels em outras superfícies.

## Pronto quando
- Testes verdes.
- `get_likers` de um post real devolve a lista e o motivo da parada.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T3 feitas e validadas ao vivo.

#### O que foi feito
- **Sonda.** Na página `/p/<shortcode>/`, a contagem de curtidas é um botão só de texto entre o coração e o "Comentar"; quando o criador a esconde, ela some e aparece o link "outras pessoas". Os dois abrem o diálogo "Curtidas". A resposta (`PolarisPostLikedByListDialogQuery`) traz o id da mídia, então não foi preciso copiar nada do pedido, como na 4.4. Mapas em `docs/endpoints.md` e `docs/dom-map.md`.
- **T1, Lista de curtidas.** Método novo `likes_open` (um `list_scroll`) e alvo novo `post_likers` no `scroll`; job `likers` (`packages/daemon/src/jobs/likers.ts`), com até 10 rolagens por lista.
- **T2, Tool `get_likers`** (`packages/mcp/src/likers-tool.ts`): `counts` com `shown`, `collected`, `truncated` e `byCreator`, `hiddenByCreator` e a parada. `enrich_users` e `filter_users` aceitam o `job_id` dela.
- **T3, `engaged_audience` com `likes: true`** (padrão `false`): lê as curtidas na página já aberta, um clique a mais por post. `score` = 3 x posts em que comentou + 1 x posts que curtiu; cada pessoa sai com os dois números, e `likesRead` diz se as curtidas foram lidas. Pesos em `config.json`, `audience.weights`.
- **Sem migração:** as arestas `liked` já existiam, e o resultado de um job sai de `job_items`. O banco segue na versão 11.

#### O clique
- `findLikesControl` só aceita um elemento de texto puro: a contagem que está sozinha entre o bloco do coração e o do "Comentar", ou o link com o `href` inteiro deste post e o texto conhecido. Um ícone, link ou botão dentro ou em volta, mais de um coração na página ou outra ordem = `NO_LIKES`, sem clicar.
- O controle é achado de novo logo antes do clique. Depois dele, o rótulo do coração precisa ser o mesmo; qualquer outro = `LIKE_CHANGED`: o job falha e o daemon recusa todo `likes_open` até reiniciar.
- No diálogo só há rolagem. O gesto de clicar num post é um só (`post-click.ts`), dividido com o das respostas da 4.1.

#### Decisões e desvios
- **A lista não pagina.** O pedido não tem cursor, o diálogo vem com todas as linhas e rolar até o fim não trouxe nada. O `get_likers` rola quando vieram menos pessoas do que o post mostra, para conferir; o `engaged_audience` não rola, para não gastar mais 3 rolagens por post.
- **Paradas com nome próprio:** `end`, `cut` (o Instagram entregou menos do que mostra), `hidden` (contagem oculta) e `no_total` (a contagem não veio). Com a contagem oculta, o Instagram manda `like_count` 3, um número de enfeite: a tool responde `shown` `null`.
- Quem publicou o post conta em `collected` e `byCreator`, mas não ganha aresta nem entra na lista.
- Com `likes`, um post com 0 comentários só é pulado se também mostra 0 curtidas.

#### Evidência
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 261, extension 663, daemon 605, mcp 135).
- **Ao vivo**, pelo servidor MCP recém-compilado (`packages/mcp/dist/index.js` por stdio, com um cliente do SDK fora do repositório; o servidor `insta` desta sessão é o antigo):
  - post que mostra 69: 69 pessoas, `truncated` false, parada `end`, 8 s;
  - post que mostra 202: 100 pessoas, `truncated` true, parada `cut`, 20 s;
  - post com a contagem oculta: 89 pessoas, `shown` e `truncated` `null`, parada `hidden`, 18 s;
  - `engaged_audience` com `likes` em 5 posts de um criador: 268 pessoas (44 comentaram, 267 curtiram), 57 s. Curtidas lidas por post: 99 de 115, 62 de 62, 27 de 27, 93 de 95 e 97 de 102. As duas últimas vieram incompletas sem chegar a 100, e a resposta não diz por quê.
- Refiz a nota por fora, a partir das linhas do banco: as mesmas 268 pessoas, e as 36 da primeira página com a mesma nota, na mesma ordem. Em 3 jobs `audience` antigos, a ordem sem curtidas é igual à da consulta anterior.
- **Nada foi curtido nem seguido:** nenhuma linha de `like`, `follow`, `comment` ou DM na auditoria. Recarreguei os 8 posts em que houve clique para abrir a lista, e em todos a resposta do Instagram diz que a conta não curtiu (`has_liked` false).
- No banco: nenhuma aresta `liked` sem job de origem, nenhuma de quem publicou o post.
- **Custo ao vivo, com as sondas:** 26 `page_view` e 31 `list_scroll`, todos ok. Um dos `page_view` foi um perfil lido por `enrich_users` a partir da lista de curtidas. Disjuntor fechado.
- **Revisão independente** por um subagente, só leitura: nenhum caminho até o coração ou o Seguir, nenhuma pessoa creditada ao post errado. 4 problemas, corrigidos com teste: a conferência do coração não via um rótulo desconhecido; outros jobs seguiam clicando depois de um `LIKE_CHANGED`; `end` sem contagem conhecida; e um post sem o controle impedia o cache da audiência inteira. Depois das correções, repeti ao vivo o post de 69 e o de contagem oculta, com os mesmos números.
- Varredura do que mudou contra o banco local (handles, nomes, ids, shortcodes, textos, contas, caminhos): nada real.

#### Não visto ao vivo
- Post com 0 curtidas, post com comentários desligados (sem o "Comentar" a contagem não é reconhecida: `NO_LIKES`), a interface em inglês, o rótulo do coração já curtido e `LIKE_CHANGED`: só por teste.
- `audience.weights` num `config.json` de verdade: só por teste.

#### Outro cliente no mesmo daemon
- Entre 14:38 e 14:46 outro cliente usou o daemon desta sessão: dois jobs `posts` e um `download` de 158 posts. Ao reiniciar o daemon às 14:46 eu pausei esse `download` em 107 de 158 (motivo `restart`). Não o retomei nem cancelei: não é desta sessão.

#### Próximos passos (fora desta sessão)
- Reconhecer a contagem também sem o "Comentar" na fila, se um post com comentários desligados aparecer.

#### Para o usuário
- O job `download` pausado continua com `resume_job` (`list_jobs` com status `paused` mostra o id), com o daemon no ar.
- Dizer se os pesos 3 e 1 servem: com eles, quem curtiu 4 posts passa quem comentou em 1.
- O servidor MCP `insta` das sessões do Claude já abertas é o antigo: reinicie-as para ver `get_likers` e o `likes` de `engaged_audience`.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li o achado do controle (`findLikesControl`), o gesto (`post-click.ts`, `likes-page.ts`), o job `likers`, a trava `LIKE_CHANGED` e a consulta da ordem. O controle só pode ser um texto puro entre o coração e o "Comentar" (ou o link exato deste post), e o rótulo do coração é conferido depois do clique.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 261, extension 663, daemon 605, mcp 135).
- Ao vivo, com daemon e servidor MCP recém-compilados: `get_likers` de outro post que mostra 86 trouxe 85 pessoas, `truncated` true, parada `cut`, com a falta dita na resposta. Recarreguei o post depois do clique: `has_liked` false.
- `engaged_audience` com `likes: true` em 3 posts de um criador: 164 pessoas (5 comentaram, 163 curtiram). Refiz a conta por fora, a partir das linhas do banco: o total, a nota e os números de cada pessoa da primeira página, e a ordem das notas batem.
- Auditoria do dia: só `page_view` e `list_scroll`, nenhum `like`, `follow`, `comment` ou DM. Meu custo: 6 `page_view` e 6 `list_scroll`. Disjuntor fechado.
- **O download pausado no meio da sessão** era de outra sessão do usuário (video-script). Ela avisou que terminou tudo pelo caminho do CDN, sem perder nada, e cancelou o job: não há nada a retomar.
- Varredura do que entra no commit contra o banco local (handles, nomes, ids, shortcodes, textos de comentários, contas do usuário, caminhos): nada real.

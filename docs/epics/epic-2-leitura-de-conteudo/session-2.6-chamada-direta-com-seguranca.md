---
status: review
priority: P2
estimate: L
depends_on: [session-2.4, session-2.5]
---
# Sessão 2.6 — Chamada direta com segurança

## Objetivo
Para consultas avulsas que hoje custam uma navegação (atualizar métricas de posts conhecidos), o daemon pode pedir à página do Instagram o mesmo endpoint que ela mesma usa, dentro do orçamento direct_call, com volta automática para a leitura pela tela, sem mudar as tools e sem aumentar o risco de bloqueio da conta.

## Contexto
Pendente desde a 2.1 (decisão do usuário ao fim da 2.3: seguir a recomendação, com atenção máxima a não ser detectado nem banido). Só depois do épico 2 pela tela (2.4 e 2.5). Ler @docs/arquitetura.md (orçamento direct_call, governador, disjuntor), @docs/endpoints.md (Post e reel por shortcode, Comentários, Sinais de bloqueio) e @packages/daemon/src/governor.

## Tarefas
- [x] **T1 — Sondagem das requisições da página.** Registrar (só a forma, sem valores) os cabeçalhos e parâmetros que a própria página manda em /api/v1/media/<pk>/info/ e no REST de comentários; nenhuma chamada nova nessa tarefa.
- [x] **T2 — Chamada pela página.** A extensão faz o fetch no contexto da página (mesma origem, cookies e cabeçalhos da página), só para uma lista branca de endpoints já vistos a página usar; sem paralelismo.
- [x] **T3 — Governador e disjuntor.** Cada chamada pede licença direct_call (teto baixo por hora e por dia, espaçamento com jitter, horário ativo); 401, 403, 429, checkpoint, login_required ou feedback_required abrem o disjuntor na hora.
- [x] **T4 — Uso no get_post.** refresh de métricas de posts já no banco usa a chamada direta quando há orçamento; sem orçamento ou com erro, volta para a leitura pela tela.
- [ ] **T5 — Rampa e conferência ao vivo.** Começar com teto mínimo, conferir os sinais de bloqueio por alguns dias antes de subir; docs/arquitetura.md e docs/endpoints.md.

## Detalhes
### Princípios anti-bloqueio (valem para todas as tarefas)
- Só endpoints que a própria página usa na navegação normal, chamados de dentro da página (mesma origem, cookies e cabeçalhos que a página manda), nunca do daemon nem com cabeçalhos montados à mão fora do padrão observado.
- Ritmo mais lento que o de uma pessoa: uma chamada por vez, intervalo com jitter, teto por hora e por dia baixo (começar em poucas dezenas por dia), só com a aba aberta e logada e dentro do horário ativo.
- Somar ao uso da conta: page_view e direct_call juntos nunca passam do que uma pessoa faria; o governador conta os dois.
- Qualquer resposta suspeita (401, 403, 429, checkpoint_required, login_required, feedback_required, challenge, redirecionamento para login, corpo HTML no lugar de JSON) abre o disjuntor na hora e para tudo; nada de nova tentativa automática.
- Fallback para a leitura pela tela quando não há orçamento; a tool nunca muda de contrato.
- Rampa: teto mínimo nos primeiros dias, subir só depois de dias sem nenhum sinal; registrar em docs/endpoints.md o que foi visto.
### T1 — Sondagem
- Só observar requisições que a página já faz (net-probe, forma sem valores); nenhuma chamada nova.

## Fora do escopo
- Endpoints que a página não usa, paginação longa de listas (seguidores, curtidas: épico 4), qualquer ação (curtir, seguir, DM): ações são só pela tela.

## Pronto quando
- Testes verdes; ao vivo, refresh de métricas de alguns posts pela chamada direta dentro do teto, sem nenhum sinal de bloqueio; disjuntor testado com respostas simuladas; docs atualizados.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Em andamento (nota de trabalho do subcoordenador; o registro final vem no fim).

- Linha de base antes de mexer: `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test` verdes (shared 197, extension 400, daemon 293, mcp 82).
- Banco real copiado para o scratchpad antes de qualquer trabalho ao vivo.
- T1, primeira sondagem ao vivo (extensão sem mudança, só `pnpm net-probe`, tudo pelo governador, só forma): carga do zero de `/p/<sc>/` traz mídia e comentários embutidos (nenhum pedido); abrir da grade do perfil (clique, SPA) uma **imagem** = só `GET /api/v1/media/<id>/comments/?can_support_threading&permalink_enabled` (XHR; a mídia vem do cache do Relay); um **carrossel** = `POST /api/graphql` `PolarisPostActionLoadPostQueryShortcodeQuery` (XHR) e o mesmo GET de comentários. `/api/v1/media/<pk>/info/` **não apareceu** em nenhum fluxo: fica fora da lista branca. Todos os pedidos de interesse da página saem por XMLHttpRequest. A resposta do REST de comentários traz `comment_count` e a 1ª página, sem curtidas nem views.
- Decisão de desenho (lado seguro): a chamada direta só refaz um pedido que a própria página fez **neste documento** (o modelo, guardado só no main world): mesmos cabeçalhos (nomes, valores, ordem), mesmo corpo e query, só o alvo muda (o shortcode em `variables`, ou o segmento da mídia no caminho); sem modelo vivo = `NO_TEMPLATE`, nada é chamado. Lista branca: `post_shortcode` (a consulta GraphQL acima) e `media_comments` (o REST acima). Nada de doc_id ou cabeçalho montado à mão.
- Contratos em `packages/shared` (constantes, classificador `classifyDirectResponse`, códigos HTTP_401, HTTP_403, LOGIN_REQUIRED e NOT_JSON, erros NO_TEMPLATE e DIRECT_CALL_FAILED, schemas de `direct_status`/`direct_call`, nomes do pedido nas entradas, `direct_call` 5/h e 20/dia com pausa de 15 s, `SHARED_BUDGETS` page_view + direct_call) escritos e testados (`test/direct.test.ts`, 16 testes).

### 2026-12-19 — Claude

Registro final do subcoordenador (a nota de trabalho acima fica como histórico). T1 a T4 feitos e conferidos; **T5 fica aberta**: o teto mínimo e os docs estão feitos, mas a observação de vários dias antes de subir não cabe nesta execução (ver Para o usuário).

#### O que foi feito
- **T1, sondagem (só forma).** A extensão registra em cada captura só os nomes do pedido: cabeçalhos, campos do corpo e chaves de `variables` (`request` da entrada; `net-probe` agrupa em `requestHeaders`, `requestFields`, `requestVariables`). Com isso e a sonda ao vivo: `/api/v1/media/<pk>/info/` não aparece em nenhum fluxo e fica fora da lista branca. A página usa `PolarisPostActionLoadPostQueryShortcodeQuery` (abrir um carrossel da grade) e o REST da 1ª página de comentários (abrir qualquer post pela SPA), tudo por XHR. Nomes e campos registrados em `docs/endpoints.md`, "Chamada direta (sessão 2.6)".
- **T2, chamada pela página.** O hook do main world guarda, só na memória dele, o último pedido XHR da página de cada tipo que terminou com 200: cabeçalhos com nomes, valores e ordem, corpo e query. Esse é o modelo, válido por 5 min. A chamada refaz o modelo com as funções originais de `open`, `setRequestHeader` e `send` (o hook não captura o próprio pedido) e troca só o alvo: o `shortcode` em `variables`, ou o segmento da mídia no caminho. É um pedido por vez (`BUSY`); sem modelo vivo, `NO_TEMPLATE` e nada é chamado.
  - **Trava de nonce:** um modelo com cabeçalho cujo nome tem `nonce` só vale se dois ou mais pedidos da página trouxeram o mesmo valor, sem nunca variar.
  - **Ida e volta:** o pedido vai por um canal com nonce; volta ao content script só status, caminho final, mesma origem, content-type e corpo. O service worker trata `direct_status` e `direct_call`: confere a guarda local, a aba logada e fora de `/challenge`, e classifica a resposta.
- **T3, governador e disjuntor.**
  - **Licença:** `direct_call` pede licença ao governador, com alvo auditado = o tipo, nunca o shortcode nem o id.
  - **Orçamento:** `page_view` e `direct_call` somam contra os tetos de `page_view` (`SHARED_BUDGETS`).
  - **Resposta suspeita** (`classifyDirectResponse`): abre o disjuntor na hora, pela extensão (bloqueio local + sinal) e pelo daemon. Conta como suspeita: 401, 403, 429, checkpoint, `login_required`/`require_login`, `feedback_required`, challenge, spam, a mensagem "Please wait a few minutes", fim em `/accounts/login/` ou `/challenge/`, HTML ou corpo não JSON em qualquer status, outra origem. Novos códigos: `HTTP_401`, `HTTP_403`, `LOGIN_REQUIRED`, `NOT_JSON`.
  - **Sem nova tentativa:** resposta inútil sem sinal = `DIRECT_CALL_FAILED`; pedido que saiu sem resposta legível = `TIMEOUT`.
- **T4, uso no `get_post`.** O job `post` lê pela chamada direta um post que já está no banco, com os mesmos parsers da leitura pela tela; os comentários vêm por `media_comments` quando há modelo. A tool não muda de contrato. Volta para a tela assim:
  - sem modelo ou sem orçamento: só aquele post vai pela tela;
  - falha: tela, e a chamada direta desliga até o fim do job;
  - resultado desconhecido: o post fica `POST_UNAVAILABLE` sem abrir a página no mesmo passo;
  - `BLOCKED`: o job pausa.

  O resumo do job ganha `direct`, `directComments`, `directFallbacks` e `directOff`.
- **T5, parcial.** Teto mínimo nos padrões: `direct_call` 5/h e 20/dia, pausa de 15 s (6 a 60 s); tetos absolutos 40/200 sem mudança. Atualizados `docs/arquitetura.md` (seção Chamada direta, tabela, disjuntor), `docs/endpoints.md` (seção nova, sinais, não observado) e `docs/tools.md` (job `post`, `ig_limits`).

#### Decisões e desvios
- **Endpoint.** O plano supunha `/api/v1/media/<pk>/info/`, mas a página não o usa. No lugar dele vai a consulta GraphQL que a página usa, refeita por modelo, sem doc_id nem cabeçalho montado à mão. O lado seguro: sem a página ter feito o pedido neste documento, nada acontece.
- **Efeito prático.** O modelo só existe depois de a página abrir um carrossel pela grade no mesmo documento, e dura 5 min. No uso comum, `get_post` segue pela tela como na 2.3; a chamada direta entra quando há modelo vivo.
- **Modelo curto (5 min, não 30)** e trava de nonce, depois da revisão independente e do que a sonda mostrou: `x-fb-entry-nonce` vai em todo pedido GraphQL. Ao vivo o valor foi o mesmo em todo o documento, então é da página.
- **Revisão independente** (agente só de leitura) achou 3 pontos médios, todos corrigidos: HTML em qualquer status agora abre o disjuntor; a mensagem de espera conta como 429; o pedido sem resposta legível não leva a abrir a página logo depois. Pontos menores corrigidos: a folga do daemon (40 s); comentários com aba sumida não refazem o post; a nota sobre "usado + resta" no `ig_limits`; os comentários sobre licença gasta.
- **Diagnóstico.** `direct_status` devolve `reasons` (só códigos) para diagnóstico.

#### Evidência
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test` verdes: shared 215, extension 528, daemon 346, mcp 82 (antes 197/400/293/82). Disjuntor testado com respostas simuladas (401, 403, 429, checkpoint, `login_required`, `feedback_required`, challenge, HTML, ida para o login, outra origem) na extensão e no daemon. Depois de um sinal, nenhuma chamada passa (`BLOCKED`) e a navegação também é recusada.
- **Ao vivo** (Chrome do insta-scrapper; banco real copiado antes para o scratchpad, sem migração; `deploy:win` e recarga pelo daemon; só leitura):
  - **Preparação:** carga do zero, perfil, clique num carrossel da grade (o modelo).
  - **`direct_status`:** `post_shortcode` `ok`, `media_comments` `rejected_user`.
  - **`get_post` com `refresh`** em 3 posts do banco (1 carrossel, 2 imagens): job `done`, `read` 3, `direct` 3, `directFallbacks` 0, `directOff` null.
  - **Auditoria:** 3 `direct_call`, todos `ok`, 0,3 a 0,4 s cada, 20 a 32 s entre eles; nenhum sinal.
  - **`ig_limits`** antes e depois: `direct_call` 0 → 3 na hora e no dia; `page_view` hora 6 → 6 (nenhuma página para esses posts; o "resta" caiu 3 pela soma); disjuntor fechado o tempo todo; nenhum `breaker.json` criado.
  - **Fim:** a aba voltou à página inicial e parei o daemon desta sessão.
- Nenhum dado real no repositório: busca por handles, shortcodes, ids, conta e caminho do Windows no diff e nos testes novos, nada achado.

#### Próximos passos (fora do escopo)
- **Modelo de comentários:** a página abre o XHR dos comentários com usuário/senha preenchidos (`rejected_user`), então hoje esse modelo nunca vale e a amostra de comentários na chamada direta fica vazia. Para aceitá-lo, o hook teria de refazer o `open` com os mesmos argumentos; é pequeno, mas mexe no lado seguro e precisa de outra conferência ao vivo.
- **Modelo sob demanda:** fazer o job abrir um carrossel pela grade do dono antes de um lote (uma visita, como pessoa) para ter modelo; hoje só existe se a página já fez o pedido.
- **Fingerprint:** o pedido refeito repete `__req` e os demais campos do modelo e aparece na Resource Timing da página. Aceito e documentado; vale reavaliar se aparecer algum sinal.
- **Licença perdida:** um modelo que vence durante a pausa humana gasta a licença sem chamar (raro, documentado).

#### Para o usuário
1. **Rampa (T5):** a chamada direta começa no teto mínimo (5/h, 20/dia). Observar alguns dias de uso sem nenhum sinal: `ig_limits`, `pnpm breaker status`, a auditoria (`action_completed` de `direct_call` com `ok`) e a seção Chamada direta de `docs/endpoints.md`. Só então decidir subir em `config.json` (`governor.classes.direct_call`, sempre abaixo de 40/200). Um sinal = não subir, e registrar a forma em `docs/endpoints.md`.
2. Decidir se vale o modelo de comentários e o modelo sob demanda (próximos passos acima).
3. O desvio do endpoint (GraphQL refeito por modelo no lugar de `/media/<pk>/info/`) é decisão de desenho desta sessão; confira se concorda.

### 2026-12-19 — Claude (coordenador da execução)

#### Revisão do coordenador (aceita com T5 aberta; fica em review)
- Li o núcleo: refazer na página o pedido que ela mesma fez (modelo vivo de 5 min, só no hook do main world, com os XHR originais, cabeçalhos e corpo da página; só o alvo muda), trava do nonce, lista branca de 2 kinds (post_shortcode, media_comments), classificação estrita das respostas (401, 403, 429, desafio, login, mensagem de espera, HTML ou não JSON em qualquer status = disjuntor na hora, sem nova tentativa), licença direct_call com orçamento somado ao page_view, fallback para a tela no job post.
- Reexecutei: pnpm -r build e typecheck limpos; testes shared 215, extensão 528, daemon 346, mcp 82. Na rodada cheia, um teste de tempo do MCP (jobs.test.ts, get_job wait_s) falhou uma vez e passou em 3 reexecuções; o pacote mcp não mudou nesta sessão (instabilidade de tempo, a acompanhar).
- Procurei no diff e nos arquivos novos shortcodes, ids, handles e dados da conta do banco real e caminhos do Windows: nada.
- T5 fica aberta de propósito: a rampa pede dias de observação antes de subir o teto (hoje 5 por hora e 20 por dia).
- Para o usuário decidir: (1) o desvio do endpoint (refazer a consulta GraphQL que a página usa no lugar de /api/v1/media/pk/info/, que a página não chama); (2) o risco de impressão digital aceito (o pedido refeito repete o contador __req e os campos do modelo); (3) os comentários pela chamada direta nunca valem hoje (o modelo é recusado), uma sessão a seguir; (4) a chamada direta quase nunca se aplica sozinha (precisa de um carrossel aberto da grade nos últimos 5 min).

### 2026-12-19 — Claude (coordenador da execução)

#### Decisões depois da revisão (19/12/2026; o usuário deixou a escolha ao coordenador)
- Desvio do endpoint aceito: refazer só o que a página usa (a consulta GraphQL do post) é mais seguro que chamar /api/v1/media/pk/info/, que ela não chama.
- Chamada direta desligada por padrão (direct_call 0 por hora e 0 por dia em GOVERNOR_CLASS_DEFAULTS): o pedido refeito repete o contador __req e os campos do modelo, um rastro que nenhum navegador deixa, e a chamada quase nunca se aplica. Com o teto 0 o governador recusa com BUDGET_EXHAUSTED e get_post lê pela tela, como na 2.3. O código fica; testes verdes depois da mudança (shared 215, extensão 528, daemon 346, mcp 82). docs/arquitetura.md e docs/tools.md atualizados.
- T5 (rampa) fica aberta e passa para a sessão 2.8 (Chamada direta sem rastro, backlog): contadores por pedido, modelo dos comentários, modelo vivo sem custo extra e, só então e por decisão do usuário, religar com a rampa.

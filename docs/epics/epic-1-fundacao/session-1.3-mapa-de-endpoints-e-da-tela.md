---
status: todo
priority: P0
estimate: M
depends_on: [session-1.2]
---
# Sessão 1.3 — Mapa de endpoints e da tela

## Objetivo
docs/endpoints.md e docs/dom-map.md descrevem, para cada tela usada pelo projeto, qual resposta da página traz cada dado e quais seletores servem às ações, com parsers testados em fixtures inventadas.

## Contexto
Com a captura pronta (sessão 1.2), mapear de onde sai cada dado. Os nomes de campos do video-script (`../video-script/scripts/fetch.py`, função `map_ig`) dizem o que precisamos ter. Endpoints internos mudam sem aviso: por isso tudo fica em um só módulo com testes.

## Tarefas
- [ ] **T1 — Sondar as telas de leitura.** Perfil, aba de reels, grade de posts, post e reel, hashtag, busca, modal de curtidas, modal de seguidores e seguindo, comentários.
- [ ] **T2 — Sondar as telas de ação.** Inbox, conversa, nova mensagem, solicitações de mensagem, botões seguir e curtir, avisos de bloqueio e checkpoint.
- [ ] **T3 — docs/endpoints.md.** Para cada dado: tela, URL ou doc_id da resposta, caminho no JSON, paginação (cursor) e o que muda logado ou não.
- [ ] **T4 — Módulo de parsers.** packages/shared/src/ig/ com um parser por tipo de resposta, normalizando para User, Post, Comment; único lugar que conhece o formato do Instagram.
- [ ] **T5 — Fixtures e testes.** Fixtures com a forma real e dados inventados; testes que quebram quando o formato muda.
- [ ] **T6 — Seletores.** packages/extension/src/selectors.ts com os seletores das ações, por rótulo e papel antes de classe.

## Detalhes
### T1 — Sondar as telas de leitura
- Uma navegação por tela, devagar, dentro do horário ativo.
### T2 — Sondar as telas de ação
- Só observar: nenhuma mensagem enviada, nenhum seguir ou curtir.
### T3 — docs/endpoints.md
- Incluir quais dados exigem estar logado e limites observados (ex.: listas cortadas).
### T4 — Módulo de parsers
- Entradas desconhecidas não quebram: campo ausente vira `null` e um aviso de formato.
### T5 — Fixtures e testes
- Gerar a partir da forma real trocando todos os valores; nunca handles reais.
### T6 — Seletores
- `docs/dom-map.md` explica cada seletor e como verificar quando a interface mudar.

## Fora do escopo
- Tools do MCP para os dados mapeados.
- Qualquer ação real (DM, seguir, curtir).

## Pronto quando
- `docs/endpoints.md` e `docs/dom-map.md` cobrem todas as telas das tarefas T1 e T2.
- Testes dos parsers verdes sobre as fixtures.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

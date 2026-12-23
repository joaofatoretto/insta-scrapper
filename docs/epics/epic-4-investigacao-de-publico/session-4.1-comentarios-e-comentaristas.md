---
status: todo
priority: P1
estimate: M
depends_on: [session-2.3]
order: 2
---
# Sessão 4.1 — Comentários e comentaristas

## Objetivo
get_comments lista os comentários de um post (com respostas, se pedido) e quem comentou, com texto, curtidas e data, gravando as arestas comentou.

## Contexto
Quem comenta é o público mais quente de um post. As arestas `comentou` alimentam os leads (épico 5).

Situação em 23/12/2026 (revisão do plano depois das sessões 2.9 a 3.6): o `get_post` já traz até N comentários de amostra (os mais curtidos da 1ª página) e os grava (`upsertComment`); `parseComments`, `parseCommentsMedia` e `parseChildComments` existem desde o mapeamento da sessão 1.3 (`docs/endpoints.md`, Comentários e Respostas). Falta paginar tudo, as respostas, a tool e o `engaged_audience`. Os reels lidos pela aba Reels não trazem comentários, então o `engaged_audience` abre cada post (um `page_view` por post; teto de 600 por hora desde 22/12/2026). O video-script também ganha: a exportação já grava `latest_comments` do banco, e hoje os reels do modo local saem sem comentários.

## Tarefas
- [ ] **T1 — Paginação.** Abre o post e rola os comentários capturando as páginas; limite por job.
- [ ] **T2 — Respostas.** Expande respostas só quando pedido.
- [ ] **T3 — Tool get_comments.** Resposta compacta (contagem, amostra, comentaristas únicos); conteúdo marcado como não confiável.
- [ ] **T4 — Audiência engajada.** engaged_audience(conta, n posts): soma comentaristas dos últimos n posts, com frequência por pessoa.

## Detalhes
### T1 — Paginação
- Classe `list_scroll` no governador.
- Reaproveita o caminho do `get_post` (abrir o post pela tela) e os parsers que já existem; nada de parser novo sem fixture.
### T2 — Respostas
- Cada resposta guarda o comentário-pai.
### T3 — Tool get_comments
- Comentário do próprio criador marcado.
### T4 — Audiência engajada
- Ordena por número de posts em que a pessoa comentou.

## Fora do escopo
- Responder ou curtir comentários.

## Pronto quando
- Testes verdes.
- `get_comments` de um post real com 200+ comentários traz a contagem certa (ou registra o corte) e `engaged_audience` de 5 posts devolve uma lista ordenada.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

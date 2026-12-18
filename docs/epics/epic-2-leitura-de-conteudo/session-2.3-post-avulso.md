---
status: todo
priority: P1
estimate: S
depends_on: [session-2.2]
---
# Sessão 2.3 — Post avulso

## Objetivo
get_post devolve, para uma ou várias URLs ou shortcodes, legenda, métricas, música, filhos do carrossel e os primeiros comentários.

## Contexto
Equivale a `ig-urls` do video-script; também completa carrosséis e atualiza métricas.

## Tarefas
- [ ] **T1 — Leitura por shortcode.** Abre o post ou reel e captura a resposta; chamada direta para lotes pequenos dentro do orçamento.
- [ ] **T2 — Carrossel.** Todos os filhos com tipo, imagem e vídeo.
- [ ] **T3 — Tool get_post.** Lista de URLs; em lote vira job; atualiza métricas de posts já vistos.

## Detalhes
### T1 — Leitura por shortcode
- Aceita URL de /p/, /reel/ e /reels/.
### T2 — Carrossel
- Filhos em ordem, com tipo.
### T3 — Tool get_post
- Inclui até 10 comentários de amostra (conteúdo não confiável).

## Fora do escopo
- Paginação completa de comentários (sessão 4.1).

## Pronto quando
- Testes verdes.
- `get_post` de um reel, de um carrossel e de uma imagem reais devolve tudo que o `map_ig` preenche.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

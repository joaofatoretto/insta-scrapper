---
status: todo
priority: P1
estimate: M
depends_on: [session-2.1]
---
# Sessão 2.2 — Posts de uma conta

## Objetivo
list_posts lista os reels, os posts do feed (carrosséis e imagens) ou ambos de uma conta, até um limite, rolando a página como pessoa e guardando cada post normalizado.

## Contexto
Equivale a `ig-reels` e `ig-posts` do video-script, que usam a linha de base de cada criador para achar os posts acima da média.

## Tarefas
- [ ] **T1 — Modelo Post.** Mesmos campos do map_ig do video-script: tipo, legenda, hashtags, menções, data, duração, views, curtidas, comentários, música, mídia, fixado, parceria paga.
- [ ] **T2 — Aba de reels.** Rola /reels/ capturando as páginas de clips; para no limite, no fim ou no orçamento.
- [ ] **T3 — Grade de posts.** Rola o perfil capturando o feed; ignora fixados quando pedido.
- [ ] **T4 — Tool list_posts.** kind reels|posts|all, limit, since; vira job quando passa de uma tela; resposta com contagens e os campos pedidos.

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

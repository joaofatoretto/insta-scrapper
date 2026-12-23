---
status: todo
priority: P1
estimate: M
depends_on: [session-4.1]
order: 3
---
# Sessão 4.5 — Enriquecimento e filtros

## Objetivo
enrich_users completa perfis de uma lista em lote dentro do orçamento, e filter_users seleciona pessoas por bio, seguidores, tipo de conta, privacidade, link e idioma, com uma nota de aderência.

## Contexto
As listas das sessões 4.1–4.4 trazem só handle e nome; para escolher leads é preciso o perfil. O perfil de cliente ideal pode vir de `../video-script/profiles/main.md`.

Situação em 23/12/2026: o `get_profile` já lê até 50 perfis por chamada, com cache de 24 h, e grava no banco; o enriquecimento reaproveita esse job em lotes em vez de criar outro. O trabalho novo é sobretudo os filtros e a nota. Vem logo depois da 4.1 na nova ordem (os comentaristas são a primeira lista a enriquecer).

## Tarefas
- [ ] **T1 — Enriquecimento em lote.** Job que lê os perfis que faltam ou estão velhos, com teto diário próprio.
- [ ] **T2 — Filtros.** Palavras na bio e no nome, faixa de seguidores, business ou criador, categoria, privado, tem link, idioma provável.
- [ ] **T3 — Nota de aderência.** Pontuação simples e explicável a partir do perfil de cliente em config; o Claude pode refinar.
- [ ] **T4 — Tools.** enrich_users e filter_users devolvendo contagens e amostra; lista completa salva.

## Detalhes
### T1 — Enriquecimento em lote
- Reaproveita o job `profile` (lotes de até 50); classe `page_view` (a chamada direta segue desligada); perfil com menos de 7 dias não é relido.
### T2 — Filtros
- Combináveis; idioma pela bio, com confiança.
### T3 — Nota de aderência
- Cada ponto da nota diz de onde veio.
### T4 — Tools
- O filtro pode virar uma lista salva (épico 5).

## Fora do escopo
- Mensagens e campanhas.

## Pronto quando
- Testes dos filtros e da nota verdes.
- Enriquecer e filtrar 100 comentaristas reais dentro do orçamento diário.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

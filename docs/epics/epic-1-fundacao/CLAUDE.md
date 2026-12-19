---
order: 1
---
# Épico 1 — Fundação

## Objetivo
A extensão roda numa aba logada do Instagram num perfil dedicado do Chrome, conversa com o daemon e o MCP locais, captura o JSON que a página baixa, tem o mapa de endpoints e seletores, e toda ação passa pelo governador de ritmo e pelo disjuntor, com jobs longos e banco local.

## Escopo
Cobre ponte, captura, mapa, ritmo, banco e jobs. Não cobre nenhuma tool de dados para o usuário final.

## Sessões
<!-- O Jarvis adiciona uma linha aqui para cada sessão criada neste épico. -->

1. [Sessão 1.1 — Esqueleto, daemon e ping](./session-1.1-esqueleto-daemon-e-ping.md)
2. [Sessão 1.2 — Captura de rede](./session-1.2-captura-de-rede.md)
3. [Sessão 1.3 — Mapa de endpoints e da tela](./session-1.3-mapa-de-endpoints-e-da-tela.md)
4. [Sessão 1.4 — Governador de ritmo e disjuntor](./session-1.4-governador-de-ritmo-e-disjuntor.md)
5. [Sessão 1.5 — Banco local e jobs](./session-1.5-banco-local-e-jobs.md)
6. [Sessão 1.6 — Conta ativa e dados embutidos no HTML](./session-1.6-conta-ativa-e-dados-embutidos-no.md)
7. [Sessão 1.7 — Recarga automática da extensão](./session-1.7-recarga-automatica-da-extensao.md)
8. [Sessão 1.8 — Chrome separado para o Instagram](./session-1.8-chrome-separado-para-o-instagram.md)
9. [Sessão 1.9 — Limites num arquivo só e leitura mais rápida](./session-1.9-limites-num-arquivo-so-e-leitura.md)

## Pronto quando
- `ig_status` responde pelo Claude Code; a captura funciona numa conta real; `docs/endpoints.md` e `docs/dom-map.md` existem; o disjuntor abre com um sinal simulado; jobs pausam e retomam.

---
status: todo
priority: P2
estimate: S
depends_on: [session-3.5]
---
# Sessão 3.6 — Mínimo de views pelo tamanho das contas

## Objetivo
Numa run de contas pequenas, o mínimo absoluto para um post se destacar acompanha o tamanho das contas: o diretor do /viral escolhe os tamanhos de conta da run no brief, o score usa o mínimo de cada tamanho, e o padrão de 50 mil views continua quando o brief não diz nada; --min-views segue valendo para o agente ajustar.

## Contexto
Na validação da sessão 3.5, com o mínimo padrão de 50 mil views nenhum reel fora da grade foi selecionado numa run de freelancers que fazem sites (contas pequenas); com 40 mil, 2 foram. Decisão do usuário (23/12/2026): para perfis pequenos o mínimo pode ser menor; o padrão pode continuar, mas o agente pode mudar o parâmetro ou escolher o tamanho das contas que quer. Mudança no pipeline do video-script aprovada pelo usuário. Ler `../video-script/config.json` (scoring.tiers e selection), `../video-script/scripts/score.py`, `../video-script/.claude/skills/viral/SKILL.md`, `../video-script/.claude/agents/vf-scout.md` e o registro da sessão 3.5.

## Tarefas
- [ ] **T1 — Mínimo por tamanho de conta.** config.json ganha mínimos de views e de engajamento por tamanho (micro, small, mid, large, pelas faixas de scoring.tiers); score.py usa o mínimo do tamanho de cada conta quando o brief tem a linha Account sizes; sem ela, 50 mil e 1.500 como hoje; --min-views e --min-engagement continuam acima de tudo.
- [ ] **T2 — Brief e agentes.** Skill viral e vf-scout: o diretor escolhe os tamanhos de conta da run pelo pedido e escreve a linha Account sizes no brief; o scout procura contas desses tamanhos; o diretor pode passar --min-views e diz por quê.
- [ ] **T3 — Validação sem reler contas.** Na cópia 2026-12-22-web-freelancers-large-hidden-reels, com Account sizes micro e small no brief: pontuar de novo, contar selecionados (com os reels fora da grade) e rodar check_run e status; nenhuma leitura do Instagram.

## Detalhes
### T1 — Mínimo por tamanho de conta
- Proposta de partida (o subcoordenador pode calibrar pela run de validação e diz por quê): views micro 3.000, small 10.000, mid 30.000, large 50.000; engajamento micro 100, small 300, mid 800, large 1.500.
- O tamanho de cada conta vem da média dela (scoring.tiers), como o score já calcula.
### T3 — Validação sem reler contas
- Numa cópia nova dessa run ou na própria cópia; a run original não muda.

## Fora do escopo
- Ler o Instagram de novo.
- Modos de TikTok, LinkedIn e X.

## Pronto quando
- `py_compile` e `check_run.py` ok; sem a linha Account sizes, a seleção da run original sai igual à de antes.
- Na cópia, com Account sizes micro e small, o score seleciona hits de contas pequenas (com reels fora da grade quando passam do mínimo do tamanho).

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

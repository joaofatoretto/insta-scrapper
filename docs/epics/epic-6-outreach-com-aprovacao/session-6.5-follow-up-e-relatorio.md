---
status: todo
priority: P2
estimate: S
depends_on: [session-6.3, session-6.4]
---
# Sessão 6.5 — Follow-up e relatório

## Objetivo
Leads que não responderam recebem no máximo um follow-up aprovado depois de N dias, e campaign_report mostra enviados, respondidos, taxa de resposta e conversões por campanha e por origem.

## Contexto
Fecha o ciclo da prospecção e alimenta `docs/aprendizados.md`.

## Tarefas
- [ ] **T1 — Follow-up.** Um por lead, após N dias sem resposta, gerado e aprovado como as demais mensagens.
- [ ] **T2 — Relatório.** Por campanha, por origem (post, criador, tipo de interação) e por texto-base.
- [ ] **T3 — Aprendizado.** Registrar em docs o que funcionou para ajustar limites e textos.

## Detalhes
### T1 — Follow-up
- Nunca para quem respondeu ou está na supressão.
### T2 — Relatório
- Tool `campaign_report` e seção na página de revisão.
### T3 — Aprendizado
- Limites de ritmo revistos com base nos dados.

## Fora do escopo
- Sequências com mais de um follow-up.

## Pronto quando
- Testes verdes.
- Relatório de uma campanha de teste com números conferidos à mão.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

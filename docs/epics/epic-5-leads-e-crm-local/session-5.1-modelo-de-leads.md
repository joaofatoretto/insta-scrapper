---
status: todo
priority: P1
estimate: M
depends_on: [session-4.5]
---
# Sessão 5.1 — Modelo de leads

## Objetivo
O banco tem leads com origem, listas, etiquetas, notas, status de funil e uma lista de supressão, sem duplicatas e com regras de retenção.

## Contexto
Base da prospecção. Ver "Dados e privacidade" em @docs/arquitetura.md.

## Tarefas
- [ ] **T1 — Tabelas.** leads, lists, lead_lists, tags, notes, sources (post ou criador e tipo de interação), status com histórico.
- [ ] **T2 — Funil.** novo, qualificado, aprovado, contatado, respondeu, convertido, descartado.
- [ ] **T3 — Supressão.** Quem pediu para parar, respondeu não, bloqueou ou já é cliente nunca recebe DM; checado no envio.
- [ ] **T4 — Retenção.** Apagar dados de leads frios depois de N dias (config); só dados públicos necessários.

## Detalhes
### T1 — Tabelas
- Um lead por usuário do Instagram, com várias origens.
### T2 — Funil
- Histórico de mudanças com data e motivo.
### T3 — Supressão
- Checagem central usada pelo envio (épico 6).
### T4 — Retenção
- Comando que apaga e um relatório de quantos apagou.

## Fora do escopo
- Tools do MCP (sessão 5.2).

## Pronto quando
- Testes do modelo, do funil, da supressão e da retenção verdes.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

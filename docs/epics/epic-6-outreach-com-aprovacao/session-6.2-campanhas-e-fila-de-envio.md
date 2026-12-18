---
status: todo
priority: P1
estimate: L
depends_on: [session-6.1]
---
# Sessão 6.2 — Campanhas e fila de envio

## Objetivo
Uma campanha junta uma lista de leads, um texto-base e uma mensagem personalizada por lead; mensagens aprovadas entram numa fila que o daemon envia em ritmo humano, no horário ativo e dentro dos limites, com rampa de aquecimento.

## Contexto
Junta leads (épico 5) e DM pela tela (6.1). Regras de ritmo em @docs/arquitetura.md. A forma de aprovar (uma a uma ou por lote) é decisão do usuário: suportar as duas.

## Tarefas
- [ ] **T1 — Modelo de campanha.** Campanha, mensagens por lead (rascunho, aprovada, enviada, falhou, pulada), toque de aquecimento opcional e prazo.
- [ ] **T2 — Personalização.** create_campaign recebe o texto-base; o Claude escreve a mensagem de cada lead a partir do perfil e da origem (sem link na primeira mensagem).
- [ ] **T3 — Agendador.** Envia com intervalos aleatórios, intercala com navegação normal, respeita dm_new por dia e a rampa; pausa no disjuntor.
- [ ] **T4 — Tools.** create_campaign, approve_messages (uma, várias ou o lote), campaign_status, pause e resume.
- [ ] **T5 — Testes do agendador.** Relógio falso: limites, horário ativo, rampa, supressão, disjuntor.

## Detalhes
### T1 — Modelo de campanha
- Mensagem aprovada guarda quem aprovou e quando.
### T2 — Personalização
- Checagens: sem link, tamanho máximo, sem texto idêntico entre leads.
### T3 — Agendador
- Entre envios, navegação normal (feed, perfis) para não parecer só DM.
### T4 — Tools
- `approve_messages` com ids, `all_pending` ou filtro.
### T5 — Testes do agendador
- Cobrir dia de rampa, virada de dia e disjuntor no meio da fila.

## Fora do escopo
- Página de revisão (6.4) e follow-up (6.5).

## Pronto quando
- Testes do agendador verdes.
- Campanha de teste com 3 contas do usuário: aprovação, envio espaçado e status corretos.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

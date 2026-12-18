---
status: todo
priority: P1
estimate: M
depends_on: [session-6.2]
---
# Sessão 6.4 — Página de revisão

## Objetivo
O daemon serve em 127.0.0.1 uma página onde o usuário revisa, edita, aprova ou rejeita as mensagens de uma campanha, vê a fila, os limites usados e o estado do disjuntor.

## Contexto
Aprovar dezenas de mensagens no chat é ruim; a página mostra a ficha do lead ao lado. Ver ponto 5 do "O que muda" em @docs/arquitetura.md.

## Tarefas
- [ ] **T1 — Servidor da página.** Rotas só com token de sessão local, sem CORS.
- [ ] **T2 — Revisão das mensagens.** Lista por campanha com a ficha do lead ao lado; editar, aprovar, rejeitar, aprovar todas as visíveis.
- [ ] **T3 — Painel de saúde.** Uso dos orçamentos, próximos envios, disjuntor, últimos erros.
- [ ] **T4 — Card no Jarvis.** Script npm para abrir a página e pin no Highlights.

## Detalhes
### T1 — Servidor da página
- Mesmas checagens de Host do daemon.
### T2 — Revisão das mensagens
- Atalhos de teclado para aprovar e rejeitar.
### T3 — Painel de saúde
- Atualiza sozinho.
### T4 — Card no Jarvis
- `pin_highlight` com o script e a URL.

## Fora do escopo
- Edição de leads e campanhas além das mensagens.

## Pronto quando
- A página abre pelo card do Jarvis, aprova mensagens de uma campanha de teste e o estado aparece em `campaign_status`.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

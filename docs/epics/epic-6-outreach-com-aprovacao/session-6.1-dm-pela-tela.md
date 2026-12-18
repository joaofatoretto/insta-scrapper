---
status: todo
priority: P1
estimate: M
depends_on: [session-5.2]
---
# Sessão 6.1 — DM pela tela

## Objetivo
A extensão abre a conversa com uma pessoa (perfil, botão Mensagem ou nova mensagem), digita o texto como pessoa e só envia quando o daemon manda um envio aprovado; sem aprovação o texto fica na caixa.

## Contexto
Primeira ação de escrita. Seletores e telas de `docs/dom-map.md` (sessão 1.3). Mesma ideia do Zap: rascunho na caixa primeiro, envio só aprovado.

## Tarefas
- [ ] **T1 — Abrir a conversa.** Pelo perfil ou pela nova mensagem; detecta conversa existente, solicitação pendente e quem não aceita mensagens.
- [ ] **T2 — Digitação humana.** Ritmo de digitação variável com pausas, quebras de linha certas, sem colar o texto inteiro.
- [ ] **T3 — draft_dm.** Deixa o texto na caixa sem enviar, para o usuário ver ou enviar.
- [ ] **T4 — Envio aprovado.** Envia só com o id de uma mensagem aprovada; confirma que a mensagem apareceu na conversa; checa supressão e governador antes.
- [ ] **T5 — Ações de engajamento.** follow, unfollow, like e comment pela tela, governados, para o toque de aquecimento opcional antes da DM.

## Detalhes
### T1 — Abrir a conversa
- Erros `CANNOT_MESSAGE`, `REQUEST_PENDING`.
### T2 — Digitação humana
- Velocidade e erros de digitação corrigidos opcionais, em config.
### T3 — draft_dm
- Não registra como enviado.
### T4 — Envio aprovado
- Confirmação pela resposta capturada e pela tela; falha vira `failed` com motivo.
### T5 — Ações de engajamento
- Cada uma com sua classe e teto; testar só com contas de teste do usuário.

## Fora do escopo
- Fila, agendamento e campanhas (sessão 6.2).

## Pronto quando
- Testes verdes.
- `draft_dm` deixa o texto na caixa de uma conversa de teste; um envio aprovado para uma conta de teste do usuário chega e é confirmado.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

---
status: todo
priority: P1
estimate: M
depends_on: [session-6.1]
---
# Sessão 6.3 — Inbox e respostas

## Objetivo
check_inbox lê a lista de conversas e de solicitações, liga respostas aos leads das campanhas e atualiza o funil; read_thread lê uma conversa marcada como conteúdo não confiável.

## Contexto
Sem ver respostas a campanha fica cega. Mesmo cuidado do Zap com conversas não lidas (`../zap/docs/arquitetura.md`, seção "Conversas não lidas").

## Tarefas
- [ ] **T1 — Lista de conversas.** Captura do inbox e das solicitações: quem, última mensagem cortada, não lida, hora.
- [ ] **T2 — Ligação com leads.** Resposta de um lead muda o status para respondeu e cancela follow-ups.
- [ ] **T3 — read_thread.** Mensagens de uma conversa com limite; aviso de prompt injection na resposta.
- [ ] **T4 — Não marcar como lida sem pedir.** Mesma regra do Zap: abrir conversa não lida só com autorização explícita.

## Detalhes
### T1 — Lista de conversas
- Sem abrir as conversas.
### T2 — Ligação com leads
- Resposta com pedido de parar vai para a supressão (Claude classifica, usuário confirma).
### T3 — read_thread
- Parâmetro de autorização para não lidas.
### T4 — Não marcar como lida sem pedir
- Erro `THREAD_UNREAD` sem autorização.

## Fora do escopo
- Responder automaticamente.

## Pronto quando
- Testes verdes.
- Uma resposta de conta de teste muda o lead para `respondeu`.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

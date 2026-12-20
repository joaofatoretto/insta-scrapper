---
status: backlog
priority: P3
estimate: M
depends_on: [session-2.6]
---
# Sessão 2.8 — Chamada direta sem rastro

## Objetivo
A chamada direta da 2.6 só volta a ser ligada se o pedido refeito pela página não deixar rastro que um navegador normal não deixa (o contador __req e os campos por pedido do modelo repetidos), se o modelo dos comentários for aceito e se houver um modelo vivo sem custo extra; senão fica desligada de vez, com a decisão registrada.

## Contexto
<!-- Por que existe, como se encaixa, quais arquivos/docs ler primeiro (use @caminhos). -->

## Tarefas
- [ ] **T1 — Contadores por pedido.** Entender como a página gera __req e os outros campos que mudam a cada pedido e fazer o pedido refeito seguir a sequência dela sem repetir nem colidir; se não houver jeito seguro, registrar e parar aqui.
- [ ] **T2 — Modelo dos comentários.** Por que o XHR dos comentários sai com argumentos de usuário e senha no open (rejected_user) e se dá para aceitar esse modelo sem risco.
- [ ] **T3 — Modelo vivo sem custo extra.** Quando há um modelo vivo na navegação normal (sem abrir um carrossel só para isso) e se a chamada direta economiza navegações de verdade.
- [ ] **T4 — Religar com a rampa.** Só com decisão do usuário: config.json em 5 por hora e 20 por dia, conferência ao vivo e dias de observação dos sinais antes de subir; docs/arquitetura.md e docs/endpoints.md.

## Detalhes
<!-- Por tarefa: critérios de aceite, casos de borda, caminhos de arquivos (bullets simples, não checkboxes). -->

## Fora do escopo
<!-- O que NÃO fazer nesta sessão. -->

## Pronto quando
<!-- As verificações que provam que a sessão terminou (testes verdes, saída de comando, screenshot). -->

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

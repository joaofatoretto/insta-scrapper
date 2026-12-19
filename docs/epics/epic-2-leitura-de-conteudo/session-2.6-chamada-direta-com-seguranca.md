---
status: todo
priority: P2
estimate: L
depends_on: [session-2.4, session-2.5]
---
# Sessão 2.6 — Chamada direta com segurança

## Objetivo
Para consultas avulsas que hoje custam uma navegação (atualizar métricas de posts conhecidos), o daemon pode pedir à página do Instagram o mesmo endpoint que ela mesma usa, dentro do orçamento direct_call, com volta automática para a leitura pela tela, sem mudar as tools e sem aumentar o risco de bloqueio da conta.

## Contexto
Pendente desde a 2.1 (decisão do usuário ao fim da 2.3: seguir a recomendação, com atenção máxima a não ser detectado nem banido). Só depois do épico 2 pela tela (2.4 e 2.5). Ler @docs/arquitetura.md (orçamento direct_call, governador, disjuntor), @docs/endpoints.md (Post e reel por shortcode, Comentários, Sinais de bloqueio) e @packages/daemon/src/governor.

## Tarefas
- [ ] **T1 — Sondagem das requisições da página.** Registrar (só a forma, sem valores) os cabeçalhos e parâmetros que a própria página manda em /api/v1/media/<pk>/info/ e no REST de comentários; nenhuma chamada nova nessa tarefa.
- [ ] **T2 — Chamada pela página.** A extensão faz o fetch no contexto da página (mesma origem, cookies e cabeçalhos da página), só para uma lista branca de endpoints já vistos a página usar; sem paralelismo.
- [ ] **T3 — Governador e disjuntor.** Cada chamada pede licença direct_call (teto baixo por hora e por dia, espaçamento com jitter, horário ativo); 401, 403, 429, checkpoint, login_required ou feedback_required abrem o disjuntor na hora.
- [ ] **T4 — Uso no get_post.** refresh de métricas de posts já no banco usa a chamada direta quando há orçamento; sem orçamento ou com erro, volta para a leitura pela tela.
- [ ] **T5 — Rampa e conferência ao vivo.** Começar com teto mínimo, conferir os sinais de bloqueio por alguns dias antes de subir; docs/arquitetura.md e docs/endpoints.md.

## Detalhes
### Princípios anti-bloqueio (valem para todas as tarefas)
- Só endpoints que a própria página usa na navegação normal, chamados de dentro da página (mesma origem, cookies e cabeçalhos que a página manda), nunca do daemon nem com cabeçalhos montados à mão fora do padrão observado.
- Ritmo mais lento que o de uma pessoa: uma chamada por vez, intervalo com jitter, teto por hora e por dia baixo (começar em poucas dezenas por dia), só com a aba aberta e logada e dentro do horário ativo.
- Somar ao uso da conta: page_view e direct_call juntos nunca passam do que uma pessoa faria; o governador conta os dois.
- Qualquer resposta suspeita (401, 403, 429, checkpoint_required, login_required, feedback_required, challenge, redirecionamento para login, corpo HTML no lugar de JSON) abre o disjuntor na hora e para tudo; nada de nova tentativa automática.
- Fallback para a leitura pela tela quando não há orçamento; a tool nunca muda de contrato.
- Rampa: teto mínimo nos primeiros dias, subir só depois de dias sem nenhum sinal; registrar em docs/endpoints.md o que foi visto.
### T1 — Sondagem
- Só observar requisições que a página já faz (net-probe, forma sem valores); nenhuma chamada nova.

## Fora do escopo
- Endpoints que a página não usa, paginação longa de listas (seguidores, curtidas: épico 4), qualquer ação (curtir, seguir, DM): ações são só pela tela.

## Pronto quando
- Testes verdes; ao vivo, refresh de métricas de alguns posts pela chamada direta dentro do teto, sem nenhum sinal de bloqueio; disjuntor testado com respostas simuladas; docs atualizados.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

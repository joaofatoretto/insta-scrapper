---
status: done
priority: P1
estimate: M
depends_on: [session-6.2]
assignee: claude
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 6.4 — Página de revisão

## Objetivo
O daemon serve em 127.0.0.1 uma página onde o usuário revisa, edita, aprova ou rejeita as mensagens de uma campanha, vê a fila, os limites usados e o estado do disjuntor.

## Contexto
Aprovar dezenas de mensagens no chat é ruim; a página mostra a ficha do lead ao lado. Ver ponto 5 do "O que muda" em @docs/arquitetura.md.

## Tarefas
- [x] **T1 — Servidor da página.** Rotas só com token de sessão local, sem CORS.
- [x] **T2 — Revisão das mensagens.** Lista por campanha com a ficha do lead ao lado; editar, aprovar, rejeitar, aprovar todas as visíveis.
- [x] **T3 — Painel de saúde.** Uso dos orçamentos, próximos envios, disjuntor, últimos erros.
- [x] **T4 — Card no Jarvis.** Script npm para abrir a página e pin no Highlights.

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

### 2026-12-23 — Claude

**Estado:** T1 a T3 feitas. T4 fica aberta: o script existe e foi testado, mas o card do Jarvis aponta para o checkout principal, que só tem o script depois de o branch entrar. O coordenador faz o pin, testa pelo card e marca a T4. Tudo foi visto com dados inventados e sem extensão ligada: nada foi enviado.

**Branch:** `worktree-session-6-4`, um commit. O rebase sobre a main com a 6.3 teve quatro conflitos pequenos, de linhas somadas no mesmo lugar (`campaigns.ts`, `daemon.ts`, `methods.ts` e `index.ts` do shared); ficaram os dois lados. Sem migração.

#### O que foi feito
- **T1, Servidor da página.** `packages/daemon/src/review/`: rotas em `/revisao`, no servidor do daemon, com a mesma checagem de Host. Os dados saem só com uma sessão, e só há sessão enquanto `pnpm review` avisa que a página está aberta (`review_hold`).
- **T2, Revisão.** `packages/daemon/review-page/`, TypeScript sem framework nem dependência nova. A ficha do lead fica ao lado de cada mensagem. `A` aprova, `R` rejeita, `E` edita, `J` e `K` andam, `Z` desfaz, `Shift A` aprova as que apareceram na tela. Visões por situação, com as enviadas, as com problema e as puladas.
- **T3, Painel.** Atualiza a cada 4 s: próximos envios, limites usados e o que resta, disjuntor e últimos erros. Não pergunta nada à aba.
- **T4, Script.** `pnpm review`: com o daemon no ar, só o avisa, e parar não mexe nele; sem daemon, começa um, que para junto. Mostra o endereço que o card lê.
- Documentado em `docs/arquitetura.md` (Página de revisão), `docs/tools.md` e no `CLAUDE.md` da raiz (só o script).

#### Decisões
- **Nenhum segundo jeito de aprovar nem de enviar.** A página chama `campaign_approve` com os ids e o `review` do que mostrou, `outbound_edit` e `outbound_cancel`. O único método novo sobre mensagens, `outbound_reopen`, só volta atrás: tira uma aprovação ou desfaz uma rejeição do usuário enquanto nada saiu. Uma rejeitada volta com as checagens de um texto novo. O que a 6.3 tirou da fila (`REPLIED`, `SUPPRESSED`) não volta.
- **Rejeitar a última mensagem termina a campanha** (já era assim). Desfazer a traz de volta pausada (`REOPENED`), e só o usuário a retoma.
- **"Aprovar todas as visíveis" é o que apareceu na tela**, não a página inteira carregada. A pergunta mostra cada texto, e o foco começa em Voltar.
- **O token da sessão não é cookie:** cookies de `127.0.0.1` valem para qualquer porta, então outro programa local o receberia. Ele fica só na memória da página.
- **Um envio não confirmado se resolve também na página**, com o método da CLI (`outbound_resolve`) e uma segunda pergunta que diz de quem é e o risco. Não existe "enviar de novo".
- **Sem fotos de perfil:** as URLs vencem e avisariam o CDN.

#### Evidência
- No código final, depois do rebase: `pnpm -r build` e `pnpm -r typecheck` com código 0; testes: shared 283, extension 754, daemon 825, mcp 164, todos verdes.
- 39 testes são desta sessão: 24 do servidor, do desfazer e do script, e 15 num Chromium de verdade (outra página do mesmo navegador não lê, não ganha sessão, não aprova e não põe a página num quadro; HTML num nome é só texto; tecla segurada, clique duplo, texto trocado, resposta perdida). Tirar três das proteções, uma por vez, fez o teste de cada uma falhar.
- **Pronto quando, menos o card:** quatro mensagens de uma campanha inventada aprovadas em lote na página; `campaign_status`, pelo servidor MCP compilado via stdio, passou de 10 rascunhos e 2 aprovadas para 6 e 6, as quatro com `approvedVia: page`.
- `pnpm review` com o daemon no ar e sem ele; SIGTERM no grupo de processos, como o Jarvis faz: tudo parou em 52 ms. O endereço apareceu em menos de 1 s.
- **Revisão independente** do código, só leitura, em duas voltas: 9 problemas na primeira e 4 na segunda, nenhum no daemon que levasse a um segundo envio. O mais sério: segurar Enter em "Não está lá" respondia à própria pergunta, o que liberaria a pessoa para outra mensagem. Também: um toque ou clique duplo aprovava o que ninguém leu. Todos corrigidos. As correções da segunda volta e a junção com a 6.3 não passaram por outra revisão.
- **Crítica de desenho independente**, só pelas telas: a maior parte aplicada (só a mensagem escolhida mostra as teclas, avisos menores, textos que se contradiziam).
- Telas vistas a 1920, 1366, 1024, 820 e 390, claro e escuro, em todos os estados pedidos. Varredura do que entra no commit: nada real.

#### Não visto
- A página aberta pelo card do Jarvis, e no Chrome do Windows (outra fonte e emojis).
- Um envio de verdade com a página aberta, e desfazer enquanto a DM está sendo digitada: só pelas regras e pelos testes do banco.
- Leitor de tela.

#### Limite conhecido
- Um programa que roda como o usuário na mesma máquina pode fingir ser o navegador enquanto a revisão está aberta. Ele também pode ler o arquivo do token do daemon.

#### Próximos passos (fora desta sessão)
- **6.5:** o relatório entra como mais uma visão (`VIEWS` em `app.ts`) e mais uma operação (`ReviewOps` em `types.ts`). O `reopen` trata toda mensagem de campanha como a primeira, como as outras regras: o follow-up precisa da sua.

#### Para o usuário
- O daemon precisa ser reiniciado no código novo antes de o card funcionar; com um daemon antigo no ar, `pnpm review` diz isso e para.
- Se o card começar o daemon, parar o card para o daemon e os envios. Para as campanhas seguirem sem a página, deixe `pnpm daemon` rodando à parte.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li o servidor da página, as sessões, o script, as mudanças no `Outbox` e nas campanhas, e a lista de testes, e olhei as telas (claro, escuro, 1920, 1366, 1024 e 390, o lote, o envio não confirmado e o disjuntor aberto). A página só chama os métodos que já existiam; aprovar pede o review do que foi mostrado; não há como mandar enviar nem reenviar; nada do que vem de fora vira HTML.
- No worktree: `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test` com código 0 (shared 283, extension 754, daemon 825, mcp 164).
- **T4:** levada à `main` por fast-forward, compilada, e o daemon reiniciado da `main`. `pnpm review` achou o daemon no ar e disse o endereço; a página abriu (200, com a política fechada); sem Origin, com outro Origin e sem token as rotas recusaram; com a sessão, o painel trouxe a campanha de teste. Card "Revisão de mensagens" fixado no Highlights (script `review`). O clique no card, dentro do Jarvis, fica para o usuário: testei o mesmo comando que ele roda.
- Varredura do branch contra o banco local: nada real.

### 2026-12-23 — Claude (coordenador)

**Card do Jarvis:** o usuário clicou no card "Revisão de mensagens" e disse que está feito. Era o que faltava ver da T4.

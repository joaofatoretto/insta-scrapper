---
status: done
priority: P1
estimate: M
depends_on: [session-6.1]
assignee: claude
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 6.3 — Inbox e respostas

## Objetivo
check_inbox lê a lista de conversas e de solicitações, liga respostas aos leads das campanhas e atualiza o funil; read_thread lê uma conversa marcada como conteúdo não confiável.

## Contexto
Sem ver respostas a campanha fica cega. Mesmo cuidado do Zap com conversas não lidas (`../zap/docs/arquitetura.md`, seção "Conversas não lidas").

## Tarefas
- [x] **T1 — Lista de conversas.** Captura do inbox e das solicitações: quem, última mensagem cortada, não lida, hora.
- [x] **T2 — Ligação com leads.** Resposta de um lead muda o status para respondeu e cancela follow-ups.
- [x] **T3 — read_thread.** Mensagens de uma conversa com limite; aviso de prompt injection na resposta.
- [x] **T4 — Não marcar como lida sem pedir.** Mesma regra do Zap: abrir conversa não lida só com autorização explícita.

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

### 2026-12-23 — Claude

**Estado:** T1 a T4 feitas, no branch `worktree-session-6-3` (um commit, em cima da `main`, sem conflito: ela não tinha mudado). Falta ver ao vivo uma resposta de verdade: a da outra conta do usuário não tinha chegado até o fim da sessão. A ligação da resposta com o lead está provada só com o daemon de verdade e a aba simulada.

#### O que foi feito
- **T1, Lista de conversas.** Tool `check_inbox` e job `inbox`: o inbox, as solicitações e as ocultas, lidos do que a página baixa ao carregar, sem abrir nenhuma conversa. Parser `parseDirectInbox` em `packages/shared/src/ig/direct.ts`. A extensão não mudou.
- **T2, Ligação com leads** (`packages/daemon/src/inbox/replies.ts`). Uma resposta põe o lead em `respondeu` e cancela, com `REPLIED`, o que esperava por ele em qualquer campanha (rascunho, aprovada, sem texto, e o follow-up da 6.5). `campaignRefusal` confere de novo antes do clique. Tool `suppress` e, no terminal, `pnpm -s insta suppress` e `unsuppress`.
- **T3, `read_thread`** e job `thread`: as últimas mensagens de uma conversa, com limite e o aviso de não confiável.
- **T4, `THREAD_UNREAD`:** sem `allow_unread`, que a tool reserva a um pedido do usuário, nada é aberto nem mostrado.
- Migrações 16 e 17 (`dm_replies`: pessoa, conta, conversa e horas; nunca o texto). A 17 existe porque a revisão pediu mais uma coluna depois de a 16 já ter rodado no banco do usuário.
- Documentado em `docs/tools.md`, `docs/arquitetura.md` (Inbox e respostas), `docs/endpoints.md` e `docs/dom-map.md`.

#### Decisões
- **Ler sem abrir.** A página baixa as mensagens das conversas visíveis junto com a lista. `read_thread` usa essas: uma não lida autorizada continua não lida. Só sem elas a conversa é aberta, e só com a autorização, mesmo que esteja lida: uma mensagem que chegasse no meio seria marcada como lida.
- **Não lida, na dúvida.** Só conta como lida se o recibo de leitura da conta alcança a última atividade e ela não está marcada; fora da lista também é não lida.
- **O que é uma resposta:** uma mensagem da pessoa depois da DM que saiu daqui; sem nenhuma, depois da primeira que a conta escreveu à mão. Quem escreveu primeiro e os avisos do Instagram não contam. Uma correção no histórico do lead zera as de antes. Um descartado continua descartado, com a resposta no histórico.
- **Nenhuma resposta passa despercebida:** ela é nova até uma tool a mostrar, vem primeiro com qualquer filtro, e aparece em `missed` se a conversa já saiu da lista.
- **Privacidade:** o que se lê fica 15 min na memória do daemon e sai só na resposta da tool. Os params do job têm uma referência sorteada, não o id da conversa. De quem não é lead nem recebeu mensagem daqui, nada é gravado.
- **Supressão assimétrica:** pôr tem tool e cancela o que esperava, também o avulso; tirar é só do usuário, num terminal, com uma palavra digitada.
- Uma DM avulsa não é cancelada por uma resposta: pode ser justamente o que o usuário está escrevendo de volta.

#### Ao vivo, só leitura
- Nada enviado, curtido, seguido, aceito ou comentado. Uns 20 `page_view`: o inbox, as solicitações e, uma vez, a conversa com a outra conta do usuário, com a última mensagem já sendo a da própria conta.
- 14 conversas (todas as da conta), 1 não lida, 0 solicitações recentes. A não lida continuou não lida depois de todas as cargas, e `read_thread` nela deu `THREAD_UNREAD`. A conversa de teste foi lida pelo handle, sem abrir.
- Pelo servidor MCP compilado: as tools `check_inbox` e `read_thread` respondem. Os textos das conversas de quem não é lead não estão no banco, na auditoria, nos arquivos de jobs nem no log.
- Cópia do banco antes da migração (`insta.db.v15-backup`), e migração 16 testada numa cópia, já apagada. Nenhum sinal de bloqueio.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` com código 0. Testes: shared 283, extension 754, daemon 786, mcp 164. Na execução final um teste de `download.test.ts` falhou com a máquina carregada (também numa anterior); é um arquivo que esta sessão não mudou, e passou sozinho nas duas vezes (31 de 31).
- **Revisão independente** por um subagente, só leitura, em duas voltas: 12 problemas na primeira e 9 na segunda, todos corrigidos. Entre eles: uma conversa lida podia ser aberta com uma mensagem a chegar; a aba podia ficar parada numa conversa; a supressão pelo handle podia proteger a pessoa errada; uma resposta nova podia nunca ser avisada. As correções da segunda volta não passaram por outra revisão.
- Varredura do que mudou contra o banco local: nada real.

#### Não visto
- Ao vivo: uma resposta de um lead, uma conversa em grupo, uma solicitação recente, um inbox com mais de uma página, `read_thread` abrindo uma conversa.
- Se uma ligação ou uma reação chega como mensagem: contaria como resposta. Uma resposta automática de conta comercial conta.
- `unsuppress` num terminal de verdade: só com testes.

#### Próximos passos (fora desta sessão)
- **Inbox com mais conversas do que a página traz:** só a primeira página é lida, e a tool avisa quando há mais. Rolar a lista pede mexer na extensão.
- **6.5:** `hasReplied` e `repliedAt` (`campaigns/rules.ts`) dizem quem respondeu, e `dm_replies` tem as horas para o relatório. O follow-up ainda precisa da sua regra em `alreadyContacted`, e o job `outbound` deve recusar se a conversa aberta tiver mensagem da pessoa depois da primeira DM.
- O `CLAUDE.md` da raiz não cita `suppress` e `unsuppress`: não mexi nele.

#### Para o usuário
- Responder da outra conta à DM de teste da 6.2 e não abrir a conversa. Depois, `check_inbox` deve mostrar a resposta como nova e o lead em `respondeu`: é o que falta do "Pronto quando".
- Reabrir o Claude Code para as tools novas aparecerem.
- O banco local está na versão 17; o código de antes não o abre mais.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita, com uma verificação pendente.**

- Li o módulo `inbox` do daemon, os jobs, a detecção de respostas, as migrações 16 e 17, as tools, a CLI da supressão e a lista de testes. Os textos ficam só na memória do daemon, por 15 min; `dm_replies` guarda pessoa, conta, conversa e horas, só de quem é lead ou recebeu mensagem daqui. Sem `allow_unread` nada é aberto. `hasReplied` está em `campaignRefusal`, conferido de novo antes do clique.
- No worktree: `pnpm -r build` e `pnpm -r typecheck` com código 0; testes: shared 283, extension 754, daemon 786, mcp 164. O preparo do Chromium em `hook-browser.test.ts` estourou o prazo com a máquina carregada; sozinho, passou.
- **Ao vivo:** `check_inbox` pelo servidor MCP compilado: 14 conversas, 1 não lida (continua não lida), o lead de teste achado, com a última mensagem sendo a nossa. Nada foi enviado; nenhuma linha em `dm_replies`.
- Varredura do branch contra o banco local: nada real.
- **Pendente:** a resposta da outra conta ainda não chegou, então "uma resposta de conta de teste muda o lead para `respondeu`" está provado só com a aba simulada. Falta o usuário responder; depois, rodo `check_inbox` de novo.
- Levada à `main` por fast-forward.

### 2026-12-23 — Claude (coordenador)

**Verificação pendente, segunda tentativa:** `check_inbox` de novo às 23:07 de 23/12/2026, com o código final do épico: a resposta da outra conta do usuário ainda não chegou. Continua faltando ver ao vivo um lead passar a `respondeu`.

### 2026-12-23 — Claude (coordenador)

**Verificação pendente feita: o "Pronto quando" está completo.**

- O usuário respondeu da outra conta à DM de teste. `check_inbox`, pelo servidor MCP compilado, mostrou 1 resposta nova e o lead passou de `contatado` a `respondeu`, com o motivo no histórico. A conversa continua não lida: nada foi aberto.
- `dm_replies` tem só a pessoa, a conta, a conversa e as horas. `campaign_report` passou a dizer 1 resposta em 1 enviada.

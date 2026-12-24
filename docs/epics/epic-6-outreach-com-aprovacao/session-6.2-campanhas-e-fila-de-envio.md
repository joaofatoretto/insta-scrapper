---
status: done
priority: P1
estimate: L
depends_on: [session-6.1]
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 6.2 — Campanhas e fila de envio

## Objetivo
Uma campanha junta uma lista de leads, um texto-base e uma mensagem personalizada por lead; mensagens aprovadas entram numa fila que o daemon envia em ritmo humano, no horário ativo e dentro dos limites, com rampa de aquecimento.

## Contexto
Junta leads (épico 5) e DM pela tela (6.1). Regras de ritmo em @docs/arquitetura.md. A forma de aprovar (uma a uma ou por lote) é decisão do usuário: suportar as duas.

## Tarefas
- [x] **T1 — Modelo de campanha.** Campanha, mensagens por lead (rascunho, aprovada, enviada, falhou, pulada), toque de aquecimento opcional e prazo.
- [x] **T2 — Personalização.** create_campaign recebe o texto-base; o Claude escreve a mensagem de cada lead a partir do perfil e da origem (sem link na primeira mensagem).
- [x] **T3 — Agendador.** Envia com intervalos aleatórios, intercala com navegação normal, respeita dm_new por dia e a rampa; pausa no disjuntor.
- [x] **T4 — Tools.** create_campaign, approve_messages (uma, várias ou o lote), campaign_status, pause e resume.
- [x] **T5 — Testes do agendador.** Relógio falso: limites, horário ativo, rampa, supressão, disjuntor.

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

### 2026-12-23 — Claude

**Estado:** T1 a T5 feitas. Uma campanha ao vivo com um lead (a outra conta do usuário) saiu pela fila: uma DM, confirmada pelo Instagram e pela tela. O "Pronto quando" pede 3 contas do usuário e só há uma outra conhecida: o espaçamento, vários leads e a navegação entre envios foram provados só com o relógio falso e a aba simulada.

#### O que foi feito
- **T1, Modelo.** Migração 15: `campaigns`, `campaign_entries` (um lead e a mensagem dele), `campaign_reviews` (o que foi mostrado para aprovar, só com hashes) e `message_approvals.via` (`chat`, `terminal`, `page`). Regras em `packages/daemon/src/campaigns/rules.ts`; operações em `campaigns.ts`. Toque de aquecimento (`like` ou `follow`) e prazo (14 dias por padrão).
- **T2, Personalização.** `create_campaign` recebe o texto-base; `write_messages` guarda o texto de cada lead. Checagens em `packages/shared/src/campaigns.ts`: sem link, até 500 caracteres, sem campo por preencher, diferente do texto-base e do de qualquer outra pessoa, sem contar o nome.
- **T3, Agendador** (`campaigns/scheduler.ts`). Um job `outbound` por mensagem, um por vez, com um intervalo sorteado de 4 a 45 min (`CAMPAIGN_GAP`), e um job `browse` no meio dele (`jobs/browse.ts`: página inicial e perfis de criadores, sem guardar nada). Horário ativo, orçamento e rampa vêm do governador (`check`, novo, só pergunta).
- **T4, Tools** (`packages/mcp/src/campaign-tools.ts`): `create_campaign`, `write_messages`, `campaign_status`, `approve_messages`, `pause_campaign` (com `end`, encerra) e `resume_campaign`. `write_messages` não estava no plano: sem ela não havia como guardar nem trocar os textos.
- **T5, Testes:** 30 em `packages/daemon/test/campaigns.test.ts` (rampa, virada de dia, horário ativo, supressão, disjuntor no meio da fila, conta trocada, queda antes e depois do clique) e 3 em `packages/mcp/test/campaigns.test.ts`.
- Documentado em `docs/tools.md`, `docs/arquitetura.md` (Campanhas) e no `CLAUDE.md` da raiz.

#### Decisões
- **Não há um segundo jeito de aprovar nem de enviar.** As regras da campanha entraram em `Outbox.refusal` e `claim`, conferidas de novo logo antes do clique: campanha ativa, prazo, conta da campanha, e só o job que o agendador criou. `send_approved` recusa uma mensagem de campanha.
- **Uma primeira mensagem por pessoa, de qualquer campanha.** Contam o funil, toda DM que foi ou pode ter ido, o que a retenção deixou anotado e uma conversa que já existe na tela. Só uma correção no histórico do lead, um por vez, libera; quem aprova vê então `lastDmAt`.
- **`approve_messages` só grava o sim do usuário.** Exige o `review` de cada página de rascunhos mostrada; uma mensagem escrita ou mudada depois impede o lote inteiro. Os rascunhos nunca vêm cortados. Nada no código prova que o usuário leu: isso é a descrição da tool que exige.
- **A campanha para sozinha** com o disjuntor aberto, um envio sem resposta certa, uma recusa do Instagram ou três falhas seguidas, e só volta com `resume_campaign`.
- **A fila continua por ordem de chegada:** uma leitura longa em andamento atrasa o envio até terminar. Interromper leituras exigiria que cada job soubesse voltar à página.
- **Um job pode nascer com a conta fixa**, e `engage` confere a pessoa e a conta logo antes do clique.
- **`pnpm -s insta cancel <id>`**, novo: quem tem uma DM avulsa aprovada não entra numa campanha, e faltava como desistir dela.

#### Ao vivo, só com a outra conta do usuário
- Cópia do banco antes da migração (`insta.db.v14-backup`), migração testada numa cópia, daemon reiniciado no código final. A extensão não mudou e não foi reinstalada.
- A primeira tentativa de campanha foi **recusada** (`ALREADY_CONTACTED`), pela DM da 6.1. O histórico do lead foi então corrigido, com o motivo gravado, e a campanha aceita.
- **Uma DM nova**, com um texto inventado. A aprovação está no banco em nome de "Claude, teste permitido pelo usuário": ele permitiu DMs de teste entre as contas dele, mas não leu este texto antes. O agendador criou o job na hora, a pausa do governador levou uns 2,5 min, e ela ficou `sent`, `confirmedBy: both`, com uma só licença `dm_new`. A campanha terminou sozinha.
- Depois: outra campanha para a mesma pessoa, a correção em lote e retomar a campanha, tudo recusado.
- Um job `browse` começado à mão: 2 páginas, nada gravado no banco.
- No fim: nenhuma campanha ativa, nenhuma mensagem aprovada à espera, nenhum job aberto, disjuntor fechado, nenhum sinal de bloqueio.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` com código 0; testes no código final: shared 276, extension 754, daemon 753, mcp 158, todos verdes.
- Com a máquina carregada por outro projeto, execuções anteriores da suíte tiveram falhas de tempo, em arquivos que esta sessão não mudou: `hook-browser.test.ts` (duas vezes, no preparo do Chromium), a de `leads.test.ts` que refaz o arquivo do banco, uma de `download.test.ts` e a de `daemon.test.ts` que a 5.1 já descreve. Todas passaram sozinhas e na execução final.
- **Revisão independente** por um subagente, só leitura, em duas voltas: 11 problemas na primeira e 5 na segunda, nenhum que repetisse uma mensagem de campanha, a enviasse sem aprovação ou da conta errada. Entre eles: o toque de aquecimento podia sair da conta errada ou seguir outra pessoa, e parava todas as campanhas à espera do orçamento dele; trocar só o nome passava com nomes comuns; links conhecidos passavam. Todos corrigidos, com teste. As correções da segunda volta não passaram por outra revisão.
- Varredura do que mudou contra o banco local: nada real.

#### Não visto
- Ao vivo: intervalo entre dois envios, `browse` começado pelo agendador, toque de aquecimento, mais de um lead, conta trocada, pausa no meio.
- `approve_messages` com um sim de verdade do usuário no chat, e `pnpm -s insta cancel` num terminal.
- O toque confere a conta no daemon um instante antes do clique, não na própria página, como o envio faz.

#### Próximos passos (fora desta sessão)
- **6.3:** `messages.thread_id` e `campaign_entries` ligam a resposta à campanha.
- **6.4:** a página usa `campaign_get` e `campaign_approve` com `via: "page"`, ou `outbound_approve` uma a uma; editar é `outbound_edit`, e rejeitar, `outbound_cancel`.
- **6.5:** `campaign_entries.kind` já aceita `follow_up`, mas `campaignRefusal` trata toda mensagem de campanha como a primeira: o follow-up precisa da sua regra.

#### Para o usuário
- Ver na outra conta se a segunda DM de teste chegou, uma vez só.
- Se houver uma terceira conta, dizer qual, para repetir a campanha ao vivo com mais de um lead.
- Dizer se o intervalo entre envios serve (mediana de 12 min; com 5 por hora e a rampa, hoje cabem 15 por dia).
- Reabrir o Claude Code para as tools novas aparecerem: o servidor MCP desta sessão é de antes delas.
- O banco local está na versão 15; o código de antes não o abre mais.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li as regras, o agendador, o modelo, os métodos, as tools, as mudanças no `Outbox`, na fila e nos leads, e a lista de testes. As regras da campanha estão dentro de `Outbox.refusal`, que `claim` chama na mesma transação do clique: só o job do agendador, na conta da campanha, para quem nunca foi contatado. O estado de um envio é lido da mensagem, nunca do job, então reiniciar ou retomar não repete ninguém. `approve_messages` só vale para as páginas mostradas.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 276, extension 754, daemon 753, mcp 158).
- **No banco e na auditoria:** uma DM nova nesta sessão, com uma aprovação e uma licença `dm_new`, confirmada pela rede e pela tela; as duas DMs de teste (6.1 e 6.2) têm textos diferentes e foram só para a outra conta do usuário.
- **"3 contas do usuário" fica aberto:** só uma outra conta é conhecida. Vários leads, intervalos e estados estão provados com relógio e aba falsos.
- Varredura do que entra no commit contra o banco local: nada real.

### 2026-12-23 — Claude (coordenador)

**Decisões do usuário depois da execução.**

- **Intervalo entre envios:** 12 min pareceu demais. `CAMPAIGN_GAP` passou a mediana 6 min, sorteado de 2 a 25 (era 12, de 4 a 45). Os tetos de `dm_new` não mudaram e são eles que limitam quantas saem: 5 por hora, e por dia de 10 até 35, com a rampa. Primeiras mensagens e follow-ups contam juntos.
- **Lead convertido:** nunca é alvo de campanha nem de follow-up, mas pode receber uma resposta ou uma DM avulsa aprovada; por isso não entra na supressão. O código já fazia assim; entrou um teste (também converter depois de aprovado) e o motivo `customer` ficou descrito como o cliente que não deve receber nada.
- **Aprovar no chat, na página e no terminal:** os três ficam.
- **"3 contas do usuário":** ele não tem uma terceira. O teste ao vivo com vários leads não vai ser feito; vários leads estão provados com relógio e aba simulados.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 283, extension 754, daemon 881, mcp 166).

### 2026-12-24 — Claude (coordenador)

**Primeira campanha real, com vários leads (24/12/2026).**

- Cinco pequenos negócios sem site no perfil, escolhidos pela busca do Instagram e conferidos na web. O usuário reviu os textos em três voltas e aprovou os cinco no chat; a aprovação está no banco, com `via: chat`.
- **5 de 5 enviadas**, uma por pessoa, em 42 min, com intervalos sorteados de 8 a 18 min. Todas com `confirmedBy: both`. Nenhuma repetida, nenhum sinal de bloqueio; a campanha terminou sozinha (`COMPLETED`), com `dm_new` em 5 de 5 na hora.
- Isto cobre ao vivo o que faltava: vários leads, envio espaçado e estados corretos, com clientes possíveis em vez de 3 contas do usuário.
- **Uma primeira mensagem não pode ser dividida em partes:** a quem não segue a conta, o Instagram só aceita uma mensagem até a pessoa aceitar a conversa.
- O usuário mandou marcar as sessões 5.1 a 6.5 como `done`.

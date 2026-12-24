---
status: done
priority: P2
estimate: S
depends_on: [session-6.3, session-6.4]
assignee: claude
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 6.5 — Follow-up e relatório

## Objetivo
Leads que não responderam recebem no máximo um follow-up aprovado depois de N dias, e campaign_report mostra enviados, respondidos, taxa de resposta e conversões por campanha e por origem.

## Contexto
Fecha o ciclo da prospecção e alimenta `docs/aprendizados.md`.

## Tarefas
- [x] **T1 — Follow-up.** Um por lead, após N dias sem resposta, gerado e aprovado como as demais mensagens.
- [x] **T2 — Relatório.** Por campanha, por origem (post, criador, tipo de interação) e por texto-base.
- [x] **T3 — Aprendizado.** Registrar em docs o que funcionou para ajustar limites e textos.

## Detalhes
### T1 — Follow-up
- Nunca para quem respondeu ou está na supressão.
### T2 — Relatório
- Tool `campaign_report` e seção na página de revisão.
### T3 — Aprendizado
- Limites de ritmo revistos com base nos dados.

## Fora do escopo
- Sequências com mais de um follow-up.

## Pronto quando
- Testes verdes.
- Relatório de uma campanha de teste com números conferidos à mão.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T3 feitas. Nada foi enviado no Instagram e nenhuma conversa foi aberta: o follow-up foi provado só com a aba e o inbox simulados. O relatório foi conferido à mão na campanha de teste da 6.2 e numa campanha inventada.

#### O que foi feito
- **T1, Follow-up.** Uma campanha à parte, ligada à das primeiras mensagens (migração 18: `follow_up_of`, `follow_up_days`, `follow_up_open`). Tool `create_follow_up`; os textos, a aprovação e o envio são os de sempre. As regras estão em `followUpRefusal` (`campaigns/rules.ts`), conferidas ao criar, escrever, aprovar, desfazer, antes do job e na transação do clique. O job lê o inbox antes de cada um, e depois a conversa aberta (`sinceFirst`, `jobs/outbound.ts`).
- **T2, Relatório.** `campaigns/report.ts`, tool `campaign_report` e a visão "Relatório" na página de revisão (`review-page/report.ts`), de uma campanha ou de todas. Num follow-up, cada cartão mostra também a primeira mensagem que a pessoa recebeu.
- **T3, Aprendizado.** `docs/aprendizados.md`: o que o uso mostrou de ritmo, bloqueio e tela, como preencher depois de uma campanha real e quando mexer num limite. Diz que ainda não há nada a concluir de textos nem de taxas. **Nenhum limite mudou.**
- `docs/tools.md`, `docs/arquitetura.md` e o `CLAUDE.md` da raiz atualizados, este também com `suppress` e `unsuppress` (faltava desde a 6.3).

#### Decisões
- **Campanha à parte**, e não mais mensagens na mesma: a primeira pode já ter acabado, e o prazo dela não conta mais. O follow-up tem o seu.
- **Um por pessoa, para sempre:** qualquer follow-up que foi, ou pode ter ido, impede outro, também depois da retenção e de uma correção no histórico. Uma correção também não apaga uma resposta que se viu.
- **Só para quem está em `contatado`**, com a primeira confirmada, da mesma conta, há N dias (padrão 5, de 2 a 30), e sem nenhuma outra DM depois.
- **Na dúvida, não sai** (`REPLY_UNKNOWN`). O inbox só traz as conversas mais novas (13 ou 14): quem não está ali é pulado, a não ser que o usuário deixe abrir a conversa ao criar (`open_unlisted`), o que pode marcar uma resposta como lida. Uma conversa não lida nunca é aberta.
- **Uma resposta é da última mensagem que saiu antes dela**, pela mesma conta, sem prazo. A conversão é da campanha que começou a conversa, mesmo com DMs avulsas no meio.
- **Menos de 30 pessoas: a conta, nunca a taxa.** Com 30 ou mais, a taxa com a faixa de 95%.
- **Conta no orçamento de `dm_new`**, como a primeira mensagem.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` com código 0; testes: shared 283, extension 754, daemon 873, mcp 166, todos verdes. 40 são de `follow-up.test.ts` e `report.test.ts`. Tirei 18 proteções, uma por vez, numa cópia: um teste caiu em cada uma (uma escapou na primeira vez, e o teste dela foi refeito).
- **Pronto quando, campanha inventada** (5 campanhas, 51 pessoas que receberam, 15 follow-ups, duas contas, correção, retenção, DMs avulsas), num daemon à parte sem extensão: contei cada número à mão a partir da lista de pessoas, e de novo por um script em Python que lê as tabelas e parte da resposta, não do envio. As 20 linhas bateram. A conta à mão achou um erro de verdade: a resposta a uma conta contava também na campanha da outra. Corrigido, com teste.
- **Campanha de teste da 6.2**, no banco real: 1 lead, 1 enviada, 0 respostas, 0 conversões, na tool, no método e no SQL.
- **Revisão independente** do código, só leitura: 8 achados, todos tratados. O mais sério: se o usuário colasse à mão o mesmo texto depois de uma resposta, o follow-up ainda saía. Também: responder a alguém em menos de 5 min fazia a resposta sumir do relatório, e cada follow-up pulado atrasava os outros envios. As correções têm teste, mas não passaram por outra revisão, nem a página.
- Página vista a 1366, 1024 e 390, claro e escuro. Varredura do que entra no commit contra o banco local: nada real.

#### Banco e daemon
- Cópia antes da migração (`insta.db.v17-backup`), migração testada numa cópia, já apagada. O banco está na versão 18, e o código de antes não o abre mais. O daemon roda o build final; nenhuma campanha ativa, nenhuma mensagem à espera.

#### Não visto
- Um follow-up de verdade; a primeira mensagem reconhecida na conversa real (pelo id ou pelo texto); se o Instagram põe algum aviso na conversa logo depois da primeira DM: se puser, todo follow-up é pulado.
- Uma resposta que chega depois de a conversa abrir e antes do clique (uns minutos) não é vista. Uma reação sem aviso na conversa também não.

#### Próximos passos (fora desta sessão)
- **Um lead descartado depois de a primeira mensagem ser aprovada ainda a recebe:** a regra da primeira mensagem não olha o status `descartado` antes do clique (já era assim). O follow-up olha.
- Rolar a lista do inbox, para alcançar mais conversas sem abri-las.
- Ler as reações (`reactions[]`) como sinal de quem respondeu.

#### Para o usuário
- Reabrir o Claude Code para as tools novas aparecerem.
- Decidir se quer um follow-up de teste para a outra conta (a partir de 5 dias da DM da 6.2, se ela não responder).
- Dizer se 5 dias, e 30 pessoas para mostrar uma taxa, servem.

### 2026-12-23 — Claude

**Correção pedida na revisão do coordenador: um lead descartado não recebe a mensagem que já estava aprovada.** Fecha o primeiro item dos "Próximos passos" da entrada anterior, que era uma falha da 6.2.

#### O que mudou
- **Primeira mensagem** (`contactRefusal`, `campaigns/rules.ts`): recusa com `WRONG_STATUS` quem está em `descartado` ou não é mais um lead. Vale nos lugares de sempre: ao entrar, escrever e aprovar (no lote, na página e no terminal, com o motivo), antes de digitar e na transação do clique.
- **Agendador:** pula essa pessoa sem abrir o perfil, e ela conta como pulada, não como falha. Descartada durante a digitação, a mensagem acaba ali: sem outra tentativa e sem contar para a pausa da campanha.
- **Desfazer o descarte** não pede nada de especial. Antes da vez dela, a aprovação continua valendo. Depois de pulado, o lead entra noutra campanha, sem correção no histórico.
- A página de revisão diz o motivo em palavras.

#### Decisão: a DM avulsa a um lead descartado
Vale a decisão mais nova do usuário (`discardedSince`). **Descartado depois da aprovação, ela não sai**, nem no meio da digitação. **Aprovada depois do descarte, sai:** foi aprovada uma a uma, num terminal que agora avisa que o lead está descartado. Proibir as duas impediria o usuário de responder a quem não virou cliente; deixar as duas mandaria uma mensagem contra o que ele acabou de decidir. Se a pessoa responde depois da aprovação, o descarte é anotado de novo e a DM também não sai: é só escrever outra. Quem nunca pode receber nada está na supressão. Comentários não mudaram.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` com código 0; testes: shared 283, extension 754, daemon 880, mcp 166, todos verdes. 7 são novos: descartado depois da aprovação, durante a digitação, antes da aprovação, desfeito antes da vez, o `claim` sozinho, a DM avulsa e o aviso no terminal.
- Numa cópia sem a correção, os três casos pedidos falham, e também o do `claim`; a da DM avulsa falha sem a regra dela.
- Daemon reiniciado no build final, com a extensão ligada; banco na versão 18 (nenhuma migração nova), nenhuma campanha ativa e nenhuma mensagem à espera. Nada foi enviado. Varredura contra o banco local: nada real.

#### Próximo passo (fora desta sessão)
- **O toque de aquecimento** (curtir ou seguir): o agendador não começa um para quem está descartado, mas um que já estava na fila ou na pausa não confere o descarte antes do clique.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita, depois de uma volta.**

- Li as regras do follow-up, o job, o agendador, o relatório, a migração 18, as mudanças no `Outbox` e a lista de testes, e olhei as telas do relatório e dos follow-ups. Um follow-up por pessoa, para sempre; só depois de uma primeira mensagem confirmada, da mesma conta; o inbox e a conversa aberta são lidos antes, e na dúvida ele não sai.
- **Devolvi uma vez:** um lead descartado depois de aprovado ainda recebia a primeira mensagem (vinha da 6.2). Corrigido e coberto por testes: a regra está em `contactRefusal`, conferida na aprovação, no agendador, durante a digitação e na transação do clique; uma DM avulsa aprovada antes do descarte também não sai.
- `pnpm -r build` e `pnpm -r typecheck` com código 0; testes: shared 283, extension 754, daemon 880, mcp 166. O preparo do Chromium em `hook-browser.test.ts` estourou o prazo com a máquina carregada; sozinho, passou.
- **No banco real**, pelo servidor MCP compilado: `campaign_report` diz 1 enviada, 0 respostas, 0 conversões, como no SQL. Continuam só as duas DMs de teste (6.1 e 6.2); nada foi enviado nesta sessão; nenhuma campanha ativa, nenhuma mensagem à espera, nenhum sinal de bloqueio.
- Varredura do que entra no commit contra o banco local: nada real.
- **Fica aberto:** o toque de aquecimento já na fila não confere o descarte antes do clique (só curtir ou seguir, nunca uma mensagem).

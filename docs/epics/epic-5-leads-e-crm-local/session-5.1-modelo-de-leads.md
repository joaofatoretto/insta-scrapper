---
status: done
priority: P1
estimate: M
depends_on: [session-4.5]
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 5.1 — Modelo de leads

## Objetivo
O banco tem leads com origem, listas, etiquetas, notas, status de funil e uma lista de supressão, sem duplicatas e com regras de retenção.

## Contexto
Base da prospecção. Ver "Dados e privacidade" em @docs/arquitetura.md.

## Tarefas
- [x] **T1 — Tabelas.** leads, lists, lead_lists, tags, notes, sources (post ou criador e tipo de interação), status com histórico.
- [x] **T2 — Funil.** novo, qualificado, aprovado, contatado, respondeu, convertido, descartado.
- [x] **T3 — Supressão.** Quem pediu para parar, respondeu não, bloqueou ou já é cliente nunca recebe DM; checado no envio.
- [x] **T4 — Retenção.** Apagar dados de leads frios depois de N dias (config); só dados públicos necessários.

## Detalhes
### T1 — Tabelas
- Um lead por usuário do Instagram, com várias origens.
### T2 — Funil
- Histórico de mudanças com data e motivo.
### T3 — Supressão
- Checagem central usada pelo envio (épico 6).
### T4 — Retenção
- Comando que apaga e um relatório de quantos apagou.

## Fora do escopo
- Tools do MCP (sessão 5.2).

## Pronto quando
- Testes do modelo, do funil, da supressão e da retenção verdes.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T4 feitas. Tudo no banco local: nada foi lido nem feito no Instagram, e o banco real não foi migrado nem alterado.

#### O que foi feito
- **T1, Tabelas (migração 13).** `leads` (uma linha por pessoa, `user_id` = `users.id`), `lead_sources` (a interação e o post ou criador, sem repetir), `lists` e `lead_lists`, `lead_tags`, `lead_notes`, `lead_status_history`, `suppressions` e `lead_past_contacts`. As operações estão na classe `Leads` (`packages/daemon/src/leads/leads.ts`); constantes e schemas em `packages/shared/src/leads.ts`.
- **T2, Funil.** `setStatus` grava de onde, para onde, quando e por quê (motivo obrigatório).
- **T3, Supressão.** `suppressionOf` (`leads/suppression.ts`) é a checagem central para o épico 6; `suppress` e `unsuppress` gravam e tiram.
- **T4, Retenção.** `pnpm -s insta retention` conta, `--apply` apaga (`leads/retention.ts`, método `leads_retention` do `/rpc`, sem tool). O prazo é `leads.retentionDays` no `config.json` (padrão 90, de 7 a 3650), lido a cada uso.
- Documentado em `docs/arquitetura.md` (Dados e privacidade), `docs/tools.md` e no `CLAUDE.md` da raiz.

#### Decisões
- **Funil:** vale pular etapas, voltar uma avaliação, descartar de qualquer ponto e reabrir. Não vale voltar para antes de um contato que aconteceu (`contatado`, `respondeu`, `convertido`): a pessoa passaria por alguém nunca contatado e receberia outra primeira DM. Um engano se desfaz com `correction`, que fica marcada no histórico. `aprovado` é etapa do funil, não a aprovação de uma DM.
- **Supressão pelo id, com ou sem lead.** A tabela não aponta para `users`: sobrevive à retenção com id, motivo e data. Cada motivo vale por si (tirar `customer` não tira `opt_out`). Dada só pelo handle, vale por ele até a primeira leitura dizer o id. A checagem exige o id e lança sem ele; o envio deve passar também o handle que vai abrir.
- **Lead frio:** o status de agora não é `respondeu` nem `convertido`, e há mais de N dias não há atividade no lead, leitura da pessoa nem lista de filtro com ela; e nenhum job por terminar vai ler essa pessoa. Quem respondeu e depois foi descartado também esfria: guardar para sempre os dados de quem disse não seria o contrário do que a retenção quer.
- **O que sai das tabelas comuns:** o perfil, os posts que vieram só com a leitura do perfil, os comentários, as relações, a última consulta, as linhas da pessoa nos resultados de jobs (banco e `jobs/*.jsonl`) e o handle nos jobs terminados. Como tudo da pessoa tem mais de N dias, nenhum resultado recente perde gente. As listas de `filter_users` mais velhas que o prazo saem inteiras.
- **O que fica:** quem também é um criador que outra leitura usa perde só o lead; ids numéricos soltos (cursores, coautores); o que outras pessoas escreveram e o que já foi exportado.
- **Quem já foi contatado deixa um registro mínimo** (`lead_past_contacts`: id, até onde e se estava descartado). Salvo de novo, volta nesse ponto, nunca como `novo`. Não estava no plano.
- **A retenção só roda quando pedida**, com prévia por padrão. No fim refaz o arquivo do banco (`VACUUM`): sem isso o texto apagado continuava legível nele.

#### Evidência
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r --no-bail test`: código 0 (shared 269, extension 720, daemon 664, mcp 142); 24 testes novos em `packages/daemon/test/leads.test.ts`.
- Uma execução anterior da suíte teve uma falha em `daemon.test.ts` (`navigate` com `BUDGET_EXHAUSTED`), fora do que mudou: a hora do sistema parece ter voltado uns 2 s no meio do teste, que usa `Date.now()`. Passou 6 de 6 sozinho e na execução final.
- **Numa cópia do banco local**, com o relógio adiantado 91 dias: 1882 pessoas dos jobs viraram leads de teste, 1806 frios, 1767 perfis apagados e 39 mantidos; prévia igual ao resultado e sem mudar nada; as 38 supressões intactas; nenhuma linha das pessoas apagadas nos arquivos; as listas dos 33 jobs de pessoas ainda respondem; chaves estrangeiras e integridade ok; os arquivos originais iguais antes e depois. A cópia foi apagada.
- **Escala:** 3 mil leads com 60 mil comentários inventados: prévia em 0,3 s, apagar em 0,7 s.
- **Revisão independente** por um subagente, só leitura: 9 problemas. Oito corrigidos com teste ou medida: resultado de seguidores apagado quando o criador trocou de handle, descartado que voltava como ativo, checagem só pelo handle que liberava depois da retenção, lentidão sem índices, handles que sobravam em jobs, liberar uma pessoa que liberava outra, texto legível no arquivo, perfis abertos por `similar_accounts` tidos como criadores. No nono (quem respondeu e foi descartado é apagado) mantive o comportamento e corrigi os textos. As correções não passaram por uma segunda revisão.
- Varredura do que mudou contra o banco local (handles, nomes, ids, shortcodes, bios, comentários, caminhos): nada real.

#### Não visto
- O comando contra o daemon do usuário: ele roda o código de antes e não conhece o método. O caminho inteiro (CLI, `/rpc`, banco) foi testado com um daemon de teste.
- Uma queda entre limpar um arquivo de resultado e gravar o banco: repetir o comando deve completar, mas não testei.

#### Próximos passos (fora desta sessão)
- **5.2:** tirar a origem de cada pessoa do resultado do job (que post comentou, que criador segue) e a busca por status, etiqueta e lista; o modelo só recebe a origem pronta.
- **Épico 6:** as tabelas de mensagens precisam entrar na retenção (uma chave estrangeira para `leads` ou `users` faria o comando falhar), e um lead com envio pendente não pode esfriar.
- Quem foi lido e nunca virou lead (a maioria de `users`) não tem retenção.

#### Para o usuário
- Dizer se 90 dias serve e se a retenção deve rodar sozinha; hoje é só pelo comando.
- Decidir se quem nunca virou lead também deve ter prazo.
- Ao reiniciar o daemon com este código, o banco sobe para a versão 13, e o código de antes não o abre mais.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li o módulo `leads` do daemon (modelo, funil, supressão, retenção, config, método), a migração 13, a mudança em `upsertUser` e os testes. A supressão não aponta para `users`, então a retenção não a apaga; `suppressionOf` lança sem id válido, em vez de dizer que pode; a prévia da retenção faz as mesmas contas e desfaz a transação.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 269, extension 720, daemon 664, mcp 142).
- Varredura do que entra no commit contra o banco local (handles, nomes, ids, shortcodes, bios, comentários, contas, token, caminhos): nada real.
- Não refiz a medida da retenção na cópia do banco: li o código e os testes dela.
- O usuário autorizou em 23/12/2026 reiniciar o daemon com o código novo quando uma sessão precisar; a cópia do banco é feita antes.

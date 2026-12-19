---
status: done
priority: P0
estimate: M
depends_on: [session-1.4]
done_at: 2026-12-19T01:02:03-03:00
---
# Sessão 1.5 — Banco local e jobs

## Objetivo
O daemon guarda tudo num SQLite (node:sqlite) e roda tarefas longas como jobs: a tool começa o job e devolve um id, e o Claude consulta o progresso e o resultado resumido sem estourar o timeout.

## Contexto
Tarefas longas (listas grandes, campanhas) não cabem numa chamada de tool. Ler @docs/arquitetura.md (pontos 3 e 4 do "O que muda").

## Tarefas
- [x] **T1 — Esquema inicial.** Tabelas users, posts, media, edges (curtiu, comentou, segue), jobs, audit; migrações versionadas.
- [x] **T2 — Fila de jobs.** Um job por vez na aba, com progresso, cursor salvo para retomar, cancelamento e respeito ao governador e ao disjuntor.
- [x] **T3 — Tools de job.** get_job (status, progresso, resumo), cancel_job, list_jobs; resultados grandes ficam no banco e em arquivo, a resposta traz contagens e amostra.
- [x] **T4 — Respostas compactas.** Convenção: parâmetro fields, limite de itens na resposta, textos cortados; documentada para todas as tools.

## Detalhes
### T1 — Esquema inicial
- Banco em `~/.local/share/insta/insta.db` (fora do repo); chaves pelo id numérico do Instagram, com handle atualizável.
### T2 — Fila de jobs
- Job interrompido (daemon reiniciado, disjuntor) fica `paused` e retoma do cursor.
### T3 — Tools de job
- `get_job` com `wait_s` opcional (até 20 s) para evitar polling seguido.
### T4 — Respostas compactas
- Teto padrão de itens e de caracteres por resposta; documentar em `docs/tools.md`.

## Fora do escopo
- Tabelas de leads e campanhas (épicos 5 e 6).

## Pronto quando
- Testes do banco e da fila verdes (criar, progredir, pausar, retomar, cancelar).
- Um job de teste com a extensão real roda, aparece em `list_jobs` e termina com resumo.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-18 — Claude

Subcoordenador da sessão (execução autônoma). T1 a T4 feitas por um subagente de implementação em etapas (T1+T2, T3+T4, correções da revisão, correções do teste ao vivo e a decisão do usuário sobre o horário), cada etapa revisada por mim (li o código, rodei build, typecheck e testes) antes de marcar; um revisor independente (só leitura) revisou T1 a T4. Teste ao vivo feito por mim, com a extensão real no Chrome do usuário.

#### O que foi feito
- **T1 — Esquema.** `packages/daemon/src/db/` (`database.ts`, `migrations.ts`, `store.ts`, `errors.ts`): SQLite (`node:sqlite`) em `<dataDir>/insta.db` (`INSTA_DATA_DIR` ou `~/.local/share/insta`, fora do repo; pasta 700, arquivo 600), WAL, chaves estrangeiras, tabelas STRICT `users`, `posts`, `media`, `edges` (liked, commented, follows), `jobs`, `job_items`, `audit`. Chaves pelo id numérico do Instagram; handle atualizável (índice não único). Migrações versionadas por `PRAGMA user_version`, cada uma numa transação; banco de versão futura, arquivo que não é SQLite ou migração que falha = `DatabaseError` e o daemon não sobe.
- **T2 — Fila.** `packages/daemon/src/jobs/` (`queue.ts`, `registry.ts`, `types.ts`): um job por vez (a aba é uma só), FIFO; cada passo curto grava dados, `job_items`, cursor e progresso numa transação; resultado também em `<dataDir>/jobs/<id>.jsonl` (600). Estados queued, running, waiting, paused, done, failed, cancelled. O job só chama métodos de leitura e `navigate` pelo registro do daemon (o `navigate` pede `page_view` ao governador, com o signal e o id do job). Tipo de diagnóstico `profile_probe` (só leitura: abre um perfil e, opcionalmente, a aba Reels, e grava perfil e posts pelos parsers de `packages/shared/src/ig`).
- **T3 — Tools de job.** Métodos `/rpc` `job_start`, `job_get` (`wait_s` até 20 s, `rev`), `job_list`, `job_cancel`, `job_resume` (`packages/daemon/src/jobs/methods.ts`, schemas em `packages/shared/src/jobs.ts`); tools MCP `get_job`, `list_jobs`, `cancel_job`, `resume_job` (`packages/mcp/src/job-tools.ts`). Nenhuma tool começa job nem mexe no disjuntor: `profile_probe` só começa pelo `/rpc`.
- **T4 — Respostas compactas.** `packages/mcp/src/compact.ts` e `COMPACT` em `shared`: `fields` (lista branca por tool), `limit` 20 (teto 100), texto cortado em 200 caracteres, teto de 8000 caracteres por resposta (corta amostra, params e resumo; `truncated`), aviso `untrusted` sempre que vem texto do Instagram. Documentado em `docs/tools.md` para todas as tools (ig_status, ig_limits e as quatro de job) e os métodos `job_*`.

#### Decisões
- **Auditoria:** o JSONL da 1.4 continua sendo a fonte (só acréscimo, sobrevive a banco corrompido); a tabela `audit` é um espelho indexado com as mesmas linhas da lista branca mais o `job`, para consultar o que um job fez. Falha de um não impede o outro. Eventos novos `job_*`; as ações pedidas por um job saem com o `job`.
- **Disjuntor:** ao abrir, numa transação, o job rodando (passo abortado) e todos os `queued` e `waiting` vão a `paused` (motivo `breaker`, com o código). Nada começa nem retoma com ele aberto (`job_start` e `resume` = `BLOCKED`), e quando fecha nada volta sozinho: cada job só com `resume_job`. A arquitetura dizia "cancela jobs"; segui o Detalhe da sessão (pausa e retoma do cursor), que é mais específico.
- **Reinício do daemon:** ao fechar e ao ligar o runner (depois do `listen`, para um segundo `pnpm daemon` com a porta ocupada não mexer nos jobs do primeiro), todo `running` vira `paused` (`restart`); retoma só por `resume_job`, do último cursor salvo.
- **Governador:** recusa com prazo (BUDGET_EXHAUSTED, RESTING, PACING, OUTSIDE_ACTIVE_HOURS) = `waiting` até `retryAt` (mínimo 1 s), e volta sozinho; extensão, aba ou login faltando = `paused` com o código.
- **Decisão do usuário em 18/12/2026 ("esquece essa regra das 21h"):** o padrão do horário ativo do governador passou a ser o dia inteiro. `activeHours: { window: null, timeZone }` (padrão); uma janela continua possível em `config.json` (`governor.activeHours.window: { start, end }`); o formato antigo (`start`/`end` direto) é recusado com o formato novo na mensagem. `ig_limits` e o aviso de início do daemon mostram "dia inteiro (sem janela)". Pausas, orçamentos, blocos de uso, rampa e disjuntor não mudaram. Atualizados `docs/arquitetura.md` (Ritmo e proteção) e `docs/tools.md`; os testes de janela continuam com a janela vinda da config. Os registros das sessões 1.2 e 1.4 citam 9h–21h como histórico e ficaram como estão.
- Limite registrado: um campo que chega `null` não apaga o valor já conhecido (COALESCE); carrossel que encolhe apaga as posições a mais.

#### Evidência (rodado por mim na raiz, depois da última correção)
- `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 656 verdes (shared 146, extension 292, daemon 187, mcp 31), eram 593.
- Pronto quando, item 1: `packages/daemon/test/jobs.test.ts` "fila: criar", "fila: progredir" (duas), "fila: pausar", "fila: retomar", "fila: cancelar", mais disjuntor no meio do passo, disjuntor pausa a fila inteira, reinício (banco e daemon), waiting e volta no retryAt, um job por vez, cancelar solta o navigate na pausa humana; `db.test.ts` (migrações, rollback, versão futura, upserts, espelho da auditoria). `vitest run -t "fila: "` verde.
- Pronto quando, item 2 (ao vivo, conta do usuário logada no Chrome do Windows, perfis públicos grandes e genéricos, só leitura): a extensão estava no protocolo 1 e o daemon a recusava (4003); `deploy:win` copiou os arquivos, mas ela não podia se recarregar e o playwright-chrome não abre `chrome://extensions`; o usuário recarregou a extensão à mão. Depois `ig_status`: conectada, logada, aba visível, disjuntor fechado. Job `98ea36eb` (`profile_probe` com a aba Reels, pelo `/rpc job_start`): apareceu em `list_jobs` como running, `get_job` com `wait_s` mostrou 1/2 e depois done com resumo (2 páginas, 1 usuário, 14 posts, 0 avisos dos parsers), 2 `page_view` licenciados pelo governador (auditoria), a aba foi ao perfil e à aba Reels. Job `bcf02778`: o daemon foi parado no meio (depois da página 1); o daemon novo o mostrou `paused` (`restart`) com a dica, `resume_job` o retomou do cursor (só a página 2, sem repetir a 1) e ele terminou; a navegação em espera no governador foi recusada sem chegar à extensão. Job `92e800f8`: criado na fila e cancelado por `cancel_job`. Esse teste achou um bug (a grade de um perfil com posts de colaboração tinha 3 donos e a página inteira era descartada), corrigido com teste; job `f8e0c818` com o código final: done, grade e reels lidos, 21 posts, resumo com contagens distintas. Saídas (redigidas) no scratchpad da sessão, fora do repo. Total de 6 `page_view` no dia; nenhuma mensagem, seguida, curtida ou comentário.
- Revisão independente: sem bloqueante; 3 importantes (jobs da fila começando sozinhos quando o disjuntor fecha; segundo daemon pausando o job do primeiro; cancelar não segurando o navigate na pausa humana) e 6 menores (laço apertado com retryAt passado, passo com acesso de escrita ao banco, `result_path` antes da escrita, carrossel que encolhe, teto de 8000 furável, contagens com repetição), todos corrigidos com teste.
- Repositório público: busca nos arquivos do repo (sem node_modules, dist e .git) pelo token, pelos handles das contas do usuário, pelos perfis, ids e shortcodes do teste ao vivo, `/home/`, `C:\Users` e hex de 64: nada nos arquivos novos ou alterados (só os registros antigos da 1.4 citando os padrões de busca).

#### Próximos passos (follow-ups)
- `ExperimentalWarning` do SQLite no stderr ao subir o daemon: silenciar com `--disable-warning=ExperimentalWarning` no script `daemon` da raiz (não mexi).
- Dois daemons em portas diferentes com a mesma pasta de dados não têm trava (igual ao estado do governador desde a 1.4).
- `profile_probe` só lê a primeira página de cada lista (não há método de rolagem na extensão): rolagem governada (`list_scroll`) fica para as sessões de leitura.
- Na troca de conta no Chrome, o banco não sabe qual conta leu cada dado (decisão de plano já registrada na 1.2).

#### Para o usuário
1. A aba do Instagram que abri pelo playwright-chrome ficou na aba Reels de um perfil público; pode fechar. Nada mudou nas suas contas.
2. O banco e os resultados dos jobs de teste ficam em `~/.local/share/insta/` (`insta.db`, `jobs/`); pode apagar os jobs de teste se quiser.
3. O horário ativo agora é o dia inteiro; para voltar a uma janela, `~/.config/insta/config.json` com `{ "governor": { "activeHours": { "window": { "start": "09:00", "end": "21:00" } } } }`.
4. Ler `docs/tools.md` e dizer se a convenção das respostas compactas serve.

### 2026-12-18 — Claude (coordenador da execução 2)

#### Revisão do coordenador
- Tarefas: 4 de 4 marcadas; li o que mudou: `daemon/src/db/` (7 tabelas em migrações versionadas, chave pelo id numérico), `daemon/src/jobs/` (fila de um job por vez, cursor salvo, pausa no disjuntor e no reinício, só leitura e `navigate` pelo governador), tools `get_job`, `list_jobs`, `cancel_job`, `resume_job`, `mcp/src/compact.ts` e `docs/tools.md`; a mudança de horário ativo (padrão `window: null`, dia inteiro, janela opcional na config, formato antigo recusado com mensagem) e a linha correspondente em `docs/arquitetura.md`.
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 656 verdes (shared 146, extension 292, daemon 187, mcp 31); `vitest -t "fila: "` no daemon: 31 verdes.
- Checagem ao vivo conferida por mim no banco real (`~/.local/share/insta/insta.db`, só leitura): 4 jobs `profile_probe`, 3 `done` e 1 `cancelled`; a auditoria do dia só tem `ts`, `event`, `class`, `target` (tipo de página), ids de concessão e de job e resultado. Nenhum daemon ficou no ar.
- Repositório público: nenhum handle nem caminho de usuário nos pacotes e docs.
- Ponto para o usuário: `docs/arquitetura.md` diz que o disjuntor "cancela jobs"; a implementação pausa e espera `resume_job`, como pedem os Detalhes da sessão.
- Aceita por mim para esta execução; continua em `review`. Commit local.

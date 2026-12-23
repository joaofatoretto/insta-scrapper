---
status: review
priority: P1
estimate: S
depends_on: [session-2.1]
order: 1
---
# Sessão 4.4 — Contas parecidas e marcações

## Objetivo
similar_accounts devolve as contas sugeridas a partir de um perfil e get_tagged lista os posts em que a conta foi marcada, para expandir o mapa de criadores do nicho.

## Contexto
Para achar criadores do nicho (alimenta o video-script e a prospecção).

Situação em 23/12/2026: primeira do épico na nova ordem (decisão do usuário). A descoberta do `/viral` em modo local (sessão 3.4) usa só busca e hashtags; as contas que o Instagram sugere num perfil são um jeito barato de achar mais criadores do nicho a partir dos que já se destacaram. O mapa de onde as sugeridas aparecem ainda não existe em `docs/endpoints.md`: a T1 começa por uma sonda ao vivo.

## Tarefas
- [x] **T1 — Sugeridas.** Captura as contas sugeridas do perfil; profundidade 1 ou 2 com teto.
- [x] **T2 — Marcações.** Aba de marcados do perfil com limite.
- [x] **T3 — Tools.** similar_accounts e get_tagged, gravando no banco.
- [x] **T4 — Descoberta do /viral.** O fetch.py local ganha um modo de sugeridas e o vf-scout usa as sugeridas dos criadores que se destacaram como candidatas, antes do prescreen.

## Detalhes
### T1 — Sugeridas
- Profundidade 2 só com teto total.
### T2 — Marcações
- Reaproveita o modelo Post.
### T3 — Tools
- Origem gravada (de qual perfil veio a sugestão).
### T4 — Descoberta do /viral
- Mudança no pipeline do video-script: pedir ao usuário antes, como manda o CLAUDE.md de lá.

## Fora do escopo
- Ranqueamento de criadores.

## Pronto quando
- Testes verdes.
- `similar_accounts` de uma conta real devolve sugestões gravadas no banco.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T3 feitas e validadas ao vivo. T4 fica aberta: espera a aprovação do usuário (proposta abaixo); nada foi tocado no video-script.

#### O que foi feito
- **Sonda (T1, 22/12/2026).** A página do perfil baixa sozinha a lista de sugeridas (`PolarisProfileSuggestedUsersWithPreloadableQuery`), junto com o perfil: até 80 contas numa resposta, sem rolar nem clicar. A aba `/<handle>/tagged/` pagina de 12 em 12 (`PolarisProfileTaggedTabContentQuery` e `..._connection`). Os dois mapas estão em `docs/endpoints.md`.
- **T1, Sugeridas.** Parser `parseSuggestedUsers`; job `similar` (`packages/daemon/src/jobs/similar.ts`): profundidade 1 = um `page_view`; profundidade 2 abre as primeiras sugeridas públicas (`maxProfiles`, padrão 5, até 20) e para no teto total `limit` (até 500, obrigatório), que já conta as do 1º nível.
- **T2, Marcações.** Parser `parseUserTagged` (reaproveita o modelo Post); job `tagged` (`packages/daemon/src/jobs/tagged.ts`), com a rolagem do job `posts` e o alvo novo `profile_tagged` no `scroll` da extensão; `limit` até 200.
- **T3, Tools.** `similar_accounts` e `get_tagged` (`packages/mcp/src/discover-tools.ts`), com `similar_list` novo e `posts_list` aceitando o job `tagged`. Migração 9: `edges` aceita `suggested` (perfil para conta sugerida, com `position`) e `tagged` (conta para post). A origem sai no campo `from` de cada conta e fica na aresta, com o job e a conta que leu.
- Docs: `docs/endpoints.md` e `docs/tools.md`.

#### Decisões e desvios
- **`targetId` na captura.** As duas respostas não dizem de qual conta são. A 1ª versão conferia pela hora dos pedidos, e a revisão achou casos em que posts de uma conta iam para outra (job pausado que volta, cache do Relay). Agora o hook copia do pedido o id numérico da conta, só nas três consultas de `NET_TARGET_VARIABLES`, e o daemon só aceita a resposta da conta visitada. É uma exceção pequena à regra da sessão 2.6 de só registrar nomes: o id é público e nenhum outro valor sai do main world.
- Depois de um `deploy:win`, a aba aberta segue com o hook antigo até recarregar. Sem `targetId` nada é creditado: `SUGGESTIONS_UNAVAILABLE` ou `stalled`, com a dica de F5. O protocolo não mudou de versão.
- A lista de sugeridas não traz seguidores: `followers` só vem de perfis já lidos. A aba de marcados não traz data nem views: a data é estimada pelo id e marcada (`takenAtEstimated`), agora também em imagem e carrossel, mas só no resultado de `get_tagged`. No banco, 95% dos 296 carrosséis com data real erram menos de 1 min.
- `get_tagged` não deixa `get_profile` fresco: a aba não traz a grade.
- `job_id` nas duas tools (não estava no plano): a próxima página sai do mesmo resultado, mesmo que outra leitura tenha terminado depois.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck`: ok. Testes: shared 238, extension 596, daemon 507, todos verdes; mcp 104 verdes com `vitest run --testTimeout=30000`.
- **`pnpm -r test` saiu com código 1 nesta máquina** por um teste antigo do mcp, `jobs.test.ts`, `params e summary grandes`, que tem limite de 5 s. O mesmo teste no commit 7ea590f, sem estas mudanças, levou de 4,8 a 7,2 s (4 medidas), e com elas de 5,1 a 6,8 s, com a máquina sob carga alta (load de 30 a 50). Não mexi nele.
- **Ao vivo**, pelo servidor MCP recém-compilado (`packages/mcp/dist/index.js` por stdio, com um cliente do SDK fora do repositório) e o daemon novo, em criadores públicos de 28 mil a 470 mil seguidores:
  - profundidade 1: 34, 79 e 80 contas, um `page_view` cada, de 2 a 3 s (23 s num perfil já aberto no mesmo documento: a espera da consulta do perfil antes de olhar o buffer, que já existia no job `profile`);
  - profundidade 2: 150 contas com `limit` 150 (parada `limit`) e 162 contas de 236 vistas com `limit` 200 (parada `profiles`), 3 perfis cada, uns 10 s;
  - marcações: 40 posts de 23 donos (parada `limit`) e 15 posts de 15 donos (lista inteira, `end`); a releitura com o `targetId` trouxe os mesmos 40;
  - repetir o pedido respondeu do banco em menos de 0,1 s, sem visita.
- No banco: 630 arestas `suggested` de 9 perfis (402 contas distintas) e 55 `tagged` de 2 contas, com job e conta de leitura.
- **Custo ao vivo:** 16 `page_view` e 8 `list_scroll` (3 e 3 na sonda), nenhuma recusa, nenhum sinal de bloqueio, disjuntor fechado no fim. Nenhuma ação na conta.
- Revisão independente por um subagente em duas rodadas: 6 problemas, todos corrigidos com teste de regressão.

#### T4: proposta (espera o usuário)
Nada depende de mudança nova no insta-scrapper. No video-script mudariam:
- **`scripts/fetch.py`**: modo novo `ig-similar`, só `--source local`. Uso: `fetch.py --run R ig-similar --accounts a,b,c [--limit 100]`. Começa um job `similar` de profundidade 1 por conta (`job_start`, `job_get`, `similar_list`, com `--max-wait` e a retomada que os outros modos já têm), junta sem repetir, tira contas privadas e as que já estão na run, e ordena pelas sugeridas por mais contas da lista. Grava `runs/R/similar.json` (handle, nome, verificado, de quais contas veio) e imprime uma tabela. Não exporta posts e não toca em `reels.txt`. `--depth 2 --max-profiles N` ficaria opcional.
- **`.claude/agents/vf-scout.md`**: passo novo na descoberta local. Com as contas-semente do pedido, ou as 5 a 8 que mais se destacaram na busca e nas hashtags, rodar `ig-similar` antes do prescreen, somar as sugeridas às 60 a 100 candidatas (primeiro as sugeridas por duas contas ou mais) e seguir com `ig-profiles` como hoje. A lista não traz seguidores: quem filtra continua sendo o prescreen.
- **`.claude/skills/viral/SKILL.md`** e o `CLAUDE.md` de lá: uma linha cada sobre o modo novo.
- **Custo:** um `page_view` por conta-semente, uns 4 s: 5 a 8 por run, contra o teto de 600 por hora, para algumas centenas de candidatas. O prescreen não muda (um `page_view` por candidata). Nesta validação, 134 das 402 contas apareceram em duas listas ou mais, um bom sinal de nicho para escolher quem vai ao prescreen.

#### Próximos passos (fora desta sessão)
- O job `profile` já recebe a lista de sugeridas em toda visita e a descarta: gravá-la daria as sugeridas de cada perfil do prescreen sem nenhum `page_view` a mais.
- O job `posts` zera a contagem de `WRONG_PAGE` ao reler o buffer, como o `tagged` fazia: pode reabrir a página muitas vezes se a aba nunca ficar na lista. Visto na revisão, pela leitura do código; não reproduzido no `posts`.
- Dar um limite maior ao teste `params e summary grandes` do mcp.

#### Para o usuário
- Decidir a T4: aprovar, ajustar ou recusar a mudança no video-script.
- O servidor MCP `insta` das sessões do Claude já abertas é o antigo: reinicie-as para ver `similar_accounts` e `get_tagged`.
- O banco local subiu para a versão 9 ao ligar o daemon novo: o código de antes deste commit não abre mais esse banco.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: T1 a T3 aceitas; T4 continua aberta, esperando a aprovação do usuário.**

- Li o diff inteiro do código (hook, validação, jobs `similar` e `tagged`, migração 9, tools). A exceção do `targetId` vale só para as três consultas listadas, copia só dígitos e é conferida de novo na entrada.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 238, extension 596, daemon 507, mcp 104). O teste lento do mcp passou no limite de 5 s com a máquina menos carregada: a falha relatada acima foi de carga.
- Ao vivo, com daemon e servidor MCP recém-compilados, num criador público de uns 100 mil seguidores que ainda não tinha sido lido por estas tools: `similar_accounts` trouxe 78 contas (parada `end`) e a repetição veio do banco; `get_tagged` com `limit` 12 trouxe 12 posts de 6 donos (parada `limit`); `depth` 2 sem `limit` deu `BAD_REQUEST`. Custo: 2 `page_view`, nenhuma rolagem, disjuntor fechado.
- Todas as arestas `suggested` e `tagged` do banco têm o job de origem.
- Varredura do que entra no commit contra o banco local (handles, nomes, ids, shortcodes, contas do usuário, caminhos): nada real.

### 2026-12-23 — Claude (coordenador)

**T4 aprovada pelo usuário em 23/12/2026, feita e validada ao vivo. Sessão aceita inteira.**

- **O que mudou no video-script (só os quatro arquivos aprovados):** `scripts/fetch.py` ganhou o modo `ig-similar --accounts a,b,c [--limit 100]`, só na fonte local: um job `similar` de profundidade 1 por conta-semente, `runs/R/similar.json` gravado depois de cada uma (`accounts` = candidatas, primeiro as sugeridas por mais sementes; `left_out` = privadas, sementes e as que já estão na run, com o motivo), sem exportar posts nem tocar em `reels.txt`. `.claude/agents/vf-scout.md` ganhou o passo antes do prescreen, com 5 a 8 contas que se destacaram e o aviso de dado não confiável. `.claude/skills/viral/SKILL.md` e `CLAUDE.md` citam o modo.
- **Desvio da proposta:** `--depth 2` ficou de fora; várias sementes na profundidade 1 cobrem a necessidade por menos `page_view`.
- **Testes do subcoordenador, sem Instagram:** daemon falso em outra porta (repetidas, privadas, já na run, `--limit`, `NO_SUGGESTIONS`, `SUGGESTIONS_UNAVAILABLE`, conta inexistente, disjuntor aberto, daemon parado, retomada depois de `--max-wait`) e o código real do daemon com a aba simulada. Os outros modos ig-* saíram iguais aos de antes.
- **Revisão do coordenador:** li o diff inteiro. `py_compile` ok; `--source apify` recusa com código 1 e nada gasto. Ao vivo, com 2 criadores públicos: 37 e 32 sugeridas, 67 candidatas, 2 sugeridas pelas duas sementes, 2 `page_view` e nenhuma rolagem. A segunda chamada reaproveitou as duas leituras. O sha256 de `data/apify-spend.jsonl` não mudou, disjuntor fechado, e a run de teste foi apagada.
- **Não atualizado:** `share/viral-formats/` do video-script tem cópias antigas de `fetch.py` e `vf-scout.md`, sem este modo. Ficou fora da aprovação.

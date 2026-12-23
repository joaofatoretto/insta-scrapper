---
status: review
priority: P1
estimate: M
depends_on: [session-2.1]
order: 5
---
# Sessão 4.3 — Seguidores e seguindo

## Objetivo
get_followers e get_following listam seguidores e contas seguidas de uma conta pública até um teto, respeitando o que o Instagram deixa ver, e gravam as arestas segue.

## Contexto
Listas de seguidores são as mais vigiadas pelo Instagram e as mais cortadas: teto baixo e retomada em dias diferentes.

Situação em 23/12/2026: `parseFriendships` existe desde a sessão 1.3 (`docs/endpoints.md`, Seguidores e Seguindo). Os tetos de leitura subiram em 22/12/2026 (`list_scroll` 1800 por hora) para ler posts; estas listas **não** herdam esse ritmo: classe própria no governador, com teto baixo. Última do épico na nova ordem (decisão do usuário em 23/12/2026).

## Tarefas
- [x] **T1 — Modal de seguidores.** Rola capturando; teto por job e por dia mais baixo que as outras listas.
- [x] **T2 — Seguindo.** Mesmo fluxo para a lista de seguindo.
- [x] **T3 — Retomada.** Cursor salvo no job para continuar outro dia sem repetir.
- [x] **T4 — Tools.** get_followers e get_following com limit; avisa quando a lista é parcial.

## Detalhes
### T1 — Modal de seguidores
- Teto inicial conservador (ex.: 200 por job, 500 por dia) em config.
- Classe própria no governador e em `limits.ts` (com teto absoluto na extensão), separada de `list_scroll`.
### T2 — Seguindo
- Mesmo teto.
### T3 — Retomada
- Job `paused` com cursor ao bater o teto do dia.
### T4 — Tools
- Conta privada que você não segue: `PRIVATE`.

## Fora do escopo
- Seguir ou deixar de seguir.

## Pronto quando
- Testes verdes.
- 200 seguidores de uma conta real coletados, job pausado no teto e retomado depois sem repetir.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T4 feitas e validadas ao vivo.

#### O que foi feito
- **Classe própria.** Abrir e rolar as listas de seguidores e seguindo é `connections_scroll`, nunca `list_scroll` (`scrollClassOf`, no daemon e na guarda local da extensão): 30 por hora e 60 por dia, teto absoluto 60 e 120, pausa de 3 s (1,5 a 10 s), parada de 8 s com chance de 0,25 e pausa longa de 3%.
- **Teto de pessoas:** 500 em 24 h, as duas listas juntas (`governor.connectionsPerDay`, até 1000), e 200 por job. Conta cada linha que o Instagram entrega, em toda resposta que passa pelo daemon, e sai da auditoria no banco (evento `people_read`, só com o número). Um gesto só sai se o que ele pode trazer ainda cabe: 12 ao rolar, 50 ao abrir.
- **T1 e T2, Listas.** Método `connections_open` e alvos `profile_followers` e `profile_following` no `scroll`; jobs `followers` e `following` (`packages/daemon/src/jobs/connections.ts`). Arestas `follows`, sempre de quem segue para quem é seguido.
- **T3, Retomada.** Cheio o teto do dia (de pessoas ou de gestos), o job pausa com `CONNECTIONS_DAY_LIMIT`, o cursor salvo e `retryAt`. Volta só com `resume_job`: continua na lista aberta ou, se a página mudou, lê de novo desde o topo sem repetir ninguém.
- **T4, Tools** `get_followers` e `get_following` (`packages/mcp/src/connections-tool.ts`): total mostrado, lidas, `truncated`, `limitedByInstagram`, `dailyLimit` e a parada. `enrich_users` e `filter_users` aceitam o `job_id` delas.
- **Banco, migração 12:** coluna `audit.people`.
- Docs: `arquitetura.md`, `endpoints.md`, `dom-map.md` e `tools.md`.

#### O clique
- **Desvio, aprovado pelo coordenador:** a regra pedida era aceitar só o link com `href` `/<handle>/followers/`. Na página real os dois contadores têm `href="#"`, então quem identifica o link é a fileira inteira: aba em `/<handle>/`, um só cabeçalho com o `h2` do handle, exatamente três células (publicações, seguidores, seguindo) com o texto inteiro de cada uma, só texto dentro, e o número igual ao da resposta quando não é abreviado. As condições completas estão em `docs/dom-map.md`.
- O botão de seguir nunca passa: é um `button` e diz só "Seguindo", sem número. O contador é achado de novo logo antes do clique.
- Depois do clique, o rótulo do botão precisa ser o mesmo (`FOLLOW_CHANGED`) e o diálogo tem de ser o da lista (`UNEXPECTED_DIALOG`, sem clicar nem para fechar). Nos dois casos nenhuma lista abre nem rola até o daemon reiniciar.
- No diálogo só há rolagem. O `navigate` não usa mais nenhum link de dentro de um diálogo, e recusa as URLs `/followers/` e `/following/`.

#### Decisões
- **As páginas se repetem.** O cursor é uma posição, e a ordem muda um pouco entre dois pedidos: 240 linhas trouxeram 196 pessoas. O teto conta as linhas, então 200 pessoas custam umas 240.
- **De quem é a lista:** o caminho do pedido traz o id da conta e o nome da lista, e cada página só vale se foi pedida com o cursor da anterior.
- O teto por hora da classe só faz o job esperar; ele volta sozinho.
- Limite padrão das tools: 100, não o teto.

#### Evidência
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 269, extension 720, daemon 639, mcp 142). Uma execução antes saiu com código 1: um teste novo que sobe cinco daemons passou dos 5 s; o arquivo ganhou prazo de 30 s.
- **Ao vivo**, pelo servidor MCP recém-compilado (`packages/mcp/dist/index.js` por stdio, com um cliente do SDK fora do repositório; o servidor `insta` desta sessão é o antigo):
  - o primeiro clique foi num perfil público não seguido, pelo `/rpc`: lista aberta, rótulo "Seguir" igual e nenhum `follow` na auditoria antes de qualquer outro clique;
  - **200 seguidores de um perfil público já seguido** (mostra 21 mil): com `connectionsPerDay` baixado para 135 numa pasta de configuração temporária, o job pausou em 40 pessoas (48 linhas). Retomado antes da hora, pausou de novo sem nenhum gesto. Com o teto normal de volta e a aba levada a outra página, reabriu e terminou em 200 pessoas distintas, em 116 s;
  - conferido com as páginas cruas: nenhuma repetida, as 40 primeiras na mesma ordem, e das 196 pessoas da segunda leitura só ficou de fora 1, da última página, depois do limite. 5 das 40 não apareceram na segunda leitura: o Instagram mudou a ordem;
  - `get_following` de um perfil que mostra 30: 30 pessoas, parada `end`. No meio ele esperou o teto por hora e continuou sozinho;
  - um perfil não seguido (mostra 8,7 mil) veio limitado pelo Instagram: 49 pessoas, parada `limited`;
  - conta privada não seguida: `PRIVATE`, só com o `page_view`.
- **Nada foi seguido nem removido:** nenhuma linha de `follow` na auditoria. Recarreguei os 4 perfis de outras contas em que houve clique, e o estado de seguir é o de antes; a própria conta segue com os mesmos totais.
- **Custo ao vivo, com as sondas:** 18 `page_view`, 32 `connections_scroll`, 403 linhas de pessoas (de 500) e nenhum `list_scroll`. Nenhuma ação com erro, disjuntor fechado.
- O seletor também foi conferido, sem clicar, contra o cabeçalho real de 4 perfis. Um deles, de conta comercial, era recusado por ter um `h1`; corrigido com teste.
- **Revisão independente** por um subagente, só leitura: nenhum caminho até um botão de seguir ou remover. 9 problemas, corrigidos com teste, menos a hora de `dailyLimit`, que foi só esclarecida. Os principais: páginas que chegavam sem ninguém ler não contavam no teto; o teto diário de gestos podia virar espera; e o `navigate` podia usar um link de dentro de outro diálogo.
- Varredura do que mudou contra o banco local (handles, nomes, ids, shortcodes, token, caminhos): nada real.

#### Não visto ao vivo
- `FOLLOW_CHANGED`, `UNEXPECTED_DIALOG`, "Solicitado", "Seguir de volta" e a interface em inglês: só por teste.
- O teto padrão de 500 cheio e o de gestos do dia: só por teste. A pausa foi vista com o teto baixado.
- As correções da revisão entraram depois da leitura dos 200. A leitura de 30 já rodou com elas; a pausa e a retomada com elas, só por teste.

#### Outro cliente no mesmo daemon
- Às 18:07 UTC outro cliente rodou um job `post` no daemon desta sessão, que terminou. Antes de cada reinício conferi a fila: nenhum job ativo.

#### Próximos passos (fora desta sessão)
- Um job que falha com `FOLLOW_CHANGED` na conferência depois de um clique sem resposta para só aquele job, não as outras listas.

#### Para o usuário
- Dizer se 500 pessoas por dia e 200 por job servem, lembrando que as repetidas contam.
- O banco local subiu para a versão 12: o código de antes desta sessão não abre mais esse banco.
- O servidor MCP `insta` das sessões do Claude já abertas é o antigo: reinicie-as para ver `get_followers` e `get_following`.
- Os testes ao vivo deixaram no banco 5 jobs destas listas, 291 arestas `follows` e uma lista salva por filtro (102 pessoas).

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- **A regra do clique** mudou no meio da sessão com a minha aprovação: a regra do `href` era minha e não vale na página real (`href="#"`). A que ficou é mais estrita: a fileira inteira de contadores, a contagem conferida, o rótulo do botão de seguir igual depois do clique e só o diálogo da lista pedida.
- Li o achado do contador, o gesto, o teto de pessoas, o job, a classe `connections_scroll` e a migração 12. `list_scroll` não é usado por estas listas em nenhum caminho.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 269, extension 720, daemon 639, mcp 142).
- **Pausa e retomada ao vivo, já com as correções da revisão** (era o que faltava), no mesmo perfil que mostra 21 mil, com `limit` 70 e o teto baixado para 453 numa pasta de configuração temporária: o job esperou sozinho o teto por hora, leu 42 pessoas em 48 linhas e pausou com `CONNECTIONS_DAY_LIMIT` (451 de 453) e a hora de continuar. Com o daemon reiniciado no teto normal de 500, `resume_job` continuou na lista aberta e terminou em 70 pessoas distintas, com as 42 primeiras na mesma ordem e nenhuma reabertura.
- A retomada com a página recarregada não foi repetida: abrir a lista de novo pede 50 livres no teto do dia, e sobravam 49. Fica com a evidência da leitura dos 200 e com os testes.
- Arestas `follows` na direção certa nas duas listas (70 de seguidores e 30 de seguindo conferidas). Repetir `get_followers` respondeu do banco. `filter_users` aceitou o job.
- Teto do dia no fim: 499 de 500, nunca passado. Auditoria da sessão inteira: só `page_view` e `connections_scroll`, nenhum `follow`. Meu custo: 1 `page_view`, 8 `connections_scroll` e 96 linhas de pessoas. Disjuntor fechado.
- Varredura do que entra no commit contra o banco local (handles, nomes, ids, shortcodes, textos de comentários, contas do usuário, caminhos): nada real.

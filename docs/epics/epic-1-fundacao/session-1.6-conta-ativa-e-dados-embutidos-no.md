---
status: done
priority: P1
estimate: M
depends_on: [session-1.5]
done_at: 2026-12-19T01:02:03-03:00
---
# Sessão 1.6 — Conta ativa e dados embutidos no HTML

## Objetivo
O daemon sabe qual das contas do Instagram está ativa na aba (ig_status mostra, cada job e cada dado guardado registram por qual conta foram lidos, e um job pausa se a conta mudar no meio), e uma página carregada do zero (post ou reel aberto pela URL, F5, navigate por location) deixa no buffer da captura o JSON que veio embutido no HTML, lido pelos parsers como qualquer resposta de rede.

## Contexto
Duas decisões do usuário em 18/12/2026, depois da 1.5. (1) O Chrome do usuário tem duas contas do Instagram logadas, e o daemon precisa saber qual está ativa ("dá pra olhar no perfil ou no menu"). (2) A sondagem da 1.3 mostrou que post e reel carregados do zero vêm embutidos no HTML e a captura de rede não os vê; o uso principal (reels e posts de criadores, busca) já passa pela rede, mas o modo por URL do video-script e todo `navigate` por `location` dependem do embutido. Ler: @docs/endpoints.md ("Dados embutidos no HTML"), @docs/dom-map.md, os registros das sessões 1.3 a 1.5, `packages/shared/src/ig/registry.ts` (`parseEmbedded`), `packages/extension/src/capture-buffer.ts` e `packages/daemon/src/jobs/`.

## Tarefas
- [x] **T1 — Conta ativa na tela.** O content script lê a conta logada (link Perfil da barra lateral, conferido com data.viewer das respostas quando houver) e a manda no ig_status; seletor só em selectors.ts; sem conta legível = null com motivo.
- [x] **T2 — Conta no daemon e nos jobs.** ig_status mostra a conta ativa; jobs e dados guardados registram a conta (migração nova); job pausa com código próprio se a conta mudar; o handle só fica no banco local, nunca em log nem no repo.
- [x] **T3 — JSON embutido no HTML.** Na carga da página o content script lê os script type=application/json com dados do Instagram (teto de tamanho) e põe no buffer como entrada de tipo embedded, sem rede extra e sem tocar a página.
- [x] **T4 — Parsers e jobs com o embutido.** registry/parseEmbedded reconhecem a entrada embedded; waitForResponse e os jobs a aceitam; testes com fixtures inventadas.
- [x] **T5 — Checagem ao vivo.** Abrir um post e um reel pela URL e ver a mídia lida pelo embutido; ig_status mostrando a conta ativa; trocar de conta pelo menu (sem senha) e ver um job pausar. Só leitura, pelo governador.

## Detalhes
### T1 — Conta ativa na tela
- Ler sem clicar; trocar de página não pode deixar uma conta velha no cache.
### T2 — Conta no daemon e nos jobs
- Handle e id da conta só no banco local e na resposta da tool; logs e auditoria guardam no máximo um identificador opaco.
### T3 — JSON embutido no HTML
- Só blocos com dados de mídia ou usuário reconhecíveis; teto por bloco e por página; uma vez por carga de página; nada de conteúdo em log.
### T4 — Parsers e jobs com o embutido
- Mesma forma de entrada do buffer (com `kind: 'embedded'`), para `net_responses`, `net_wait` e a sonda tratarem igual.
### T5 — Checagem ao vivo
- Trocar de conta só pelo menu, sem digitar senha; voltar à conta inicial no fim.

## Fora do escopo
- Tools de leitura do épico 2 (buscar reels, posts, perfis).
- Escolher a conta automaticamente por tarefa (fica para quando uma tool pedir uma conta).

## Pronto quando
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test` verdes, com testes da leitura do embutido e da pausa por troca de conta.
- Ao vivo: post e reel abertos pela URL lidos pelo embutido com zero avisos de formato; `ig_status` mostra a conta ativa e muda quando ela é trocada.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-18 — Claude

Subcoordenador da sessão (execução autônoma). Contratos em `packages/shared` escritos por mim; T1 e T3 (extensão e `shared/src/ig`) por um subagente, T2 e a parte de jobs do T4 (daemon e MCP) por outro, em paralelo; cada parte revisada por mim (li o código e rodei as checagens) e por um revisor independente (só leitura). Checagem ao vivo feita por mim. T1 a T4 marcadas; T5 fica desmarcada (troca de conta pendente, ver abaixo).

#### O que foi feito
- **Contratos (shared):** `NET_ENTRY_KINDS` (`fetch`, `xhr`, `embedded`), `IG_USER_ID_PATTERN`, `IG_HANDLE_PATTERN`, `ACCOUNT_REASONS`; `ErrorCode.ACCOUNT_CHANGED` e `ACCOUNT_UNKNOWN`; `activeAccountSchema` e os campos opcionais `account`/`accountReason` do `ig_status`; `parseNetEntry` manda a entrada `embedded` ao `parseEmbedded`. `PROTOCOL_VERSION` continua `'2'`.
- **T1 — Conta ativa na tela.** `selectors.ts`: controle `navProfile` e `findProfileHandle` (link "Perfil" da barra lateral, href de um segmento fora das rotas reservadas, conferido com o alt da foto). `page.ts`: `readActiveAccount` lê a cada `CONTENT_STATUS`, sem cache: id pelo cookie `ds_user_id`, handle pelo link, conferidos com o último `data.viewer` da página (`ig/viewer.ts`, sem zod), guardado com o cookie do momento. Sem conta legível = `null` com motivo; id sem link = handle `null` + `no_profile_link`. O service worker repassa no `ig_status`; nada vai para log.
- **T2 — Conta no daemon e nos jobs.** Migração 2: tabela `accounts`, `jobs.account_id`, `read_by` em `users`, `posts` e `edges`. O runner pergunta `ig_status` antes e depois de cada passo: grava a conta na primeira vez; conta diferente = `paused` `ACCOUNT_CHANGED` (depois do passo, o resultado é descartado); conta ilegível = `ACCOUNT_UNKNOWN`; extensão sem o campo = segue sem conta. Tool `ig_status` mostra a conta e dicas por motivo; `get_job`/`list_jobs` mostram a conta do job e a dica de voltar à conta e retomar. `docs/tools.md` e uma linha em `docs/arquitetura.md`.
- **T3 — JSON embutido.** `ig/embedded.ts` (sem zod, subpath próprio; `IG_DATA_KEYS` mudou para lá e o `registry.ts` reexporta): acha `__bbox.result.data` com chave conhecida e o nome da consulta do preloader. `extension/src/embedded-page.ts`: uma vez por carga, no `DOMContentLoaded` (ou na hora, com a URL da entrada de navegação, se reinjetado), lê os `script[type="application/json"]` e põe entradas `kind: 'embedded'` no buffer. Tetos: 2 MiB por bloco, 8 MiB e 8 entradas por página, 512 KB para procurar `data.viewer`. O main world continua sem poder mandar `embedded`.
- **T4 — Parsers e jobs.** `net_wait`/`net_responses` aceitam o filtro `{ kind: 'embedded' }`; job de diagnóstico `media_probe` (só `/rpc`): uma URL de post ou reel por passo, navegação governada (reel normalizado para `/reels/<sc>/`), lê o post pela entrada embutida ou pela rede.
- **Docs:** `docs/endpoints.md` ("Captura do embutido", com o que foi visto ao vivo), `docs/dom-map.md` (link Perfil, "Conta ativa", o que se viu da troca de conta).

#### Decisões e desvios
- O id da conta vem do cookie `ds_user_id` (sempre presente com sessão), e o handle do link Perfil; a sessão pedia o link "conferido com data.viewer". Com isso a comparação dos jobs é pelo id, que não depende do desenho da barra lateral.
- Campo `account` presente mas malformado vira `null` (o job pausa com `ACCOUNT_UNKNOWN`); ausente = extensão anterior à 1.6.
- Revisão independente: sem bloqueante. Corrigi o importante: uma falha do próprio `ig_status` na checagem (TIMEOUT, resposta fora do formato) falhava o job de vez; agora pausa com o código, retomável (teste "conta: falha do ig_status na checagem ..."). Também: ouvintes de aborto não se acumulam mais no signal do job; comentário do `LOGGED_IN_COOKIE` atualizado. Os outros achados ficaram como follow-up.

#### Evidência
- Na raiz, depois da última mudança de código: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 708 verdes (shared 162, extension 315, daemon 198, mcp 33), eram 656.
- Testes por nome: `vitest -t "embutido:"` (shared `embedded.test.ts`, extension `embedded-page.test.ts`, daemon "embutido: media_probe lê post e reel pelo JSON embutido"); `-t "conta ativa:"` (extension `account.test.ts`); `-t "conta: "` no daemon: "conta: job pausa com ACCOUNT_CHANGED quando a conta muda entre passos", "conta: troca de conta durante o passo descarta o passo e pausa", "conta: resume com a outra conta ainda ativa pausa de novo", "conta: conta ilegível pausa com ACCOUNT_UNKNOWN", mais a migração 2 em `db.test.ts`. Todos verdes.
- **Ao vivo (Chrome do usuário, só leitura, pelo governador):** `deploy:win` recarregou a extensão sozinho (sem subir o protocolo). `ig_status` (pelo `/rpc` e pelo MCP recompilado): `account { id: <id>, handle: <handle>, viewerChecked: false }`; depois de abrir um perfil, `viewerChecked: true`. Jobs `media_probe`: 4216dc15 (post e reel): 2 lidos, `embedded` 2, `warnings` 0; 08563941 (3 URLs): 3 pelo embutido, 0 avisos; e44e2181 (1 post): 1 pelo embutido, 0 avisos. Buffer da página do post: 1 entrada `embedded` `PolarisPostRootQuery` e `net_wait { kind: 'embedded' }` a achou; página do reel: 1 entrada `PolarisClipsTabDesktopContainerQuery`; `skipped` e `rejected` em 0. Todos os jobs gravaram a conta e os dados ficaram com `read_by`. O banco real subiu da versão 1 para a 2 sem perder os jobs antigos. Auditoria e logs do daemon: nenhuma ocorrência do id ou do handle. Saídas redigidas no scratchpad, fora do repo.
- Repositório público: busca na árvore (sem node_modules, dist e .git) pelos handles e ids das contas, os shortcodes abertos, o token, `/home/`, `C:\Users`, hex de 64 e domínios de CDN: nada nos arquivos novos ou alterados (só o nome do dono em LICENSE e README e os registros antigos da 1.4 e da 1.5, já existentes).

#### Pendente: troca de conta (T5)
- O item "Trocar de conta" do menu da barra lateral (ícone "Configurações") e o seletor de conta do inbox abriram só o formulário de login: a outra conta não está salva para troca rápida neste Chrome. O handle no topo do próprio perfil abre "Sobre seu perfil". Nada foi digitado; todos os diálogos foram fechados. Sem conta listada, a automação não troca de conta.
- Ficou pausado para esse teste o job `media_probe` `1f6ede51-c6e4-40eb-b7be-3d32c74fcb9e` (1 de 4 URLs, pausado por `restart`, gravado com a conta atual).

#### Próximos passos (follow-ups)
- Uma extensão nova com um daemon antigo recusa lotes com entradas `embedded` (`INVALID_RESPONSE`): reiniciar o daemon antes do `deploy:win`, ou o daemon passar a pedir as entradas embutidas por parâmetro.
- `viewer`: confiar só no `pk` ou só em consultas conhecidas, se aparecer um `data.viewer` de outro tipo de id (hoje um `viewer_mismatch` pausaria jobs com `ACCOUNT_UNKNOWN` até a próxima carga).
- Testes de corrida da checagem de conta (cancelar ou abrir o disjuntor com o `ig_status` em voo); pela leitura do código os caminhos estão certos.
- `navigate` com `mode: 'location'` vindo do daemon, para forçar a carga do zero (hoje, com um link visível para o post, a navegação clica e o post vem pela rede).
- `ig_status` mostrou `visible: false` mesmo com a aba na frente pelo Playwright (a janela do Chrome não estava em primeiro plano); não atrapalhou a leitura.

#### Para o usuário
1. Troca de conta: troque você mesmo para a outra conta no Chrome (ou entre nela uma vez marcando "Salvar informações de login", para o menu passar a listar as duas). Depois, com o daemon no ar: `ig_status` deve mostrar a outra conta, e `resume_job` do job `1f6ede51-c6e4-40eb-b7be-3d32c74fcb9e` deve pausá-lo com `ACCOUNT_CHANGED` (e o `get_job` dar a dica de voltar à conta). Volte para a conta inicial e o mesmo `resume_job` o leva até o fim.
2. A aba do Instagram ficou no seu próprio perfil; pode fechar. Nada mudou nas contas: nenhuma mensagem, seguida, curtida ou comentário.
3. A extensão no Chrome já está na versão desta sessão (`deploy:win` feito); o banco local está na versão 2.

### 2026-12-18 — Claude (coordenador da execução 2)

#### Revisão do coordenador
- T1 a T4 marcadas e conferidas no que mudou: leitura do embutido (`extension/src/embedded-page.ts` e `shared/src/ig/embedded.ts`, uma vez por carga, tetos por bloco, página e corpo, só origem e caminho na URL, nada em log), conta ativa (cookie `ds_user_id` mais link Perfil, conferida com `data.viewer`), migração 2 com `accounts` e `read_by`, pausa `ACCOUNT_CHANGED` e `ACCOUNT_UNKNOWN` na fila.
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 708 verdes (shared 162, extension 315, daemon 198, mcp 33); no daemon, `-t conta` 19 verdes e `-t embutido` 2 verdes.
- Sem logs com conta ou handle no daemon e na extensão; nenhum handle do usuário nos pacotes e docs; nenhum daemon ficou no ar.
- T5 fica aberta: a leitura pela URL e o `ig_status` com a conta passaram ao vivo, mas a troca de conta não foi possível sem senha (a segunda conta não está salva neste Chrome). O usuário autorizou trocar pelo Playwright; as três entradas levaram ao formulário de login ou à tela de informações da conta. Depende do usuário: entrar uma vez na outra conta com "Salvar informações de login" e depois rodar `resume_job` no job pausado indicado acima.
- Aceita por mim para esta execução com a T5 pendente; continua em `review`. Commit local.

### 2026-12-19 — Claude

Conclusão da T5 (troca de conta ao vivo), depois que o usuário entrou na segunda conta salvando o login e deixou o Instagram em "sempre manter ativo" no Chrome. Só leitura, navegação pelo governador; nada digitado.

#### O que foi visto
- **Antes:** `ig_status` mostrava a conta com que o job `1f6ede51-c6e4-40eb-b7be-3d32c74fcb9e` foi criado (o job estava pausado por `restart`, 1 de 4 URLs).
- **Troca pelo menu:** "Mais" (ícone "Configurações") > "Trocar de conta" agora lista as duas contas e "Entrar em uma conta já existente"; cliquei só na outra conta listada. Nenhum campo de senha apareceu.
- **Depois:** `ig_status` passou na hora para o outro id (o cookie `ds_user_id` é o mesmo nas duas abas).
- **`resume_job`:** o job pausou com `ACCOUNT_CHANGED` na checagem antes do passo, sem navegar e sem gravar nada (progresso continuou 1/4); o `get_job` do MCP deu a dica de voltar à conta do job e retomar, ou cancelar.
- **Volta pela mesma lista:** `ig_status` voltou para o id do job; `resume_job` levou o job até o fim: 4 de 4 URLs, todas lidas pelo JSON embutido, 0 avisos de formato. Auditoria do job: `job_paused` com só o código `ACCOUNT_CHANGED`; banco com 2 contas em `accounts`; auditoria e log do daemon sem nenhum id ou handle.
- **Handle null na página inicial:** na aba que a extensão usava (a do próprio usuário, na página inicial `/`), o `ig_status` trouxe o id com `handle: null` e `accountReason: no_profile_link`; depois que o job levou essa aba a um post, o handle voltou. A barra lateral da página inicial (layout dela, ou a aba sem desenhar) não deu o link Perfil. Como a comparação dos jobs é pelo id, nada quebrou.

#### Achados e follow-ups
- **Duas abas do Instagram:** a extensão escolhe a aba da frente (a do usuário), e o Playwright só alcança a aba do grupo dele. A troca de conta numa aba vale para as duas (mesmos cookies), mas a barra lateral da aba que não recarregou continua com a conta velha até recarregar: o handle lido ali pode ficar velho com o id novo. Follow-up: conferir o handle com o id (pela tabela `accounts` ou pelo `data.viewer`), ou devolver `handle: null` quando o link e o cookie não combinarem.
- **Menu que não abre:** numa aba aberta há horas (e, antes do "sempre manter ativo", sem desenhar frames), o menu "Mais" não abria; uma recarga da aba do Playwright (uma carga de página fora do governador, autorizada pelo coordenador) resolveu.
- Página inicial sem link Perfil: registrar em `docs/dom-map.md` quando a sessão de leitura da home for feita.

#### Fim
- A aba ficou na conta com que o job foi criado (conferido por `ig_status`). Daemon desta sessão parado. Saídas redigidas no scratchpad.

### 2026-12-19 — Claude (coordenador da execução 2)

#### Revisão do coordenador (T5)
- Conferi no banco local e na auditoria, só leitura: o job de teste da troca de conta está `done` com 4 de 4 URLs; a auditoria tem `job_paused` com `ACCOUNT_CHANGED` às 03:57 UTC e `job_done` às 03:58, sem id nem handle de conta; a tabela `accounts` tem 2 contas. O daemon não ficou no ar.
- O usuário salvou o login da segunda conta e pôs o Instagram em "sempre manter ativo" no Chrome; a troca foi feita pelo menu, clicando na conta listada, sem digitar nada, e a aba voltou à conta inicial.
- Sessão completa (5 de 5); continua em `review`. Commit local.

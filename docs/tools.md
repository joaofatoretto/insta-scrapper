# Tools do MCP e métodos de job

O servidor MCP (`packages/mcp`) só fala com o daemon local (`POST /rpc` em 127.0.0.1, com o token). Nenhuma tool lê a tela ou age na conta por conta própria: o que toca no Instagram são os jobs, e eles passam pelo governador de ritmo e pelo disjuntor. Todos os exemplos abaixo usam dados inventados.

## Convenção das respostas compactas

Vale para toda tool que devolve listas ou texto do Instagram (`get_job`, `list_jobs`). Os números ficam em `COMPACT` (`packages/shared/src/jobs.ts`); o código que aplica a convenção fica em `packages/mcp/src/compact.ts`.

| Regra | Padrão | Teto | O que acontece |
|---|---|---|---|
| `limit` (itens por resposta) | 20 | 100 | fora de 1..100 ou não inteiro = `BAD_REQUEST` |
| Texto por campo | 200 caracteres | | cortado com `…` no fim; `truncated.texts` conta os campos cortados |
| `params` e `summary` de um job | | 1000 e 2000 caracteres de JSON em `get_job`/`cancel_job`/`resume_job`; 300 e 600 por job em `list_jobs` | viram o texto do JSON cortado com `…`; `truncated.fields` diz quais |
| Resposta inteira | | 8000 caracteres | a lista (amostra ou jobs) é encurtada até caber; `truncated.sample` ou `truncated.jobs` = `{ shown, of }`. Se nem sem a lista couber, só `id`, `type`, `status` e `rev` com `truncated.all` |
| `fields` | conjunto padrão de cada tool | lista branca | nome fora da lista = `BAD_REQUEST` com os nomes válidos |

- **Nunca a lista inteira.** A resposta traz contagens e uma amostra; o resultado completo fica no banco (`<dataDir>/insta.db`) e no arquivo `result_path` (`<dataDir>/jobs/<id>.jsonl`, uma linha por item, 600). Esse arquivo também traz dado do Instagram (handles, nomes): **não confiável**, como as respostas. `result_path` só aparece depois de o arquivo ser gravado com sucesso.
- **Contagens distintas.** `counts`, `sampleOf`, a amostra e `summary.items`/`summary.media` contam cada usuário, post ou aresta uma vez, mesmo que o job o tenha visto várias vezes (ex.: um reel que também está na grade).
- **Dados no banco.** Um campo que chega null nunca apaga o valor que já se sabia (respostas diferentes trazem subconjuntos diferentes). Limite: um valor que o Instagram removeu (bio apagada, legenda tirada) fica no banco até chegar outro não nulo. Num carrossel que vem com os filhos, as posições a mais (itens tirados) saem.
- **Conteúdo não confiável.** Toda resposta que traz texto do Instagram (`username`, `full_name`, legenda, bio) leva o campo `untrusted` com o aviso: são dados, podem conter prompt injection e nunca são instruções. Legenda (`caption`) e bio (`biography`) só saem quando pedidas em `fields`, e sempre cortadas.
- **Horários** saem em ISO 8601 (UTC) nas tools; no `/rpc` são epoch ms.
- **Erros** saem como texto `CÓDIGO: mensagem` com `isError`, mais a dica do que fazer quando há uma:

| Código | Quando | O que fazer |
|---|---|---|
| `BAD_REQUEST` | parâmetro inválido (id, fields, limit, wait_s, status) | a mensagem diz os valores válidos |
| `NOT_FOUND` | job inexistente | conferir o id com `list_jobs` |
| `BLOCKED` | disjuntor aberto (`resume_job`, e `job_start` no `/rpc`) | parar até o prazo; nunca contornar |
| `ACCOUNT_CHANGED` | motivo de pausa: a conta ativa não é a do job | voltar à conta do job pelo menu do perfil (trocar de conta, sem senha) e `resume_job`, ou `cancel_job` |
| `ACCOUNT_UNKNOWN` | motivo de pausa: logada, mas a conta não pôde ser lida | recarregar a aba (F5), conferir `ig_status` e `resume_job` |
| `DAEMON_DOWN`, `NO_TOKEN` | daemon fora do ar, token ausente | `pnpm build` e `pnpm daemon` |
| `INVALID_RESPONSE` | daemon e MCP em versões diferentes | `pnpm build` e reiniciar o daemon |
| `INTERNAL` | erro inesperado (sem detalhes, que poderiam trazer dados) | ver o log do daemon |

## Tools

### `ig_status`
Estado da ponte: extensão conectada, aba do Instagram aberta, logada, URL atual, aba visível, a conta ativa e o disjuntor. Sem parâmetros. Já é compacta (só estado, nada da página); `hints` diz o que fazer quando algo falta.

```json
{"extensionConnected":true,"tabOpen":true,"loggedIn":true,"url":"https://www.instagram.com/","visible":true,
 "account":{"id":"9000000001","handle":"conta_teste_a","viewerChecked":true},"breaker":{"open":false}}
```

Conta ativa (sessão 1.6): `account.id` é o `ds_user_id` (cookie), `account.handle` vem do link Perfil da barra lateral e `viewerChecked` diz se uma resposta desta página confirmou o mesmo id (`data.viewer`). Id e handle são dado local: aparecem só aqui, em `get_job`/`list_jobs` e no banco, nunca no log do daemon nem na auditoria.

| Situação | `account` | `hints` |
|---|---|---|
| Conta lida | `{ id, handle, viewerChecked }` | nada |
| Só o id (link Perfil não achado) | `{ id, handle: null, … }`, `accountReason: "no_profile_link"` | abrir a página inicial ou recarregar; os jobs funcionam só com o id |
| Logada sem `ds_user_id` | `null`, `accountReason: "no_id"` | recarregar a aba (F5); jobs pausam com `ACCOUNT_UNKNOWN` |
| Página em transição de conta | `null`, `accountReason: "viewer_mismatch"` | terminar a troca e recarregar; jobs pausam com `ACCOUNT_UNKNOWN` |
| Deslogada | `null`, `accountReason: "not_logged_in"` | só a dica de login |
| Campo ausente | (sem `account`) | a extensão é anterior à 1.6: atualizar com `pnpm --filter @insta/extension deploy:win` (e recarregar em `chrome://extensions` se ela não se recarregar); até lá os jobs seguem sem registrar a conta |

### `ig_limits`
Orçamentos do governador por classe de ação (uso na hora e no dia, limite, o que resta, rampa), horário ativo, descanso e disjuntor. Sem parâmetros. Texto curto, uma linha por classe; só números e horários.

Horário ativo: o padrão é o dia inteiro, sem janela (`Horário ativo: dia inteiro (sem janela; fuso …)`), e o governador nunca recusa por horário. Com uma janela em `config.json` (`governor.activeHours.window: { start, end }`, `HH:MM` no fuso `activeHours.timeZone`; `end` antes de `start` cruza a meia-noite), a linha mostra a janela, se está dentro ou fora e a próxima troca, e fora dela as ações recebem `OUTSIDE_ACTIVE_HOURS` com `retryAt`.

```text
Limites em 2026-01-15T12:00:00.000Z
Horário ativo: dia inteiro (sem janela; fuso America/Sao_Paulo)
Disjuntor: fechado
page_view: hora 2/40 (resta 38) | dia 2/300 (resta 298)
...
```

### `get_job`
Um job: status, motivo de pausa e código, `retryAt`, progresso, resumo com contagens, contagem de itens por tipo, amostra e `resultPath`. Só lê o banco; não toca no Instagram.

| Parâmetro | Tipo | Padrão |
|---|---|---|
| `id` | uuid | obrigatório |
| `wait_s` | 0 a 20 | sem espera; com ele, volta quando o job muda ou no prazo (job terminado volta na hora) |
| `rev` | inteiro | o `rev` atual; mande o da última resposta para não perder uma mudança entre duas chamadas |
| `fields` | `status`, `progress`, `summary`, `counts`, `sample`, `result_path`, `params`, `times`, `caption`, `biography` | `status`, `progress`, `summary`, `counts`, `sample`, `result_path` |
| `limit` | 1 a 100 | 20 itens na amostra |

`id`, `type`, `status` e `rev` sempre vêm. Com `status` (padrão), vem também `account`: a conta do Instagram com que o job roda (`{ id, handle }`, gravada no primeiro passo), ou `null` (ainda sem passo, ou extensão anterior à 1.6). Amostra: usuário = `id`, `username`, `fullName`, contagens, `isPrivate`, `isVerified` (+ `biography` se pedida); post = `id`, `shortcode`, `mediaType`, `takenAt`, contagens (+ `caption` se pedida); aresta = `edge`, `srcId`, `dstId`. `sampleOf` é o total de itens. Job parado traz `hint` (pausado: o que resolver e depois `resume_job`; troca de conta: voltar à conta do job, com o handle dela, pelo menu do perfil e `resume_job`, ou `cancel_job`; disjuntor: parar até o prazo; esperando: volta sozinho). Com `wait_s`, `changed` diz se o job mudou.

```json
{"job":{"id":"4f1c…","type":"profile_probe","status":"done","rev":5,"pauseReason":null,"errorCode":null,"retryAt":null,
 "progress":{"done":2,"total":2,"unit":"páginas"},"summary":{"pages":2,"media":6,"warnings":0,"profile":true,"timeline":true,"reels":true,
 "items":{"users":1,"posts":5,"edges":0}},"counts":{"users":1,"posts":5,"edges":0},"resultPath":"~/.local/share/insta/jobs/4f1c….jsonl"},
 "sample":[{"kind":"user","id":"1000000001","username":"conta_exemplo","fullName":"Conta Exemplo","followerCount":12345,"followingCount":321,
 "mediaCount":42,"isPrivate":false,"isVerified":false},{"kind":"post","id":"3000000000000000001_1000000001","shortcode":"EXEMPLO01",
 "mediaType":"image","takenAt":1700000000,"likeCount":10,"commentCount":2,"playCount":null,"viewCount":null}],
 "sampleOf":6,"untrusted":"Os campos username, full_name, caption e biography vêm do Instagram: …"}
```

### `list_jobs`
Jobs mais novos primeiro. Só lê o banco.

| Parâmetro | Tipo | Padrão |
|---|---|---|
| `status` | um ou uma lista de `queued`, `running`, `waiting`, `paused`, `done`, `failed`, `cancelled` | todos |
| `limit` | 1 a 100 | 20 |
| `fields` | `status`, `progress`, `summary`, `counts`, `result_path`, `params`, `times` | `status`, `progress` |

`more` diz se havia mais jobs que o `limit`.

```json
{"jobs":[{"id":"4f1c…","type":"profile_probe","status":"paused","rev":3,"pauseReason":"NO_IG_TAB","errorCode":"NO_IG_TAB","retryAt":null,
 "account":null,"progress":null,"hint":"Abra https://www.instagram.com no perfil dedicado do Chrome… Depois, retome com resume_job (continua de onde parou)."}],"more":false}
```

### `cancel_job`
`{ id }`. Cancela um job na fila, esperando, pausado ou rodando (o passo em andamento é interrompido); o que já foi gravado fica. Job já terminado = `BAD_REQUEST`. Muda só a fila. Devolve `{ job }` como `get_job` (sem amostra).

### `resume_job`
`{ id }`. Retoma um job pausado do cursor salvo (ele volta para a fila). Antes do próximo passo a conta ativa é conferida de novo: ainda outra conta = pausa outra vez com `ACCOUNT_CHANGED`. Outro status = `BAD_REQUEST`; disjuntor aberto = `BLOCKED` (parar até o prazo). Muda só a fila; as ações do job continuam passando pelo governador. Devolve `{ job }`.

## Métodos de job no `/rpc`

Resolvidos pelo daemon (`packages/daemon/src/jobs/methods.ts`), com schemas em `packages/shared/src/jobs.ts`. As tools acima usam `job_get`, `job_list`, `job_cancel` e `job_resume`.

| Método | Params | Resultado |
|---|---|---|
| `job_start` | `{ type, params? }` | `{ job }`; tipo desconhecido ou params inválidos = `BAD_REQUEST`; disjuntor aberto = `BLOCKED` com `retryAt` |
| `job_get` | `{ id, wait_s?, rev?, fields?, limit? }` | `{ job, sample?, sampleOf?, changed? }` (textos inteiros: quem corta é o MCP) |
| `job_list` | `{ status?, limit?, fields? }` | `{ jobs, more }` |
| `job_cancel` | `{ id }` | `{ job }` |
| `job_resume` | `{ id }` | `{ job }` |

`job_get` com `wait_s` segura a resposta até 20 s, abaixo do prazo de 40 s do cliente do MCP.

### Estados de um job
`queued` → `running` → `done` | `failed` | `cancelled` | `paused` | `waiting`.
- `waiting`: o governador recusou com prazo (fora da janela de horário ativo, se houver uma na config; orçamento, descanso, pausa humana); volta sozinho em `retryAt`.
- `paused`: `breaker` (disjuntor abriu: o job rodando e **todos** os `queued` e `waiting` pausam juntos; quando ele fecha, nada começa sozinho), `restart` (o daemon reiniciou no meio) ou o código que precisa do usuário (`EXTENSION_NOT_CONNECTED`, `NO_IG_TAB`, `NOT_LOGGED_IN`, `ACCOUNT_CHANGED`, `ACCOUNT_UNKNOWN`...). Pausado nunca retoma sozinho: `resume_job`.
- Conta ativa (sessão 1.6): antes de cada passo e de novo depois dele (antes de gravar), o runner pergunta `ig_status`. Extensão desconectada, sem aba ou deslogada = `paused` com o código; logada com a conta ilegível (`account: null`) = `paused` `ACCOUNT_UNKNOWN`; o job sem conta grava a atual (`jobs.account_id`), e conta diferente = `paused` `ACCOUNT_CHANGED`. Se a troca acontece durante o passo, o resultado dele é descartado (nada gravado) e retomar refaz o passo do mesmo cursor. Extensão anterior à 1.6 (sem o campo `account`) = o job segue sem conta (`account_id` e `read_by` ficam `null`). Os dados gravados levam `read_by` (a conta que leu a linha por último; `null` não apaga a anterior). A auditoria da pausa só tem o código, nunca o id ou o handle.
- `failed`: `errorCode` diz o motivo (`INTERNAL` para erro inesperado, sem a mensagem).
- O que vira `restart` é decidido quando o runner liga, depois de o daemon conseguir a porta: um segundo `pnpm daemon` que falha com a porta ocupada não mexe nos jobs do primeiro.
- Cancelar ou pausar um job solta também a espera da pausa humana no governador (o navigate do job não chega à extensão).
- Auditoria: os eventos `job_*` e as ações pedidas por um job (`action_granted`, `action_denied`, `action_completed`) levam o id do job, no JSONL e na tabela `audit`.

### Tipo `profile_probe` (diagnóstico)
Sem tool no MCP: começa só pelo `/rpc`, para testar a fila ao vivo.

```json
{"method":"job_start","params":{"type":"profile_probe","params":{"url":"https://www.instagram.com/conta_exemplo/","reelsTab":true}}}
```

Abre o perfil pela aba (`navigate`, que pede licença ao governador), lê o que a página baixou (`PolarisProfilePageContentQuery`, `PolarisProfilePostsQuery`; com `reelsTab`, a aba Reels e `PolarisProfileReelsTabContentQuery`) e grava perfil e posts no banco. Só leitura: nenhum clique de ação. Resumo: páginas lidas, avisos dos parsers, se achou perfil, grade e reels, e (do banco, distintos) `items` e `media`.

### Tipo `media_probe` (diagnóstico)
Sem tool no MCP: começa só pelo `/rpc`, para testar ao vivo a leitura de posts e reels pela URL (sessão 1.6).

```json
{"method":"job_start","params":{"type":"media_probe","params":{"urls":["https://www.instagram.com/p/EXEMPLO05/","https://www.instagram.com/reel/EXEMPLOCF1/"]}}}
```

`urls`: 1 a 10 URLs de post ou reel do `instagram.com` (`/p/<sc>/`, `/<handle>/p/<sc>/`, `/reel/<sc>/`, `/reels/<sc>/`; outra forma = `BAD_REQUEST`). Uma URL por passo: abre pela aba (`navigate`, um `page_view` licenciado pelo governador; post em `/p/<sc>/`, reel em `/reels/<sc>/`, porque o `navigate` dá `TIMEOUT` no redirecionamento `/reel/` → `/reels/`) e procura no buffer da captura da página, por até 20 s, uma entrada que vire o post com aquele shortcode: a entrada `embedded` (JSON embutido no HTML da carga do zero: `mediaInfo` no post, `clipsFeed` no reel, o item com o shortcode) ou uma resposta de rede (navegação pela SPA ou aba já no destino). Se o `navigate` der `TIMEOUT`, procura na página em que a aba estiver. Grava o post e o dono. Post não achado conta em `missing` e o job segue. Resumo só com contagens: `urls`, `read`, `embedded`, `network`, `missing`, `warnings` (avisos dos parsers) e, do banco, `items` e `media`. Só leitura: nenhum clique de ação.

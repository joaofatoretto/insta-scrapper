---
status: done
priority: P0
estimate: M
depends_on: [session-1.1]
done_at: 2026-12-19T01:02:03-03:00
---
# Sessão 1.2 — Captura de rede

## Objetivo
Um script no main world, carregado em document_start, registra as respostas JSON que a página baixa de /graphql e /api/v1 num buffer, e a extensão entrega essas respostas ao daemon sob demanda, com uma sonda que mostra só a forma (chaves e tipos) do que foi capturado.

## Contexto
O coração da leitura (ver "O que muda em relação ao Zap" em @docs/arquitetura.md). A captura tem que ser invisível para a página: não mudar requisições, não atrasar respostas, não deixar rastros globais óbvios.

## Tarefas
- [x] **T1 — Hook de fetch e XHR.** Script registrado com world MAIN em document_start, sem alterar a requisição nem a resposta da página; clona e lê o corpo só das URLs de interesse.
- [x] **T2 — Buffer e canal.** Buffer circular por aba com teto de memória; mensagens do main world para o content script com nonce, e do content script para o service worker.
- [x] **T3 — API de espera.** waitForResponse(filtro, timeout) para o código das tools: navegar ou rolar e esperar o JSON certo chegar.
- [x] **T4 — Sonda net_probe.** Grava no scratchpad a forma das respostas (chaves, tipos, tamanhos de lista), nunca valores; não exposta como tool final.
- [x] **T5 — Navegação humana.** navigate(url) que prefere clicar em links visíveis da SPA quando existem e, senão, usa location; pausas aleatórias antes e depois.

## Detalhes
### T1 — Hook de fetch e XHR
- Registrar com `chrome.scripting.registerContentScripts` (world MAIN, runAt document_start); filtro por caminho antes de clonar; o wrapper preserva `toString` e propriedades da função original.
### T2 — Buffer e canal
- Teto por quantidade e por bytes; descarta os mais antigos; nonce gerado pelo content script para validar mensagens do main world.
### T3 — API de espera
- Filtro por caminho, `doc_id`/`friendly_name` do GraphQL ou predicado; timeout com erro `TIMEOUT`.
### T4 — Sonda net_probe
- Saída no scratchpad; valores trocados por tipo e tamanho.
### T5 — Navegação humana
- Pausa antes de clicar, rolagem até o link quando preciso; mede e registra o tempo de cada navegação.

## Fora do escopo
- Parsers e tools de leitura (sessões 1.3 e épico 2).
- Chamadas diretas a endpoints.

## Pronto quando
- Testes do buffer e do filtro verdes.
- Abrindo um perfil real, a sonda mostra as respostas capturadas (só forma) no scratchpad, e a página segue funcionando normalmente (rolagem, vídeos, navegação).

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-18 — Claude

Subcoordenador da sessão (execução autônoma). T1 a T5 feitas, cada uma marcada depois de revisada e conferida; a verificação ao vivo numa conta real fica para o usuário (ver "Para o usuário").

#### O que foi feito
- **T1 — Hook de fetch e XHR.** `packages/extension/src/net-hook.ts` (lógica), `hook.ts` (entry `dist/hook.js`, IIFE sem zod, ~24 KB), `intrinsics.ts` (nativos capturados em document_start) e `hook-registration.ts`: o service worker registra `hook.js` com `chrome.scripting.registerContentScripts` (id `insta-net-hook`, world MAIN, document_start, só frame principal, persistente), idempotente e serializado (partida do worker, onInstalled, onStartup). `fetch` vira Proxy do original e devolve a MESMA promise; só URL de interesse (`/graphql/query`, `/api/graphql`, `/api/v1/` da origem do Instagram, decidido pela URL antes de clonar) ganha um clone lido em segundo plano com teto (leitura em pedaços, cancela só o ramo do clone). XHR: Proxies em open/setRequestHeader/send, estado em WeakMap, ouvinte de loadend com o addEventListener original. doc_id e friendly_name do header `x-fb-friendly-name`, do corpo (string, URLSearchParams, FormData) e da query; corpo de `Request` nunca é lido. `Function.prototype.toString` trocado por Proxy que devolve o texto dos originais. Nenhum global novo.
- **T2 — Buffer e canal.** `capture-buffer.ts`: buffer por aba no content script (200 entradas, 16 MiB medidos em bytes UTF-8 do JSON da entrada; entrada até 3 MiB; descarta as mais antigas; `seq` e `pageId`; contadores dropped/rejected/skipped/invalid). `net-channel.ts`: aperto de mão síncrono por CustomEvent (hello/init) nas duas ordens de injeção; nonce de 128 bits gerado pelo content script; capturas num evento com nome derivado do nonce, validadas por `net-validate.ts`. O content script do manifest passou para `document_start`. Service worker pergunta ao content script sob demanda (`net.ts`, `content-net.ts`); daemon ganhou `net_responses` (lotes até 3 MiB, abaixo dos 4 MiB do WebSocket, com cursor `afterSeq`/`pageId`) sem tool MCP. A escolha da aba saiu de `logic.ts` para `tabs.ts` (`selectIgTab`), usada por ig_status, net e navigate.
- **T3 — API de espera.** `waitFor` no buffer (filtro serializável: path, pathRegex, docId, friendlyName, method, kind, mais predicado) e `waitForResponse` no service worker (repete com cursor quando há predicado, segue para a página nova se houver navegação completa no meio); erro TIMEOUT. Método `net_wait` no daemon (padrão 15 s, teto 60 s, daemon espera timeoutMs + 10 s).
- **T4 — Sonda net_probe.** `packages/shared/src/shape.ts` (forma genérica: tipo e tamanho, chaves ordenadas, chaves com cara de dado viram marcador, tetos de profundidade/chaves/nós; corpo com prefixo `for (;;);` e JSON por linha), `endpoint.ts` (caminho com segmentos fora de uma lista de palavras conhecidas trocados por `:seg`/`:id`, só nomes da query), CLI `packages/daemon/src/net-probe.ts` (`pnpm net-probe [--out] [--navigate] [--wait]`), que usa `net_responses` e `navigate` pelo `/rpc`, grava `net-probe-<data-hora>.json` (pasta 700, arquivo 600) e recusa pasta dentro do repositório. Não é tool MCP. `.gitignore` ganhou `net-probe-*.json` e `insta-net-probe/`.
- **T5 — Navegação humana.** `navigate-page.ts` (content script: link visível para o destino, prefere um na tela, senão rola até ele; pausas; clique sintético no centro; sem link, `location.assign`), `navigate.ts` (service worker: already/click/location, espera a URL ou a página nova, mede `ms` da ação até chegar e `totalMs`, loga só método e ms), `pause.ts` (atraso log-normal com RNG injetável), `shared/src/navigation.ts` (só https://www.instagram.com, caminhos bloqueados como logout com decodificação repetida, barras invertidas e redirecionamentos na query). Método `navigate` no daemon, sem tool MCP; seletor `link` em `selectors.ts`.
- README: seção da captura e da sonda.

#### Decisões e desvios
- Bytes do buffer medidos em UTF-8 do JSON da entrada (não em caracteres do corpo): uma entrada aceita sempre cabe no WebSocket.
- Um init posterior substitui o anterior (o content script reinjetado após recarregar a extensão volta a receber do hook que ficou na página). Abas abertas antes da instalação só ganham o hook com F5; o hook não é injetado tarde para não instalar duas vezes.
- navigate: se o clique não muda a URL em 8 s e não há sinal de atividade da SPA (resposta nova capturada, página nova), cai para location; com atividade, continua esperando e pode acabar em TIMEOUT (lado seguro: nunca navega duas vezes). Trava por aba (BUSY) no content script e no service worker; o content script recebe o prazo e não age se ele acabar.
- O hook não usa, na hora da captura, nada que a página possa trocar (RegExp/String/Array/JSON/getters de URL capturados na instalação; init de eventos sem protótipo): a página não obtém o nonce nem alarga o filtro.
- Diferenças conhecidas, documentadas no cabeçalho de `net-hook.ts`: o `.then` do hook marca a promise do fetch como tratada; erros síncronos passam por um quadro do Proxy; `Function.prototype.toString` de outro realm (iframe) aplicado ao fetch trocado devolve o texto sem o nome; XHR com responseType 'json' é serializado a partir do objeto da página.
- A regra "pasta dentro do repositório" foi para `shared/node.ts` (`isPathWithin`), duplicando a do `deploy-safety`, porque o `deploy-win.mjs` carrega aquele arquivo direto pelo Node.

#### Evidência (rodado por mim na raiz)
- `pnpm -r build`: ok (`hook.js` 24,3 KB e `content.js` 29,0 KB, sem zod; `net-probe.js` 768 KB).
- `pnpm -r typecheck`: ok nos 4 pacotes.
- `pnpm -r test`: 338 verdes (shared 48, extension 221, daemon 53, mcp 16); eram 143.
- Transparência em navegador real: `packages/extension/test/hook-browser.test.ts` lança o Chromium headless do Playwright com perfil temporário novo, serve uma página em 127.0.0.1 e compara a mesma página com e sem o hook (hook no main world antes de qualquer script, lado do content script num mundo isolado): Responses, a promise, eventos e textos do XHR, toString/name/length, descritores, `Object.keys(window)` e erros iguais; só as URLs de interesse clonadas; uma página hostil que troca `RegExp.prototype.exec`, JSON, String/Array e getters de URL e põe getters em `Object.prototype` não obtém o nonce nem forja capturas. Complementos com fetch real do Node e XHR real do jsdom em `net-hook.test.ts` (inclusive XHR reaproveitado e send duplo, corpo grande cancelado sem afetar a página).
- Sonda: `shape.test.ts` e `net-probe.test.ts` com payloads inventados marcados provam que nenhum valor (strings, números, e-mails inventados, URLs, ids, handle no caminho) aparece no arquivo nem na saída padrão; `pnpm net-probe --help` ok; sem token: mensagem clara e exit 1.
- Revisão independente do diff: 5 achados importantes (nonce exposto a uma página hostil, XHR com send duplo, navigate que respondia TIMEOUT e navegava depois, fallback que podia navegar duas vezes, falta de trava por aba) e menores (caminhos bloqueados contornáveis, leitura do corpo sem teto em chunked, filtro trocável pela página), todos corrigidos com teste que falha sem a correção; o toString cross-realm ficou documentado.
- `pnpm --filter @insta/extension deploy:win`: copiou para `%USERPROFILE%\insta-extension` (com `hook.js`); sem daemon no ar, pediu recarga manual.
- Repositório público: busca na árvore (sem node_modules, dist e .git) pelo usuário do Linux e do Windows, caminhos de home, e-mails, chave privada e hex de 64: só o `.mcp.json` (ignorado) e e-mails inventados `@example.com` em fixtures. Nenhum dado do Instagram no repo.

#### Próximos passos (follow-ups)
- Sessão 1.3: ampliar `ENDPOINT_WORDS` e revisar a forma antes de copiar para `docs/endpoints.md` (chave de objeto com cara de identificador sem dígitos, como um handle, apareceria na forma); conferir se o perfil carregado do zero traz dados embutidos no HTML (a captura só vê a rede).
- Sessão 1.4: contar `page_view` no governador a cada navigate e talvez mover `pause.ts` para lá.
- Sessões de ações: os cliques sintéticos têm `isTrusted: false`; decidir se ações precisam de entrada confiável.
- Opcional: hook nos iframes da mesma origem (toString cross-realm); navigate devolver para onde a aba foi quando o Instagram redireciona (hoje dá TIMEOUT no prazo); linha `pnpm net-probe` nos comandos do `CLAUDE.md` raiz (não editei, é do usuário).

#### Para o usuário
1. No WSL, na raiz: `pnpm build` e `pnpm daemon` (deixe rodando).
2. `pnpm --filter @insta/extension deploy:win` (já rodado; com o daemon no ar e a extensão conectada ela se recarrega sozinha; senão, recarregue em `chrome://extensions` no perfil dedicado).
3. Na aba do Instagram do perfil dedicado, aperte F5 (o hook só entra em páginas carregadas depois do registro). Confira que `ig_status` continua respondendo logado e visível.
4. Num terminal do WSL: `pnpm net-probe --navigate https://www.instagram.com/<um perfil público>/ --wait 15 --out /tmp/insta-net-probe`. Deve dizer por qual método navegou e em quantos ms, e "N respostas em M grupos ... gravadas em /tmp/insta-net-probe/net-probe-....json". Sem `--navigate`, abra o perfil você mesmo e rode `pnpm net-probe`.
5. Abra o arquivo: em `records` e `summary` só devem aparecer endpoint redigido (`:seg`, `:id`), docId, friendlyName, status, tamanhos, tempos e formas (`type`, `keys`, `length`), nunca nomes, bios, legendas, URLs ou números de seguidores. Espera-se ao menos uma resposta de `/graphql/query` ou `/api/v1/...` do perfil.
6. Na página: rolar o feed e o perfil, abrir e tocar vídeos/reels, navegar entre páginas e abrir DMs; tudo deve funcionar como antes. Se algo quebrar, desative a extensão, recarregue e me conte o que foi.
7. Mantenha o arquivo da sonda fora do repositório (a pasta dentro dele é recusada).

### 2026-12-18 — Claude (coordenador da execução)

#### Revisão do coordenador
- Reli o hook de rede (`packages/extension/src/net-hook.ts`): o `fetch` devolve a mesma promise do original; só URLs da própria origem em `/graphql/query`, `/api/graphql` e `/api/v1/` são clonadas, e a decisão vem antes de clonar; intrínsecos capturados na instalação; nenhum global novo além das funções trocadas; erros do hook nunca chegam à página.
- Rodei de novo na raiz: `pnpm -r build` ok (`hook.js` com 24 KB); `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` com 338 testes verdes (shared 48, extension 221, daemon 53, mcp 16), sem testes pulados, incluindo o teste de transparência no Chromium headless contra uma página local.
- Repositório público: busquei no repositório (sem node_modules, dist e .git) nomes de usuário, handles do Instagram do usuário, e-mails reais, chaves privadas e caminhos de home: só `.mcp.json`, que está no `.gitignore`.
- Aceita pelo coordenador; continua em `review`. Commit local sem `CLAUDE.md` e `docs/`.

#### Decisões do usuário nesta execução (para as próximas sessões)
- O repositório vai ser público: nada pessoal entra nele.
- O usuário autorizou usar o Chrome do Windows dele, onde já estão logadas duas contas do Instagram; uma tarefa pode pedir uma conta específica, e nos testes a escolha é livre. Isso difere do "perfil dedicado" da arquitetura e pede uma decisão de plano: o daemon precisa saber em qual conta a aba está (ou aceitar duas extensões conectadas).
- A checagem ao vivo da 1.1 e da 1.2 e a sondagem da 1.3 ficam para o horário ativo (9h às 21h, horário de São Paulo), com a extensão carregada à mão pelo usuário (`chrome://extensions`, Carregar sem compactação, `%USERPROFILE%\insta-extension`, token nas opções).
- O usuário encerrou a execução depois desta sessão; 1.3, 1.4 e 1.5 não começaram.

### 2026-12-18 — Claude (coordenador da execução)

#### Checagem ao vivo
- Aba do Instagram aberta depois de a extensão ser carregada (o hook entrou na carga da página), conta do usuário logada.
- `pnpm net-probe` sem navegar: 8 respostas em 7 grupos da página inicial, 0 puladas pelo hook.
- `pnpm net-probe --navigate <perfil> --wait 15`: navegou por `location` em cerca de 2,1 s (aba em segundo plano, sem link visível) e capturou 16 respostas em 15 grupos, 0 puladas; entre elas as queries GraphQL do perfil (conteúdo, posts, destaques, sugestões) e `/api/v1/web/...`.
- Saída no scratchpad, fora do repositório. Conferi o arquivo: só caminhos redigidos, `docId`, `friendlyName` e tipos e tamanhos; nenhum handle, URL de CDN ou valor (busca por handle, `http` e domínios de CDN sem resultado).
- A página seguiu funcionando: perfil carregado com a grade de posts, `fetch` e `XMLHttpRequest.prototype.open` continuam com `toString` nativo, o único erro no console é do próprio Instagram (política de permissões para `unload`).
- Não exercitado: rolagem e vídeo com a aba visível (a aba do Playwright fica em segundo plano e não redesenha). Fica para a sessão 1.3, que vai rolar as telas.

### 2026-12-18 — Claude (coordenador da execução 2)

#### Revisão para a execução 2 (sessões 1.3 a 1.5)
- Reli o registro, as tarefas (5 de 5 marcadas) e o diff do commit `b19df2c` (hook de fetch e XHR, buffer, canal com nonce, `net_wait`, sonda e navegação): bate com o Pronto quando.
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` com 338 verdes (shared 48, daemon 53, extension 221, mcp 16).
- A checagem ao vivo já registrada acima (sonda num perfil real, só forma, página funcionando) cobre o segundo item do Pronto quando.
- Aceita por mim para esta execução: as dependentes podem começar. Continua em `review`; só o usuário marca `done`.

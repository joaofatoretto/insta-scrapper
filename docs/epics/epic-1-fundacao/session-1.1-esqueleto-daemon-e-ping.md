---
status: done
priority: P0
estimate: M
done_at: 2026-12-19T01:02:03-03:00
---
# Sessão 1.1 — Esqueleto, daemon e ping

## Objetivo
Monorepo pnpm com shared, daemon, mcp e extension; a extensão instalada num perfil dedicado do Chrome do Windows conecta no daemon do WSL com token e a tool ig_status responde se a aba do Instagram está aberta e logada.

## Contexto
Base de tudo. Ler @docs/arquitetura.md. O Zap (`../zap`) já resolveu ponte, token, key fixa e deploy no Windows: reaproveitar o que serve (`../zap/docs/arquitetura.md`, `../zap/packages/bridge`, `../zap/packages/extension`), sem copiar o que não serve (aqui o processo do WSL é um daemon com estado, não uma bridge fina).

## Tarefas
- [x] **T1 — Monorepo.** pnpm workspace (shared, daemon, mcp, extension), TS strict, ESM, Node 24, vitest, esbuild; comandos build, typecheck, test na raiz.
- [x] **T2 — Protocolo em shared.** Tipos e schemas zod de request/response, erros com código, nomes de métodos num lugar só.
- [x] **T3 — Daemon.** HTTP e WebSocket em 127.0.0.1:47822, token em ~/.config/insta/token (600), checagens de Origin, Host e tempo constante, keepalive e reconexão.
- [x] **T4 — Extensão MV3.** Service worker, content script em instagram.com, página de opções com o token, key fixa no manifest, deploy:win com recarga pela ponte.
- [x] **T5 — MCP e ig_status.** Servidor stdio que só fala com o daemon; ig_status devolve extensão conectada, aba aberta, logado ou não, URL atual e se a aba está visível.
- [x] **T6 — Perfil dedicado do Chrome.** Instruções no README para criar o perfil só do Instagram, instalar a extensão e manter a aba numa janela própria não minimizada.

## Detalhes
### T1 — Monorepo
- `pnpm -r build`, `pnpm -r typecheck`, `pnpm -r test` na raiz; `pnpm daemon` roda o daemon compilado.
### T2 — Protocolo em shared
- Erros com código estável (`NO_IG_TAB`, `NOT_LOGGED_IN`, `BUSY`, `BLOCKED`, `TIMEOUT`...).
### T3 — Daemon
- Porta por `INSTA_PORT`; `GET /health` sem token e sem dados; uma extensão conectada por vez.
### T4 — Extensão MV3
- Permissões mínimas: `https://www.instagram.com/*`, `scripting`, `storage`, `tabs`; `deploy:win` copia para `%USERPROFILE%\insta-extension`.
### T5 — MCP e ig_status
- Registrado no `.mcp.json` do projeto; sem daemon, mensagem clara.
### T6 — Perfil dedicado do Chrome
- README com o passo a passo; a decisão de qual conta do Instagram usar é do usuário.

## Fora do escopo
- Captura de rede, leitura de dados e qualquer ação no Instagram.

## Pronto quando
- Build, typecheck e testes verdes.
- Com o Chrome do Windows aberto no Instagram, `ig_status` pelo Claude Code devolve conectado e logado; com a aba fechada, `NO_IG_TAB`.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-18 — Claude

Subcoordenador da sessão (execução autônoma). T1 a T6 feitas, cada uma marcada depois de conferida; a verificação ao vivo no Chrome do usuário fica pendente (ver "Para o usuário").

#### O que foi feito
- **T1 — Monorepo.** pnpm workspace (`packages/shared|daemon|mcp|extension`), TS strict, ESM, Node 24, vitest, esbuild; `pnpm -r build|typecheck|test` e `pnpm daemon` na raiz. `.gitignore` com a seção de dados pessoais (sondas, capturas/HAR, perfis, posts, leads, DMs, mídia, banco, token, `*.pem`, `*.key`, `.mcp.json`, `insta-extension/`). Linha de comandos do `CLAUDE.md` raiz atualizada.
- **T2 — Protocolo em shared.** Schemas zod de `/rpc` e das mensagens do WebSocket (auth com versão do protocolo, auth_ok, request, response, keepalive), `ErrorCode` estável (NO_IG_TAB, NOT_LOGGED_IN, BUSY, BLOCKED, TIMEOUT, EXTENSION_NOT_CONNECTED, ..., DAEMON_DOWN, NO_TOKEN, mais CONTENT_SCRIPT_UNAVAILABLE e INVALID_RESPONSE), `Method` com ping, ig_status e reload_extension, `shared/node.ts` com config dir, porta, id da extensão e token (32 bytes, arquivo 600).
- **T3 — Daemon.** `createDaemon()` com registro de métodos (uns resolvidos no daemon, outros encaminhados à extensão; método fora do registro = UNKNOWN_METHOD), pronto para banco, jobs, governador e disjuntor nas próximas sessões. Só 127.0.0.1, porta `INSTA_PORT` (padrão 47822), `GET /health` sem token e sem dados, `/rpc` com Bearer em tempo constante e recusa de `Origin`, checagem de Host no HTTP e no upgrade, WebSocket só da origem `chrome-extension://kkekjinibhggehkenfabpplmfnimogon`, auth com prazo, uma extensão por vez, keepalive e queda por ociosidade, limites de corpo e de payload. Logs só com nome de método e código de erro.
- **T4 — Extensão MV3.** Chave nova (só a pública no manifest; a privada ficou fora do repo e não é necessária), id `kkekjinibhggehkenfabpplmfnimogon`, teste que deriva o id da chave. Service worker com auth, keepalive, reconexão com backoff, prazo de 10 s para conectar, parada em token recusado até salvar as opções; content script em `https://www.instagram.com/*` que só responde se há sessão (formulário de login ausente + cookie `ds_user_id` presente ou link do inbox; nunca lê valores nem conteúdo) e se a página está visível; seletores só em `src/selectors.ts`; página de opções com token, porta e status; `deploy:win` com marcador `.insta-extension-deploy`, recusa destinos dentro do repositório e recarga pela ponte.
- **T5 — MCP e ig_status.** Servidor stdio que só fala HTTP com o daemon; `ig_status` devolve extensão conectada, aba aberta, logado, URL e visível, com dicas; erros claros DAEMON_DOWN (rode pnpm build e pnpm daemon), NO_TOKEN, NO_IG_TAB. `.mcp.json` local (gitignored, tem caminho absoluto) e `.mcp.example.json` versionado com placeholder.
- **T6 — Perfil dedicado.** README em pt-BR com instalação, daemon, registro do MCP, passo a passo do perfil dedicado, verificação ao vivo, problemas comuns e nota de risco.

#### Decisões e desvios
- Permissões: além de instagram, `scripting`, `storage`, `tabs`, o manifest tem **`alarms`** (acorda o service worker parado para reconectar) e **`http://127.0.0.1/*`** (Local Network Access do Chrome pode exigir permissão de host para WebSocket local; não achei documentação oficial dizendo que é dispensável; o Zap usa a mesma e funciona). Se a verificação ao vivo funcionar sem a segunda, dá para tirá-la depois.
- `ig_status` sem extensão conectada responde ok com `extensionConnected: false` e dica, em vez de erro; aba fechada com extensão conectada = `NO_IG_TAB`.
- Escolha determinística entre várias abas do Instagram (não descartada, janela normal, ativa e não minimizada, janela com foco, mais recente, menor id) e orçamento total de 20 s (o daemon desiste em 30 s).
- `ensureToken` só aplica 700 em pasta que ele cria; o arquivo do token é sempre 600.

#### Evidência (rodado pelo subcoordenador na raiz)
- `pnpm -r build`: ok. `pnpm -r typecheck`: 4/4 ok.
- `pnpm -r test`: 143 testes verdes (shared 23, extension 67, daemon 40, mcp 13). `packages/mcp` rodado 3 vezes seguidas, verde em todas.
- Ponta a ponta sem Chrome (`packages/mcp/test/e2e.test.ts`): daemon real em porta aleatória, token real numa pasta temporária, WebSocket real com a Origin da extensão, o código real de conexão/ig_status/content script da extensão com abas simuladas e um cliente MCP real: conectado + logado + URL + visível; NO_IG_TAB sem aba; `extensionConnected: false` com dica sem extensão; DAEMON_DOWN com o daemon fora do ar; reconexão quando o daemon volta. `stdio.test.ts` roda o `dist` compilado por stdio.
- Segurança no `daemon.test.ts`: token errado (401 e close 4001), Origin errada no WebSocket (403), Host errado (403 no HTTP e no upgrade), `/rpc` com header Origin (403), auth com prazo, substituição de conexão, ociosidade.
- `pnpm --filter @insta/extension deploy:win`: copiou para `%USERPROFILE%\insta-extension` (background.js, content.js, manifest.json, options.html, options.js e o marcador); sem daemon no ar, pediu recarga manual em chrome://extensions. Simulação com destino dentro do repositório: recusada (exit 1).
- Revisão independente de código: nada bloqueante; os achados (deploy que podia apagar o pacote, ig_status passando do prazo do daemon, injeção dupla do content script, conexão presa em connecting, backoff zerado pelo alarme, chmod de pasta existente, testes sensíveis a tempo) foram corrigidos e conferidos.
- Repositório público: busca na árvore (sem node_modules, dist, .git) por nome de usuário Linux/Windows, e-mails, chaves privadas, tokens hex de 64, caminhos de home e o id da extensão do Zap: único achado é o `.mcp.json`, ignorado pelo git. Nenhum dado do Instagram no repo.

#### Próximos passos
- Sessão 1.3: confirmar na conta real os seletores de sessão (`ds_user_id` legível por script e link do inbox) e registrar no `docs/dom-map.md`.
- Opcional: tirar `http://127.0.0.1/*` do manifest se a conexão funcionar sem ele; reduzir o `background.js` (~800 KB por causa do zod).

#### Para o usuário
1. Criar no Chrome do Windows um perfil só para o Instagram (a conta é escolha sua).
2. No WSL, na raiz do projeto: `pnpm build` e `pnpm daemon` (cria `~/.config/insta/token` na primeira vez; deixe rodando).
3. `pnpm --filter @insta/extension deploy:win` (já rodado uma vez; rode de novo se mudar algo).
4. No perfil dedicado: `chrome://extensions` > Modo do desenvolvedor > Carregar sem compactação > `%USERPROFILE%\insta-extension`; conferir o id `kkekjinibhggehkenfabpplmfnimogon`.
5. Opções da extensão: colar o token (`cat ~/.config/insta/token` no WSL), porta 47822, Salvar; o status deve virar conectado.
6. Abrir https://www.instagram.com numa janela própria, não minimizada, e fazer login.
7. Reabrir o Claude Code na raiz do projeto e aprovar o servidor MCP `insta`; chamar `ig_status`: deve voltar conectado, logado, a URL e visível. Fechar a aba e chamar de novo: deve voltar `NO_IG_TAB`.
8. Decidir se mantém as permissões `alarms` e `http://127.0.0.1/*` (ver Decisões).

### 2026-12-18 — Claude (coordenador da execução)

#### Revisão do coordenador
- Reli o código central: daemon (127.0.0.1, `/health` sem dados, `/rpc` com Bearer em tempo constante, recusa `Origin`, confere `Host` no HTTP e no upgrade, WebSocket só da origem da extensão), content script (só responde logado e visível; não lê valores), manifest (só a chave pública).
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 143 testes verdes (shared 23, extension 67, daemon 40, mcp 13), incluindo o e2e com extensão simulada (conectado/logado, `NO_IG_TAB`, daemon fora do ar).
- Repositório público: busquei no repositório (sem node_modules, dist e .git) nomes de usuário do Linux e do Windows, e-mail, chave privada e caminhos de home: só `.mcp.json`, que está no `.gitignore` (confirmado com `git check-ignore`).
- Aceita pelo coordenador; continua em `review`. Fica aberta a checagem ao vivo no Chrome do Windows (lista "Para o usuário" acima), que é do usuário.
- Commit local feito sem `CLAUDE.md` e `docs/` (arquivos do usuário anteriores à execução; a linha de comandos do `CLAUDE.md` foi atualizada pela sessão e ficou fora do commit).

### 2026-12-18 — Claude (coordenador da execução)

#### Checagem ao vivo
- Extensão carregada pelo usuário no Chrome do Windows (o perfil em que as duas contas dele estão logadas, por decisão dele) e token colado nas opções; daemon iniciado com `pnpm daemon`: `/health` passou a `extensionConnected: true`.
- Sem aba do Instagram: `ig_status` devolveu `NO_IG_TAB`.
- Com uma aba de https://www.instagram.com/ aberta: `ig_status` devolveu `extensionConnected: true`, `tabOpen: true`, `loggedIn: true`, `visible: false` (a aba foi aberta em segundo plano pelo Playwright do usuário; o aviso de aba não visível apareceu, como previsto).
- Também pelo servidor MCP stdio (`node packages/mcp/dist/index.js`, initialize e tools/call `ig_status`): mesma resposta, com o aviso de visibilidade.
- Pronto quando atendido.

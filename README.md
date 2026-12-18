# Insta Scrapper

Assistente de Instagram para o Claude Code. Uma extensão do Chrome (no Windows, num perfil dedicado) opera o Instagram Web logado como você, em ritmo humano, ligada a um daemon e a um servidor MCP locais (no WSL). O plano completo fica em [`docs/`](docs/CLAUDE.md) e a arquitetura em [`docs/arquitetura.md`](docs/arquitetura.md).

```
Claude Code ⇄ (stdio) MCP ⇄ (HTTP 127.0.0.1:47822) daemon ⇄ (WebSocket) extensão ⇄ aba de www.instagram.com
```

Nesta fase existe só a fundação: a ponte, a tool `ig_status` (extensão conectada, aba aberta, logada ou não, URL atual e se a aba está visível) e a captura de rede (a extensão guarda o JSON que a própria página baixa de `/graphql/query` e `/api/v1/`, sem mudar nada do que a página vê). Ainda não há tools de leitura nem ações no Instagram.

> **Risco.** Automatizar o Instagram viola os termos de uso dele. O risco (bloqueio de ações, restrição ou perda da conta) é seu. O projeto existe para mantê-lo baixo (ritmo humano, limites, disjuntor), não para eliminá-lo.

## Requisitos

- Windows 10/11 com WSL2 (com o encaminhamento de `localhost` padrão do WSL2: o Chrome do Windows alcança o daemon do WSL por `127.0.0.1`).
- No WSL: Node 24 e pnpm 11 (`corepack enable` ativa a versão do `packageManager`).
- No Windows: Google Chrome.

## Instalar, compilar e testar

Na raiz do projeto, no WSL:

```bash
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

Os testes nunca usam a porta 47822 nem `~/.config/insta`: sobem o daemon numa porta aleatória com o token numa pasta temporária. O teste ponta a ponta (`packages/mcp/test/e2e.test.ts`) liga o servidor MCP, o daemon real e o código real da extensão com abas simuladas.

## Rodar o daemon

```bash
pnpm daemon
```

- Escuta só em `127.0.0.1:47822` (outra porta com `INSTA_PORT`; use a mesma na extensão e no MCP).
- Na primeira execução cria o token em `~/.config/insta/token` (pasta 700, arquivo 600). Outra pasta com `INSTA_CONFIG_DIR`.
- Deixe-o rodando num terminal enquanto usa o Claude Code. Para parar: Ctrl+C.

## Registrar o MCP no Claude Code

O servidor MCP roda do código compilado (`packages/mcp/dist/index.js`, gerado pelo `pnpm -r build`). Copie o exemplo e troque `<caminho-do-projeto>` pelo caminho absoluto desta pasta:

```bash
sed "s|<caminho-do-projeto>|$PWD|" .mcp.example.json > .mcp.json
```

O `.mcp.json` está no `.gitignore` (tem o seu caminho): nunca o versione. Se mudou a porta ou a pasta do token, acrescente `"env": { "INSTA_PORT": "...", "INSTA_CONFIG_DIR": "..." }` ao servidor `insta`. Abra o Claude Code na raiz do projeto e aprove o servidor `insta`; a tool se chama `ig_status`.

Sem o daemon no ar, a tool responde `DAEMON_DOWN` (rode `pnpm build` e `pnpm daemon`); sem token, `NO_TOKEN` (rode o daemon uma vez para criá-lo).

## T6 - Perfil dedicado do Chrome

A extensão roda num perfil do Chrome só para o Instagram, separado do seu uso pessoal. A aba do Instagram fica numa janela própria e não minimizada: em segundo plano o Chrome estica os timers e não redesenha a página.

1. **Crie o perfil.** No Chrome do Windows, clique no ícone de perfil (canto superior direito) > *Adicionar* > *Continuar sem uma conta*, dê um nome (por exemplo `Instagram`) e, se quiser, um atalho na área de trabalho. Use esse perfil só para o Instagram.
2. **Compile e suba o daemon** (WSL, na raiz do projeto):
   ```bash
   pnpm build
   pnpm daemon
   ```
3. **Copie a extensão para o Windows** (outro terminal do WSL):
   ```bash
   pnpm --filter @insta/extension deploy:win
   ```
   Ela vai para `%USERPROFILE%\insta-extension` (outro destino com `INSTA_WIN_DEST`). Na primeira vez a extensão ainda não está carregada, então o script avisa para recarregá-la em `chrome://extensions`: é o passo seguinte.
4. **Carregue a extensão no perfil dedicado.** Nesse perfil, abra `chrome://extensions`, ligue o *Modo do desenvolvedor* (canto superior direito), clique em *Carregar sem compactação* e escolha a pasta `%USERPROFILE%\insta-extension` (digite esse caminho na barra de endereço do seletor de pasta).
5. **Confira o id.** O cartão da extensão *Insta Scrapper* deve mostrar o id `kkekjinibhggehkenfabpplmfnimogon` (fixo pela chave pública do manifest). Outro id = o daemon recusa a conexão.
6. **Cole o token e a porta.** No cartão da extensão: *Detalhes* > *Opções da extensão*. Mostre o token no WSL com
   ```bash
   cat ~/.config/insta/token
   ```
   copie-o, cole no campo *Token do daemon*, confira a porta (`47822`, ou a do `INSTA_PORT`) e clique em *Salvar*. O status da página deve mudar para *conectado ao daemon*.
7. **Abra o Instagram numa janela própria.** No perfil dedicado, abra uma janela nova com https://www.instagram.com, maximizada ou ao menos não minimizada, com a aba do Instagram como aba ativa.
8. **Faça login** com a conta que você escolher. A escolha da conta é sua.
9. **Verificação ao vivo.** No Claude Code, peça para chamar `ig_status`. Deve voltar `extensionConnected: true`, `tabOpen: true`, `loggedIn: true`, a URL atual e `visible: true`. Feche a aba do Instagram e chame de novo: deve voltar `NO_IG_TAB`.

Depois de mudar o código da extensão: `pnpm --filter @insta/extension deploy:win` com o daemon no ar copia e pede à extensão que se recarregue sozinha (as abas do Instagram abertas recebem o content script novo sem recarregar a página).

## Captura de rede e sonda `net-probe`

Um script no main world (registrado pela extensão em `document_start`) observa `fetch` e `XMLHttpRequest` da aba do Instagram e copia as respostas de `/graphql/query`, `/api/graphql` e `/api/v1/` para um buffer da aba (teto de 200 respostas e 16 MiB). O daemon pede essas respostas à extensão sob demanda (métodos `net_responses`, `net_wait` e `navigate` do `/rpc`, sem tool MCP).

Depois de instalar ou atualizar a extensão, recarregue a aba do Instagram (F5): o hook entra só em páginas carregadas depois do registro.

A sonda grava só a **forma** das respostas capturadas (chaves, tipos e tamanhos de lista, nunca valores) num arquivo fora do repositório:

```bash
pnpm net-probe                                   # o que já está no buffer da aba
pnpm net-probe --navigate https://www.instagram.com/<perfil>/ --wait 15
pnpm net-probe --out /tmp/insta-net-probe        # outra pasta (dentro do repositório é recusada)
```

O padrão é `INSTA_PROBE_DIR` ou a pasta temporária do sistema (`/tmp/insta-net-probe`). Na tela aparecem só contagens e o caminho do arquivo. Mesmo sendo só forma, o arquivo é do seu uso: não o copie para o repositório.

## Problemas comuns

- **`DAEMON_DOWN`**: o daemon não está rodando (ou está em outra porta). Rode `pnpm build` e `pnpm daemon` no WSL.
- **`NO_TOKEN`**: o daemon nunca rodou nesta máquina. Rode `pnpm daemon` uma vez.
- **`extensionConnected: false`**: a extensão não está carregada no perfil, o token não foi salvo nas opções, ou a porta é outra. Veja o status na página de opções da extensão.
- **Opções dizem "token recusado"**: o token colado não é o de `~/.config/insta/token` (ou a pasta mudou). Cole de novo e salve: com token recusado a extensão para de tentar até você salvar as opções.
- **Opções dizem "outra instância assumiu a conexão"**: a extensão está carregada em dois perfis (ou dois Chromes). Deixe só no perfil dedicado; ela tenta de novo em 5 minutos ou ao salvar as opções.
- **`NO_IG_TAB`**: não há aba de https://www.instagram.com aberta no perfil onde a extensão está.
- **`CONTENT_SCRIPT_UNAVAILABLE`**: a aba não respondeu (aberta antes da extensão, ou congelada). Recarregue a aba (F5).
- **`visible: false`**: a aba do Instagram não é a ativa, a janela está minimizada ou a página está em segundo plano. Deixe-a numa janela própria, à vista.
- **`deploy:win` diz "Recusando apagar"**: o destino tem arquivos que não vieram do `deploy:win` (ele grava o marcador `.insta-extension-deploy` e só apaga pasta vazia ou com o marcador), ou fica dentro do repositório. Escolha outra pasta com `INSTA_WIN_DEST` (caminho absoluto, do WSL ou `C:\...`) ou esvazie-a. `INSTA_DEPLOY_DRY_RUN=1` mostra o que ele faria sem mexer em nada.
- **O id da extensão não é `kkekjinibhggehkenfabpplmfnimogon`**: a pasta carregada não é a copiada pelo `deploy:win` (o `manifest.json` precisa da `key`).

## Pacotes

- `packages/shared`: protocolo (tipos, schemas zod, códigos de erro, nomes de métodos).
- `packages/daemon`: HTTP e WebSocket em `127.0.0.1`, token, checagens de Origin e Host, ponte com a extensão.
- `packages/mcp`: servidor MCP stdio; só fala com o daemon por HTTP.
- `packages/extension`: Chrome MV3 (service worker, content script em `https://www.instagram.com/*`, hook de rede no main world, página de opções).

## Privacidade

O repositório é público: nada do Instagram entra nele (handles, nomes, bios, mensagens), nem o token, nem caminhos com o seu usuário. Fixtures de teste só com dados inventados. A extensão não lê conteúdo da tela; as respostas capturadas só vão ao daemon quando ele pede, e os logs do daemon e da extensão nunca guardam URLs, corpos, mensagens ou o token. Saídas da sonda ficam fora do repositório.

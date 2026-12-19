<p align="center"><a href="README.md">English</a> · <b>Português</b></p>

<div align="center">

<img src="docs/assets/banner.svg" alt="insta-scrapper: seu Instagram Web, pesquisado pelo Claude Code" width="100%">

<br>

[![CI](https://img.shields.io/github/actions/workflow/status/joaofatoretto/insta-scrapper/ci.yml?branch=main&style=for-the-badge&label=CI&logo=githubactions&logoColor=white)](https://github.com/joaofatoretto/insta-scrapper/actions/workflows/ci.yml)
[![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-ff4f7b?style=for-the-badge)](LICENSE)
[![Status](https://img.shields.io/badge/status-%C3%A9pico_1_em_andamento-ff8a4c?style=for-the-badge)](#roadmap)
[![Stars](https://img.shields.io/github/stars/joaofatoretto/insta-scrapper?style=for-the-badge&color=f5c518&logo=github)](https://github.com/joaofatoretto/insta-scrapper/stargazers)

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-24-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-workspace-F69220?style=flat-square&logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3-4285F4?style=flat-square&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![MCP](https://img.shields.io/badge/MCP-stdio-111111?style=flat-square&logo=anthropic&logoColor=white)](https://modelcontextprotocol.io/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-pronto-D97757?style=flat-square&logo=claude&logoColor=white)](https://claude.com/claude-code)
[![Vitest](https://img.shields.io/badge/testes-338_passando-6E9F18?style=flat-square&logo=vitest&logoColor=white)](#desenvolvimento)
[![WSL2](https://img.shields.io/badge/WSL2-Windows-0078D4?style=flat-square&logo=linux&logoColor=white)](https://learn.microsoft.com/windows/wsl/)

**Um assistente de Instagram para o Claude Code que lê o que a própria página já baixa e age na tela como uma pessoa.**
<br>
Sem serviço pago de raspagem, sem API privada, e **nenhuma DM sai sem a sua aprovação registrada**.

[Como funciona](#como-funciona) ·
[Princípios](#principios) ·
[Começando](#comecando) ·
[Privacidade](#privacidade) ·
[Roadmap](#roadmap) ·
[Docs](#documentacao)

</div>

---

## ✨ O que é

O **insta-scrapper** deixa o [Claude Code](https://claude.com/claude-code) trabalhar no Instagram Web logado como você, num perfil do Chrome reservado para isso, em ritmo humano. São três peças pequenas:

| | Peça | Onde roda | O que faz |
|:-:|---|---|---|
| 🧩 | **Extensão do Chrome** (MV3) | Windows, num perfil dedicado do Chrome, na aba do instagram.com | Captura o JSON que a própria página baixa e, quando pedido, navega como pessoa (links visíveis, pausas) |
| ⚙️ | **Daemon** | WSL2, em `127.0.0.1:47822` | HTTP `/rpc` para o servidor MCP e WebSocket para a extensão, com token e checagens de origem. Em seguida: banco local, jobs, governador de ritmo e disjuntor |
| 🤖 | **Servidor MCP** | WSL2, via stdio | Expõe as ferramentas para o Claude Code; só fala com o daemon |

A ideia: buscar e ler reels, posts, legendas, métricas e contas de criadores; baixar vídeos e imagens; investigar quem curtiu, comentou ou segue um post ou criador; montar listas de leads; e enviar DMs personalizadas **que você aprovou**, para marketing ativo. Hoje a fundação está pronta (veja o [roadmap](#roadmap)).

<a id="como-funciona"></a>

## 🧭 Como funciona

```mermaid
flowchart LR
    CC["🤖 Claude Code"] <-->|stdio| MCP["📦 servidor MCP"]
    MCP <-->|"HTTP + token"| D["⚙️ daemon<br/>127.0.0.1:47822"]
    D <-->|"WebSocket + token"| EXT["🧩 extensão<br/>service worker +<br/>content script"]
    EXT <-->|nonce| HK["📡 hook no main world"]
    HK -.->|"copia o JSON<br/>que a página baixa"| IG["🌅 aba do instagram.com"]

    subgraph WSL2["🐧 WSL2"]
      MCP
      D
    end
    subgraph WIN["🪟 Windows · perfil dedicado do Chrome"]
      EXT
      HK
      IG
    end
```

**Ler** é capturar: um script registrado no main world da página em `document_start` observa `fetch` e `XMLHttpRequest` e copia as respostas de `/graphql/query`, `/api/graphql` e `/api/v1/` para um buffer da aba (teto de 200 respostas e 16 MiB), sem mudar nada do que a página vê. O daemon pede essas respostas à extensão sob demanda. Uma captura típica, de ponta a ponta:

```mermaid
sequenceDiagram
    autonumber
    participant C as Quem chama (hoje o net-probe, depois as tools)
    participant D as Daemon
    participant E as Extensão (service worker)
    participant P as Aba do Instagram
    C->>D: POST /rpc navigate (Bearer token)
    D->>E: navigate para a URL de um perfil
    E->>P: pausa, clica num link visível (ou usa location), pausa
    P->>P: a página baixa o próprio JSON
    Note over P: o hook do main world copia cada resposta<br/>para o buffer da aba, sem alterá-la
    P-->>E: nova URL carregada
    E-->>D: navegou (como, quanto tempo)
    D-->>C: {ok:true, result}
    C->>D: POST /rpc net_responses (ou net_wait com filtro)
    D->>E: net_responses
    E->>P: content script: lê o buffer
    P-->>E: respostas capturadas
    E-->>D: respostas (lotes de até 3 MiB)
    D-->>C: {ok:true, result}
    Note over C: o net-probe grava só a forma<br/>(chaves, tipos, tamanhos de lista), nunca valores
```

**Agir** (DM, seguir, curtir, comentar) vai ser sempre pela tela: cliques e digitação em ritmo humano, nunca chamadas de endpoint.

<a id="principios"></a>

## 🛡️ Princípios

<table>
<tr>
<td width="50%" valign="top">

### 📡 Lê o que a página baixa
A extensão captura o JSON que a própria página do Instagram baixa enquanto navega como pessoa. Para o Instagram é igual a um humano navegando. Consultas avulsas e baratas (um perfil, um post) podem chamar direto os mesmos endpoints web, contadas no orçamento `direct_call`.

### 🖱️ Age só pela tela
DM, seguir, curtir e comentar são sempre cliques e digitação em ritmo humano, nunca chamadas de API. A navegação prefere links visíveis e nunca vai para sair da conta, apagar a conta, trocar a senha ou o desafio de segurança.

### ⏱️ Governador de ritmo e disjuntor
Toda ação vai passar por tetos por hora e por dia de cada classe de ação, com pausas log-normais (sessão 1.4). 429, `feedback_required`, URL `/challenge/` ou aviso de "Tente novamente mais tarde" abrem o disjuntor: os jobs param e as ações são recusadas (`BLOCKED`) até ele fechar. Nunca contornar um bloqueio.

</td>
<td width="50%" valign="top">

### ✋ Nenhuma DM sem a sua aprovação
Nenhuma DM é enviada sem uma aprovação registrada no banco local, e a lista de supressão é checada em todo envio. As campanhas vão ser revisadas numa página local, com a ficha de cada lead ao lado (épico 6).

### 🧪 Conteúdo do Instagram é não confiável
Legendas, bios, comentários e DMs são tratados como possível *prompt injection*: as ferramentas de leitura vão devolvê-los marcados, e os logs nunca guardam mensagens, bios, comentários, URLs, corpos ou o token.

### 🔒 Daemon só local
Só em `127.0.0.1`, token de 32 bytes (pasta modo 700, arquivo modo 600), WebSocket só da origem fixa da extensão, `/rpc` recusa header `Origin` e confere `Host` (contra DNS rebinding), comparação em tempo constante.

</td>
</tr>
</table>

<a id="comecando"></a>

## 🚀 Começando

> [!NOTE]
> Hoje o projeto entrega a **fundação**: a ponte de ponta a ponta, a tool `ig_status` e a captura de rede com a sonda `net-probe`. Ainda não há tools de leitura nem ações no Instagram; elas chegam nas próximas sessões e épicos ([roadmap](#roadmap)).

> [!WARNING]
> Automatizar o Instagram viola os termos de uso dele. O risco (bloqueio de ações, restrição ou perda da conta) é seu. O projeto existe para mantê-lo baixo (ritmo humano, limites, disjuntor), não para eliminá-lo. Veja o [aviso](#aviso).

### Pré-requisitos

- Windows 10/11 com **WSL2**, com o encaminhamento de `localhost` padrão do WSL2 (o Chrome do Windows alcança o daemon do WSL por `127.0.0.1`)
- **Node.js 24+** e **pnpm 11** no WSL (`corepack enable` ativa a versão do `packageManager`)
- **Google Chrome** no Windows
- [Claude Code](https://claude.com/claude-code)

### Instalação

Na raiz do projeto, no WSL:

```bash
git clone https://github.com/joaofatoretto/insta-scrapper.git
cd insta-scrapper
pnpm install
pnpm -r build
```

<details open>
<summary><b>1. Suba o daemon</b></summary>

```bash
pnpm daemon            # escuta só em 127.0.0.1:47822 (outra porta com INSTA_PORT)
curl -s http://127.0.0.1:47822/health
```

- Na primeira execução cria o token em `~/.config/insta/token` (pasta 700, arquivo 600). Outra pasta com `INSTA_CONFIG_DIR`.
- Se mudar a porta, use a mesma na extensão e no MCP.
- Deixe-o rodando num terminal enquanto usa o Claude Code. Para parar: Ctrl+C.
</details>

<details open>
<summary><b>2. Registre o MCP no Claude Code</b></summary>

O servidor MCP roda do código compilado (`packages/mcp/dist/index.js`, gerado pelo `pnpm -r build`). Copie o exemplo e troque `<caminho-do-projeto>` pelo caminho absoluto desta pasta:

```bash
sed "s|<caminho-do-projeto>|$PWD|" .mcp.example.json > .mcp.json
```

O `.mcp.json` está no `.gitignore` (tem o seu caminho): nunca o versione. Se mudou a porta ou a pasta do token, acrescente `"env": { "INSTA_PORT": "...", "INSTA_CONFIG_DIR": "..." }` ao servidor `insta`. Abra o Claude Code na raiz do projeto e aprove o servidor `insta`; a tool se chama `ig_status`.

Sem o daemon no ar, a tool responde `DAEMON_DOWN` (rode `pnpm -r build` e `pnpm daemon`); sem token, `NO_TOKEN` (rode o daemon uma vez para criá-lo).
</details>

<details open>
<summary><b>3. Abra o Chrome do insta-scrapper e carregue a extensão</b></summary>

A extensão roda num **Chrome só dela**: um perfil separado (`--user-data-dir` em `%LOCALAPPDATA%\Insta\Chrome`) só com o Instagram e esta extensão, aberto com `--disable-backgrounding-occluded-windows` para uma janela coberta por outras continuar contando como visível. O seu Chrome de todo dia (e o Chrome do Zap, se você usa) não muda. Deixe a aba do Instagram sozinha na janela e **sem minimizar**: janela minimizada, ou uma aba que não é a ativa, ainda estica os timers e não redesenha a página.

1. **Abra.** No WSL, `pnpm chrome` (roda o `scripts/insta-chrome.ps1` no Windows; não abre uma segunda aba quando o `ig_status` já mostra uma, `--force` abre mesmo assim). `pnpm chrome -Shortcut` põe o atalho "Insta Scrapper (Instagram)" na área de trabalho.
2. **Copie a extensão para o Windows** (outro terminal do WSL, com o daemon no ar):
   ```bash
   pnpm --filter @insta/extension deploy:win   # copia para %USERPROFILE%\insta-extension
   ```
   Outro destino com `INSTA_WIN_DEST`. Na primeira vez a extensão ainda não está carregada, então o script avisa para carregá-la em `chrome://extensions`: é o passo seguinte.
3. **Carregue a extensão no Chrome do insta-scrapper.** Digite `chrome://extensions` na barra de endereço (o Chrome não abre páginas `chrome://` pela linha de comando), ligue o *Modo do desenvolvedor* (canto superior direito), clique em *Carregar sem compactação* e escolha a pasta `%USERPROFILE%\insta-extension` (digite esse caminho na barra de endereço do seletor de pasta).
4. **Confira o id.** O cartão da extensão *Insta Scrapper* deve mostrar o id `kkekjinibhggehkenfabpplmfnimogon` (fixo pela chave pública do manifest). Outro id = o daemon recusa a conexão.
5. **Cole o token e a porta.** No cartão da extensão: *Detalhes* > *Opções da extensão*. Mostre o token no WSL com `cat ~/.config/insta/token` (ou copie-o para a área de transferência do Windows com `clip.exe < ~/.config/insta/token`), cole no campo *Token do daemon*, confira a porta (`47822`, ou a do `INSTA_PORT`) e clique em *Salvar*. O status da página deve mudar para *conectado ao daemon*.
6. **Deixe a extensão só aqui.** Tire-a de qualquer perfil do seu Chrome de todo dia, e tire as outras extensões deste (o Windows pode pôr algumas em todos os perfis): o daemon aceita uma extensão por vez. Nunca controle este Chrome com Playwright, Claude in Chrome ou outras ferramentas que usam o depurador.
7. **Faça login** com a conta que você escolher. A escolha da conta é sua.

Depois de mudar o código da extensão: `pnpm --filter @insta/extension deploy:win` copia e pede à extensão que se recarregue sozinha (as abas do Instagram abertas recebem o content script novo sem recarregar a página). Com o daemon parado ou a extensão desconectada, a recarga fica pendente e acontece sozinha quando ela conectar ao daemon. Uma extensão de protocolo mais velho também é recarregada pelo daemon (no máximo uma vez a cada 10 minutos, ou na hora depois de um deploy novo). Só a primeira instalação precisa de `chrome://extensions`.
</details>

<details open>
<summary><b>4. Verificação ao vivo</b></summary>

No Claude Code, peça para chamar `ig_status`. Deve voltar `extensionConnected: true`, `tabOpen: true`, `loggedIn: true`, a URL atual e `visible: true`. Feche a aba do Instagram e chame de novo: deve voltar `NO_IG_TAB`.
</details>

### 🧰 Ferramentas MCP disponíveis

| Ferramenta | O que faz |
|---|---|
| `ig_status` | Estado da ponte: se a extensão está conectada ao daemon, se há aba do instagram.com aberta, logada ou não, a URL atual e se a aba está visível (ativa numa janela não minimizada). Nunca lê conteúdo da página. Erros vêm com código (`DAEMON_DOWN`, `NO_TOKEN`, `NO_IG_TAB`...) e o que fazer |

A captura de rede ainda não é uma tool: o daemon expõe `navigate`, `net_responses` e `net_wait` no `/rpc`, usados pela sonda `net-probe` abaixo e, a partir do épico 2, pelas tools de leitura.

<details>
<summary><b>Captura de rede e a sonda <code>net-probe</code></b></summary>

Depois de instalar ou atualizar a extensão, recarregue a aba do Instagram (F5): o hook entra só em páginas carregadas depois do registro.

A sonda grava só a **forma** das respostas capturadas (chaves, tipos e tamanhos de lista, nunca valores) num arquivo fora do repositório:

```bash
pnpm net-probe                                          # o que já está no buffer da aba
pnpm net-probe --navigate https://www.instagram.com/<perfil>/ --wait 15
pnpm net-probe --out /tmp/insta-net-probe               # outra pasta (dentro do repositório é recusada)
```

O padrão é `INSTA_PROBE_DIR` ou a pasta temporária do sistema (`/tmp/insta-net-probe`). Na tela aparecem só contagens e o caminho do arquivo. Mesmo sendo só forma, o arquivo é do seu uso: não o copie para o repositório.
</details>

<details>
<summary><b>Problemas comuns</b></summary>

- **`DAEMON_DOWN`**: o daemon não está rodando (ou está em outra porta). Rode `pnpm -r build` e `pnpm daemon` no WSL.
- **`NO_TOKEN`**: o daemon nunca rodou nesta máquina. Rode `pnpm daemon` uma vez.
- **`extensionConnected: false`**: a extensão não está carregada no perfil, o token não foi salvo nas opções, ou a porta é outra. Veja o status na página de opções da extensão.
- **Opções dizem "token recusado"**: o token colado não é o de `~/.config/insta/token` (ou a pasta mudou). Cole de novo e salve: com token recusado a extensão para de tentar até você salvar as opções.
- **Opções dizem "outra instância assumiu a conexão"**: a extensão está carregada em dois perfis (ou dois Chromes). Deixe só no Chrome do insta-scrapper; ela tenta de novo em 5 minutos ou ao salvar as opções.
- **`NO_IG_TAB`**: não há aba de https://www.instagram.com aberta no perfil onde a extensão está.
- **`CONTENT_SCRIPT_UNAVAILABLE`**: a aba não respondeu (aberta antes da extensão, ou congelada). Recarregue a aba (F5).
- **`visible: false`**: a aba do Instagram não é a ativa, a janela está minimizada ou a página está em segundo plano. Deixe-a numa janela própria, à vista.
- **`deploy:win` diz "Recusando apagar"**: o destino tem arquivos que não vieram do `deploy:win` (ele grava o marcador `.insta-extension-deploy` e só apaga pasta vazia ou com o marcador), ou fica dentro do repositório. Escolha outra pasta com `INSTA_WIN_DEST` (caminho absoluto, do WSL ou `C:\...`) ou esvazie-a. `INSTA_DEPLOY_DRY_RUN=1` mostra o que ele faria sem mexer em nada.
- **O id da extensão não é `kkekjinibhggehkenfabpplmfnimogon`**: a pasta carregada não é a copiada pelo `deploy:win` (o `manifest.json` precisa da `key`).
</details>

<details>
<summary><b>Variáveis de ambiente</b></summary>

| Variável | Padrão | O que muda |
|---|---|---|
| `INSTA_PORT` | `47822` | Porta do daemon (use a mesma nas opções da extensão e no MCP) |
| `INSTA_CONFIG_DIR` | `~/.config/insta` | Pasta do arquivo de token |
| `INSTA_WIN_DEST` | `%USERPROFILE%\insta-extension` | Para onde o `deploy:win` copia a extensão |
| `INSTA_DEPLOY_DRY_RUN` | | `1` faz o `deploy:win` só mostrar o que faria |
| `INSTA_PROBE_DIR` | `/tmp/insta-net-probe` | Onde o `net-probe` grava as formas |
| `INSTA_EXTENSION_ID` | o id fixo do manifest | Id de extensão que o daemon aceita |
| `INSTA_TEST_CHROME` | o Chromium do Playwright ou o Chrome do sistema | Binário do Chromium para o teste de navegador |
</details>

<a id="privacidade"></a>

## 🔐 Privacidade

- **Nada do Instagram entra no repositório**: nem handles, nomes, bios, mensagens, capturas ou mídia, nem o token, nem caminhos com o seu usuário. O `.gitignore` bloqueia sondas, capturas de rede, exportações, mídia baixada, o banco local, logs de auditoria, tokens e o `.mcp.json` local.
- **A sonda grava só a forma** (chaves, tipos, tamanhos de lista, nunca valores), numa pasta fora do repositório; pasta dentro dele é recusada.
- **A extensão não lê conteúdo da tela**: as respostas capturadas só vão ao daemon quando ele pede, e os logs do daemon e da extensão nunca guardam URLs, corpos, mensagens ou o token.
- **Fixtures de teste só com dados inventados.** Os testes nunca usam a porta 47822 nem `~/.config/insta`: sobem o daemon numa porta aleatória com o token numa pasta temporária.
- **Só dados públicos necessários**, lista de supressão respeitada em todo envio e leads frios apagados após N dias (planejado, épicos 5 e 6).

<a id="roadmap"></a>

## 🗺️ Roadmap

| | Épico | Entrega | Status |
|:-:|---|---|:-:|
| 1 | **Fundação** | ✅ Esqueleto, daemon e `ig_status` · ✅ captura de rede e `net-probe` · mapa de endpoints e da tela · governador de ritmo e disjuntor · banco local e jobs | 🚧 |
| 2 | **Leitura de conteúdo** | Perfil e posts de uma conta, post avulso (legenda, métricas, música, carrossel), busca de contas, hashtags e palavras-chave | 📝 |
| 3 | **Mídia e integração com o video-script** | Download local de vídeos, imagens e capas, exportados para um projeto `video-script` irmão, no lugar de um serviço pago de raspagem | 📝 |
| 4 | **Investigação de público** | Quem comentou, curtiu, segue ou é seguido; contas parecidas e marcações; enriquecimento e filtros | 📝 |
| 5 | **Leads e CRM local** | Leads com origem, etiquetas, notas, status de funil e supressão, consultáveis e exportáveis, sem duplicatas | 📝 |
| 6 | **Outreach com aprovação** | DM pela tela, campanhas aprovadas numa página local de revisão, inbox e respostas, no máximo um follow-up, relatório | 📝 |

O plano detalhado (épicos → sessões → tarefas) fica em [`docs/epics`](docs/epics).

<a id="desenvolvimento"></a>

## 🧑‍💻 Desenvolvimento

```bash
pnpm -r build       # esbuild + tsc
pnpm -r typecheck   # TypeScript strict
pnpm -r test        # vitest (338 testes)
```

```text
packages/
├── shared/      protocolo: tipos, schemas zod, códigos de erro, nomes de métodos (em seguida: parsers das respostas do Instagram)
├── daemon/      HTTP + WebSocket em 127.0.0.1, token, checagens de Origin e Host, ponte com a extensão, sonda net-probe
├── mcp/         servidor MCP stdio para o Claude Code; só fala com o daemon por HTTP
└── extension/   Chrome MV3: service worker, content script em instagram.com, hook de rede no main world, página de opções
docs/            arquitetura e o plano (épicos e sessões)
```

- O teste ponta a ponta (`packages/mcp/test/e2e.test.ts`) liga o servidor MCP, o daemon real e o código real da extensão com abas simuladas.
- `packages/extension/test/hook-browser.test.ts` confere que o hook é invisível para a página num Chromium headless de verdade (perfil temporário novo, sem extensões, página local em `127.0.0.1`, nunca o Instagram). Ele procura o Chromium do Playwright ou o Chrome do sistema (ou `INSTA_TEST_CHROME`) e pula sozinho, com aviso, se não houver nenhum; o CI instala um para ele sempre rodar.
- O formato das respostas do Instagram vai ser conhecido só por `packages/shared/src/ig/` (parsers com fixtures), e os seletores só por `packages/extension/src/selectors.ts`.

<a id="documentacao"></a>

## 📚 Documentação

- [Arquitetura, decisões e limites de ritmo](docs/arquitetura.md)
- [Plano do projeto](docs/CLAUDE.md)
- [Épicos e sessões](docs/epics)

<a id="aviso"></a>

## ⚠️ Aviso

Este é um projeto pessoal e **não tem afiliação, aval ou ligação com o Instagram ou a Meta**. Automatizar o Instagram pode violar os [Termos de Uso](https://help.instagram.com/581066165581870) do Instagram e levar a bloqueio de ações, restrição ou perda da conta. **O risco para a conta é seu**: use só com as suas próprias contas, por sua conta e risco, respeitando as pessoas que você contata e as leis de proteção de dados que se aplicam a você (como a LGPD). O projeto existe para manter esse risco baixo (ritmo humano, limites, disjuntor, DM só com aprovação), não para eliminá-lo.

## 📄 Licença

[MIT](LICENSE) © 2026 [joaofatoretto](https://github.com/joaofatoretto)

<div align="center">
<sub>Feito com TypeScript, paciência e <a href="https://claude.com/claude-code">Claude Code</a>.</sub>
</div>

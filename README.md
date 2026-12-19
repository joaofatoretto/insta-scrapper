<p align="center"><b>English</b> · <a href="README.pt-BR.md">Português</a></p>

<div align="center">

<img src="docs/assets/banner-en.svg" alt="insta-scrapper: your Instagram Web, researched by Claude Code" width="100%">

<br>

[![CI](https://img.shields.io/github/actions/workflow/status/joaofatoretto/insta-scrapper/ci.yml?branch=main&style=for-the-badge&label=CI&logo=githubactions&logoColor=white)](https://github.com/joaofatoretto/insta-scrapper/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-ff4f7b?style=for-the-badge)](LICENSE)
[![Status](https://img.shields.io/badge/status-epic_1_in_progress-ff8a4c?style=for-the-badge)](#roadmap)
[![Stars](https://img.shields.io/github/stars/joaofatoretto/insta-scrapper?style=for-the-badge&color=f5c518&logo=github)](https://github.com/joaofatoretto/insta-scrapper/stargazers)

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-24-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-workspace-F69220?style=flat-square&logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3-4285F4?style=flat-square&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![MCP](https://img.shields.io/badge/MCP-stdio-111111?style=flat-square&logo=anthropic&logoColor=white)](https://modelcontextprotocol.io/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-ready-D97757?style=flat-square&logo=claude&logoColor=white)](https://claude.com/claude-code)
[![Vitest](https://img.shields.io/badge/tests-338_passing-6E9F18?style=flat-square&logo=vitest&logoColor=white)](#development)
[![WSL2](https://img.shields.io/badge/WSL2-Windows-0078D4?style=flat-square&logo=linux&logoColor=white)](https://learn.microsoft.com/windows/wsl/)

**An Instagram assistant for Claude Code that reads what the page already downloads and acts on the screen like a person.**
<br>
No paid scraping service, no private API, and **no DM goes out without your recorded approval**.

[How it works](#how-it-works) ·
[Principles](#principles) ·
[Getting started](#getting-started) ·
[Privacy](#privacy) ·
[Roadmap](#roadmap) ·
[Docs](#documentation)

</div>

---

## ✨ What it is

**insta-scrapper** lets [Claude Code](https://claude.com/claude-code) work with Instagram Web, logged in as you, in a Chrome profile set aside for it. It is built from three small pieces:

| | Piece | Runs on | What it does |
|:-:|---|---|---|
| 🧩 | **Chrome extension** (MV3) | Windows, in a dedicated Chrome profile, in the instagram.com tab | Captures the JSON the page itself downloads and, when asked, navigates like a person (visible links, pauses) |
| ⚙️ | **Daemon** | WSL2, on `127.0.0.1:47822` | HTTP `/rpc` for the MCP server and a WebSocket for the extension, with a token and origin checks. Next: local database, jobs, pace governor and circuit breaker |
| 🤖 | **MCP server** | WSL2, over stdio | Exposes the tools to Claude Code; talks only to the daemon |

The goal: find and read reels, posts, captions, metrics and creator accounts; download videos and images; look into who liked, commented on or follows a post or creator; build lead lists; and send personalised DMs **that you approved**, for active marketing. Today the foundation is in place (see the [roadmap](#roadmap)).

> [!NOTE]
> The project's planning docs and code comments are in Portuguese (pt-BR); the code itself is plain TypeScript.

<a id="how-it-works"></a>

## 🧭 How it works

```mermaid
flowchart LR
    CC["🤖 Claude Code"] <-->|stdio| MCP["📦 MCP server"]
    MCP <-->|"HTTP + token"| D["⚙️ daemon<br/>127.0.0.1:47822"]
    D <-->|"WebSocket + token"| EXT["🧩 extension<br/>service worker +<br/>content script"]
    EXT <-->|nonce| HK["📡 main-world hook"]
    HK -.->|"copies the JSON<br/>the page downloads"| IG["🌅 instagram.com tab"]

    subgraph WSL2["🐧 WSL2"]
      MCP
      D
    end
    subgraph WIN["🪟 Windows · dedicated Chrome profile"]
      EXT
      HK
      IG
    end
```

**Reading** works by capture: a script registered in the page's main world at `document_start` watches `fetch` and `XMLHttpRequest` and copies the responses from `/graphql/query`, `/api/graphql` and `/api/v1/` into a per-tab buffer (200 responses, 16 MiB), without changing anything the page sees. The daemon asks for those responses on demand. A typical capture, end to end:

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller (net-probe today, tools next)
    participant D as Daemon
    participant E as Extension (service worker)
    participant P as Instagram tab
    C->>D: POST /rpc navigate (Bearer token)
    D->>E: navigate to a profile URL
    E->>P: pause, click a visible link (or set location), pause
    P->>P: the page fetches its own JSON
    Note over P: the main-world hook copies each response<br/>into the tab's buffer, untouched
    P-->>E: new URL loaded
    E-->>D: navigated (how, time taken)
    D-->>C: {ok:true, result}
    C->>D: POST /rpc net_responses (or net_wait with a filter)
    D->>E: net_responses
    E->>P: content script: read the buffer
    P-->>E: captured responses
    E-->>D: responses (batches up to 3 MiB)
    D-->>C: {ok:true, result}
    Note over C: net-probe writes only the shape<br/>(keys, types, list sizes), never values
```

**Acting** (DM, follow, like, comment) will only ever happen through the screen: clicks and typing at a human pace, never endpoint calls.

<a id="principles"></a>

## 🛡️ Principles

<table>
<tr>
<td width="50%" valign="top">

### 📡 Reads what the page downloads
The extension captures the JSON Instagram's own page fetches while it browses like a person. For Instagram this looks like someone browsing. Cheap one-off lookups (one profile, one post) may call the same web endpoints directly, counted in a `direct_call` budget.

### 🖱️ Acts only through the screen
DMs, follows, likes and comments are always clicks and typing at a human pace, never API calls. Navigation prefers visible links and never goes to logout, account removal, password or challenge pages.

### ⏱️ Pace governor and circuit breaker
Every action will go through hourly and daily caps per action class, with log-normal pauses (session 1.4). A 429, `feedback_required`, a `/challenge/` URL or a "try again later" notice opens the breaker: jobs stop and actions are refused (`BLOCKED`) until it closes. Never work around a block.

</td>
<td width="50%" valign="top">

### ✋ No DM without your approval
No DM is sent without an approval recorded in the local database, and the suppression list is checked on every send. Campaigns will be reviewed on a local page, with each lead's card alongside (epic 6).

### 🧪 Instagram content is untrusted
Captions, bios, comments and DMs are treated as possible *prompt injection*: the reading tools will return them flagged, and logs never keep message, bio or comment content, URLs, bodies or the token.

### 🔒 Local-only daemon
Bound to `127.0.0.1` only, 32-byte token (folder mode 700, file mode 600), WebSocket only from the extension's fixed origin, `/rpc` refuses any `Origin` header and checks `Host` (against DNS rebinding), constant-time comparison.

</td>
</tr>
</table>

<a id="getting-started"></a>

## 🚀 Getting started

> [!NOTE]
> Today the project ships the **foundation**: the end-to-end bridge, the `ig_status` tool and network capture with the `net-probe` CLI. There are no reading tools or Instagram actions yet; they arrive in the next sessions and epics ([roadmap](#roadmap)).

> [!WARNING]
> Automating Instagram goes against its terms of use. The risk (action blocks, restriction or loss of the account) is yours. The project exists to keep it low (human pace, limits, circuit breaker), not to remove it. See the [disclaimer](#disclaimer).

### Requirements

- Windows 10/11 with **WSL2**, using WSL2's default `localhost` forwarding (Chrome on Windows reaches the daemon in WSL at `127.0.0.1`)
- **Node.js 24+** and **pnpm 11** inside WSL (`corepack enable` activates the version from `packageManager`)
- **Google Chrome** on Windows
- [Claude Code](https://claude.com/claude-code)

### Install

```bash
git clone https://github.com/joaofatoretto/insta-scrapper.git
cd insta-scrapper
pnpm install
pnpm -r build
```

<details open>
<summary><b>1. Start the daemon</b></summary>

```bash
pnpm daemon            # listens on 127.0.0.1:47822 only (change with INSTA_PORT)
curl -s http://127.0.0.1:47822/health
```

- On first start it creates the token at `~/.config/insta/token` (folder 700, file 600). Use another folder with `INSTA_CONFIG_DIR`.
- If you change the port, use the same one in the extension and the MCP server.
- Leave it running in a terminal while you use Claude Code. Stop it with Ctrl+C.
</details>

<details open>
<summary><b>2. Register the MCP server in Claude Code</b></summary>

The MCP server runs from the build output (`packages/mcp/dist/index.js`). Copy the example and replace `<caminho-do-projeto>` with the absolute path of this folder:

```bash
sed "s|<caminho-do-projeto>|$PWD|" .mcp.example.json > .mcp.json
```

`.mcp.json` is git-ignored (it holds your path): never commit it. If you changed the port or the token folder, add `"env": { "INSTA_PORT": "...", "INSTA_CONFIG_DIR": "..." }` to the `insta` server. Open Claude Code in the project root and approve the `insta` server.
</details>

<details open>
<summary><b>3. Open insta-scrapper's own Chrome and load the extension</b></summary>

The extension runs in **its own Chrome**: a separate profile (`--user-data-dir` in `%LOCALAPPDATA%\Insta\Chrome`) with nothing but Instagram and this extension, started with `--disable-backgrounding-occluded-windows` so a window covered by other windows still counts as visible. Your everyday Chrome (and Zap's Chrome, if you use it) is untouched. Keep the Instagram tab alone in its window and **not minimised**: a minimised window or a tab that isn't the active one still stretches timers and stops painting the page.

1. **Open it.** From WSL, `pnpm chrome` (runs `scripts/insta-chrome.ps1` on Windows; it doesn't open a second tab when `ig_status` already shows one, `--force` opens it anyway). `pnpm chrome -Shortcut` puts an "Insta Scrapper (Instagram)" shortcut on the desktop.
2. **Copy the extension to Windows** (from WSL, with the daemon running):
   ```bash
   pnpm --filter @insta/extension deploy:win   # copies to %USERPROFILE%\insta-extension
   ```
   Use another destination with `INSTA_WIN_DEST`. The first time, the extension is not loaded yet, so the script tells you to load it in `chrome://extensions`: that is the next step.
3. **Load it in insta-scrapper's Chrome.** Type `chrome://extensions` in the address bar (Chrome won't open `chrome://` pages from the command line), turn on *Developer mode* and click *Load unpacked* on the `%USERPROFILE%\insta-extension` folder (type that path in the folder picker's address bar).
4. **Check the id.** The *Insta Scrapper* card must show the id `kkekjinibhggehkenfabpplmfnimogon` (fixed by the public key in the manifest). Any other id and the daemon refuses the connection.
5. **Paste the token and port.** On the extension card: *Details* > *Extension options*. Show the token in WSL with `cat ~/.config/insta/token` (or copy it to the Windows clipboard with `clip.exe < ~/.config/insta/token`), paste it into *Token do daemon*, check the port (`47822`, or your `INSTA_PORT`) and click *Salvar*. The status should change to *conectado ao daemon*.
6. **Keep the extension only here.** Remove it from any profile of your everyday Chrome, and other extensions from this one (Windows may add some to every profile): the daemon takes one extension at a time. Never drive this Chrome with Playwright, Claude in Chrome or other debugger-based tools.
7. **Log in** with the account you choose. Which account is up to you.

After changing extension code, run `pnpm --filter @insta/extension deploy:win` again: it copies the files and asks the extension to reload itself (open Instagram tabs get the new content script without a page reload). If the daemon is down or the extension is not connected, the reload stays pending and happens on its own when the extension connects to the daemon. An extension built for an older protocol version is reloaded by the daemon too (at most once every 10 minutes, or right away after a new deploy). Only the first install needs `chrome://extensions`.
</details>

<details open>
<summary><b>4. Check it live</b></summary>

In Claude Code, ask it to call `ig_status`. It should return `extensionConnected: true`, `tabOpen: true`, `loggedIn: true`, the current URL and `visible: true`. Close the Instagram tab and call it again: it should return `NO_IG_TAB`.
</details>

### 🧰 Available MCP tools

| Tool | What it does |
|---|---|
| `ig_status` | Bridge health: whether the extension is connected to the daemon, whether an instagram.com tab is open, logged in or not, the current URL, and whether the tab is visible (active in a window that is not minimised). Never reads page content. Errors come with a code (`DAEMON_DOWN`, `NO_TOKEN`, `NO_IG_TAB`...) and what to do |

Network capture is not a tool yet: the daemon exposes `navigate`, `net_responses` and `net_wait` on `/rpc`, used by the `net-probe` CLI below and, from epic 2 on, by the reading tools.

<details>
<summary><b>Network capture and the <code>net-probe</code> CLI</b></summary>

After installing or updating the extension, reload the Instagram tab (F5): the hook only enters pages loaded after it was registered.

The probe records only the **shape** of the captured responses (keys, types and list sizes, never values) in a file outside the repository:

```bash
pnpm net-probe                                          # what is already in the tab buffer
pnpm net-probe --navigate https://www.instagram.com/<profile>/ --wait 15
pnpm net-probe --out /tmp/insta-net-probe               # another folder (inside the repository is refused)
```

The default is `INSTA_PROBE_DIR` or the system temp folder (`/tmp/insta-net-probe`). The screen only shows counts and the file path. Even though it is only shape, the file is for your own use: don't copy it into the repository.
</details>

<details>
<summary><b>Troubleshooting</b></summary>

- **`DAEMON_DOWN`**: the daemon is not running (or runs on another port). Run `pnpm -r build` and `pnpm daemon` in WSL.
- **`NO_TOKEN`**: the daemon never ran on this machine. Run `pnpm daemon` once.
- **`extensionConnected: false`**: the extension is not loaded in the profile, the token was not saved in its options, or the port differs. Check the status on the extension's options page.
- **Options say "token recusado"** (token refused): the pasted token is not the one in `~/.config/insta/token` (or the folder changed). Paste it again and save: with a refused token the extension stops retrying until you save the options.
- **Options say "outra instância assumiu a conexão"** (another instance took over): the extension is loaded in two profiles (or two Chromes). Keep it only in insta-scrapper's Chrome; it retries in 5 minutes or when you save the options.
- **`NO_IG_TAB`**: no https://www.instagram.com tab is open in the profile where the extension lives.
- **`CONTENT_SCRIPT_UNAVAILABLE`**: the tab did not answer (opened before the extension, or frozen). Reload the tab (F5).
- **`visible: false`**: the Instagram tab is not the active one, the window is minimised or the page is in the background. Keep it in its own window, in view.
- **`deploy:win` says "Recusando apagar"** (refusing to delete): the destination has files that did not come from `deploy:win` (it writes the `.insta-extension-deploy` marker and only clears an empty folder or one with the marker), or it is inside the repository. Pick another folder with `INSTA_WIN_DEST` (absolute path, WSL or `C:\...`) or empty it. `INSTA_DEPLOY_DRY_RUN=1` shows what it would do without touching anything.
- **The extension id is not `kkekjinibhggehkenfabpplmfnimogon`**: the loaded folder is not the one copied by `deploy:win` (`manifest.json` needs its `key`).
</details>

<details>
<summary><b>Environment variables</b></summary>

| Variable | Default | What it changes |
|---|---|---|
| `INSTA_PORT` | `47822` | Daemon port (use the same in the extension options and the MCP server) |
| `INSTA_CONFIG_DIR` | `~/.config/insta` | Folder of the token file |
| `INSTA_WIN_DEST` | `%USERPROFILE%\insta-extension` | Where `deploy:win` copies the extension |
| `INSTA_DEPLOY_DRY_RUN` | | `1` makes `deploy:win` only print what it would do |
| `INSTA_PROBE_DIR` | `/tmp/insta-net-probe` | Where `net-probe` writes the shapes |
| `INSTA_EXTENSION_ID` | the manifest's fixed id | Extension id the daemon accepts |
| `INSTA_TEST_CHROME` | Playwright's Chromium or the system Chrome | Chromium binary for the browser test |
</details>

<a id="privacy"></a>

## 🔐 Privacy

- **Nothing from Instagram enters the repository**: no handles, names, bios, messages, captures or media, no token, no paths with your user name. `.gitignore` blocks probes, network captures, exports, downloaded media, the local database, audit logs, tokens and the local `.mcp.json`.
- **The probe only writes shape** (keys, types, list sizes, never values), to a folder outside the repository; a folder inside it is refused.
- **The extension does not read the screen's content**: captured responses go to the daemon only when it asks, and the daemon and extension logs never keep URLs, bodies, messages or the token.
- **Test fixtures are made up.** Tests never use port 47822 or `~/.config/insta`: they start the daemon on a random port with the token in a temporary folder.
- **Only public data that is needed**, a suppression list respected on every send, and cold leads deleted after a set number of days (planned, epics 5 and 6).

<a id="roadmap"></a>

## 🗺️ Roadmap

| | Epic | Delivers | Status |
|:-:|---|---|:-:|
| 1 | **Foundation** | ✅ Skeleton, daemon and `ig_status` · ✅ network capture and `net-probe` · endpoint and screen map · pace governor and circuit breaker · local database and jobs | 🚧 |
| 2 | **Content reading** | An account's profile and posts, a single post (caption, metrics, music, carousel), search for accounts, hashtags and keywords | 📝 |
| 3 | **Media and video-script integration** | Local download of videos, images and covers, exported for a companion `video-script` project, replacing a paid scraping service | 📝 |
| 4 | **Audience research** | Who commented, liked, follows or is followed; similar accounts and tags; enrichment and filters | 📝 |
| 5 | **Leads and local CRM** | Leads with source, labels, notes, funnel status and suppression, searchable and exportable, without duplicates | 📝 |
| 6 | **Outreach with approval** | DMs through the screen, campaigns approved on a local review page, inbox and replies, at most one follow-up, a report | 📝 |

The detailed plan (epics → sessions → tasks) lives in [`docs/epics`](docs/epics).

<a id="development"></a>

## 🧑‍💻 Development

```bash
pnpm -r build       # esbuild + tsc
pnpm -r typecheck   # strict TypeScript
pnpm -r test        # vitest (338 tests)
```

```text
packages/
├── shared/      protocol: types, zod schemas, error codes, method names (next: Instagram response parsers)
├── daemon/      HTTP + WebSocket on 127.0.0.1, token, Origin and Host checks, bridge to the extension, net-probe CLI
├── mcp/         stdio MCP server for Claude Code; talks only to the daemon over HTTP
└── extension/   Chrome MV3: service worker, content script on instagram.com, main-world network hook, options page
docs/            architecture and the plan (epics and sessions)
```

- The end-to-end test (`packages/mcp/test/e2e.test.ts`) wires the MCP server, the real daemon and the real extension code with simulated tabs.
- `packages/extension/test/hook-browser.test.ts` checks that the hook is invisible to the page in a real headless Chromium (fresh temporary profile, no extensions, a local page on `127.0.0.1`, never Instagram). It looks for Playwright's Chromium or the system Chrome (or `INSTA_TEST_CHROME`) and skips itself with a warning when there is none; CI installs one so it always runs.
- Instagram's response format will only be known by `packages/shared/src/ig/` (parsers with fixtures), and selectors only by `packages/extension/src/selectors.ts`.

<a id="documentation"></a>

## 📚 Documentation

*(in Portuguese)*

- [Architecture, decisions and pace limits](docs/arquitetura.md)
- [Project plan](docs/CLAUDE.md)
- [Epics and sessions](docs/epics)

<a id="disclaimer"></a>

## ⚠️ Disclaimer

This is a personal project and is **not affiliated with, endorsed by or connected to Instagram or Meta**. Automating Instagram can break Instagram's [Terms of Use](https://help.instagram.com/581066165581870) and may lead to action blocks, restrictions or the loss of the account. **The risk to the account is yours**: use it only with your own accounts, at your own risk, and respect the people you contact and the data protection laws that apply to you. The project is designed to keep that risk low (human pace, limits, circuit breaker, approved DMs only), not to remove it.

## 📄 License

[MIT](LICENSE) © 2026 [joaofatoretto](https://github.com/joaofatoretto)

<div align="center">
<sub>Built with TypeScript, patience and <a href="https://claude.com/claude-code">Claude Code</a>.</sub>
</div>

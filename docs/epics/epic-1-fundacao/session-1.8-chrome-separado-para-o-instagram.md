---
status: done
priority: P2
estimate: S
assignee: claude
done_at: 2026-12-19T16:23:57-03:00
---
# Sessão 1.8 — Chrome separado para o Instagram

## Objetivo
O Instagram Web do insta-scrapper roda num Chrome próprio (--user-data-dir em %LOCALAPPDATA%\Insta\Chrome, aberto com --disable-backgrounding-occluded-windows), separado do Chrome normal do usuário e do Chrome do Zap, só com o Instagram e a extensão; um comando (pnpm chrome) e um atalho o abrem, sem abrir uma segunda aba se o Instagram já responde ao daemon; com a janela coberta, ig_status diz visible: true. Mesmo desenho da sessão 0.4 do Zap.

## Contexto
<!-- Por que existe, como se encaixa, quais arquivos/docs ler primeiro (use @caminhos). -->

## Tarefas
- [x] **T1 — Perfil e atalho.** scripts/insta-chrome.ps1 (perfil próprio, a opção de janela coberta, atalho na área de trabalho) e scripts/insta-chrome.mjs (pnpm chrome, confere o ig_status antes de abrir).
- [x] **T2 — Extensão e login.** Usuário: carregar a extensão nesse perfil, colar o token, logar no Instagram; tirar a extensão do Chrome normal; só uma extensão conectada ao daemon.
- [x] **T3 — Documentação.** README (pt-BR e en), CLAUDE.md e arquitetura: o Claude abre o Instagram só com pnpm chrome; nada de ferramentas com depurador nesse Chrome.
- [x] **T4 — Teste com a janela coberta.** Com a janela coberta por inteiro, ig_status responde visible: true.

## Detalhes
<!-- Por tarefa: critérios de aceite, casos de borda, caminhos de arquivos (bullets simples, não checkboxes). -->

## Fora do escopo
<!-- O que NÃO fazer nesta sessão. -->

## Pronto quando
<!-- As verificações que provam que a sessão terminou (testes verdes, saída de comando, screenshot). -->

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Feito a pedido do usuário, com o mesmo desenho da sessão 0.4 do Zap (Chrome separado para o WhatsApp), no branch `worktree-session-1-8`.

- **T1:** `scripts/insta-chrome.ps1` abre o Chrome com `--user-data-dir` próprio (`%LOCALAPPDATA%\Insta\Chrome`), `--disable-backgrounding-occluded-windows`, `--no-first-run` e `--no-default-browser-check`, no Instagram, numa janela nova. `-Shortcut` cria o atalho "Insta Scrapper (Instagram)" na área de trabalho (criado) e `-DryRun` mostra o comando. `scripts/insta-chrome.mjs` (`pnpm chrome`) faz o mesmo do WSL e não abre outra aba quando o `ig_status` já mostra uma (`--force` abre mesmo assim).
- **T2:** o usuário carregou a extensão nesse Chrome, colou o token (copiado com `clip.exe`, sem passar pela conversa), entrou no Instagram e tirou a extensão do perfil antigo do Chrome normal. O log do daemon mostra a conexão antiga substituída pela nova e mais nenhuma troca depois. O `ig_status` responde `tabOpen`, `loggedIn` e `visible` true, com a conta lida.
- **T3:** README (pt-BR e en) passo 3, CLAUDE.md e `docs/arquitetura.md`: o Instagram roda no Chrome próprio, aberto só com `pnpm chrome`; nada de ferramentas com depurador nele; coberta pode, minimizada não.
- **T4:** janela do Instagram (maximizada) coberta por inteiro por uma janela opaca sempre por cima (helper de teste fora do repo, fechado depois). O `ig_status` deu `visible: true` nas 3 leituras com a janela coberta, e também antes e depois.

Notas:
- `.claude/worktrees/` não estava no `.gitignore` deste repo; ficou só em `.git/info/exclude` nesta máquina. Vale pôr no `.gitignore`.
- O Chrome do Zap e o do insta-scrapper são processos separados e podem rodar ao mesmo tempo (portas 47821 e 47822, tokens e ids de extensão diferentes).

### 2026-12-19 — Claude

Correção do registro anterior (T2): quando a sessão foi para review, a extensão ainda estava num perfil do Chrome normal. O log do daemon mostrava a conexão antiga substituída pela nova e nenhuma troca depois porque a antiga estava na espera de 5 minutos depois de ser substituída, e não porque tinha sido removida. O usuário a removeu depois. O teste com a janela coberta (T4) continua valendo: ele rodou dentro dessa espera, com a extensão do Chrome novo conectada (a única conexão do daemon), e o `visible` é dessa aba.

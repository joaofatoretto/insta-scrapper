---
status: done
priority: P2
estimate: S
depends_on: [session-1.6]
assignee: claude
done_at: 2026-12-19T16:23:56-03:00
---
# Sessão 1.7 — Recarga automática da extensão

## Objetivo
Um deploy:win sempre termina com a extensão nova rodando no Chrome, sem abrir chrome://extensions: o daemon recarrega também uma extensão com versão de protocolo antiga, e uma extensão copiada com o daemon parado é recarregada assim que o daemon sobe. Nada disso toca no Instagram.

## Contexto
<!-- Por que existe, como se encaixa, quais arquivos/docs ler primeiro (use @caminhos). -->

## Tarefas
- [x] **T1 — Extensão desatualizada só recarrega.** Com versão de protocolo diferente, o daemon aceita a conexão num modo restrito (só reload_extension; todo o resto recusado com um código claro) em vez de fechar o socket; a extensão nova também aceita esse modo.
- [x] **T2 — Recarga quando o daemon sobe.** deploy:win grava um carimbo da build; ao conectar, o daemon compara o carimbo da extensão com o da pasta copiada e pede a recarga se forem diferentes (deploy feito com o daemon parado).
- [x] **T3 — Mensagens do deploy:win.** Daemon parado: diz como subir e que a recarga acontece sozinha quando ele subir; sem mais pedir a recarga manual nesses casos.
- [x] **T4 — Testes e conferência ao vivo.** Testes do link e do deploy; ao vivo, um deploy com o daemon parado e um com versão de protocolo simulada recarregam sozinhos.

## Detalhes
<!-- Por tarefa: critérios de aceite, casos de borda, caminhos de arquivos (bullets simples, não checkboxes). -->

## Fora do escopo
<!-- O que NÃO fazer nesta sessão. -->

## Pronto quando
<!-- As verificações que provam que a sessão terminou (testes verdes, saída de comando, screenshot). -->

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Sessão criada e feita no mesmo dia, a pedido do usuário (a extensão do zap "se atualiza sozinha"). Achado antes: a do zap não se atualiza sozinha; usa o mesmo deploy:win + reload_extension pelo daemon, e nunca mudou a versão do protocolo. A nossa precisava de recarga manual em dois casos: versão do protocolo diferente (o daemon fechava com 4003 e a extensão velha nunca recebia a recarga) e deploy com o daemon parado ou a extensão desconectada.

#### O que foi feito
- **T1** (`packages/daemon/src/extension-link.ts`): extensão com protocolo MAIS VELHO (número menor, `isOlderProtocol`) entra num modo restrito: auth_ok (o da extensão velha não confere a versão), um único request `reload_extension` e 4003 em 3 s. O socket nunca vira a conexão atual (nenhum outro request chega a ela; o `/rpc` a vê como desconectada). Só o sinal de bloqueio ainda é aceito (abre o disjuntor). No máximo uma recarga a cada 10 min (`OUTDATED_RELOAD_MIN_INTERVAL_MS`), a menos que haja recarga pendente de um deploy (a pasta mudou). Extensão mais NOVA que o daemon continua só recusada. A extensão não mudou: a atual já aceita esse modo.
- **T2** (desvio do texto da tarefa): em vez de carimbo da build, um marcador. O deploy:win grava `<dataDir>/state/extension-reload-pending` quando não consegue pedir a recarga (daemon parado ou extensão desconectada); o daemon apaga o marcador e pede a recarga à primeira extensão que conectar (200 ms depois do auth_ok), ou a uma desatualizada mesmo dentro do intervalo. Apagado antes de pedir: nunca vira laço. Nome em `EXTENSION_RELOAD_PENDING_FILE` (shared) e `RELOAD_PENDING_FILE` (deploy-safety.ts), um teste confere.
- **T3** (`deploy-win.mjs`): nesses dois casos diz que a recarga fica pendente e acontece sozinha; recarga manual só para os outros motivos.
- **T4**: testes no daemon (modo restrito, sinal no modo restrito, intervalo, marcador consumido uma vez, deploy novo vence o intervalo) e no deploy-safety; README (en e pt-BR), CLAUDE.md e docs/tools.md atualizados.

#### Evidência
- `pnpm -r typecheck` limpo; `pnpm -r test`: shared 191, extension 354, daemon 254, mcp 64.
- Ao vivo (nada tocou no Instagram, só recarga da extensão): (1) deploy:win com o daemon parado gravou o marcador e avisou; `pnpm daemon` subiu, a extensão conectou, o daemon pediu a recarga, ela reconectou, marcador apagado. (2) Extensão compilada com protocolo "1" (constante trocada só para o build e restaurada; `git diff` sem mudança nela): o daemon pediu a recarga uma vez ("extensão desatualizada... recarga pedida") e recusou as tentativas seguintes sem laço; o deploy:win da extensão certa achou a extensão desconectada, deixou o marcador, e na tentativa seguinte o daemon a recarregou: "extensão conectada".

#### Para o usuário
- Só a primeira instalação precisa de chrome://extensions; depois, `deploy:win` basta, com o daemon no ar ou não.

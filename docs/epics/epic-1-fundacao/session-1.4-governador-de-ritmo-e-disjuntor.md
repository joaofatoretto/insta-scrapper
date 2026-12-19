---
status: done
priority: P0
estimate: M
depends_on: [session-1.3]
done_at: 2026-12-19T01:02:03-03:00
---
# Sessão 1.4 — Governador de ritmo e disjuntor

## Objetivo
Toda ação da extensão pede licença ao governador do daemon, que aplica orçamentos por hora e por dia, pausas humanas e horário ativo; sinais de bloqueio abrem o disjuntor, que para tudo e avisa; cada ação fica no log de auditoria.

## Contexto
A proteção contra bloqueio vem antes de qualquer leitura em volume. Valores iniciais e regras em @docs/arquitetura.md ("Ritmo e proteção"). O governador fica no daemon (fonte única) e a extensão também tem um teto local para o caso de o daemon errar.

## Tarefas
- [x] **T1 — Classes de ação e orçamentos.** page_view, list_scroll, direct_call, follow, like, comment, dm_new, dm_reply, com tetos por hora e por dia em config.json e uma rampa de aquecimento.
- [x] **T2 — Pausas humanas.** Distribuição log-normal de pausas, pausas longas ocasionais, sessões de uso com intervalos, horário ativo configurável.
- [x] **T3 — Detecção de bloqueio.** Respostas 429 e feedback_required, spam ou checkpoint_required no JSON, URL /challenge/, textos de Tente novamente mais tarde e de restrição na tela.
- [x] **T4 — Disjuntor.** Estado persistido; ao abrir, cancela os jobs, recusa ações com BLOCKED e guarda a causa; fecha só após o prazo (24 a 48 h) ou com reset manual.
- [x] **T5 — Log de auditoria.** JSONL local com hora, classe, alvo (id, sem conteúdo), resultado; tool ig_limits mostra uso e o que falta de cada orçamento.

## Detalhes
### T1 — Classes de ação e orçamentos
- Rampa: teto efetivo = min(teto, inicial + passo × dias sem bloqueio).
### T2 — Pausas humanas
- Parâmetros em config; testes com relógio falso.
### T3 — Detecção de bloqueio
- Detecção nas respostas capturadas e na tela; cada sinal tem um código.
### T4 — Disjuntor
- Prazo cresce a cada repetição; `ig_status` mostra o estado e a causa; reset manual só por comando do usuário.
### T5 — Log de auditoria
- Um arquivo por dia; nada de conteúdo.

## Fora do escopo
- Ajuste fino dos números (vem com o uso; registrar em `docs/aprendizados.md`).

## Pronto quando
- Testes com relógio falso: tetos por hora e dia, horário ativo, rampa, disjuntor abrindo e fechando.
- Uma resposta simulada com `feedback_required` abre o disjuntor e a próxima ação devolve `BLOCKED`.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-18 — Claude

Subcoordenador da sessão (execução autônoma). T1 a T5 feitas por um subagente de implementação em três etapas (T1+T2, T3+T4, T5), cada etapa revisada por mim (li o código, rodei build, typecheck e testes) antes de marcar as tarefas; um revisor independente (só leitura) revisou T1 a T4 e os 8 achados foram corrigidos com teste. Nada ao vivo: tudo com relógio falso e respostas simuladas.

#### O que foi feito
- **T1 — Classes e orçamentos.** `packages/shared/src/actions.ts` (8 classes e `LOCAL_HARD_CAPS`, tetos absolutos = 2x os padrões); `packages/daemon/src/governor/` com `config.ts` (padrões no código, override parcial em `<configDir>/config.json` na chave `governor`, validação com o caminho do campo; config inválida = o daemon não sobe; teto acima de `LOCAL_HARD_CAPS` recusado), `governor.ts` (janela móvel de 1 h e de 24 h, rampa `min(perDay, inicial + passo x dias sem bloqueio)`, fila que serializa os pedidos, estado persistido) e `packages/daemon/src/state-file.ts` (escrita atômica, pasta 700, arquivo 600). Novos códigos `BUDGET_EXHAUSTED`, `OUTSIDE_ACTIVE_HOURS`, `RESTING`, `PACING`, `LOCAL_CAP`, com `retryAt`. O `navigate` do daemon agora pede `page_view` ao governador (follow-up da 1.2); o alvo registrado é o tipo de página (`pageRouteOf`), nunca a URL.
- **T2 — Pausas humanas.** `randomDelay` (log-normal) foi para `packages/shared/src/pause.ts` (a extensão reexporta); intervalo humano por classe desde a última ação, pausa longa ocasional, blocos de uso com descanso, horário ativo num fuso IANA (janela que cruza a meia-noite e horário de verão), relógio injetável (`FakeClock` em `testing.ts`).
- **T3 — Detecção.** `packages/shared/src/block.ts` (sem zod): códigos `HTTP_429`, `FEEDBACK_REQUIRED`, `SPAM`, `CHECKPOINT_REQUIRED`, `CHALLENGE_REQUIRED`, `CHALLENGE_URL`, `SCREEN_TRY_AGAIN_LATER`, `SCREEN_RESTRICTED`; só campos do primeiro nível do JSON (conteúdo aninhado nunca dispara), corpo acima de 256 KB não é examinado. Na extensão: `block-watch.ts` (cada resposta capturada, a tela e a URL), `signals.ts` (o service worker aceita só do próprio content script numa aba do Instagram, repassa ao daemon por uma mensagem `signal` nova no WebSocket e guarda numa fila se o daemon estiver fora), rótulos de restrição em `selectors.ts` (hipótese). O daemon também examina o que passa por `net_responses`/`net_wait` (cada `pageId`/`seq` uma vez, `scan.ts`) e a URL do `ig_status`. `PROTOCOL_VERSION` passou para `'2'`.
- **T4 — Disjuntor.** `governor/breaker.ts`: estado em `<dataDir>/state/breaker.json`; abre por `min(48, 24 + 12 x (aberturas em 30 dias - 1))` h, recusa toda ação governada com `BLOCKED`, guarda a causa (código, origem, hora), fecha sozinho no prazo ou pelo reset manual; `onOpen` é o gancho para a 1.5 cancelar ou pausar jobs. `ig_status` mostra o disjuntor (mesmo sem extensão) com a dica de parar até o prazo. Reset: `pnpm breaker status|reset` (`packages/daemon/src/breaker-cli.ts`), que só roda com stdin e stdout TTY e a palavra digitada; nenhuma tool do MCP. A extensão tem a guarda local `local-guard.ts` (tetos absolutos e bloqueio próprio de 24 h a cada sinal, persistidos em `chrome.storage.local`), limpa só pelo `local_guard_reset` que o `breaker_reset` manda.
- **T5 — Auditoria.** `packages/daemon/src/audit.ts`: `<dataDir>/audit/AAAA-MM-DD.jsonl`, um arquivo por dia local no fuso do horário ativo, pasta 700, arquivos 600; lista branca estrita de campos (hora, evento, classe, alvo só id numérico ou tipo de página, código conhecido, origem, id da licença, números); eventos de licença, recusa, fim de ação e do disjuntor; falha de escrita não quebra a ação. Método `limits` e tool MCP `ig_limits` (uso, teto e o que falta por hora e por dia, rampa, horário ativo, descanso, disjuntor).
- Docs: parágrafo "Onde fica cada coisa" em `docs/arquitetura.md`; códigos e onde cada sinal é detectado em `docs/endpoints.md` ("Sinais de bloqueio") e `docs/dom-map.md` ("Avisos de bloqueio e checkpoint", tudo ainda hipótese).

#### Decisões e desvios
- Padrões iniciais (hora/dia): page_view 40/300, list_scroll 60/400, direct_call 20/100, follow 8/40 (rampa 10 +2/dia), like 15/100 (20 +5), comment 4/15 (3 +1), dm_new 5/35 (10 +1), dm_reply 15/80; horário ativo 09:00-21:00 no fuso do sistema (no WSL desta máquina é America/Sao_Paulo); disjuntor 24/12/48 h, janela de 30 dias. Ajuste fino fica para `docs/aprendizados.md`.
- Janelas móveis de 1 h e 24 h (não dia de calendário). Um `navigate` que responde `already` também conta um page_view (lado seguro). O `navigate` espera a pausa humana até 20 s; mais que isso responde `PACING` com `retryAt`.
- Sinal com o disjuntor já aberto conta como repetição e não estende o prazo; o bloqueio local da extensão estende (pode durar mais que o do daemon; `pnpm breaker reset` limpa os dois).
- Arquivo de estado ilegível (governador ou disjuntor) = o daemon não sobe: nunca zera contagens nem fecha o disjuntor em silêncio. Falha ao gravar o disjuntor: fica aberto em memória.
- Reprises (fila da extensão, respostas antigas do buffer) de antes do último reset ou fechamento são ignoradas (margem de 2 min); sinais ao vivo sempre abrem, mesmo com hora antiga (relógio do Windows atrasado).
- Relógio voltando para trás não devolve orçamento (as licenças "no futuro" continuam contando).
- Aviso na tela só conta em diálogo ou alerta curto (até 400 caracteres): um comentário com "Tente novamente mais tarde" num modal de post não abre o disjuntor.
- O `breaker_reset` do `/rpc` pede só o token e uma palavra constante: o que reserva o reset ao usuário é a checagem de TTY e a confirmação da CLI e a ausência de tool no MCP (escrito na doc e na ajuda da CLI).
- Bug corrigido em `background.ts`: qualquer escrita em `chrome.storage.local` reiniciava a conexão; agora só token ou porta.

#### Evidência (rodado por mim na raiz, depois da última correção)
- `pnpm -r build` ok (com `dist/breaker-cli.js`); `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 593 verdes (shared 146, extension 292, daemon 135, mcp 20), eram 443.
- Pronto quando, item 1 (relógio falso): `governor.test.ts` "teto por hora: ...", "teto por dia: ...", "antes do início, no início, logo antes do fim e no fim (09:00–21:00 UTC)", "janela que cruza a meia-noite", "fuso fora do UTC", "rampa: dia 0 = inicial, dia k = inicial + passo x k, preso em perDay", "rampa recomeça do inicial quando o disjuntor abre"; `breaker.test.ts` "abre com um sinal, guarda a causa e fecha exatamente em closesAt (24 h)", "cada repetição na janela aumenta o prazo: 24 h, 36 h, 48 h e para em 48 h", "aberto: toda classe recusa com BLOCKED até o prazo; depois do prazo volta a licenciar". Rodei esses pelo nome com `vitest -t`: 7 de 7 verdes.
- Pronto quando, item 2: `daemon.test.ts` "feedback_required simulado abre o disjuntor e a próxima ação devolve BLOCKED (via net_wait)" (a extensão simulada nunca recebe o navigate e o `ig_status` mostra o disjuntor aberto com `FEEDBACK_REQUIRED`), mais as variantes por `net_responses` e pela mensagem `signal`; na extensão, `block-watch.test.ts` "uma resposta capturada com feedback_required faz o content script mandar o sinal" e `navigate-sw.test.ts` "com o bloqueio local ligado por um sinal, navigate recusa com BLOCKED sem agir na página".
- Revisão independente (só leitura) de T1 a T4: sem bloqueante; 2 importantes (respostas antigas do buffer reabrindo o disjuntor depois do reset e aumentando o prazo; relógio voltando devolvendo orçamento) e 6 menores (falha de gravação no disparo, navigate saindo de uma aba já em `/challenge/`, doc exagerando a regra de rede, custo do texto visível em modal grande, risco do toast genérico, gate do reset), todos corrigidos com teste que falha sem a correção ou documentados.
- Repositório público: busca na árvore (sem node_modules, dist e .git) por usuário do Linux, `/home/<usuário>/`, `C:\\Users`, hex de 64 e `sessionid=`: só o `.mcp.json`, que é ignorado pelo git. Nenhum dado do Instagram, token ou caminho de usuário nos arquivos novos.

#### Próximos passos (follow-ups)
- Sessão 1.5: assinar `daemon.breaker.onOpen` para cancelar ou pausar os jobs ("cancela os jobs" do T4 está pronto como gancho, sem fila ainda); decidir se a auditoria vai para a tabela `audit` do SQLite ou continua em JSONL.
- Sessões de leitura e de ação: pedir licença ao governador nas classes `list_scroll`, `direct_call`, `follow`, `like`, `comment`, `dm_new`, `dm_reply` (hoje só o `navigate` passa por ele) e na guarda local da extensão.
- Primeiro aviso real de bloqueio: anotar texto, `role` e URL em `docs/dom-map.md` e o formato da resposta em `docs/endpoints.md`, e trocar hipótese por observado; confirmar se o toast genérico "Algo deu errado. Tente novamente mais tarde." abre o disjuntor sem necessidade.
- Opcional: um segredo só da CLI para o `breaker_reset` (hoje qualquer processo com o token chama o método); linha `pnpm breaker` no `CLAUDE.md` raiz e no README (não editei, são do usuário).

#### Para o usuário
1. O protocolo mudou para a versão 2: rode `pnpm build`, reinicie o daemon (`pnpm daemon`) e `pnpm --filter @insta/extension deploy:win`; recarregue a extensão no Chrome se ela não se recarregar sozinha. Uma extensão antiga é recusada (4003) até isso.
2. Confira os números iniciais em `packages/daemon/src/governor/config.ts`; para mudar, crie `~/.config/insta/config.json` com `{ "governor": { ... } }` só com o que muda (o daemon diz o campo errado se algo não valer).
3. Se o disjuntor abrir, o `ig_status` e o `ig_limits` dizem a causa e até quando; o reset antes do prazo é só seu: `pnpm breaker reset` num terminal, digitando a palavra pedida.

### 2026-12-18 — Claude (coordenador da execução 2)

#### Revisão do coordenador
- Tarefas: 5 de 5 marcadas; li o que mudou: `shared/src/block.ts` (só campos do primeiro nível do JSON, então legenda, bio ou comentário com as palavras não dispara; 429 e `/challenge/`), `daemon/src/governor/breaker.ts` (estado validado por esquema, arquivo ilegível impede o daemon de subir, prazo 24 h + 12 h por repetição até 48 h, sinal velho anterior ao reset ignorado), `methods.ts` (o `navigate` pede `page_view` ao governador antes de chegar à extensão; recusa devolve o código e `retryAt`; `ig_status` mostra o disjuntor), padrões em `governor/config.ts` iguais aos de `docs/arquitetura.md` (horário 9h–21h, DM nova começando em 10/dia), guarda local da extensão e auditoria só com campos permitidos.
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 593 verdes (shared 146, extension 292, daemon 135, mcp 20). Rodei pelo nome o teste "feedback_required simulado abre o disjuntor e a próxima ação devolve BLOCKED": verde.
- Repositório público: nenhum handle nem caminho de usuário nos pacotes e docs.
- Para o usuário: o protocolo subiu para 2, então a extensão instalada no Chrome precisa ser atualizada (`pnpm --filter @insta/extension deploy:win` e recarregar); o reset do disjuntor pelo `/rpc` só exige o token e uma palavra fixa (decidir se quer um segredo só da CLI).
- Aceita por mim para esta execução; continua em `review`. Commit local.

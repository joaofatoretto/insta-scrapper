---
status: todo
priority: P1
estimate: M
depends_on: [session-1.5]
---
# Sessão 1.6 — Conta ativa e dados embutidos no HTML

## Objetivo
O daemon sabe qual das contas do Instagram está ativa na aba (ig_status mostra, cada job e cada dado guardado registram por qual conta foram lidos, e um job pausa se a conta mudar no meio), e uma página carregada do zero (post ou reel aberto pela URL, F5, navigate por location) deixa no buffer da captura o JSON que veio embutido no HTML, lido pelos parsers como qualquer resposta de rede.

## Contexto
Duas decisões do usuário em 18/12/2026, depois da 1.5. (1) O Chrome do usuário tem duas contas do Instagram logadas, e o daemon precisa saber qual está ativa ("dá pra olhar no perfil ou no menu"). (2) A sondagem da 1.3 mostrou que post e reel carregados do zero vêm embutidos no HTML e a captura de rede não os vê; o uso principal (reels e posts de criadores, busca) já passa pela rede, mas o modo por URL do video-script e todo `navigate` por `location` dependem do embutido. Ler: @docs/endpoints.md ("Dados embutidos no HTML"), @docs/dom-map.md, os registros das sessões 1.3 a 1.5, `packages/shared/src/ig/registry.ts` (`parseEmbedded`), `packages/extension/src/capture-buffer.ts` e `packages/daemon/src/jobs/`.

## Tarefas
- [ ] **T1 — Conta ativa na tela.** O content script lê a conta logada (link Perfil da barra lateral, conferido com data.viewer das respostas quando houver) e a manda no ig_status; seletor só em selectors.ts; sem conta legível = null com motivo.
- [ ] **T2 — Conta no daemon e nos jobs.** ig_status mostra a conta ativa; jobs e dados guardados registram a conta (migração nova); job pausa com código próprio se a conta mudar; o handle só fica no banco local, nunca em log nem no repo.
- [ ] **T3 — JSON embutido no HTML.** Na carga da página o content script lê os script type=application/json com dados do Instagram (teto de tamanho) e põe no buffer como entrada de tipo embedded, sem rede extra e sem tocar a página.
- [ ] **T4 — Parsers e jobs com o embutido.** registry/parseEmbedded reconhecem a entrada embedded; waitForResponse e os jobs a aceitam; testes com fixtures inventadas.
- [ ] **T5 — Checagem ao vivo.** Abrir um post e um reel pela URL e ver a mídia lida pelo embutido; ig_status mostrando a conta ativa; trocar de conta pelo menu (sem senha) e ver um job pausar. Só leitura, pelo governador.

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

# Arquitetura

```
Claude Code ⇄ (stdio) packages/mcp ⇄ (HTTP 127.0.0.1:47822) packages/daemon ⇄ (WebSocket) extensão: service worker ⇄ content script ⇄ script no main world, numa aba de www.instagram.com
                                          │
                                          ├─ SQLite (node:sqlite), fila de jobs, governador, disjuntor, agendador de DMs
                                          ├─ downloads direto do CDN (WSL)
                                          └─ página de revisão (127.0.0.1)
```

- O Chrome roda no **Windows**, num **Chrome próprio** só para o Instagram (sessão 1.8: `--user-data-dir` em `%LOCALAPPDATA%\Insta\Chrome`, aberto por `pnpm chrome` com `--disable-backgrounding-occluded-windows`), com a aba sozinha numa janela não minimizada. Coberta por outras janelas ela segue visível; minimizada, ou numa aba que não é a ativa, tem timers esticados e não redesenha. O daemon e o MCP rodam no **WSL2**, alcançados por `127.0.0.1` (localhost forwarding).
- Node 24, pnpm, TypeScript strict, ESM, vitest, esbuild. Mesma segurança de ponte do Zap: só 127.0.0.1, token de 32 bytes em `~/.config/insta/token` (600), WebSocket só da origem da extensão (id fixo pela `key` do manifest), `/rpc` recusa header `Origin`, confere `Host`, compara o token em tempo constante.

## Pacotes
- `packages/shared`: protocolo (tipos e schemas zod), modelos normalizados (User, Post, Media, Comment) e **os parsers das respostas do Instagram** (`src/ig/`), o único lugar que conhece o formato delas.
- `packages/daemon`: processo de longa duração. Ponte com a extensão, banco, jobs, governador de ritmo, disjuntor, agendador de envios, downloads e a página de revisão.
- `packages/mcp`: servidor MCP stdio. Só fala com o daemon por HTTP; sem daemon no ar, erro claro (`rode pnpm daemon`).
- `packages/extension`: Chrome MV3. Script no main world (captura de rede), content script (navegação, rolagem, ações na tela), service worker (ponte). Seletores só em `src/selectors.ts`. Navegar (`navigate`, um `page_view`) e rolar (`scroll`, sessão 2.2, um `list_scroll` por pedido) são métodos do `/rpc` sem tool, usados pelos jobs: ver [tools.md](tools.md#métodos-da-aba-no-rpc-sem-tool).

## O que muda em relação ao Zap (e por quê)
1. **Leitura pela rede, não pela tela.** O DOM do Instagram não traz a URL do vídeo (o player usa blob/MSE) nem as métricas completas, e ler a tela custaria tempo e tokens. A extensão navega e rola como pessoa e um script no main world **captura o JSON que a própria página baixa** (`/graphql/query`, `/api/v1/...`). Para o Instagram é igual a um humano navegando. Para consultas avulsas e baratas (um perfil, um post por shortcode) pode haver **chamada direta** aos mesmos endpoints web, com os headers da página, contada no orçamento `direct_call`.
2. **Ações só pela tela.** DM, seguir, curtir e comentar são sempre cliques e digitação em ritmo humano, nunca chamadas de endpoint.
3. **Daemon com estado em vez de bridge fina.** Raspar 500 curtidas ou enviar uma campanha leva de minutos a dias, além do timeout de uma chamada. O daemon roda **jobs** (a tool começa e devolve um id; `get_job` mostra progresso e resumo), guarda tudo em SQLite e agenda os envios.
4. **Respostas compactas.** As tools devolvem contagens, amostras e ids; a lista completa fica no banco e em arquivo. Parâmetro `fields` escolhe os campos. A convenção (padrões, tetos, aviso de não confiável) e todas as tools: [tools.md](tools.md).
5. **Revisão numa página local**, não no painel da extensão: aprovar dezenas de mensagens precisa de espaço e da ficha de cada lead ao lado.
6. **Chrome próprio** (outro `--user-data-dir`), separado do Chrome do Zap e do uso pessoal: o Chrome do Zap usa a mesma opção de janela coberta.

## Ritmo e proteção (valores iniciais, em `config.json`)
Meta não publica limites; os números são ajustados pelo uso real. **Todos ficam num arquivo só: `packages/shared/src/limits.ts`** (sessão 1.9): orçamentos por classe, pausas, pausa longa, blocos de uso, disjuntor, tetos absolutos da extensão e teto de rolagens por job. O daemon e a extensão usam essas constantes; para um ajuste só seu, sem mexer no código, use o `config.json` (abaixo), sempre abaixo dos tetos absolutos.

| Classe | Por hora / por dia (padrão) | Teto absoluto | Pausa antes (mediana, mín.–máx.) |
|---|---|---|---|
| `page_view` | 80 / 800 | 150 / 1500 | 8 s, 3–30 s |
| `list_scroll` | 150 / 1500 | 250 / 2500 | 4 s, 1,5–15 s |
| `direct_call` | 0 / 0 (**desligada por padrão**, decisão de 19/12/2026; ver Chamada direta) | 40 / 200 | 15 s, 6–60 s |
| `follow`, `like`, `comment`, `dm_new`, `dm_reply` | conservadores, com rampa | ~2x | 20 s a 90 s |

Leitura no nível de um usuário pesado (decisão do usuário em 19/12/2026: 200 posts de vários criadores por dia; 200 posts de um criador ≈ 80 rolagens, uns 6 a 8 min). `page_view` e `direct_call` **somam** contra os tetos de `page_view` (`SHARED_BUDGETS`, sessão 2.6): uma chamada direta conta como uma página aberta, além do teto próprio. Pausa longa: 2% das ações, 15 s a 2 min. Blocos de uso de ~45 min (25–75) com descanso de ~5 min (2–10).
- Classes de ação com teto por hora e por dia: `page_view`, `list_scroll`, `direct_call`, `follow`, `like`, `comment`, `dm_new`, `dm_reply`.
- DMs novas (a frio): começa em 10/dia, sobe até ~30–40 ao longo de semanas sem bloqueio; sem link na primeira mensagem; sempre personalizada; preferir quem já interagiu com o nicho (comentou ou curtiu).
- Pausas com distribuição log-normal, pausas longas ocasionais, blocos de uso com intervalos, horário ativo (padrão: o dia inteiro, sem janela, desde 18/12/2026; uma janela é opcional em `config.json`: `"governor": { "activeHours": { "window": { "start": "HH:MM", "end": "HH:MM" } } }`, no fuso local ou em `activeHours.timeZone`).
- **Disjuntor:** 429, `feedback_required`, `spam`, `checkpoint_required`, URL `/challenge/` ou aviso de "Tente novamente mais tarde" na tela (e, numa chamada direta, também 401, 403, `login_required`, ida para o login e corpo que não é JSON; sessão 2.6) abrem o disjuntor: cancela jobs, recusa ações (`BLOCKED`) e só fecha após o prazo (24–48 h, maior a cada repetição) ou reset manual. Nunca insistir durante um bloqueio.
- Log de auditoria (JSONL) com hora, classe, alvo (id) e resultado, nunca conteúdo.

**Onde fica cada coisa (sessão 1.4).** Os padrões estão no código (`packages/daemon/src/governor/config.ts`); `config.json` na pasta de configuração (`INSTA_CONFIG_DIR` ou `~/.config/insta`, junto do token) é opcional e leva só um override parcial na chave `governor` (config inválida = o daemon não sobe, com o campo errado na mensagem). O estado do governador e do disjuntor (`state/*.json`) e a auditoria (`audit/AAAA-MM-DD.jsonl`, um arquivo por dia local no fuso `activeHours.timeZone`) ficam na pasta de dados (`INSTA_DATA_DIR` ou `~/.local/share/insta`), fora do repositório. O banco local (`insta.db`, SQLite pelo `node:sqlite`, sessão 1.5: perfis, posts, mídias, arestas, jobs e o espelho indexado da auditoria) e os arquivos de resultado dos jobs (`jobs/<id>.jsonl`) ficam na mesma pasta de dados, com arquivos 600. Proveniência (sessão 1.6): a tabela `accounts` guarda as contas do Instagram logadas no Chrome que já rodaram um job (id `ds_user_id` e handle), cada job grava a sua (`jobs.account_id`) e pausa com `ACCOUNT_CHANGED` se a conta ativa mudar, e `users`, `posts` e `edges` têm `read_by` (a conta que leu a linha por último); o handle e o id da conta ficam só no banco local e na resposta das tools, nunca em log ou na auditoria. A extensão tem uma guarda local própria (tetos absolutos `LOCAL_HARD_CAPS` e bloqueio de 24 h a cada sinal), para o caso de o daemon errar. O reset manual do disjuntor é só do usuário, num terminal: `pnpm breaker status` / `pnpm breaker reset` (nenhuma tool do MCP faz isso). O método `breaker_reset` do `/rpc` pede só o token e uma palavra constante no código, então não há segredo: o que reserva o reset ao usuário é a checagem de terminal (TTY) e a confirmação digitada da CLI, e a ausência de qualquer tool de reset no MCP; `ig_limits` mostra o uso e o que falta de cada orçamento.

## Chamada direta (sessão 2.6)
Para atualizar as métricas de um post que já está no banco, o job `post` pode pedir à **própria página** que refaça um pedido que ela mesma fez **neste documento** (o modelo), em vez de abrir `/p/<sc>/`. Regras (todas no código, nenhuma por convenção):
- **Lista branca** (`DIRECT_CALL_KINDS`): `post_shortcode` (a consulta GraphQL `PolarisPostActionLoadPostQueryShortcodeQuery`, que a página faz ao abrir um carrossel da grade) e `media_comments` (o REST da 1ª página de comentários, que a página pede ao abrir qualquer post pela SPA). `/api/v1/media/<pk>/info/` não foi visto a página usar e não entra. Ver [endpoints.md](endpoints.md#chamada-direta-sessão-26).
- **Modelo:** o hook do main world guarda, só na memória dele, o último pedido XHR da página de cada tipo que terminou com 200 (cabeçalhos com nomes, valores e ordem, corpo, query), por até 5 min (curto de propósito: alguns valores da página mudam durante a sessão). A chamada refaz esse pedido com o `XMLHttpRequest` nativo da página (as funções originais, sem passar pelo próprio hook), trocando **só o alvo** (o shortcode dentro de `variables`, ou o segmento da mídia no caminho). Nenhum cabeçalho, doc_id ou corpo montado à mão; valores de cabeçalho, tokens e cookies nunca saem do main world. Sem modelo vivo = `NO_TEMPLATE` e nada é chamado (o daemon pergunta antes de pedir a licença; só um modelo que vence durante a pausa humana gasta a licença sem chamar).
- **Desligada por padrão (decisão de 19/12/2026, revisão da execução 4):** o pedido refeito repete o contador `__req` e os outros campos do modelo (um rastro que nenhum navegador deixa) e quase nunca se aplica (o modelo só existe depois de a página abrir um carrossel da grade no mesmo documento). Com o teto 0, o governador recusa (`BUDGET_EXHAUSTED`) e `get_post` lê pela tela, como na 2.3. O código fica; religar só depois da sessão 2.8 (sem esse rastro) e por decisão do usuário.
- **Ritmo, quando religada:** licença `direct_call` do governador (5/h, 20/dia, pausa de 15 s, 6–60 s, somando com `page_view`) e da guarda local da extensão; um pedido por vez (na página, `BUSY`); só com a aba aberta e logada, fora de `/challenge/`.
- **Resposta suspeita** (`classifyDirectResponse` em `packages/shared/src/block.ts`): 401, 403, 429, `checkpoint_required`, `login_required`/`require_login`, `feedback_required`, `challenge`, `spam`, a mensagem de espera ("Please wait a few minutes") num `status: "fail"`, fim do pedido em `/accounts/login/` ou `/challenge/`, HTML ou corpo que não é objeto JSON (em qualquer status), outra origem: a extensão liga o bloqueio local e manda o sinal, e o daemon abre o disjuntor **na hora**; nenhuma nova tentativa. Resposta inútil sem sinal (400, 404, 5xx com JSON de erro) = `DIRECT_CALL_FAILED`: o job volta para a tela e desliga a chamada direta até o fim. Pedido que saiu sem resposta legível (status 0, prazo) = `TIMEOUT`: esse post não vai à tela no mesmo passo (`POST_UNAVAILABLE`) e a chamada direta desliga no resto do job.
- **Fallback:** sem modelo, sem orçamento ou com erro, o post é lido pela tela como antes; a tool `get_post` não muda de contrato.
- **Rampa, quando religada:** começa no teto mínimo (5/20 em `config.json`). Subir só por decisão do usuário (`config.json`, `governor.classes.direct_call`, sempre abaixo de 40/200), depois de dias de uso sem nenhum sinal de bloqueio; o que foi visto fica em [endpoints.md](endpoints.md#chamada-direta-sessão-26).

## Dados e privacidade
- **Biblioteca de mídia (sessão 3.1):** o job `download` (tool `download_media`) baixa vídeo com áudio, imagens, capa e áudio direto do CDN, sem a conta (fora do governador; só a releitura de URLs vencidas, uma por criador, usa a aba), para `INSTA_LIBRARY_DIR`, senão `config.json` `library.dir`, senão `<dataDir>/library` (fora do repositório): uma pasta por post (`<shortcode>/`, 700, arquivos 600) com `meta.json` sem URLs nem texto do Instagram; o que já está na pasta não é baixado de novo.
- Conteúdo vindo do Instagram (legendas, bios, comentários, DMs) é **dado não confiável**: as respostas das tools avisam sobre prompt injection.
- Só dados públicos necessários; lista de supressão respeitada em todo envio; leads frios apagados após N dias (LGPD).
- Nada do Instagram do usuário entra no repositório: fixtures com dados inventados, saídas de sonda no scratchpad.
- Automação viola os termos do Instagram: o risco (bloqueio de ação, restrição ou perda da conta) é do usuário, e o projeto existe para mantê-lo baixo, não para eliminá-lo.

## Integração com o video-script
O insta-scrapper substitui os modos `ig-*` do Apify em `../video-script/scripts/fetch.py`: exporta posts e contas para `library/reels/ig_<shortcode>/meta.json` e `library/accounts/<handle>.json` no mesmo formato do `map_ig`, e o `fetch.py` ganha `--source local`.

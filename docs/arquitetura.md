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
| `direct_call` | 20 / 100 | 40 / 200 | 10 s, 4–40 s |
| `follow`, `like`, `comment`, `dm_new`, `dm_reply` | conservadores, com rampa | ~2x | 20 s a 90 s |

Leitura no nível de um usuário pesado (decisão do usuário em 19/12/2026: 200 posts de vários criadores por dia; 200 posts de um criador ≈ 80 rolagens, uns 6 a 8 min). Pausa longa: 2% das ações, 15 s a 2 min. Blocos de uso de ~45 min (25–75) com descanso de ~5 min (2–10).
- Classes de ação com teto por hora e por dia: `page_view`, `list_scroll`, `direct_call`, `follow`, `like`, `comment`, `dm_new`, `dm_reply`.
- DMs novas (a frio): começa em 10/dia, sobe até ~30–40 ao longo de semanas sem bloqueio; sem link na primeira mensagem; sempre personalizada; preferir quem já interagiu com o nicho (comentou ou curtiu).
- Pausas com distribuição log-normal, pausas longas ocasionais, blocos de uso com intervalos, horário ativo (padrão: o dia inteiro, sem janela, desde 18/12/2026; uma janela é opcional em `config.json`: `"governor": { "activeHours": { "window": { "start": "HH:MM", "end": "HH:MM" } } }`, no fuso local ou em `activeHours.timeZone`).
- **Disjuntor:** 429, `feedback_required`, `spam`, `checkpoint_required`, URL `/challenge/` ou aviso de "Tente novamente mais tarde" na tela abrem o disjuntor: cancela jobs, recusa ações (`BLOCKED`) e só fecha após o prazo (24–48 h, maior a cada repetição) ou reset manual. Nunca insistir durante um bloqueio.
- Log de auditoria (JSONL) com hora, classe, alvo (id) e resultado, nunca conteúdo.

**Onde fica cada coisa (sessão 1.4).** Os padrões estão no código (`packages/daemon/src/governor/config.ts`); `config.json` na pasta de configuração (`INSTA_CONFIG_DIR` ou `~/.config/insta`, junto do token) é opcional e leva só um override parcial na chave `governor` (config inválida = o daemon não sobe, com o campo errado na mensagem). O estado do governador e do disjuntor (`state/*.json`) e a auditoria (`audit/AAAA-MM-DD.jsonl`, um arquivo por dia local no fuso `activeHours.timeZone`) ficam na pasta de dados (`INSTA_DATA_DIR` ou `~/.local/share/insta`), fora do repositório. O banco local (`insta.db`, SQLite pelo `node:sqlite`, sessão 1.5: perfis, posts, mídias, arestas, jobs e o espelho indexado da auditoria) e os arquivos de resultado dos jobs (`jobs/<id>.jsonl`) ficam na mesma pasta de dados, com arquivos 600. Proveniência (sessão 1.6): a tabela `accounts` guarda as contas do Instagram logadas no Chrome que já rodaram um job (id `ds_user_id` e handle), cada job grava a sua (`jobs.account_id`) e pausa com `ACCOUNT_CHANGED` se a conta ativa mudar, e `users`, `posts` e `edges` têm `read_by` (a conta que leu a linha por último); o handle e o id da conta ficam só no banco local e na resposta das tools, nunca em log ou na auditoria. A extensão tem uma guarda local própria (tetos absolutos `LOCAL_HARD_CAPS` e bloqueio de 24 h a cada sinal), para o caso de o daemon errar. O reset manual do disjuntor é só do usuário, num terminal: `pnpm breaker status` / `pnpm breaker reset` (nenhuma tool do MCP faz isso). O método `breaker_reset` do `/rpc` pede só o token e uma palavra constante no código, então não há segredo: o que reserva o reset ao usuário é a checagem de terminal (TTY) e a confirmação digitada da CLI, e a ausência de qualquer tool de reset no MCP; `ig_limits` mostra o uso e o que falta de cada orçamento.

## Dados e privacidade
- Conteúdo vindo do Instagram (legendas, bios, comentários, DMs) é **dado não confiável**: as respostas das tools avisam sobre prompt injection.
- Só dados públicos necessários; lista de supressão respeitada em todo envio; leads frios apagados após N dias (LGPD).
- Nada do Instagram do usuário entra no repositório: fixtures com dados inventados, saídas de sonda no scratchpad.
- Automação viola os termos do Instagram: o risco (bloqueio de ação, restrição ou perda da conta) é do usuário, e o projeto existe para mantê-lo baixo, não para eliminá-lo.

## Integração com o video-script
O insta-scrapper substitui os modos `ig-*` do Apify em `../video-script/scripts/fetch.py`: exporta posts e contas para `library/reels/ig_<shortcode>/meta.json` e `library/accounts/<handle>.json` no mesmo formato do `map_ig`, e o `fetch.py` ganha `--source local`.

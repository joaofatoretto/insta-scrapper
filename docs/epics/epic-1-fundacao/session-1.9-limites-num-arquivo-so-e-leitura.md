---
status: done
priority: P1
estimate: S
depends_on: [session-1.4]
assignee: claude
done_at: 2026-12-19T16:23:58-03:00
---
# Sessão 1.9 — Limites num arquivo só e leitura mais rápida

## Objetivo
Todos os números de ritmo e proteção (orçamentos por hora e por dia, pausas, pausa longa, blocos de uso, disjuntor, tetos absolutos da extensão, teto de rolagens por job) ficam num único arquivo de variáveis em packages/shared, que o daemon e a extensão usam; os orçamentos de leitura sobem para o nível de um usuário pesado e as pausas longas ficam curtas, para 200 posts de um criador saírem em poucos minutos; ações (seguir, curtir, comentar, DM) e chamada direta não mudam.

## Contexto
<!-- Por que existe, como se encaixa, quais arquivos/docs ler primeiro (use @caminhos). -->

## Tarefas
- [x] **T1 — Arquivo de limites.** packages/shared/src/limits.ts (sem zod) com os padrões do governador, os tetos absolutos e o teto de rolagens; governor/config.ts, actions.ts e posts.ts passam a usar dele; config.json continua sobrescrevendo.
- [x] **T2 — Leitura mais rápida.** list_scroll 150/h e 1500/dia, page_view 80/h e 800/dia; tetos absolutos 250/2500 e 150/1500; POSTS_MAX_SCROLLS 150; pausa longa 2% de 15 s a 2 min; blocos de uso de ~45 min com descanso de ~5 min.
- [x] **T3 — Testes, docs e deploy.** Testes verdes, docs/arquitetura.md e docs/tools.md com os números, deploy:win (a guarda local da extensão usa os tetos novos).

## Detalhes
<!-- Por tarefa: critérios de aceite, casos de borda, caminhos de arquivos (bullets simples, não checkboxes). -->

## Fora do escopo
<!-- O que NÃO fazer nesta sessão. -->

## Pronto quando
<!-- As verificações que provam que a sessão terminou (testes verdes, saída de comando, screenshot). -->

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Sessão criada e feita no mesmo dia, a pedido do usuário (caso principal: baixar ~200 posts de vários criadores; ler muito não deve ser o que bane; esperas variáveis e curtas; números num arquivo só).

#### O que foi feito
- **Arquivo único** `packages/shared/src/limits.ts` (sem zod, subpath `@insta/shared/limits`): `GOVERNOR_CLASS_DEFAULTS` (por hora, por dia, rampa e pausa de cada classe), `LONG_PAUSE`, `USAGE_BLOCKS`, `BREAKER_DEFAULTS`, `LOCAL_HARD_CAPS` e `POSTS_MAX_SCROLLS`. `defaultGovernorConfig` (daemon), `actions.ts` (LOCAL_HARD_CAPS, que a guarda local da extensão usa) e `posts.ts` (POSTS_MAX_SCROLLS) passam a ler dele. `config.json` continua sobrescrevendo, abaixo dos tetos absolutos.
- **Números novos:** list_scroll 60/400 → 150/1500; page_view 40/300 → 80/800; tetos absolutos list_scroll 120/800 → 250/2500 e page_view 80/600 → 150/1500; POSTS_MAX_SCROLLS 100 → 150 (200 posts com kind all agora têm 120 rolagens por padrão); pausa longa 5% de 1 a 15 min (mediana 3 min) → 2% de 15 s a 2 min (mediana 40 s); blocos de uso ~35 min com descanso ~15 min → ~45 min (25–75) com descanso ~5 min (2–10). Pausas entre ações sem mudança (log-normal: rolagem 4 s, 1,5–15 s; página 8 s, 3–30 s). Ações (seguir, curtir, comentar, DM) e direct_call sem mudança.
- Testes ajustados ao que mudou: folga do teto absoluto 1,5x na leitura e 2x no resto; probabilidade da pausa longa pela constante; maxScrolls 1..150.
- Docs: tabela de números em docs/arquitetura.md, docs/tools.md. Plano: 2.5 ganhou a tarefa de reaproveitar o que o list_posts leu (get_post sem visita para o que foi lido há menos de 6 h); 3.1 ganhou o fluxo do caso principal (list_posts por criador, download só pelo CDN, URL vencida = reler o criador inteiro, nunca um get_post por post; download_media aceita um handle ou um job posts).

#### Evidência
- `pnpm -r typecheck` limpo; `pnpm -r test`: shared 191, extension 354, daemon 254, mcp 64. `pnpm -r build`; `deploy:win` com o daemon parado deixou a recarga pendente (a guarda local da extensão passa a usar os tetos novos quando ela recarregar).

#### Para o usuário
- Rampa: usar estes números alguns dias e olhar `ig_limits` e a auditoria; sem nenhum sinal de bloqueio, dá para subir (só `limits.ts` ou o `config.json`).

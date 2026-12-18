---
status: todo
priority: P1
estimate: M
depends_on: [session-3.2]
---
# Sessão 3.3 — Modo local no video-script

## Objetivo
No repositório video-script, os modos ig-reels, ig-posts, ig-profiles, ig-tag e ig-urls do fetch.py podem usar o insta-scrapper (source local) com os mesmos argumentos, sem gastar Apify; os agentes e skills sabem disso.

## Contexto
Sessão no repositório `../video-script` (seguir o CLAUDE.md dele e a regra de pedir antes de mudar o pipeline). Os modos de TikTok, LinkedIn e X continuam no Apify.

## Tarefas
- [ ] **T1 — Cliente local no fetch.py.** --source local|apify (padrão local para Instagram) chamando a API HTTP do daemon e esperando o job.
- [ ] **T2 — Paridade.** Comparar campos e contagens com um dump antigo do Apify (--from-raw) para as mesmas contas.
- [ ] **T3 — Agentes e docs.** Atualizar vf-scout, vf-profiler, a skill viral e o CLAUDE.md do video-script; registrar em run-learnings.

## Detalhes
### T1 — Cliente local no fetch.py
- Sem daemon no ar, erro claro sugerindo `--source apify`.
### T2 — Paridade
- Diferenças aceitáveis documentadas.
### T3 — Agentes e docs
- O guarda de orçamento do Apify continua valendo para os outros modos.

## Fora do escopo
- Mudar modos que não são de Instagram.

## Pronto quando
- Uma run `/viral` de Instagram completa usando o modo local, sem gasto no Apify.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

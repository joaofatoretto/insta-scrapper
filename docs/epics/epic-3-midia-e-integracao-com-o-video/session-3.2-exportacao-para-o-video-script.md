---
status: todo
priority: P1
estimate: M
depends_on: [session-3.1]
---
# Sessão 3.2 — Exportação para o video-script

## Objetivo
export_to_video_script grava posts e contas na biblioteca do video-script exatamente no formato que o fetch.py grava hoje, e os scripts seguintes do pipeline (download, score, prep) aceitam o resultado.

## Contexto
Ler `../video-script/CLAUDE.md`, `../video-script/scripts/fetch.py` (`map_ig`, ig-profiles) e `../video-script/scripts/download.py`. O video-script é Python; aqui só escrevemos arquivos no formato dele.

## Tarefas
- [ ] **T1 — Mapeamento.** meta.json de library/reels/ig_<shortcode>/ e library/accounts/<handle>.json com os mesmos campos do map_ig e do ig-profiles.
- [ ] **T2 — Mídia.** Copia ou liga a mídia já baixada nos nomes que o download.py espera, para ele pular o download.
- [ ] **T3 — Tool e CLI.** export_to_video_script (ids, run) e um comando insta export para scripts; caminho do video-script em config.
- [ ] **T4 — Validação.** Rodar status.py e score.py do video-script numa run de teste com posts exportados.

## Detalhes
### T1 — Mapeamento
- `source.mode` recebe o modo equivalente (ig-reels, ig-posts...) e `source.via = "insta-scrapper"`.
### T2 — Mídia
- Conferir os nomes de arquivo que o `download.py` procura.
### T3 — Tool e CLI
- `run` adiciona os ids à run, como `add_run_ids` faz.
### T4 — Validação
- Run de teste descartável, nunca misturar com runs do usuário.

## Fora do escopo
- Mudar o código do video-script (sessão 3.3).

## Pronto quando
- `status.py` e `score.py` do video-script rodam sem erro numa run com posts exportados.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

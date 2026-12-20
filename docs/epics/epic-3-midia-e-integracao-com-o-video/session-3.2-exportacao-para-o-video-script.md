---
status: review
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
- [x] **T1 — Mapeamento.** meta.json de library/reels/ig_<shortcode>/ e library/accounts/<handle>.json com os mesmos campos do map_ig e do ig-profiles.
- [x] **T2 — Mídia.** Copia ou liga a mídia já baixada nos nomes que o download.py espera, para ele pular o download.
- [x] **T3 — Tool e CLI.** export_to_video_script (ids, run) e um comando insta export para scripts; caminho do video-script em config.
- [x] **T4 — Validação.** Rodar status.py e score.py do video-script numa run de teste com posts exportados.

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

### 2026-12-20 — Claude

Sessão concluída pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado.

#### O que foi feito
- T1: `packages/daemon/src/video-script/meta.ts` monta o `meta.json` de `library/reels/ig_<shortcode>/` com as chaves, a ordem e os formatos do `map_ig` do `fetch.py` (gravado como `json.dumps(indent=1, ensure_ascii=False)`, conferido contra o próprio Python num teste), mais `runs` e `account_followers` como os modos ig-*; `source = { mode, query, via: "insta-scrapper" }`. `library/accounts/<handle>.json` com as chaves do `map_profile` para donos com perfil lido. Meta que já estava é mesclado como o `save_meta` (histórico, runs, downloaded), e um meta mais novo que o nosso (ex.: um fetch do Apify depois da nossa leitura) fica como está (`metaKept`).
- T2: `video-script/media.ts` liga (hard link; sem hard link, cópia exclusiva) a mídia da biblioteca da 3.1 nos nomes do `download.py`/`prep.py` (reel `video.mp4`; imagem `slide_01.jpg`; carrossel `slide_NN.jpg` e `slide_NN.mp4` casados pela posição; `thumb.jpg`); webp/png/heic viram jpg pelo ffmpeg; nunca sobrescreve. `downloaded: true` só com a mídia exigida completa; vídeo da biblioteca com áudio `missing` não é ligado (`AUDIO_MISSING`), para o `download.py` baixar e juntar o som.
- T3: método síncrono `video_script_export` no `/rpc` (alvo `posts` | `handle` | `jobId`, `limit`, `run`, `mode`; resolução de alvos extraída para `jobs/targets.ts`, a mesma do job download), tool MCP `export_to_video_script` (prazo de 5 min) e CLI `pnpm -s insta export (--ids | --handle | --job) [--run] [--mode] [--json]` (`packages/daemon/src/insta-cli.ts`, cliente `/rpc` extraído de `breaker-cli.ts` para `rpc-client.ts`). Pasta do video-script só por `INSTA_VIDEO_SCRIPT_DIR` ou `config.json` `videoScript.dir` (nunca por parâmetro); não configurada = `VIDEO_SCRIPT_NOT_CONFIGURED`; pasta sem `scripts/fetch.py` e `scripts/common.py` = `VIDEO_SCRIPT_NOT_FOUND`. `run` grava `runs/<run>/reels.txt` como `add_run_ids`.
- Docs: `docs/tools.md` (tool, método, CLI, tabela de campos, inferência do modo, mídia, contas, run), `docs/arquitetura.md`, comando no `CLAUDE.md` raiz.

#### Decisões e desvios
- `source.mode` inferido dos jobs que viram o post, descoberta antes de releitura (posts > busca > perfil > post avulso): o `score.py` trata modo terminado em `urls` como fixado, então um post de `list_posts` relido por `get_post` não vira `ig-urls`. Busca por palavra vira `ig-search` (modo que o `fetch.py` não tem; só informativo). O `mode` explícito aceita só os cinco modos ig-* do `fetch.py`.
- `fetched_at` é a hora da leitura (no reel, `views_read_at`; senão `posts.updated_at`), não a da exportação: o `score.py` mede a idade por ele.
- `first_comment` sai null (o banco não tem o firstComment do Apify); `latest_comments` vem da tabela de comentários (até 5).
- Reel sem progressiva leva o vídeo DASH em `video_url` e o áudio DASH em `audio_url` (o `download.py` junta). Carrossel mantém todo filho em `media.images` para não deslocar a numeração dos slides.
- Exportações em série no daemon (o `reels.txt` é relido e regravado).

#### Evidência
- `pnpm -r typecheck` ok; `pnpm -r test`: shared 227, extension 589, daemon 460, mcp 90, todos verdes; `pnpm -r build` ok (rodados por mim depois das correções).
- T4 numa cópia descartável no scratchpad (scripts/ e config.json do video-script copiados, library/ e runs/ vazios próprios; banco e biblioteca do insta copiados; um daemon de teste em outra porta com `INSTA_DATA_DIR`, `INSTA_CONFIG_DIR` e `INSTA_VIDEO_SCRIPT_DIR` do scratchpad, sem extensão e sem nenhuma leitura do Instagram). Exportados pelo `pnpm -s insta export` 44 posts já no banco (31 reels, 9 carrosséis, 4 imagens; 4 com mídia na biblioteca) numa run de teste: 4 exported (18 arquivos ligados), 40 partial (`NOT_DOWNLOADED`, mídia não baixada), 0 falhos, 2 contas.
  - `status.py --run`: sai 0 (Library 44 posts, run com 44 posts). A parte do Apify rodou com um `APIFY_TOKEN` falso (401, "usage unavailable"): nenhuma chamada com o token do usuário.
  - `score.py --run` (reels e `--kinds all`): sai 0; 26 pontuados, 2 outliers, 2 contraste, 0 pinned.
  - `download.py --ids` dos 4 com mídia: "0 to download" (pulou). `prep.py --ids` dos 4: 4 prontos (reel com transcrição; carrosséis e imagem com slides).
  - Exportar de novo deixa todos os arquivos iguais (hash), e os vídeos ligados têm o mesmo inode da biblioteca.
- Revisão independente do diff: 0 bloqueantes, 2 a corrigir (vídeo sem áudio ligado e dado como baixado; meta mais novo sobrescrito por um mais velho) e 3 menores (cópia sem hard link, prazo do MCP, `fetched_at` do reel), todos corrigidos com testes. Eu corrigi um `docs/tools.md` corrompido por uma substituição com `$` (metade do arquivo duplicada no meio de uma tabela).
- Nenhum dado real do Instagram no diff (busca por handles, shortcodes e ids usados no teste e pelo caminho do usuário).

#### Em aberto
- A cópia em sistema sem hard link está coberta só por teste com fs injetado.
- Posts sem mídia na biblioteca saem `partial`: o `download.py` baixa pelas URLs do meta, que vencem (32 a 36 h no vídeo); o caminho certo é `download_media` antes de exportar.
- Reels vistos só pela grade podem vir sem views (sem pontuação no `score.py`): dado, não formato.

#### Para o usuário
- Configurar a pasta do video-script para usar a exportação: `INSTA_VIDEO_SCRIPT_DIR` ou `"videoScript": { "dir": "~/Documents/video-script" }` no `~/.config/insta/config.json`, e reiniciar o daemon.
- A cópia descartável do teste ficou no scratchpad da sessão (fora dos dois repositórios) e pode ser apagada.

### 2026-12-20 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Reli o diff: meta.ts segue o map_ig do fetch.py chave a chave (comparei com o código do video-script); pasta do video-script só por INSTA_VIDEO_SCRIPT_DIR ou config.json videoScript.dir; mídia ligada por hard link sem sobrescrever; docs/tools.md só com adições (+67).
- Rodei eu mesmo: pnpm -r typecheck ok; pnpm -r test verde (shared 227, extension 589, daemon 460, mcp 90); pnpm -r build ok.
- Na cópia descartável do scratchpad (vs-test): status.py --run t32-export com APIFY_TOKEN falso, saída 0, 44 posts; score.py --run t32-export saída 0, outliers listados.
- O repositório video-script não teve nenhum arquivo modificado desde o início da sessão (find -newermt); as mudanças não commitadas dele são do usuário.
- Busca por handles e shortcodes reais da run de teste no repositório: nada.
- Aceita; fica em review para o usuário. Commit local separado, sem os arquivos de sessão dos épicos 1 e 2 que já estavam modificados.

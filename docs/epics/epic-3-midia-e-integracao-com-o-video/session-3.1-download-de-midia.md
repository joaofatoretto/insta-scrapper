---
status: todo
priority: P1
estimate: M
depends_on: [session-2.3]
---
# Sessão 3.1 — Download de mídia

## Objetivo
download_media baixa pelo daemon o vídeo (melhor versão com áudio), as imagens e a capa de cada post para uma pasta local, sem passar pela conta.

## Contexto
O video-script precisa do vídeo com áudio, das imagens do carrossel e da capa. Download pelo CDN não passa pela conta, mas as URLs expiram.

## Tarefas
- [ ] **T1 — Escolha da versão.** Maior video_versions progressivo com áudio; se só houver DASH, baixar vídeo e áudio e juntar com ffmpeg.
- [ ] **T2 — Downloader.** Direto do CDN, concorrência baixa, retomada, checagem de tamanho; URL expirada leva a reler o post.
- [ ] **T3 — Pasta e dedupe.** library/<id>/ com mídia e meta; não baixa de novo o que já existe.
- [ ] **T4 — Tool download_media.** Lista de ids ou URLs, tipos (video, images, thumb, audio); vira job; devolve caminhos.

## Detalhes
### T1 — Escolha da versão
- ffmpeg no WSL; registrar quando faltar áudio.
### T2 — Downloader
- 2 downloads simultâneos no máximo; erro 403 por expiração leva a `get_post` e nova tentativa.
### T3 — Pasta e dedupe
- Pasta configurável (padrão fora do repo).
### T4 — Tool download_media
- Resumo com quantos baixados, pulados e falhos.

## Fora do escopo
- Formato do video-script (sessão 3.2).

## Pronto quando
- Testes verdes.
- Um reel, um carrossel com vídeo e uma imagem reais baixados, vídeo tocando com áudio.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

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
- 2 downloads simultâneos no máximo; o CDN não recebe cookie nem cabeçalho da conta (não conta no governador nem arrisca a conta).
- URLs do CDN expiram (parâmetro `oe`, hexa, epoch em s; visto no banco em 19/12/2026: vídeo ~32–36 h depois da leitura, imagem ~4,4 dias): conferir antes de baixar. Por isso o download vem **logo depois** da leitura do criador (no mesmo pedido), e a releitura é exceção.
- Releitura só do que venceu e ainda não foi baixado (o que já está na pasta nunca precisa de URL de novo): um job `posts` do criador que para ao passar do mais velho vencido (pk), não a lista inteira; no máximo uma releitura por criador por pedido; se ainda falhar, o post vai para os falhos com o motivo. **Nunca** um `get_post` por post; `get_post` só para posts avulsos.
- Caso principal (decisão do usuário em 19/12/2026): ~200 posts de vários criadores. Fluxo: `list_posts` de cada criador (metadados e URLs no banco, ~6 a 8 min por criador pelo governador) → `download_media` por criador ou pelo job do `list_posts` (só o CDN, sem a conta) → reler só os criadores com URLs vencidas.
### T3 — Pasta e dedupe
- Pasta configurável (padrão fora do repo).
### T4 — Tool download_media
- Aceita também um handle (ou o id de um job `posts`) com limit: baixa os posts daquele criador que estão no banco, sem pedir a lista de shortcodes.
- Resumo com quantos baixados, pulados e falhos.

## Fora do escopo
- Formato do video-script (sessão 3.2).

## Pronto quando
- Testes verdes.
- Um reel, um carrossel com vídeo e uma imagem reais baixados, vídeo tocando com áudio.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

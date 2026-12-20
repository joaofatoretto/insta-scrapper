---
status: review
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
- [x] **T1 — Escolha da versão.** Maior video_versions progressivo com áudio; se só houver DASH, baixar vídeo e áudio e juntar com ffmpeg.
- [x] **T2 — Downloader.** Direto do CDN, concorrência baixa, retomada, checagem de tamanho; URL expirada leva a reler o post.
- [x] **T3 — Pasta e dedupe.** library/<id>/ com mídia e meta; não baixa de novo o que já existe.
- [x] **T4 — Tool download_media.** Lista de ids ou URLs, tipos (video, images, thumb, audio); vira job; devolve caminhos.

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

### 2026-12-20 — Claude

Em andamento (subcoordenador da execução autônoma). Medido ao vivo antes de começar: a progressiva de video_versions (media.video_url) vem com áudio (ffprobe de um reel 720x1280 e de um filho de carrossel 720x900: h264 + aac), baixada sem cookie, só User-Agent genérico; host instagram.<pop>.fna.fbcdn.net; ffmpeg/ffprobe 6.1 no WSL. Desenho: progressiva + ffprobe, DASH (URLs do video_dash_manifest guardadas na migração 8) só como fallback para juntar; biblioteca em <dataDir>/library/<shortcode>/ com meta.json; job 'download' com releitura aninhada do job posts (untilId) uma vez por criador; o runner pula a checagem de conta nos passos só de CDN. T1 feito e revisado (dash.ts, media.ts, daemon/src/media/*). T2–T4 em implementação.

### 2026-12-20 — Claude

Sessão concluída pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado.

#### O que foi feito
- T1: `dashRepresentationsOf` (ig/dash.ts) lê a maior representação de vídeo e de áudio do `video_dash_manifest` (post e filhos); migração 8 (`media.dash_video_url`, `media.dash_audio_url`, `posts.has_audio`); escolha da versão em `packages/daemon/src/media/plan.ts`: progressiva (`media.video_url`) + ffprobe; DASH só como fallback (sem progressiva, ou progressiva sem áudio) juntado com ffmpeg `-c copy`. Estado do áudio no meta: ok, silent (has_audio false ou faixa digitalmente muda, max_volume <= -80 dB), missing, unchecked (sem ffprobe).
- T2: `downloadFile` (media/download.ts): só https e hosts `.fbcdn.net`/`.cdninstagram.com` (também nos redirects), sem cookie nem cabeçalho da conta, fora do governador; `.part` + Range com sidecar `.part.json` (pathname e total: retomada de outra URL recomeça), checagem de tamanho, rename atômico, prazo, teto 2 GB; `oe` vencido não é pedido, 403/410 = vencido. Limitador de 2 downloads. Releitura: param `untilId` (stop `until`) no job posts; o job download roda o passo do posts aninhado, uma vez por criador, até o vencido não fixado mais velho; nunca get_post por post.
- T3: biblioteca em `INSTA_LIBRARY_DIR`, senão `config.json` `library.dir`, senão `<dataDir>/library` (fora do repo); `<library>/<shortcode>/` com video.mp4, thumb.jpg, image.jpg, NN.jpg/NN.mp4/NN.m4a, audio.m4a e meta.json (sem URL nem texto do Instagram); dedupe por meta + tamanho.
- T4: job `download`, método `download_list` do /rpc e tool MCP `download_media` (items: ids, pks, shortcodes ou URLs; handle + limit; job_id; types; wait_s). Resumo só com números e códigos. Gancho `JobType.usesTab`: passos só de CDN não conferem a conta e só podem chamar `limits`/`ping` (o resto é FORBIDDEN); o disjuntor vale para todo passo.
- Docs: docs/tools.md, docs/arquitetura.md, docs/endpoints.md.

#### Decisões e desvios
- Medido ao vivo: a progressiva já vem com áudio (h264 + aac), então o DASH é só fallback. O Instagram põe uma faixa aac muda (-91 dB) em vídeos sem som; por isso o medidor de volume e o estado `silent` (não estava no plano).
- `job_id` aceita qualquer job com posts no resultado, não só `posts`. Releitura só pela grade: reels escondidos da grade e filhos de carrossel que a grade não traz ficam EXPIRED_NOT_SEEN/EXPIRED (a dica sugere get_post para esses poucos).
- Posts relidos entram também nos itens do job download (`summary.items`).

#### Evidência
- `pnpm -r typecheck` ok; `pnpm -r test`: shared 227, extension 589, daemon 432, mcp 86, todos verdes; `pnpm -r build` ok.
- Ao vivo (20/12/2026, daemon novo, MCP novo por stdio), `download_media` com um reel, dois carrosséis com vídeo e uma imagem reais (já no banco, URLs válidas): 4 baixados, 22 arquivos, 12,4 MB, 0 falhos, sem nenhuma licença do governador (auditoria só com job_created/started/done). ffprobe: reel h264 720x1280 + aac 63 kb/s, 11,1 s, mean_volume -16,9 dB; vídeo de carrossel h264 720x720 + aac, mean -18,2 dB; o outro carrossel tem vídeos mudos de origem (faixa e DASH a -91 dB) e saiu `silent`. Decodificação completa sem erro. Segunda chamada: 2 posts pulados pelo dedupe. Pastas 700, arquivos 600. Uma leitura ao vivo (get_post de um carrossel) para conferir as URLs DASH gravadas.
- Revisão independente do diff: 1 bloqueante (vencido fixado parava a releitura no topo) e 15 menores, todos corrigidos com testes.
- Nenhum dado real do Instagram no repositório (busca por handles, shortcodes, ids e caminho do usuário no diff).

#### Em aberto
- A releitura de URLs vencidas não foi exercida ao vivo (nenhuma URL do banco estava vencida); está coberta por testes com a aba falsa, com um criador só.
- Biblioteca numa pasta do Windows (NTFS, sem diferenciar maiúsculas) pode juntar shortcodes que só diferem na caixa; o padrão fica no WSL.

#### Para o usuário
- Escolher a pasta da biblioteca se não quiser o padrão `~/.local/share/insta/library` (`INSTA_LIBRARY_DIR` ou `config.json` `library.dir`).
- Os arquivos baixados no teste ao vivo ficaram nessa pasta (fora do repo); podem ser apagados.

### 2026-12-20 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Reli o diff: downloader (media/download.ts) só https e hosts .fbcdn.net/.cdninstagram.com também nos redirects, credentials omit, sem cookie nem cabeçalho da conta; .part com sidecar e Range; oe vencido não é pedido. Fila: passos com usesTab false não conferem a conta e só podem chamar limits/ping; o disjuntor continua valendo. config.json ganha só a chave library (governador intocado).
- Rodei eu mesmo: pnpm -r typecheck ok; pnpm -r test verde (shared 227, extension 589, daemon 432, mcp 86); pnpm -r build ok.
- Conferi a evidência ao vivo: 4 pastas na biblioteca (fora do repo) e ffprobe dos .mp4 com h264 + aac.
- Busca por dados reais no diff: só exemplos inventados (EXEMPLO..., /home/usuario).
- Aceita; fica em review para o usuário. Commit local separado, sem os arquivos de sessão dos épicos 1 e 2 que já estavam modificados.

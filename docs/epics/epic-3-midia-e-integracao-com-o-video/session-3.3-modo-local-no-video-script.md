---
status: review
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
- [x] **T1 — Cliente local no fetch.py.** --source local|apify (padrão local para Instagram) chamando a API HTTP do daemon e esperando o job.
- [x] **T2 — Paridade.** Comparar campos e contagens com um dump antigo do Apify (--from-raw) para as mesmas contas.
- [x] **T3 — Agentes e docs.** Atualizar vf-scout, vf-profiler, a skill viral e o CLAUDE.md do video-script; registrar em run-learnings.

## Detalhes
### T1 — Cliente local no fetch.py
- Sem daemon no ar, erro claro sugerindo `--source apify`.
- Decisão do usuário (22/12/2026): as duas formas ficam sempre disponíveis, para os metadados e para o download dos vídeos. `local` (insta-scrapper: leitura pelo daemon, `download_media` e exportação) é o padrão; `--source apify` continua fazendo tudo como hoje (atores do Apify e `download.py` pelas URLs do CDN). Nenhum caminho do Apify é removido.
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

### 2026-12-20 — Claude (coordenador)

#### Não iniciada na execução autônoma: espera decisões do usuário
- O CLAUDE.md do video-script manda pedir antes de mudar o pipeline, e esta sessão muda o fetch.py (troca a fonte do Instagram).
- Os arquivos que a sessão edita (scripts/fetch.py, CLAUDE.md, .claude/agents/vf-scout.md, .claude/skills/viral/SKILL.md, docs/research/run-learnings.md) têm mudanças grandes do usuário ainda não commitadas no video-script (cerca de 1.900 linhas só em scripts/). Uma worktree partiria do HEAD sem elas, e um commit da sessão levaria junto o trabalho do usuário.
- O Pronto quando (uma run /viral completa) usa a conta real e gasta tokens dos agentes do pipeline.
- Para começar: o usuário aprova a mudança no pipeline, diz o que fazer com as mudanças não commitadas do video-script (commitar antes, ou editar por cima sem commit) e autoriza a run /viral de validação.

### 2026-12-22 — Claude (coordenador)

#### Decisão do usuário: duas fontes, local como padrão
- O usuário aprovou o modo local com o Apify mantido como opção: `--source local` (padrão) usa o insta-scrapper para ler e baixar; `--source apify` segue o caminho atual inteiro. Registrado em Detalhes, T1.
- Ainda em aberto antes de começar: o que fazer com as mudanças não commitadas do video-script e se a run /viral de validação pode usar a conta real.

### 2026-12-22 — Claude (subcoordenador)

Sessão concluída pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado nem enviado em nenhum dos dois repositórios.

#### O que foi feito
- T1 (video-script, `scripts/fetch.py`): `--source local|apify`. `local` é o padrão dos cinco modos ig-* (ig-reels, ig-posts, ig-profiles, ig-tag, ig-urls); os outros modos só têm `apify` (`--source local` neles = erro). `local` fala com o daemon pelo `/rpc` (127.0.0.1, token de `~/.config/insta/token`, sem seguir redirecionamento): confere antes de tudo que a pasta de exportação do daemon é este video-script e o `ig_status` (disjuntor aberto, sem extensão, sem aba, deslogada ou aba escondida = para, nada começa); jobs por modo: ig-reels = `posts` kind reels sem fixados, ig-posts = `posts` kind all, um por conta, com `maxScrolls` 2 por post + 10 (teto 150); ig-profiles = `profile` (16 handles por job); ig-tag = `search` hashtag; ig-urls = `post` com `views`. Depois de cada leitura: job `download` do job de leitura e `video_script_export` (jobId, run, mode). Reels que voltam sem data ou sem vídeo são completados por um job `post` (no máximo 10 por conta), exportados com o mesmo modo (nunca ig-urls, que o score.py trata como fixado). Espera com `job_get` (wait_s 20, rev); `waiting` espera o governador; pausa, falha, cancelamento ou `--max-wait` (padrão 90 min) = para com o id do job e o que fazer. Reaproveita job ativo com os mesmos params, download pausado sobre leitura terminada e leitura terminada há menos de 6 h (`--refresh` lê de novo). Sem daemon: erro claro sugerindo `--source apify`. Nenhuma chamada ao Apify nem linha no ledger no modo local; `--budget` ignorado com aviso; `--dry-run` mostra os jobs. Resumo igual ao do caminho Apify (refatorado em `summarize_media` e `prescreen`, saída do Apify idêntica). Rastro em `runs/<run>/raw/<mode>-local-<ts>.json` (gitignored). `--source apify` e `--from-raw` intactos.
- T2: comparação com dumps antigos do Apify (mapeados em memória com `map_ig`, nada gravado) nas mesmas contas, run `2026-12-22-t33-parity`: mesmas chaves e contagens; nos posts em comum, kind, data, legenda, hashtags, menções, product_type, fixado, duração e número de slides iguais, métricas iguais ou maiores. Melhor que o Apify: seguidores em todo post e `metrics.shares`. Diferenças aceitas e documentadas em `docs/research/insta-local-parity.md` do video-script: sem comentários nos reels, rótulo de música no idioma da conta ("Áudio original"), ig-tag sem views, ig-profiles sem views de reels (igual ao Apify), vídeos de carrossel com áudio faltando ficam para o download.py.
- T3: `CLAUDE.md` do video-script, `vf-scout.md`, `vf-profiler.md`, skill `viral/SKILL.md` (fonte local padrão, Apify só quando o usuário pedir, guarda de orçamento do Apify valendo para TikTok, LinkedIn, X e `--source apify`, o que fazer quando o daemon ou a aba faltam), e entradas em `docs/research/run-learnings.md` (a da fonte local e a da run).

#### Validação (Pronto quando)
- Run `/viral` completa de Instagram no modo local: `2026-12-22-freelancer-sites-local` (video-script), reels, 5 contas brasileiras pequenas de freelancers que fazem sites (260 a 2,2 mil seguidores), achadas pelo `ig_search` e `get_profile` dentro do governador. Dirigida por um subagente seguindo a skill viral, com os workers vf-* como subagentes. 171 posts (148 reels) lidos, baixados e exportados pelo daemon; `download.py` baixou só 3 que faltavam, 0 falhas; `score.py --min-views 300`: 6 outliers e 6 de contraste; 12 preparados e analisados, 6 com revisão visual; 1 formato novo e 1 tema; 6 roteiros; `report.html` gerado; `check_run.py`: 0 erros, 3 avisos (slugs de tema do adapter).
- Apify: `data/apify-spend.jsonl` com o mesmo sha256 antes e depois de tudo (f7cced60…9636, 36 linhas); `status.py`: USD 0,00 usados no ciclo.

#### Decisões e desvios
- O complemento da grade do job `posts` (kind reels) ficou sem rolagens (`complementStop: budget`, 24 de 24) numa conta com carrosséis: 20 de 30 reels sem data nem vídeo, cada um custando um page_view para completar; o teto de 80 page_views por hora fez a coleta esperar o governador (cerca de 70 min). Corrigido depois da run (`maxScrolls` maior, completar no máximo 10, reaproveitar leitura terminada); a releitura da mesma conta terminou o complemento com `end` em 25 rolagens. As mudanças de pipeline feitas depois da run são do escopo do T1; as outras lições ficaram como pendências no run-learnings.
- `~/.config/insta/config.json` criado com `videoScript.dir = ~/Documents/video-script` (fora dos repositórios), para o modo local funcionar por padrão.
- Nenhuma mudança no insta-scrapper além deste registro.

#### Evidência (comandos)
- `py_compile` ok; `--dry-run` dos cinco modos locais; `--source apify --dry-run` com o mesmo plano de antes; modos li/x/tt seguem no Apify; `INSTA_PORT=1` = erro claro e saída 1; pasta de exportação errada = para antes de qualquer job (nenhum job criado).
- Teste ao vivo de reaproveitamento: rodar de novo o mesmo ig-urls reaproveitou a leitura de 104 min antes, sem nova leitura.
- Revisão independente do diff do fetch.py: nada bloqueante; 6 correções feitas (reaproveitamento de download pausado, pasta conferida antes, handle validado antes de virar nome de arquivo, handles inválidos pulados, sem seguir redirecionamento, arquivo de conta de outra plataforma ignorado).

#### Em aberto
- Pendências da run no run-learnings do video-script: ig-profiles põe os posts da triagem no reels.txt da run (igual no Apify); posts de colaboração ficam no dono real; reels sem comentários limitam runs de leads; pico de page_views por hora nas runs grandes; peer.min_views alto para contas micro; slugs de tema do adapter.
- A data de um reel de colaboração diferiu 4 dias do Apify (visto uma vez).

#### Para o usuário
- O modo local precisa de `pnpm daemon` no insta-scrapper e da aba do Instagram aberta (`pnpm chrome`), janela visível. `--source apify` continua disponível.
- A run de validação e a de paridade estão no video-script (`runs/2026-12-22-freelancer-sites-local/`, `runs/2026-12-22-t33-parity/`), junto com metas e contas novos na biblioteca e o tier do perfil main (micro). Os logs `scout-*.log` da run têm trechos de legendas.

### 2026-12-22 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Reli o diff do video-script (fetch.py +540, CLAUDE.md, vf-scout, vf-profiler, skill viral, run-learnings, insta-local-parity.md): --source local|apify, local padrão só nos cinco modos ig-*, Apify intacto; pedido ao daemon só em 127.0.0.1 com o token, sem seguir redirect; sem caminho de usuário no código.
- Rodei eu mesmo: py_compile ok; --help mostra --source; daemon fora do ar (INSTA_PORT=1) dá o erro claro sugerindo --source apify; li-posts --source local é recusado; ig-reels --source apify --dry-run planeja o ator do Apify como antes; check_run.py --run 2026-12-22-freelancer-sites-local: 0 erros, 3 avisos; data/apify-spend.jsonl sem mudança (hash f7cced60...).
- Aceita; fica em review para o usuário. Commits locais no video-script (código e docs da sessão num commit, saídas da run em outro) e no insta-scrapper; nada enviado ao remoto.
- Depois da run, a pedido do usuário, os tetos de leitura subiram (commit 929a515, ver sessão 2.9).

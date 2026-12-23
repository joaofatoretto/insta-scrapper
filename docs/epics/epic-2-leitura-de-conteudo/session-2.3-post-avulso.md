---
status: done
priority: P1
estimate: S
depends_on: [session-2.2]
assignee: claude
done_at: 2026-12-19T16:23:59-03:00
---
# Sessão 2.3 — Post avulso

## Objetivo
get_post devolve, para uma ou várias URLs ou shortcodes, legenda, métricas, música, filhos do carrossel e os primeiros comentários.

## Contexto
Equivale a `ig-urls` do video-script; também completa carrosséis e atualiza métricas.

## Tarefas
- [x] **T1 — Leitura por shortcode.** Abre o post ou reel e captura a resposta; chamada direta para lotes pequenos dentro do orçamento.
- [x] **T2 — Carrossel.** Todos os filhos com tipo, imagem e vídeo.
- [x] **T3 — Tool get_post.** Lista de URLs; em lote vira job; atualiza métricas de posts já vistos.

## Detalhes
### T1 — Leitura por shortcode
- Aceita URL de /p/, /reel/ e /reels/.
### T2 — Carrossel
- Filhos em ordem, com tipo.
### T3 — Tool get_post
- Inclui até 10 comentários de amostra (conteúdo não confiável).

## Fora do escopo
- Paginação completa de comentários (sessão 4.1).

## Pronto quando
- Testes verdes.
- `get_post` de um reel, de um carrossel e de uma imagem reais devolve tudo que o `map_ig` preenche.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Subcoordenador da sessão (execução autônoma). **Sessão interrompida a pedido do coordenador (fim de tokens do usuário): fica in-progress, nenhuma tarefa marcada, nada commitado.** O código no working tree está pela metade e NÃO foi compilado nem testado depois das mudanças.

#### O que foi feito
- Status in-progress.
- **Sondagem ao vivo** (só leitura, tudo pelo governador, `pnpm net-probe --navigate`, só a forma, saídas no scratchpad): carga do zero de `/p/<sc>/` de uma imagem, um carrossel e um reel, e `/reels/<sc>/` do mesmo reel, de contas públicas grandes (shortcodes tirados do banco, gravados por 2.1/2.2). Banco copiado antes para o scratchpad (nenhuma migração rodou no banco real). Daemon parado no fim; a aba voltou à página em que estava. Uma extensão de diagnóstico (extrator do embutido aceitando o preload de comentários) foi publicada por `deploy:win` só para ver a forma; o código dela foi revertido, mas **a extensão instalada no Chrome ainda é a de diagnóstico** até o próximo `deploy:win`.
- **Implementação começada** por um subagente (parado no meio, sem relatório). Arquivos alterados: shared `ig/embedded.ts`, `ig/entities.ts`, `ig/models.ts`, `ig/parsers.ts`, `ig/registry.ts`, `ig/index.ts`, `constants.ts`, `errors.ts`, `index.ts`, `methods.ts`, `navigation.ts`, testes `ig.test.ts`, `net.test.ts`; novos `ig/dash.ts`, `post.ts`, `test/post.test.ts`, `test/fixtures/ig/comments-media.json`. extensão `page.ts` e `test/page-notice.test.ts`. daemon `db/migrations.ts`, `db/store.ts` (o subagente parou ao começar o Store), `jobs/capture.ts`, `jobs/media-probe.ts`, `jobs/index.ts`, `jobs/queue.ts`, `jobs/types.ts`, `post-rows.ts`, `read-methods.ts`, `daemon.ts`; novo `jobs/post.ts`. Nada no MCP (`packages/mcp`), nada nos docs técnicos, nenhum teste do daemon nem do MCP.

#### Observado ao vivo (2026-12-19)
- Imagem, carrossel e reel abertos por `/p/<sc>/` (o reel também, sem redirecionar): a mídia vem embutida (`PolarisPostRootQuery`, `xdt_api__v1__media__shortcode__web_info.items[0]`); nenhum comentário pela rede.
- Comentários (1ª página, 15) embutidos numa entrada separada: preload `PolarisPostCommentsContainerQuery`, `data.comments_media` = `{ id (id da mídia), user{id}, comments_connection{ edges[].node{ pk, id, text, created_at, comment_like_count, child_comment_count, parent_comment_id, user{pk,id,username,is_verified,profile_pic_url}, is_pinned, is_liked_by_media_owner, ... }, page_info{end_cursor, has_next_page, ...} } }`.
- Reel por `/p/<sc>/`: sem `play_count` e sem `video_duration`; `view_count` e `combined_view_count` null; traz `video_dash_manifest` (MPD de ~18 KB), `clips_metadata`, `reshare_count`. Por `/reels/<sc>/`: `view_count` null em todos os itens. **As views de um reel só vêm da aba Reels do perfil (`list_posts`).**
- Carrossel: `carousel_media[]` completo (7 filhos) e `carousel_media_count`; `reshare_count` null.
- Formas (só chaves e tipos) em `/tmp/claude-1000/s/159690287267/scratchpad/s23/shapes.txt`; brief completo do desenho em `/tmp/claude-1000/s/159690287267/scratchpad/s23/brief-impl.md` (o scratchpad pode ser apagado: o essencial está aqui).

#### Decisões de desenho (do brief)
- Sem chamada direta (desvio do T1, como na 2.1): leitura pela tela, um `page_view` por post.
- Job `post` (`{ shortcodes: 1..30 }`), um shortcode por passo: navega sempre para `/p/<sc>/` (também reels), acha a mídia no buffer (embutida ou rede; ajudantes do `media_probe` movidos para `capture.ts`), os comentários pela entrada `commentsMedia` (embutida) ou pelo REST `/comments/` (SPA); post ausente = `NOT_FOUND` (aviso de página indisponível, detector estendido às rotas de post) ou `POST_UNAVAILABLE` (código novo).
- Shared: chave `comments_media` → tipo `commentsMedia` com `parseCommentsMedia`; duração do reel pelo `mediaPresentationDuration` do manifesto DASH (`ig/dash.ts`; atributo suposto, conferir ao vivo); `postShortcodeFromInput` em `navigation.ts` (URL /p/, /reel/, /reels/, /<handle>/p/ ou shortcode).
- Migração 5: `post_lookups` (shortcode, post_id, code, read_at, job_id, read_by) e `comments` (id, post_id, user_id, parent_id, text, created_at, like_count, child_comment_count, datas, read_by). `upsertPost` nunca apaga com null (o `play_count` do `list_posts` fica).
- Método `post_get` (só o banco): fresh = consulta < 6 h com code null ou `NOT_FOUND`; detalhe com filhos (sem URL de CDN), até 10 comentários (primeiro nível, por curtidas) e `byOwner`.
- Tool `get_post`: `urls` (1..30), `refresh`, `comments` (0..10, padrão 10), `wait_s`; cache de 6 h, reaproveita job ativo, não exige aba visível, resposta compacta com aviso de não confiável e dica para views de reel (`list_posts` kind reels).

#### Próximos passos (para continuar)
1. Rodar `pnpm -r build && pnpm -r typecheck` e ver o estado do que o subagente deixou; ler o diff inteiro (nada foi revisado).
2. Terminar o daemon: Store (`upsertComment`, `commentsOf`, `recordPostLookup`, `postLookups`, `postsByShortcodes`), gravação de `postLookups`/`comments` na transação do passo (`queue.ts`), job `post`, `post_get` em `read-methods.ts`; testes (migração v4→v5, Store, job com `fake-ig-tab`, `post_get`).
3. Fazer a tool `get_post` em `packages/mcp` (como `profile-tool.ts`) e os testes do MCP.
4. Docs: `docs/tools.md` (get_post, job post, post_get, POST_UNAVAILABLE), `docs/endpoints.md` (o observado acima, parser novo, manifesto DASH), `docs/dom-map.md` (detector em rota de post).
5. `pnpm -r build`, `typecheck`, `test` verdes (eram 833 antes da sessão); revisão independente; busca por dados reais nos arquivos novos e alterados.
6. Conferência ao vivo (Pronto quando): copiar o banco, `pnpm daemon`, `deploy:win` (troca a extensão de diagnóstico), `get_post` pelo MCP compilado (stdio) de um reel (de preferência um já lido por `list_posts`, para ter views), um carrossel e uma imagem; conferir campo a campo com o `map_ig`; um shortcode inventado para `NOT_FOUND`; parar o daemon e devolver a aba.
7. Marcar T1 a T3, registro final, status review.

#### Para o usuário
1. A extensão instalada no Chrome é a de diagnóstico desta sessão (só lê um bloco embutido a mais); o próximo `deploy:win` a troca. Nada mudou nas contas: só 6 navegações, todas pelo governador.
2. Decidir se as views de reels lidos só por `get_post` devem ser completadas por uma visita à aba Reels do dono (custa navegações) ou se basta a dica para `list_posts`.

### 2026-12-19 — Claude (coordenador da execução 3)

#### Interrompida pelo coordenador (fim da execução 3)
- O usuário encerrou a execução por falta de tokens; pedi ao subcoordenador que parasse e registrasse o estado (entrada acima). Status continua `in-progress`, nenhuma tarefa marcada.
- O código pela metade (não compilado nem testado desde as mudanças, sem revisão minha) foi guardado no branch `wip/session-2.3`, num commit só, para não quebrar o `main`. O `main` ficou com as sessões 2.1 e 2.2 aceitas e o plano.
- Busca no diff do WIP por `/home/`, `C:\Users` e domínios de CDN: nada; o fixture novo `comments-media.json` usa só dados inventados (`cdn.example`, contas `conta_exemplo_*`).

#### Para continuar
1. `git switch wip/session-2.3` (ou `git merge --ff-only wip/session-2.3` no `main` quando der certo) e ler a entrada do subcoordenador acima: o que foi visto ao vivo, as decisões e os próximos passos.
2. Rodar `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test` e consertar o que quebrar (a Store ficou incompleta no meio do trabalho).
3. Fazer o que falta: a tool `get_post` no `packages/mcp`, os testes do daemon e do MCP, `docs/tools.md` e `docs/endpoints.md`; depois a checagem ao vivo do Pronto quando (um reel, um carrossel e uma imagem reais), com a janela do Chrome visível.
4. A extensão instalada no Chrome é uma versão de diagnóstico desta sessão; o próximo `pnpm --filter @insta/extension deploy:win` a substitui.

#### Para o usuário
- Decidir se o `get_post` visita a aba Reels do dono para trazer as views de um reel (navegações a mais) ou se basta uma dica apontando para o `list_posts`.
- Decidir se a chamada direta (`direct_call`) ganha sessão própria (pendente desde a 2.1; a 2.3 também foi feita sem ela).

### 2026-12-19 — Claude

Retomada do WIP (execução 4). Status review; T1 a T3 marcadas. **Nada commitado** (o código do branch `wip/session-2.3` foi trazido para o working tree do `main` com `git checkout wip/session-2.3 -- packages/`; o branch WIP pode ser apagado depois do commit).

#### O que foi feito
- O WIP compilava e já tinha Store, job `post` e `post_get` completos; os 3 testes que falhavam eram efeito esperado (versão 5 do banco; coautores gravados como usuários): ajustados.
- **MCP:** nova tool `get_post` (`packages/mcp/src/post-tool.ts`, no molde de `profile-tool.ts`): `urls` (1 a 30, URL /p/, /reel/, /reels/, /<handle>/p/ ou shortcode), `refresh`, `comments` (0 a 10, padrão 10), `wait_s`; cache de 6 h, reaproveita job ativo, não exige aba visível; legenda cortada em 500, comentário em 150, teto da resposta 16000 caracteres (`POST_MAX_CHARS`); `commentsRead: false` quando a primeira página de comentários não veio; dica de views de reel por `list_posts`. Dica de `POST_UNAVAILABLE` em `tools.ts`.
- **Testes novos:** daemon `test/post.test.ts` (migração v4→v5, Store de comentários e consultas, job `post` com aba simulada: embutido, SPA com REST, NOT_FOUND, POST_UNAVAILABLE, comentários de outro post; `post_get`); MCP `test/post.test.ts` (cache, leitura, erros, wait_s 0, BAD_REQUEST). Listas de tools nos testes do MCP com `get_post`.
- **Docs:** `docs/tools.md` (get_post, tipo `post`, `post_get`, `POST_UNAVAILABLE`), `docs/endpoints.md` (o observado na 2.2/2.3, forma embutida dos comentários, `POLARIS_<pk>`, duração pelo DASH, parser novo), `docs/dom-map.md` (aviso em rota de post).
- **Revisão independente** (subagente code-reviewer): sem problema crítico nem vazamento; dois ajustes aplicados (mostrar `commentsRead: false`; com `refresh` e job acompanhado, um post que o job já leu depois de começar não fica em `pending`).

#### Bug achado ao vivo e corrigido
- `comments_media.id` real é `POLARIS_<pk>`, não `<pk>_<dono>` como o WIP supunha: os comentários embutidos chegavam ao buffer, mas o job não os casava com o post (0 comentários na 1ª rodada). `sameMedia` em `jobs/post.ts` agora compara pelo pk (aceita `POLARIS_<pk>`, `<pk>_<dono>` e o pk); fixture `comments-media.json` e testes atualizados.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` limpos; `pnpm -r test`: shared 191, extension 353, daemon 252, mcp 64 = 860 (eram 833). Uma rodada teve 1 falha no teste de tempo `job_get com wait_s` (job-methods.test.ts, não tocado nesta sessão); passou em 3 de 3 repetições: instável sob carga.
- **Conferência ao vivo (Pronto quando)**, banco copiado antes para o scratchpad, `pnpm daemon`, `deploy:win` (a extensão se recarregou sozinha pelo daemon: a de diagnóstico foi trocada), `get_post` pelo MCP compilado por stdio: um reel (lido antes por `list_posts`), um carrossel e uma imagem reais vieram com tipo, product type, data, dono, legenda, hashtags, menções, duração, views (reel), curtidas, comentários, compartilhamentos (reel), música (reel), parceria paga, coautores, mídia e filhos do carrossel em ordem (4, com tipo e tamanho); com a correção, 10 comentários de amostra em cada, por curtidas. Campo a campo com o `map_ig`: kind, url, account, account_name, posted_at, caption, hashtags, mentions, latest_comments (amostra), product_type, duration_s, metrics (views, likes, comments, shares), music, paid_partnership, pinned_post: todos presentes; as URLs de mídia ficam no banco (a tool não as devolve: download é o épico 3). Um shortcode inventado voltou `NOT_FOUND` (o aviso de página indisponível agora visto ao vivo numa rota de post). Duração pelo manifesto DASH conferida: `mediaPresentationDuration="PT30.037333S"` deu 30.037 s, igual ao `video_duration` da grade. Ao todo 9 navegações, todas pelo governador. Daemon parado no fim; a aba do Instagram ficou aberta num post.
- Busca por dados reais no diff (caminhos com usuário, handles das contas, shortcodes reais, domínios de CDN): nada.

#### Desvios
- T1 sem chamada direta (leitura pela tela, um `page_view` por post), como na 2.1.
- Views de reel: só a dica para `list_posts` (não visita a aba Reels do dono).

#### Para o usuário
1. Revisar e commitar (nada foi commitado); depois apagar o branch `wip/session-2.3`.
2. Decidir se o `get_post` deve visitar a aba Reels do dono para trazer as views de um reel (navegações a mais) ou se basta a dica para `list_posts` (como está).
3. Decidir se a chamada direta (`direct_call`) ganha sessão própria (pendente desde a 2.1).
4. Atualização automática da extensão: a do zap não se atualiza sozinha; usa o mesmo `deploy:win` + recarga pelo daemon. A nossa falha quando a versão do protocolo muda (o daemon recusa a extensão velha, que então nunca recebe a recarga) ou com o daemon parado. Proposta de follow-up: o daemon aceitar a extensão desatualizada só para `reload_extension` (ou mandá-lo sozinho ao ver a versão velha).

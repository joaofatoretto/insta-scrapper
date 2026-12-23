---
status: done
priority: P1
estimate: S
depends_on: [session-1.5, session-1.6]
done_at: 2026-12-19T16:23:58-03:00
---
# Sessão 2.1 — Perfil de uma conta

## Objetivo
get_profile devolve bio, nome, seguidores, seguindo, número de posts, categoria, link, conta business ou privada e os últimos posts, e grava no banco.

## Contexto
Primeira tool de leitura sobre a base do épico 1. Equivale ao `ig-profiles` do video-script.

## Tarefas
- [x] **T1 — Leitura do perfil.** Abre o perfil (captura) ou faz a chamada direta quando o perfil foi visto há pouco; uma linha por conta no banco com data da coleta.
- [x] **T2 — Tool get_profile.** Aceita @, handle ou URL e uma lista; em lote vira job; resposta compacta.
- [x] **T3 — Casos de borda.** Conta inexistente, privada, restrita por idade, deslogado; erros com código.

## Detalhes
### T1 — Leitura do perfil
- Perfil lido há menos de 24 h vem do banco, a não ser com `refresh`.
### T2 — Tool get_profile
- Campos: handle, id, nome, bio, seguidores, seguindo, posts, categoria, link, business, verificado, privado, últimos posts (ids).
### T3 — Casos de borda
- Erros `NOT_FOUND`, `PRIVATE`, `NOT_LOGGED_IN`.

## Fora do escopo
- Paginação dos posts (sessão 2.2).

## Pronto quando
- Testes do parser e da tool verdes.
- `get_profile` de 3 contas públicas reais funciona e o governador registra as visitas.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-19 — Claude

Subcoordenador da sessão (execução autônoma). Desenho meu; implementação por um subagente; revisão independente (só leitura) por outro; correções pelo primeiro; li o diff, rodei as checagens e fiz a conferência ao vivo eu mesmo. T1 a T3 marcadas.

#### O que foi feito
- **T1 — Leitura do perfil.** Job novo `profile` (`packages/daemon/src/jobs/profile.ts`): um handle por passo, abre `/<handle>/` pelo `navigate` (um `page_view` do governador), espera `PolarisProfilePageContentQuery` (20 s, com o fallback do buffer da página para o cache do Relay) e a primeira página da grade (`PolarisProfilePostsQuery`, 10 s, só se for do dono). Os auxiliares de captura saíram de `profile-probe.ts` para `jobs/capture.ts` (o `profile_probe` segue igual). Migração 3: `users.profile_read_at` (data da coleta) e a tabela `profile_lookups` (último resultado por handle: código, `read_at`, job, `read_by`), gravadas na transação do passo (`StepResult.lookups`); passo descartado por troca de conta não grava nada. Método `profile_get` no `/rpc` (só o banco): por handle, `fresh`/`stale`/`missing` (24 h), o código e o usuário com os últimos posts (shortcodes, até 12, por data).
- **T2 — Tool `get_profile`** (`packages/mcp/src/profile-tool.ts`): aceita `@handle`, handle ou URL (um ou lista até 50; normalização única em `shared/src/navigation.ts`, `profileHandleFromInput`, com rotas reservadas recusadas); o que foi lido há menos de 24 h vem do banco sem tocar no Instagram (`refresh` lê de novo); o resto vira um job, a tool espera até `wait_s` (padrão 50 s) e responde do banco, ou devolve o id do job e os pendentes. Um job ativo que já cobre os handles é reaproveitado (nada de visita repetida). Resposta compacta: bio cortada, teto de caracteres com `truncated.omitted`, aviso de não confiável próprio do perfil.
- **T3 — Casos de borda.** `NOT_FOUND` (perfil inexistente: a extensão informa `pageNotice: "unavailable"` no `ig_status`, detector e rótulos em `selectors.ts`, só em rota de perfil, só o tipo, nunca texto), `PRIVATE` (privado que a conta não segue: o perfil vem com `code: "PRIVATE"` e sem posts), `PROFILE_UNAVAILABLE` (a consulta não veio e não há o aviso: restrição de idade, bloqueio pelo dono e afins), `NOT_LOGGED_IN` (a tool recusa antes de começar; o job pausa como os outros). Códigos novos em `ErrorCode`: `PRIVATE`, `PROFILE_UNAVAILABLE`.
- **Docs:** `docs/tools.md` (seção `get_profile`, tipo `profile`, método `profile_get`, códigos), `docs/endpoints.md` (perfil inexistente observado; privado e idade não observados), `docs/dom-map.md` (página indisponível).

#### Decisões e desvios
- **Chamada direta não feita (desvio do T1).** Não há infraestrutura de chamada direta (nenhum método no `/rpc`, nada no hook que refaça um pedido com os tokens da página) e montá-la (repetir no main world o pedido capturado com outras variáveis, licença `direct_call` no governador e na guarda local, testes e conferência ao vivo) é trabalho de sessão própria e mexe no risco da conta. O caso "visto há pouco" ficou atendido pelo banco: perfil lido há menos de 24 h vem do banco (Detalhes do T1); o resto é lido pela tela. Ver Para o usuário.
- Últimos posts = shortcodes (o id que `get_post` vai aceitar), derivados do banco por `taken_at`; posts de colaboração com outro dono ficam de fora (um perfil veio com 11).
- Bio sai por padrão nesta tool (é campo central do perfil), sempre cortada e com o aviso; nos jobs continua só quando pedida.
- Revisão independente: sem bloqueante. Corrigido tudo o que apontou: job duplicado ao repetir o pedido (agora reaproveita), texto do aviso dado como visto antes da hora (docs e comentários agora dizem só o que se viu), privado devolvendo posts velhos do banco, rotas do instagram.com aceitas como handle (lista fixa `PROFILE_RESERVED_SEGMENTS`), aviso de não confiável sem `category`/`externalUrl`, contagem de cortes de texto, detector só em rota de perfil, `pageNotice` desconhecido descartado (compatibilidade futura), e os testes que faltavam (BLOCKED no `job_start`, espera que volta em `paused`/`waiting`, grade velha de outro dono).

#### Evidência
- Na raiz, depois da última mudança: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 741 verdes (shared 169, extension 321, daemon 207, mcp 44); eram 708.
- **Ao vivo (Chrome do usuário, só leitura, tudo pelo governador):** daemon reiniciado antes do `deploy:win` (a extensão recarregou sozinha); o banco real subiu da versão 2 para a 3 (cópia de segurança no scratchpad antes). `get_profile` pelo MCP compilado (stdio) com 3 contas públicas grandes, uma em cada forma (`@handle`, handle, URL com query): 3 perfis lidos em 17 s, `source: read`, id, nome, bio, seguidores, seguindo, posts, categoria, link, business, verificado e privado preenchidos, 12/11/12 últimos posts, 0 avisos de formato; job `9748e00c` com 3 `action_granted`/`action_completed` de `page_view` (alvo `profile`) na auditoria. Repetido sem `refresh`: os 3 do banco em 37 ms, sem job. Handle inventado inexistente: `NOT_FOUND` (job `99e72d07`, 1 `page_view`), com `ig_status` mostrando `pageNotice: "unavailable"` na página. Depois das correções: `refresh` de 1 perfil e do inexistente (job `4398b64f`, 2 `page_view`, `read` 1, `notFound` 1); rota reservada recusada com `BAD_REQUEST`. Banco: 4 linhas em `profile_lookups` com `read_by`, 3 usuários com `profile_read_at`. Log do daemon e auditoria sem nenhum handle. A aba voltou à página em que estava (`ig_status` conferido) e o daemon foi parado.
- Repositório público: busca nos 39 arquivos novos ou alterados pelos handles abertos, o id e o handle da conta, o usuário do Windows, `/home/`, `C:\Users`, domínios de CDN e hex de 64: nada.

#### Próximos passos (follow-ups)
- Chamada direta (`direct_call`) para perfis e posts: sessão própria, se o usuário quiser (ver acima); a 2.3 também a cita.
- Perfil privado e restrito por idade não observados ao vivo; conferir o `PRIVATE` e o `PROFILE_UNAVAILABLE` quando aparecerem e anotar em `docs/endpoints.md`.
- Anotar o elemento e o rótulo exatos do aviso de página indisponível (o detector casou ao vivo numa interface pt-BR, mas não se registrou qual rótulo) e trocar o status para observado.
- `navigate` com `TIMEOUT` num lote de perfis falha o job inteiro (como nos outros jobs); os já lidos ficam no banco e um novo `get_profile` só lê o resto. Avaliar tratar como `PROFILE_UNAVAILABLE` e seguir.

#### Para o usuário
1. Decidir se a chamada direta entra numa sessão própria ou se a leitura pela tela mais o cache de 24 h basta.
2. O MCP que está rodando no Claude Code é anterior a esta sessão: reinicie a sessão (ou o servidor `insta`) para ver a tool `get_profile`. A extensão no Chrome já está na versão desta sessão e o banco local na versão 3.
3. Nada mudou nas contas: nenhuma mensagem, seguida, curtida ou comentário; só 6 visitas a perfis, todas pelo governador.

### 2026-12-19 — Claude

Correção do item 3 de Para o usuário acima: foram 8 navegações no total, todas pelo governador (`page_view`): as 6 leituras de perfil dos jobs, 1 da sonda `pnpm net-probe` no handle inventado inexistente (antes da implementação) e 1 para devolver a aba à página em que estava.

### 2026-12-19 — Claude (coordenador da execução 3)

#### Revisão do coordenador
- Li o que mudou: job `profile` (um handle por passo, `navigate` governado, perfil e primeira página da grade pela captura, fallback do buffer para o cache do Relay), migração 3 (`users.profile_read_at`, `profile_lookups` com `read_by`), `profile_get` só sobre o banco, tool `get_profile` (normalização de @, handle e URL com rotas reservadas recusadas, cache de 24 h, `refresh`, reaproveita job ativo, resposta compacta com aviso de não confiável), `pageNotice` só em rota de perfil e só o tipo. Formatos do Instagram só em `shared/src/ig`, seletores só em `selectors.ts`.
- Rodei de novo na raiz: `pnpm -r build` ok; `pnpm -r typecheck` ok nos 4 pacotes; `pnpm -r test` 741 verdes (shared 169, extension 321, daemon 207, mcp 44).
- Conferi o banco real só leitura: versão 3; 4 linhas em `profile_lookups` (3 lidas com usuário, 1 `NOT_FOUND`), todas com `read_by`; 3 usuários com `profile_read_at`; os 3 jobs `profile` em `done`; auditoria desses jobs com 6 `action_granted` e 6 `action_completed` de `page_view`. Bate com o relatado.
- Busca no diff por `/home/`, `C:\Users`, domínios de CDN e hex de 64: nada além da própria frase do registro.
- Desvio aceito para esta execução: a chamada direta do T1 não foi feita (não há infraestrutura de `direct_call` no hook nem no `/rpc`); o "visto há pouco" é atendido pelo banco (Detalhes do T1). Fica a decisão do usuário (item 1 de Para o usuário).
- Aceita por mim para esta execução; continua em `review`. Commit local.

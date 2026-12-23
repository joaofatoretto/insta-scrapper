---
status: review
priority: P1
estimate: M
depends_on: [session-4.1]
order: 3
---
# Sessão 4.5 — Enriquecimento e filtros

## Objetivo
enrich_users completa perfis de uma lista em lote dentro do orçamento, e filter_users seleciona pessoas por bio, seguidores, tipo de conta, privacidade, link e idioma, com uma nota de aderência.

## Contexto
As listas das sessões 4.1–4.4 trazem só handle e nome; para escolher leads é preciso o perfil. O perfil de cliente ideal pode vir de `../video-script/profiles/main.md`.

Situação em 23/12/2026: o `get_profile` já lê até 50 perfis por chamada, com cache de 24 h, e grava no banco; o enriquecimento reaproveita esse job em lotes em vez de criar outro. O trabalho novo é sobretudo os filtros e a nota. Vem logo depois da 4.1 na nova ordem (os comentaristas são a primeira lista a enriquecer).

## Tarefas
- [x] **T1 — Enriquecimento em lote.** Job que lê os perfis que faltam ou estão velhos, com teto diário próprio.
- [x] **T2 — Filtros.** Palavras na bio e no nome, faixa de seguidores, business ou criador, categoria, privado, tem link, idioma provável.
- [x] **T3 — Nota de aderência.** Pontuação simples e explicável a partir do perfil de cliente em config; o Claude pode refinar.
- [x] **T4 — Tools.** enrich_users e filter_users devolvendo contagens e amostra; lista completa salva.

## Detalhes
### T1 — Enriquecimento em lote
- Reaproveita o job `profile` (lotes de até 50); classe `page_view` (a chamada direta segue desligada); perfil com menos de 7 dias não é relido.
### T2 — Filtros
- Combináveis; idioma pela bio, com confiança.
### T3 — Nota de aderência
- Cada ponto da nota diz de onde veio.
### T4 — Tools
- O filtro pode virar uma lista salva (épico 5).

## Fora do escopo
- Mensagens e campanhas.

## Pronto quando
- Testes dos filtros e da nota verdes.
- Enriquecer e filtrar 100 comentaristas reais dentro do orçamento diário.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T4 feitas e validadas ao vivo com 102 comentaristas reais.

#### O que foi feito
- **T1, Enriquecimento.** Método `people_enrich` do `/rpc` (`packages/daemon/src/people/`): das primeiras N pessoas de uma lista, separa quem foi lido há menos de 7 dias, quem está em algum job em andamento e quem falta, e põe os que faltam em jobs `profile` de até 50 handles, com `enrich: true` nos params. Nenhum segundo jeito de ler perfil.
- **Teto próprio:** 300 perfis em 24 h (`ENRICH_PER_DAY`, 5% do `page_view`; `governor.enrichPerDay` no `config.json`, sempre limitado pelo teto de `page_view`). Conferido ao começar os jobs (só entra quem cabe) e antes de cada página, no `navigate`; a licença `page_view` continua sendo pedida depois. O uso sai da auditoria no banco, então sobrevive a um reinício.
- **Origens** em `JOB_SOURCES` (`people/sources.ts`): `comments`, `audience` e `similar`, mais handles e lista salva. Curtidas (4.2) e seguidores (4.3) entram com uma linha cada.
- **T2 e T3, Filtros e nota.** Funções puras em `packages/shared/src/people-filter.ts`, com três valores: sim, não e desconhecido. A nota vem de `customerProfile` no `config.json`, lido a cada chamada; cada parcela diz a regra, os pontos e o que casou, e regra sem dado não soma e aparece à parte.
- **T4, Tools** `enrich_users` e `filter_users` (`packages/mcp/src/people-tools.ts`). Quem passa num filtro fica salvo em `people_lists` e `people_list_items`, só com ids, nota e termos da config.
- **Banco, migração 11:** as duas tabelas e `users.account_type`.
- Documentado em `docs/tools.md`, `docs/arquitetura.md` e `docs/endpoints.md` (o significado de `account_type`).

#### Decisões e desvios
- **`limit` são as primeiras N pessoas da lista, não N leituras novas:** repetir o pedido nunca lê mais gente.
- **O enriquecimento não é um tipo de job novo.** O plano dizia "Job que lê os perfis que faltam"; a fila roda um job por vez, e um job que espera outros jobs travaria. O estado sai do banco e dos jobs `profile`.
- **Página que não responde:** no enriquecimento, um `TIMEOUT` deixa a pessoa indisponível por um dia e o job segue; dois seguidos param o job. Antes, a mesma pessoa voltava sempre em primeiro.
- **Idioma:** só com evidência clara. Muita bio curta em português fica como desconhecida, de propósito: um idioma errado recusaria a pessoa.
- **Categoria e link `null` no perfil inteiro viram vazio** no parser: o Instagram manda `null` na categoria de contas pessoais, e o banco guardaria a categoria antiga para sempre.
- `get_profile` não fica mais preso a um job de enriquecimento parado, nem o acompanha com `refresh`.
- `db.test.ts`: a parte da migração 2 que chamava `upsertUser` num banco v2 passou para o banco na versão atual, porque agora ele grava uma coluna nova.

#### Evidência
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 260, extension 640, daemon 580, mcp 127). Depois dessa execução entrou só um teste de config, rodado no arquivo dele.
- **Ao vivo**, pelo servidor MCP recém-compilado (`packages/mcp/dist/index.js` por stdio, com um cliente do SDK fora do repositório; o servidor `insta` desta sessão é o antigo), sobre um job `comments` de 144 pessoas da sessão 4.1, sem ler nenhum post novo:
  - antes de ler, `filter_users` devolveu 144 de 144 como falta de dado, nenhuma recusada;
  - `enrich_users` leu 5, depois 95 em 2 jobs (uns 6 min e meio, 4 s por perfil), 100 de 100 lidos, 25 deles privados. Depois das correções da revisão, com o daemon reiniciado, mais 2, sem reler ninguém;
  - seguidores a partir de 500, business ou criador, pública e bio em português: 36 passaram, 57 recusadas, 51 sem dado (42 não lidas, 9 com idioma incerto);
  - com um perfil de cliente inventado, nota mínima 60 de 100: 14 passaram, 86 recusadas, 44 sem dado.
- Refiz as contas por fora, em Python sobre o banco: 46 pessoas nas três condições sem o idioma, e as 36 salvas estão entre elas; recusas por seguidores, tipo e privacidade iguais; notas em ordem e soma das parcelas conferindo. As páginas da lista salva trouxeram as 36, sem repetir.
- **Idioma:** li as bios de 100 dessas pessoas ao lado do palpite: nenhum idioma errado. De 102, 58 com idioma, 13 sem bio e 31 com bio curta ou ambígua.
- **`account_type`:** `is_business` veio `true` em todos os 18 com valor 2 e em nenhum dos outros 82; categoria preenchida só em 2 e 3.
- **Custo:** 102 `page_view` (102 de 300 do teto novo), todos com resultado ok, nenhuma rolagem. Disjuntor fechado, nenhum sinal de bloqueio, nenhuma ação na conta.
- **Revisão independente** por um subagente, só leitura: 9 problemas e alguns menores. Corrigidos com teste: idioma confiante com pouca evidência, a página que falhava e travava a fila, vaga presa por job pausado de outra lista sem aviso, pessoa lida duas vezes depois de um `get_profile`, o estado de quem espera o teto, pessoa repetida por handle antigo e novo. Um ficou como está (abaixo).
- Varredura do que mudou contra o banco local (handles, nomes, ids, shortcodes, bios, comentários, contas, caminhos): nada real.

#### Não visto ao vivo
- O teto de 300 cheio, a página que não responde, a conta que não existe mais e o job pausado no meio: só por teste.
- A nota com o perfil de cliente de verdade: usei um inventado, numa pasta de configuração temporária.

#### Próximos passos (fora desta sessão)
- Perfis lidos antes da migração 11 não têm `account_type`: por até 7 dias, um filtro por `creator` ou `personal` os conta como falta de dado (`get_profile` com `refresh` resolve um).
- As listas salvas não têm limpeza: a retenção é da 5.1 (T4). Os testes ao vivo deixaram 3 listas pequenas no banco.
- Os jobs `profile` dão perto de um aviso de parser por perfil, já antes desta sessão; não investiguei qual campo.

#### Para o usuário
- Preencher `customerProfile` em `~/.config/insta/config.json` para ter a nota (formato e exemplo inventado em `docs/tools.md`, `filter_users`): termos que contam a favor, termos a evitar, faixa de seguidores, tipos de conta, categorias, idiomas, link e conta pública, cada um com os pontos. Sem isso os filtros funcionam, sem nota.
- Dizer se 300 perfis em 24 h serve.
- O banco local subiu para a versão 11: o código de antes desta sessão não abre mais esse banco.
- O servidor MCP `insta` das sessões do Claude já abertas é o antigo: reinicie-as para ver `enrich_users` e `filter_users`.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li o módulo `people` do daemon (teto próprio, origens, métodos), os filtros e a nota, a migração 11 e as mudanças em `profile`, `navigate` e `get_profile`. O teto de 300 é conferido antes da licença `page_view`, que continua sendo pedida; falta de dado nunca vira recusa.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 260, extension 640, daemon 580, mcp 127).
- Ao vivo, com daemon e servidor MCP recém-compilados, na mesma lista de 144 comentaristas: `enrich_users` com `limit` 106 leu só as 4 pessoas que faltavam (4 `page_view`; uso do teto em 106 de 300, contado depois do reinício do daemon). `filter_users` (500 seguidores ou mais, business ou criador, pública, português): 37 passaram, 60 recusadas, 47 sem dado (38 não lidas, 9 com idioma incerto).
- Refiz a conta a partir das linhas do banco: 47 pessoas nas três condições sem o idioma (37 que passaram, 9 com idioma incerto e 1 recusada pelo idioma) e 59 recusadas pelas outras. As 37 salvas estão entre as 47.
- `min_score` sem `customerProfile` responde `BAD_REQUEST` dizendo o que falta.
- Varredura do que entra no commit contra o banco local (handles, nomes, ids, shortcodes, bios, comentários, contas do usuário, caminhos): nada real. Disjuntor fechado.

### 2026-12-23 — Claude (coordenador da execução dos épicos 5 e 6)

**Revisão: sessão aceita para esta execução (a 5.1 depende dela).**

- Li `people/methods.ts`, `budget.ts`, `sources.ts`, os filtros e a migração 11. O teto próprio é conferido no `navigate`, antes da licença `page_view`; falta de dado nunca vira recusa.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 269, extension 720, daemon 640, mcp 142, já com as sessões 4.2 e 4.3).
- No banco local, só leitura: as contagens salvas pelos filtros batem com as deste registro (144 = 37 + 60 + 47 e 144 = 14 + 86 + 44). Não repeti a leitura ao vivo.

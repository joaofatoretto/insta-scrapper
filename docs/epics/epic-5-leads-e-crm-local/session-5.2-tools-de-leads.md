---
status: done
priority: P1
estimate: S
depends_on: [session-5.1]
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 5.2 — Tools de leads

## Objetivo
O Claude cria listas de leads a partir de resultados de jobs e filtros, consulta, etiqueta, anota e exporta em CSV.

## Contexto
Interface do Claude com o CRM da sessão 5.1.

## Tarefas
- [x] **T1 — save_leads.** De um job, de uma lista de usuários ou de um filtro, para uma lista nomeada, com a origem.
- [x] **T2 — list_leads e lead.** Busca por status, etiqueta, lista; ficha de um lead com origem e histórico.
- [x] **T3 — tag_lead, note_lead, set_status.** Atualizações em lote.
- [x] **T4 — Exportar CSV.** Comando e tool para exportar uma lista.

## Detalhes
### T1 — save_leads
- Dedupe pelo id do Instagram; quem está na supressão entra marcado e nunca recebe DM.
### T2 — list_leads e lead
- Respostas compactas.
### T3 — tag_lead, note_lead, set_status
- Em lote por ids ou filtro.
### T4 — Exportar CSV
- Para o scratchpad ou caminho escolhido, nunca dentro do repo.

## Fora do escopo
- Mensagens.

## Pronto quando
- Testes verdes.
- Do `engaged_audience` de um criador real até uma lista salva, filtrada e exportada.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T4 feitas. Tudo no banco local: nada foi lido nem feito no Instagram, e o banco real não foi migrado nem alterado. A passagem com dados reais foi feita antes das correções da revisão e não foi repetida depois (ver Não visto).

#### O que foi feito
- **T1, `save_leads`.** De um job, de um filtro (`listId` de `filter_users`) ou de handles para uma lista nomeada. A origem de cada pessoa sai das arestas do job (`packages/daemon/src/leads/origins.ts`), também através de um filtro de filtro. Quem está na supressão entra marcado.
- **T2, `list_leads` e `lead`.** Busca por status, etiqueta e lista, com contagens do total; ficha com origens, notas e histórico, paginada (`leads/search.ts`).
- **T3, `tag_lead`, `note_lead`, `set_status`.** Lotes por ids, handles ou filtro; a falha de um lead não desfaz os outros.
- **T4, `export_leads` e `pnpm -s insta export-leads`.** CSV gravado pelo daemon (`leads/export.ts`).
- Métodos `leads_save`, `leads_list`, `leads_get`, `leads_update` e `leads_export` no `/rpc`; tools em `packages/mcp/src/leads-tools.ts`; schemas em `packages/shared/src/leads.ts`. Documentado em `docs/tools.md`, `docs/arquitetura.md` e no `CLAUDE.md` da raiz.

#### Decisões
- **Status não é aprovação:** `set_status` só mexe no funil, e a tool diz isso.
- **Lote por filtro exige um critério**, e as sete tools recusam parâmetro desconhecido: um `list` fora do lugar seria ignorado, e o lote pegaria mais gente.
- **Handle reaproveitado:** vale de quem o tem agora no banco; na dúvida, ninguém muda e a resposta pede o id. A regra está em `people/sources.ts`, então vale também para `enrich_users` e `filter_users` com handles.
- **Origem perdida** (o job saiu do banco) vira `manual` e é contada em `originLost`.
- **O CSV é recusado dentro de qualquer repositório git**, não só deste: cobre worktrees e outros projetos. Links simbólicos são resolvidos; um arquivo que já existe só sai com `overwrite`.
- **Fórmulas:** apóstrofo no começo da célula e depois de um `;` no meio do texto; quebras de linha viram espaço, porque o Excel em português separa por `;`.

#### Evidência
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r --no-bail test` no código final: shared 269, extension 720, daemon 678, mcp 147, todos verdes.
- **Numa cópia do banco local**, com o daemon compilado em outra porta e o servidor MCP compilado por stdio, **antes das correções da revisão**: de um `engaged_audience` terminado saíram 268 leads; filtrados, 2 (266 perfis ainda não tinham sido lidos); etiquetados, com status e exportados pela tool e pela CLI. As 55 origens de comentário conferem com os comentários do banco; a paginação leu os 268 sem repetir; o CSV foi lido por outro programa com 18 colunas em cada linha; caminhos dentro do repositório, também por link, foram recusados; nenhum handle no log do daemon. Os outros tipos de job de pessoas também foram salvos: 1116 leads no total.
- **Revisão independente** por um subagente, só leitura, em duas voltas: 6 problemas na primeira (handle reaproveitado, fórmula depois de `;`, parâmetro ignorado, teto de 100 ids, paginação travada por muitas etiquetas, corte sem aviso) e 2 na segunda. Corrigidos com teste, menos o segundo da segunda volta, que ganhou só uma dica melhor (ver Próximos passos). A última correção não passou por outra revisão. Ele mediu 10 mil leads: salvar 2,1 s, listar 0,3 s, exportar 1,8 s.
- Um teste novo do MCP falhou uma vez: centenas de gravações soltas travavam o processo e a conexão com o daemon caía. Reproduzido e corrigido no teste (uma transação); passou nas execuções seguintes.
- Varredura do que mudou contra a cópia do banco (handles, nomes, ids, shortcodes, bios, comentários, caminhos), antes da última correção: nada real.

#### Não visto
- **A passagem com dados reais no código final.** A segunda execução foi recusada pela checagem de permissões, que pedia a aprovação do usuário, e não foi tentada de outro jeito. As correções estão cobertas pelos testes com dados inventados.
- O CSV aberto no Excel e uma exportação para `/mnt/c`.

#### Próximos passos (fora desta sessão)
- `enrich_users` pode dar como `unavailable`, por até 7 dias, um handle que passou a outra pessoa; `get_profile` com `refresh: true` resolve.
- Não há tool para tirar um lead de uma lista, nem para renomear ou apagar uma lista.

#### Para o usuário
- **Supressão:** nenhuma tool nem comando põe ou tira alguém da lista. É preciso antes de começar a enviar (épico 6).
- `convertido` não põe a pessoa na supressão como `customer`: dizer se deve.
- O CSV usa vírgula; o Excel em português abre tudo numa coluna com dois cliques (importar por Dados resolve). Dizer se prefere ponto e vírgula.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita, com uma verificação pendente.**

- Li os métodos, as origens, a busca, a exportação, a CLI, a mudança em `people/sources.ts` e as sete tools. `save_leads` é tudo ou nada; a supressão entra marcada; `set_status` não aprova DM; o CSV resolve links antes de recusar um repositório git e nasce 600.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 269, extension 720, daemon 678, mcp 147).
- Varredura do que entra no commit contra o banco local: nada real.
- **Pendente, à espera da aprovação do usuário:** repetir a passagem com dados reais no código final, e apagar a cópia do banco e os dois CSVs do teste, que estão numa pasta privada do scratchpad da execução. A checagem de permissões pediu essa aprovação, e não contornei. A passagem completa foi feita antes das correções da revisão; elas estão cobertas por testes com dados inventados.
- Pôr alguém na supressão a pedido do usuário entra na sessão 6.3 (T2), que já prevê isso; até lá, só as contas do próprio usuário recebem DM de teste.

### 2026-12-23 — Claude (coordenador)

**A verificação pendente foi feita, com a aprovação do usuário.**

- Passagem com dados reais no código final (o commit `ee002d5`, compilado numa pasta à parte), numa cópia do banco, pelo servidor MCP por stdio: de um `engaged_audience` terminado saíram 268 leads, 155 passaram num filtro por palavras do nome, foram etiquetados e exportados pela tool (155 linhas, 18 colunas em cada uma, nenhuma fórmula solta) e, só os 5 qualificados, pela CLI.
- Repetir `save_leads` não criou ninguém; as 55 origens de comentário conferem com o banco, sem falta nem sobra; a paginação leu os 268 sem repetir; as quatro exportações para lugares proibidos foram recusadas sem gravar nada; nenhum handle no log do daemon.
- Todos os tipos de job de pessoas foram salvos: 1116 leads.
- As duas cópias do banco, os tokens de teste e os CSVs foram apagados. O banco real não foi tocado.

### 2026-12-23 — Claude (coordenador)

**CSV com ponto e vírgula.** O usuário não tinha preferência; escolhi ponto e vírgula, que o Excel em português abre direto em colunas. A proteção contra fórmulas passou a cobrir também uma fórmula colada numa vírgula, para um Excel em inglês. Testes verdes.

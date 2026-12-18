---
status: todo
priority: P1
estimate: S
depends_on: [session-5.1]
---
# Sessão 5.2 — Tools de leads

## Objetivo
O Claude cria listas de leads a partir de resultados de jobs e filtros, consulta, etiqueta, anota e exporta em CSV.

## Contexto
Interface do Claude com o CRM da sessão 5.1.

## Tarefas
- [ ] **T1 — save_leads.** De um job, de uma lista de usuários ou de um filtro, para uma lista nomeada, com a origem.
- [ ] **T2 — list_leads e lead.** Busca por status, etiqueta, lista; ficha de um lead com origem e histórico.
- [ ] **T3 — tag_lead, note_lead, set_status.** Atualizações em lote.
- [ ] **T4 — Exportar CSV.** Comando e tool para exportar uma lista.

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

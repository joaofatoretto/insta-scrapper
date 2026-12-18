---
status: todo
priority: P2
estimate: S
depends_on: [session-4.3]
---
# Sessão 4.4 — Contas parecidas e marcações

## Objetivo
similar_accounts devolve as contas sugeridas a partir de um perfil e get_tagged lista os posts em que a conta foi marcada, para expandir o mapa de criadores do nicho.

## Contexto
Para achar criadores do nicho (alimenta o video-script e a prospecção).

## Tarefas
- [ ] **T1 — Sugeridas.** Captura as contas sugeridas do perfil; profundidade 1 ou 2 com teto.
- [ ] **T2 — Marcações.** Aba de marcados do perfil com limite.
- [ ] **T3 — Tools.** similar_accounts e get_tagged, gravando no banco.

## Detalhes
### T1 — Sugeridas
- Profundidade 2 só com teto total.
### T2 — Marcações
- Reaproveita o modelo Post.
### T3 — Tools
- Origem gravada (de qual perfil veio a sugestão).

## Fora do escopo
- Ranqueamento de criadores.

## Pronto quando
- Testes verdes.
- `similar_accounts` de uma conta real devolve sugestões gravadas no banco.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

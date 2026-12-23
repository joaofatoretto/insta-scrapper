---
status: todo
priority: P1
estimate: S
depends_on: [session-2.1]
order: 1
---
# Sessão 4.4 — Contas parecidas e marcações

## Objetivo
similar_accounts devolve as contas sugeridas a partir de um perfil e get_tagged lista os posts em que a conta foi marcada, para expandir o mapa de criadores do nicho.

## Contexto
Para achar criadores do nicho (alimenta o video-script e a prospecção).

Situação em 23/12/2026: primeira do épico na nova ordem (decisão do usuário). A descoberta do `/viral` em modo local (sessão 3.4) usa só busca e hashtags; as contas que o Instagram sugere num perfil são um jeito barato de achar mais criadores do nicho a partir dos que já se destacaram. O mapa de onde as sugeridas aparecem ainda não existe em `docs/endpoints.md`: a T1 começa por uma sonda ao vivo.

## Tarefas
- [ ] **T1 — Sugeridas.** Captura as contas sugeridas do perfil; profundidade 1 ou 2 com teto.
- [ ] **T2 — Marcações.** Aba de marcados do perfil com limite.
- [ ] **T3 — Tools.** similar_accounts e get_tagged, gravando no banco.
- [ ] **T4 — Descoberta do /viral.** O fetch.py local ganha um modo de sugeridas e o vf-scout usa as sugeridas dos criadores que se destacaram como candidatas, antes do prescreen.

## Detalhes
### T1 — Sugeridas
- Profundidade 2 só com teto total.
### T2 — Marcações
- Reaproveita o modelo Post.
### T3 — Tools
- Origem gravada (de qual perfil veio a sugestão).
### T4 — Descoberta do /viral
- Mudança no pipeline do video-script: pedir ao usuário antes, como manda o CLAUDE.md de lá.

## Fora do escopo
- Ranqueamento de criadores.

## Pronto quando
- Testes verdes.
- `similar_accounts` de uma conta real devolve sugestões gravadas no banco.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

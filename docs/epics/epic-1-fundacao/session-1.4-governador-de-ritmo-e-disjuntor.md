---
status: todo
priority: P0
estimate: M
depends_on: [session-1.3]
---
# Sessão 1.4 — Governador de ritmo e disjuntor

## Objetivo
Toda ação da extensão pede licença ao governador do daemon, que aplica orçamentos por hora e por dia, pausas humanas e horário ativo; sinais de bloqueio abrem o disjuntor, que para tudo e avisa; cada ação fica no log de auditoria.

## Contexto
A proteção contra bloqueio vem antes de qualquer leitura em volume. Valores iniciais e regras em @docs/arquitetura.md ("Ritmo e proteção"). O governador fica no daemon (fonte única) e a extensão também tem um teto local para o caso de o daemon errar.

## Tarefas
- [ ] **T1 — Classes de ação e orçamentos.** page_view, list_scroll, direct_call, follow, like, comment, dm_new, dm_reply, com tetos por hora e por dia em config.json e uma rampa de aquecimento.
- [ ] **T2 — Pausas humanas.** Distribuição log-normal de pausas, pausas longas ocasionais, sessões de uso com intervalos, horário ativo configurável.
- [ ] **T3 — Detecção de bloqueio.** Respostas 429 e feedback_required, spam ou checkpoint_required no JSON, URL /challenge/, textos de Tente novamente mais tarde e de restrição na tela.
- [ ] **T4 — Disjuntor.** Estado persistido; ao abrir, cancela os jobs, recusa ações com BLOCKED e guarda a causa; fecha só após o prazo (24 a 48 h) ou com reset manual.
- [ ] **T5 — Log de auditoria.** JSONL local com hora, classe, alvo (id, sem conteúdo), resultado; tool ig_limits mostra uso e o que falta de cada orçamento.

## Detalhes
### T1 — Classes de ação e orçamentos
- Rampa: teto efetivo = min(teto, inicial + passo × dias sem bloqueio).
### T2 — Pausas humanas
- Parâmetros em config; testes com relógio falso.
### T3 — Detecção de bloqueio
- Detecção nas respostas capturadas e na tela; cada sinal tem um código.
### T4 — Disjuntor
- Prazo cresce a cada repetição; `ig_status` mostra o estado e a causa; reset manual só por comando do usuário.
### T5 — Log de auditoria
- Um arquivo por dia; nada de conteúdo.

## Fora do escopo
- Ajuste fino dos números (vem com o uso; registrar em `docs/aprendizados.md`).

## Pronto quando
- Testes com relógio falso: tetos por hora e dia, horário ativo, rampa, disjuntor abrindo e fechando.
- Uma resposta simulada com `feedback_required` abre o disjuntor e a próxima ação devolve `BLOCKED`.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

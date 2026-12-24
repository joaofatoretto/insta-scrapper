---
status: done
priority: P1
estimate: M
depends_on: [session-5.2]
done_at: 2026-12-24T00:46:53-03:00
---
# Sessão 6.1 — DM pela tela

## Objetivo
A extensão abre a conversa com uma pessoa (perfil, botão Mensagem ou nova mensagem), digita o texto como pessoa e só envia quando o daemon manda um envio aprovado; sem aprovação o texto fica na caixa.

## Contexto
Primeira ação de escrita. Seletores e telas de `docs/dom-map.md` (sessão 1.3). Mesma ideia do Zap: rascunho na caixa primeiro, envio só aprovado.

## Tarefas
- [x] **T1 — Abrir a conversa.** Pelo perfil ou pela nova mensagem; detecta conversa existente, solicitação pendente e quem não aceita mensagens.
- [x] **T2 — Digitação humana.** Ritmo de digitação variável com pausas, quebras de linha certas, sem colar o texto inteiro.
- [x] **T3 — draft_dm.** Deixa o texto na caixa sem enviar, para o usuário ver ou enviar.
- [x] **T4 — Envio aprovado.** Envia só com o id de uma mensagem aprovada; confirma que a mensagem apareceu na conversa; checa supressão e governador antes.
- [x] **T5 — Ações de engajamento.** follow, unfollow, like e comment pela tela, governados, para o toque de aquecimento opcional antes da DM.

## Detalhes
### T1 — Abrir a conversa
- Erros `CANNOT_MESSAGE`, `REQUEST_PENDING`.
### T2 — Digitação humana
- Velocidade e erros de digitação corrigidos opcionais, em config.
### T3 — draft_dm
- Não registra como enviado.
### T4 — Envio aprovado
- Confirmação pela resposta capturada e pela tela; falha vira `failed` com motivo.
### T5 — Ações de engajamento
- Cada uma com sua classe e teto; testar só com contas de teste do usuário.

## Fora do escopo
- Fila, agendamento e campanhas (sessão 6.2).

## Pronto quando
- Testes verdes.
- `draft_dm` deixa o texto na caixa de uma conversa de teste; um envio aprovado para uma conta de teste do usuário chega e é confirmado.

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-23 — Claude

**Estado:** T1 a T5 feitas. Uma DM de teste, aprovada, foi enviada à outra conta do usuário e confirmada pelo Instagram. Publicar um comentário ficou sem teste ao vivo, por combinação.

#### O que foi feito
- **T1, Abrir a conversa.** Pelo botão do perfil (abre uma janela sobre ele) ou, sem o botão, pelo Nova mensagem do inbox. O job confere pelo id que o perfil e a conversa são da pessoa certa. `REQUEST_PENDING` e `CANNOT_MESSAGE` saem da resposta do Instagram e da tela.
- **T2, Digitação.** Uma tecla por vez, com pausas que mudam depois de palavra e de frase; cada tecla só sai se a caixa tem exatamente o que já foi digitado. Nenhuma tecla Enter é mandada: a quebra de linha é pedida ao editor. Velocidade e erros corrigidos em `config.json`, `outreach.typing`.
- **T3, `draft_dm`.** Deixa o texto na caixa, sem enviar. O Instagram não guarda o rascunho: ele some quando a aba muda de página.
- **T4, Envio aprovado.** `send_approved` recebe só o id. Migração 14: `messages` e `message_approvals`. As regras estão em `packages/daemon/src/outbound/outbox.ts`; o envio, em `act.ts`; o gesto, em `packages/extension/src/act-page.ts`.
- **T5, Engajamento.** `engage`: seguir, deixar de seguir, curtir, descurtir (para desfazer) e comentar, que só deixa o texto na caixa: publicar pede aprovação e `send_approved`, como uma DM.
- Documentado em `docs/arquitetura.md` (Mensagens e ações na tela), `docs/tools.md`, `docs/dom-map.md`, `docs/endpoints.md` e no `CLAUDE.md` da raiz.

#### Decisões
- **Nunca uma mensagem duplicada a uma pessoa real** (regra do usuário, dada durante a sessão). Uma mensagem aprovada sai no máximo uma vez, também depois de uma queda ou de uma nova tentativa. Um resultado incerto (`uncertain`) impede qualquer envio à pessoa até o usuário conferir a conversa. O mesmo texto nunca vai duas vezes à mesma pessoa, nem noutra mensagem, nem depois da retenção (fica o hash), nem se já aparece na conversa. Tudo coberto por testes.
- **"Não foi" só com certeza:** a extensão garante que não clicou, ou o Instagram respondeu com um erro e sem a mensagem. Qualquer dúvida é `uncertain`.
- **Aprovar é só do usuário, num terminal:** `pnpm -s insta approve <id>` mostra para quem é e o texto, e pede uma palavra digitada. Nenhuma tool aprova. A 6.2 decide como o `approve_messages` do plano se encaixa nisso.
- **Comentário também pede aprovação:** é público e em nome do usuário. Seguir e curtir, não.
- **Só um job age na aba**, para nada navegar no meio de um texto.
- **Lead com mensagem aprovada ou incerta não esfria.** Na retenção saem os textos e o handle das mensagens, também das velhas a quem não é lead. Uma DM enviada põe o lead em `contatado`.
- **Conserto numa parte antiga:** a conferência da conta ativa usa só o `pk` de `data.viewer`. Ao abrir uma conversa vem outro número da mesma conta, e os jobs pausavam com `ACCOUNT_UNKNOWN`.

#### Ao vivo, só com a outra conta do usuário
- **Uma DM**, com um texto inventado e a aprovação gravada no banco. O Instagram respondeu com o id, e a mensagem está uma vez só na conversa. Ela ficou `confirmedBy: network`: a conferência pela tela não reconhecia um emoji, que a página desenha como imagem. Corrigida depois, e a correção acha essa mesma mensagem na tela; nenhuma outra DM foi enviada para testá-la.
- O envio sem aprovação foi recusado, e o mesmo texto de novo também (`DUPLICATE_MESSAGE`).
- Rascunhos de DM pelos dois caminhos e de comentário, com quebra de linha, acento e emoji. Nada publicado.
- Um post curtido e descurtido duas vezes; a conta deixada de seguir e seguida de novo duas vezes. No fim: seguindo e sem curtida, como antes. Na primeira vez o job de seguir disse `NOT_CHANGED` com a conta já seguida, porque a página abre sugestões com outros botões "Seguir"; corrigido, e a segunda passou.
- Nenhum sinal de bloqueio.

#### Evidência
- `pnpm -r build` e `pnpm -r typecheck` com código 0; testes no código final: shared 276, extension 754, daemon 722, mcp 155, todos verdes.
- **Revisão independente** por um subagente, só leitura, em duas voltas: 8 problemas na primeira e 5 na segunda, todos corrigidos com teste. Entre eles: um texto trocado e reaprovado no meio da digitação ainda era enviado; um comentário que o usuário publicou à mão sairia de novo; `send_approved` chamado de novo depois do envio sugeria escrever outra mensagem. As correções da segunda volta não passaram por outra revisão.
- Varredura do que mudou contra o banco local (handles, nomes, ids, shortcodes, comentários, mensagens, token, caminhos): nada real.

#### Não visto
- Publicar um comentário, e a resposta do Instagram a ele (a forma vem do código da página).
- Solicitação pendente, convite esgotado, pessoa que não recebe mensagens, envio recusado e o aviso de que a conta não pode enviar: só em testes, com textos e campos do código do Instagram.
- Um envio com a confirmação `both`, e a licença `dm_reply`.
- `pnpm -s insta approve` e `resolve` num terminal de verdade: só com testes. A aprovação da DM de teste foi gravada pelo método do daemon.

#### Próximos passos (fora desta sessão)
- **6.2:** uma mensagem não guarda de qual conta deve sair, só de qual saiu; uma campanha deve fixar a conta. O agendador cria um job `outbound` por mensagem.
- **6.3:** `messages.thread_id` liga a conversa ao lead. `parseDirectThread` já lê as mensagens.

#### Para o usuário
- Ver na outra conta se a DM de teste chegou, uma vez só.
- Se quiser, publicar um comentário de teste: `engage` com `comment`, `pnpm -s insta approve <id>` e `send_approved`.
- O banco local está na versão 14; o código de antes não o abre mais.

### 2026-12-23 — Claude (coordenador)

**Revisão do coordenador: sessão aceita.**

- Li o caminho inteiro do envio (`outbox.ts`, `act.ts`, o job, a CLI, `act.ts` e `act-page.ts` da extensão), a migração 14, a retenção e a lista de testes. `claim` passa de aprovada a `sending` numa transação, logo antes do único clique, conferindo de novo texto, pessoa, supressão, aprovação e disjuntor; depois dele só a resposta do Instagram ou uma recusa certa da extensão tira a dúvida; ao subir, o que estava em `sending` vira `uncertain`.
- `pnpm -r build`, `pnpm -r typecheck` e `pnpm -r test`: código 0 (shared 276, extension 754, daemon 722, mcp 155).
- **No banco e na auditoria:** uma mensagem `sent`, com uma aprovação gravada, e uma só licença `dm_new`; 4 de seguir e 4 de curtir; nenhum comentário publicado. Todos os alvos são a outra conta do usuário. Disjuntor fechado.
- Varredura do que entra no commit contra o banco local: nada real.
- **Para a 6.2:** o plano pede a tool `approve_messages`, e esta sessão deixou a aprovação só no terminal. Vale o plano: a tool existe, só registra o que o usuário aprovou no chat e só para o texto que ele viu.
- **Ordem:** a 6.3 fica depois da 6.2 (cancela follow-ups e liga respostas às campanhas, e as duas mudam o esquema do banco). A 6.4 pode correr ao lado da 6.3.

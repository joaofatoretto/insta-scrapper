# Aprendizados

O que o uso mostrou sobre ritmo, bloqueios, a tela e os textos, para ajustar limites e mensagens com dados. Este arquivo é público: só números somados e lições. Nunca uma pessoa, um handle, um link, o nome ou o texto de uma campanha, nem algo que identifique alguém.

**Como ler:** cada linha diz de onde vem. "Medido" saiu da auditoria ou do banco; "visto" aconteceu ao menos uma vez; "suposto" ainda não foi testado.

## Estado em 23/12/2026
- **Textos, origens e taxas de resposta: nada a dizer ainda.** Só saíram duas DMs, as duas de teste, para outra conta do próprio usuário; uma por campanha, a outra avulsa. Nenhuma resposta. Nenhum follow-up saiu.
- **Nenhum limite mudou nesta sessão.** Não há dado que o justifique.

## Ritmo e bloqueios
Medido na auditoria, de 18 a 23/12/2026, nas contas do usuário:

| Classe | Ações | Pico numa hora do relógio | Teto por hora hoje |
|---|---|---|---|
| `page_view` | 861 | 228 | 600 |
| `list_scroll` | 1140 | 462 | 1800 |
| `connections_scroll` | 40 (499 pessoas lidas) | 29 | 30 |
| `follow` e `like` | 4 de cada | 3 e 4 | 8 e 15 |
| `dm_new` | 2 | 1 | 5 |

- **Nenhum sinal de bloqueio** (429, aviso na tela, verificação) nesses dias. O disjuntor nunca abriu.
- **O que isso permite dizer:** ler nesse ritmo, por poucos dias, passou. **O que não permite:** que os tetos são seguros. O uso ficou bem abaixo deles na leitura, e a ausência de um bloqueio em menos de uma semana é pouca evidência.
- **DMs, seguir e curtir:** quase nada foi feito. O intervalo entre envios, a rampa e os tetos dessas ações são **supostos**, vindos de fora deste projeto.
- A pausa antes das duas DMs foi de 1,3 e 2,5 min; digitar não gerou nenhum aviso.

## A tela
Visto nas sessões; os detalhes estão em [dom-map.md](dom-map.md) e [endpoints.md](endpoints.md).

- **O botão muda antes da resposta.** Seguir e curtir pintam na hora, e só a resposta do Instagram diz se valeu. O mesmo vale para "a caixa esvaziou" numa DM.
- **O texto na tela não é o texto enviado:** um emoji vira imagem. Comparar pelo que a rede devolveu é mais seguro.
- **Ao seguir alguém, a página abre sugestões** com outros botões "Seguir": o certo é o do cabeçalho do perfil.
- **A janela pode ficar coberta, mas não minimizada,** nem com a aba do Instagram atrás de outra: os timers esticam e a tela não se redesenha.
- **O inbox mostra só as conversas mais novas** (13 ou 14 ao abrir) e já baixa as mensagens delas: dá para ler sem abrir. Quem ficou para trás não aparece, e é por isso que um follow-up pode ser pulado com `REPLY_UNKNOWN`. Numa campanha de dezenas de pessoas isso vai acontecer com a maioria: ou se faz o follow-up cedo, ou o usuário deixa abrir as conversas (`open_unlisted`).
- **Abrir uma conversa a marca como lida.** Por isso uma não lida nunca é aberta sem o usuário pedir.

## Como preencher depois de uma campanha
1. **Esperar.** Uma resposta pode levar dias. `campaign_report` diz em `recent` quantos receberam há menos de 7 dias.
2. **Ler o inbox** (`check_inbox`) e marcar as conversões (`set_status`). O que não foi lido não conta.
3. **Rodar `campaign_report`** e copiar para a tabela abaixo só os números. Um texto entra pela descrição da ideia ("pergunta sobre o trabalho, sem oferta"), e uma origem pelo tipo ("comentou num post do nicho"), nunca pelo texto, pelo criador ou pelo post.
4. **Só comparar com 30 pessoas ou mais de cada lado,** e só dizer que um é melhor se as faixas não se cruzam. Para separar 10% de 20% com alguma certeza são precisas umas 200 pessoas de cada lado; com 30, só diferenças enormes aparecem. O resto fica como palpite, escrito como palpite.
5. **Uma coisa por vez:** dois textos com a mesma origem, ou duas origens com o mesmo texto. Mudar os dois não diz qual fez diferença.
6. **Anotar o ritmo:** DMs por dia, por quantos dias, e qualquer sinal de bloqueio, com a classe e o que veio antes (`ig_limits` e a auditoria).

| Quando | Ideia do texto | Origem | Enviadas | Responderam | Faixa (95%) | Converteram | Follow-up: enviados e respostas | DMs por dia | Bloqueio |
|---|---|---|---|---|---|---|---|---|---|
| (nenhuma campanha real ainda) | | | | | | | | | |

## Quando mexer num limite
Os números ficam em `packages/shared/src/limits.ts`, e um ajuste só do usuário no `config.json` ([arquitetura.md](arquitetura.md#ritmo-e-proteção-valores-iniciais-em-configjson)). Quem decide é o usuário.

- **Baixar:** no primeiro sinal de bloqueio numa classe. O disjuntor já para tudo; ao voltar, a classe que o causou recomeça mais devagar do que estava.
- **Subir:** só se o teto atual estiver mesmo segurando o trabalho (`BUDGET_EXHAUSTED` frequente), depois de umas duas semanas perto dele sem nenhum sinal, uma classe por vez e em passos pequenos.
- **Não mexer** porque "deu certo" numa campanha pequena: poucos envios sem bloqueio não provam nada.

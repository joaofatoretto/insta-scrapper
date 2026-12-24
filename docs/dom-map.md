# Mapa da tela (DOM) do Instagram Web

Os controles da interface que a extensão precisa achar para ler e agir, com o seletor de cada um, o que foi **observado** e o que é **hipótese**. A fonte é a sondagem ao vivo da sessão 1.3 (2026-12-18, conta profissional logada, interface em pt-BR com alguns rótulos em inglês). O mapa das respostas de rede está em [endpoints.md](endpoints.md); a arquitetura em [arquitetura.md](arquitetura.md).

**Regra: seletores só em `packages/extension/src/selectors.ts`.** Nenhum outro arquivo da extensão (nem do daemon, nem do MCP) escreve seletor, rótulo de interface ou caminho de tela. Esta página descreve o que está lá; se os dois divergirem, o código e o teste (`packages/extension/test/selectors.test.ts`) valem, e esta página é corrigida.

## Como os seletores são feitos

- **Rótulo e papel antes de classe.** As classes do Instagram são atômicas e ofuscadas (`x1lugfcp...`) e mudam a cada publicação: nunca entram em seletor. Valem atributos estáveis: `href`, `name`, `role`, `aria-label`, `aria-selected`, `type`, `data-lexical-editor`, `placeholder`, `tabindex` e a estrutura (`header`, `section`, `[role="dialog"]`).
- **Idioma.** A interface observada é pt-BR, mas as abas do inbox ("Primary", "General") e o botão "Accept" apareceram em inglês. Todo rótulo é uma lista com duas partes: `observed` (visto na tela) e `hypothesis` (esperado em outro idioma ou estado, **ainda não visto**). Os textos em inglês que não foram vistos estão sempre em `hypothesis`.
- **Ícones.** Os botões de ação são `div[role="button"]` (ou `button`, ou `a`) em volta de um `svg` com `aria-label`. O seletor acha o `svg` pelo rótulo (o atributo estável) e `clickTarget(el, nome)` devolve o ancestral que recebe o clique.
- **Texto.** Botões de texto (Seguir, Bloquear, Postar...) não têm atributo próprio: o seletor lista **candidatos** e o texto visível normalizado (sem acento nem caixa) decide, em `findAll`/`findOne`. **Texto visível** = só os nós de texto, sem o que está dentro de `svg`: os ícones do Instagram trazem um `<title>` que entra no `textContent` (ao vivo, o botão "Solicitações ocultas" tinha 132 caracteres de `textContent` com 2 `<title>`), por isso a comparação usa `visibleText`, nunca `textContent`. Controles com `via: 'text'` ou `'contains'` em `CONTROL_MAP` nunca devem ser usados pelo primeiro `querySelector` do seletor.
- **Status.** `observado` (visto como descrito), `parcial` (visto, mas faltou um detalhe, dito na linha) ou `hipotese` (nunca visto).
- **Só achar.** `selectors.ts` não clica nem digita. A ação fica para as sessões de ação, e toda ação passa pelo governador de ritmo e pelo disjuntor.

Funções de apoio (puras): `findAll`, `findOne`, `clickTarget`, `normalizeText`, `labelMatches`, `svgLabelSelector`, `labelSelector`, `hrefSelector`, `iconSize`, e as que resolvem ambiguidades de uma tela (`findPostLike`, `findProfileFollowButton`, `followState`, `findThreadItems`, `hasUnreadMarker`, `findRequestButton`, `findRequestItems`, `visibleText`, `looksLikeRequestThread`, `findCommentSubmit`, `findThreadSend`, `findThread`, `threadState`, `shownInThread`, `shownInPost`, `findMessageButton`, `findNewMessage`, `findRecipientOption`, `findStartChat`, `findFollowControl`, `findUnfollowConfirm`, `findHeart`, `findConnectionsLink`, `profileFollowLabel`, `findConnectionsDialog`, `recipientCheckboxSelector`, `findBlockNotice`, `isChallengePath`, `findProfileHandle`, `handleFromProfileHref`, `handleFromPictureAlt`).

## Navegação lateral (todas as páginas)

Links `a[role="link"]` com um `svg` rotulado: "Página inicial" (`/`), "Reels" (`/reels/`), "Mensagens" (`/direct/inbox/`), "Pesquisa" (`/explore/`); e, com `href="#"`, "Notificações", "Painel profissional" e "Postar". Seletores: `navHome`, `navReels`, `navMessages` (igual a `loggedInNav`), `navSearch`. Observado.

O link **"Perfil"** (`navProfile`, sessão 1.6) é o da conta logada: `<a role="link" href="/<handle>/">` com a foto `<img alt="Foto do perfil de <handle>">` e `<span>Perfil</span>`. Observado em 2026-12-18 (pt-BR, barra recolhida): com a barra recolhida o texto não aparece (`innerText` vazio), mas o nó de texto continua no DOM e `visibleText` o lê. Fica fora de `nav`/`[role="navigation"]`. Só leitura: nunca clicar. Ver "Conta ativa" abaixo.

Cuidado: o "Postar" da navegação **cria um post**; não é o "Postar" de comentário. Nenhum seletor aqui o acha de propósito.

## Inbox (`/direct/inbox/`, clique em "Mensagens")

| Seletor | O que acha | Status |
|---|---|---|
| `inboxThreadList` | coluna da lista: `navigation` com `aria-label` "Lista de tópicos" | observado |
| `inboxThreadItem` / `findThreadItems` | cada conversa: `div[role="button"][tabindex="0"]`, sem link nem `href` (o id da conversa não está no DOM da lista); a função tira o Nova mensagem e a troca de conta | parcial |
| `inboxTab`, `inboxTabSelected`, `inboxTabRequests` | abas `div[role="tab"]` "Primary", "General", "Pedidos" (idioma misto); `aria-selected="true"` é a ativa | observado |
| `inboxNewMessage` | ícone "Nova mensagem" dentro de `div[role="button"]` | observado |
| `inboxAccountSwitcher` | ícone "Ícone de seta para baixo" ao lado do handle (troca de conta): **não clicar**, só excluído da lista | observado |
| `inboxSearch` | campo `input` com placeholder "Pesquisar" (a busca do explorar é outra: `searchInput`) | observado |
| `inboxUnreadMarker` / `hasUnreadMarker` | texto "Não lido" dentro da conversa (visto nas solicitações; na aba Primary só o negrito foi notado, não guardado) | parcial |

- **Rede depois de abrir:** `PolarisDirectInboxQuery` (lista), uma `IGDThreadDetailQuery` por conversa visível (13 de prefetch), `useIGDSystemFolderUnreadThreadCountQuery`, `IGDInboxTrayQuery`. As mensagens em tempo real chegam por WebSocket/MQTT, que o hook não vê.
- **Página vazia:** título e botão "Enviar mensagem" (mesmo texto do botão do perfil).
- **A lista é lida pela rede** (sessão 6.3): nenhum seletor daqui é usado por `check_inbox` e `read_thread`, e nada é clicado. Carregar `/direct/inbox/` ou `/direct/requests/` não abre conversa nenhuma: visto ao vivo em 2026-12-23, a aba fica na lista e a conversa não lida continuou não lida depois de várias cargas.
- **Cuidado: estado de leitura.** Abrir uma conversa não lida a marca como lida para o outro lado ver. A sondagem só abriu uma conversa já lida e antiga; o efeito de abrir uma não lida **não foi observado** e deve ser tratado como "marca como lida".
- **Não confundir:** o tempo relativo ("há 4 semanas") é um elemento com `aria-label`; não é um botão.

## Conversa (`/direct/t/<thread_id>/`, ou a janela sobre outra página)

O botão "Enviar mensagem" do perfil abre a conversa numa **janela sobre o próprio perfil**, sem mudar a URL (visto ao vivo em 2026-12-23, sessão 6.1): um bloco dentro de `[data-pagelet="IGDChatTabsRootContentOffMsys"]`, um por conversa aberta. O diálogo Nova mensagem abre a página `/direct/t/<id>/`. As duas têm as mesmas peças. Uma carga nova da página fecha as janelas e apaga o que estava na caixa.

| Seletor | O que acha | Status |
|---|---|---|
| `threadComposer` | `div[role="textbox"][contenteditable="true"][data-lexical-editor="true"]`, `aria-placeholder` "Mensagem..." | observado |
| `threadInfo` | ícone "Informações da conversa" (existe também em solicitações) | observado |
| `threadSend` / `findThreadSend` | `div[role="button"][aria-label="Enviar"]` com um `svg` "Send": **só existe com texto no compositor** (no lugar do clipe de voz) | observado |
| `threadProfileLink` / `findThread(raiz, handle)` | o link do topo, `a[aria-label="Abrir a página de perfil de <handle>"][href="/<handle>/"]`: é o que diz **de quem é a conversa**. `findThread` sobe dele até o bloco com as mensagens ou o compositor; duas conversas no mesmo bloco, dois compositores, ou duas janelas da mesma pessoa = `null` | observado |
| `threadMessages` | `[data-pagelet="IGDMessagesList"]`; cada mensagem é um `[role="article"][aria-roledescription="message"]`, com a quebra de linha no texto e cada **emoji como `img`** (o emoji no `alt`) | observado |
| `threadState` | por que não há onde escrever: "Accept" e "Bloquear" (solicitação da pessoa), convite à espera, ou "Você não pode enviar mensagens no momento" (abre o disjuntor). Só vale um texto solto, fora das mensagens e do link do topo: os dois são escritos por terceiros | hipótese (os textos vêm do código do Instagram) |

- Outros ícones rotulados da conversa (**não usar**): "Ligação de áudio", "Ligação de vídeo", "Mais opções", "Escolha um emoji", "Clipe de voz", "Escolher um GIF ou uma figurinha", "Clipe"; por mensagem, ao passar o mouse: reagir, responder e mais opções. Há um `input` sem placeholder (anexo).
- **Rede:** o conteúdo da conversa já veio da `IGDThreadDetailQuery` do inbox; ao abrir só vêm `IGDInboxHeaderOffMsysQuery`, `IGDSafetyNoticeOpportunityQuery` e `PolarisViewerSettingsQuery`.
- **Digitar no editor (Lexical), sessão 6.1, visto ao vivo:** `document.execCommand('insertText')` de uma tecla por vez funciona, com a janela sem o foco do sistema também; o editor redesenha depois, então duas teclas na mesma tarefa se perdem: cada uma espera a caixa mostrar a anterior. `insertLineBreak` do `execCommand` **estraga o texto**: a quebra sai de um `beforeinput` `insertLineBreak` mandado direto ao editor. Apagar é a tecla Backspace (`keydown`). **Enter envia, e nunca é mandado.** O texto é lido de volta com `editorText`: `<br>` é uma quebra, menos o `<br data-lexical-managed-linebreak>`, que é do editor.
- **Clique em "Enviar"** (sessão 6.1): o clique sintético é aceito. A caixa esvazia, a mensagem aparece na lista e sai a `IGDirectTextSendMutation` (ver [endpoints.md](endpoints.md)).
- **Não observado:** o estado "enviando" e o de erro. O código do Instagram tem "Mensagem não enviada. Tente novamente."

## Nova mensagem (ícone "Nova mensagem")

`div[role="dialog"]` com título "Nova mensagem" e o rótulo "Para:".

| Seletor | O que acha | Status |
|---|---|---|
| `newMessageQuery` | `input[name="queryBox"]`, placeholder "Pesquisar..." | observado |
| `newMessageRecipient` / `recipientCheckboxSelector(nome)` | `input[type="checkbox"][name="IGDRecipientContactSearchResultCheckbox"]`; o `aria-label` é o nome do contato (dado do Instagram: só em memória, nunca em log) | observado |
| `newMessageOption` / `findRecipientOption` | cada pessoa da busca: `[role="listbox"] [role="option"]`, com o nome e, por último, o handle. **O nome é escrito pela pessoa e pode imitar um handle**: só o último texto decide. `aria-selected` diz se está escolhida | observado |
| `newMessageConfirm` / `findStartChat` | botão "Conversa" (`div[role="button"]`); vem com `aria-disabled="true"` até escolher alguém (`isDisabled`) | observado |
| `dialogClose` | ícone "Fechar" dentro do diálogo | observado |

- **Rede:** `IGDOmniPickerNullStateListQuery` (sugestões de contatos). Cada letra digitada dispara `IGDOmniPickerSearchResultsListQuery`, e a lista se refaz: enquanto carrega, as opções ficam no DOM sem tamanho (visto em 2026-12-23), então só vale a que está desenhada.
- Escolher uma pessoa limpa a busca e a põe ao lado de "Para:"; "Conversa" abre `/direct/t/<id>/` pela SPA.

## Solicitações de mensagem (aba "Pedidos", `/direct/requests/`)

| Seletor | O que acha | Status |
|---|---|---|
| `inboxTabRequests` | aba "Pedidos" (leva a `/direct/requests/`) | observado |
| `requestsHeading` | título "Pedidos de contato" | observado |
| `requestsHidden` | botão "Solicitações ocultas" | observado |
| `requestsItem` / `findRequestItems` | uma solicitação por `div[role=button]` dentro da `navigation` (nome, prévia, tempo, "Não lido"). Com a lista expandida a navigation tem 6 `div[role=button]`: Voltar, "Solicitações ocultas", as solicitações e o "Delete all"; `findRequestItems` devolve só as solicitações | observado (ao vivo) |
| `requestsSeeAll` | botão "Ver todos": a visão padrão mostra só os pedidos dos últimos 30 dias ("Os pedidos feitos há mais de 30 dias não são exibidos."); ele expande os antigos (rede: `IGDMessageRequestOlderRequestsListOffMsysQuery`) | observado (ao vivo) |
| `requestsDeleteAll` | botão "Delete all <N>" da lista expandida (em inglês; "Excluir tudo/todas" é hipótese). **APAGA TODAS as solicitações: NUNCA clicar sem decisão do usuário.** Existe só para ser reconhecido e excluído dos itens | parcial ("Delete all" visto ao vivo; o rótulo em português é hipótese) |
| `requestAccept` | botão "Accept" (em inglês na conta observada); "Aceitar" é hipótese | parcial |
| `requestBlock`, `requestDelete` | botões "Bloquear" e "Excluir" | observado |
| `looksLikeRequestThread` | conversa aberta sem compositor, com Accept e Bloquear | observado (por composição) |

- **Rede:** `PolarisDirectMessageRequestQuery` (`data.spamMailbox...`) e `IGDMessageRequestOlderRequestsListOffMsysQuery` (`fetch__SlideMailbox`); abrir uma solicitação dispara `IGDThreadDetailQuery`.
- **Cuidado: o remetente não é avisado** de que a solicitação foi vista até o usuário permitir (o próprio Instagram diz isso na tela: "Elas não saberão que você viu a solicitação delas até você permitir"). Ler a lista e abrir uma solicitação já lida foi seguro na sondagem; **aceitar, bloquear e excluir não foram clicados** e são decisões do usuário, nunca da automação.
- **Cuidado:** quem não segue o usuário só tem DM em solicitações; por isso a verificação de resposta de um lead pode estar em "Pedidos", não em "Primary".

## Perfil (`/<handle>/`)

| Seletor | O que acha | Status |
|---|---|---|
| `profileHeader` | `header` do perfil | observado |
| `profileFollow` / `findProfileFollowButton` | `header button[type="button"]` com texto "Seguir" (um `button` de verdade) | observado |
| `profileMessage` | `div[role="button"]` "Enviar mensagem" ao lado | observado |
| `profileOptions` | ícone "Opções" (`div[role="button"]`) | observado |
| `profileFollowersLink`, `profileFollowingLink` | `header a[role="link"][href="#"]` com "N seguidores" / "N seguindo": só candidatos; para clicar, sempre `findConnectionsLink` | observado |
| `findConnectionsLink` (sessão 4.3) | o contador que abre a lista de seguidores ou de seguindo; as condições estão abaixo | observado |
| `profileFollowLabel` | o rótulo do botão de seguir do cabeçalho; `own` no perfil da conta ativa, que não tem um | observado |
| `findConnectionsDialog` | o `[role="dialog"]` com o título (`h2`) "Seguidores" ou "Seguindo": só para rolar | observado |
| `dialogFollow` | botão "Seguir" de cada linha nos diálogos de curtidas, seguidores e seguindo | observado |

- **Estados do botão:** "Seguindo" foi visto em 2026-12-23 (sessão 4.3), também num `button[type="button"]`, com uma seta para baixo. "Seguir de volta" foi visto na sessão 6.1. "Solicitado" é o rótulo no código do Instagram, nunca visto na tela.
- **Seguir e deixar de seguir (sessão 6.1, visto ao vivo em 2026-12-23), `findFollowControl`:** só o `button[type="button"]` do cabeçalho. Depois de seguir, o cabeçalho abre uma fila de contas sugeridas, cada uma com um `div[role="button"]` "Seguir": esses nunca valem. "Seguindo" abre um diálogo (`[role="dialog"][aria-modal]`) com o handle, "Adicionar à lista Amigos Próximos", "Adicionar aos Favoritos", "Silenciar", "Restringir" e "Deixar de seguir" (`findUnfollowConfirm`: só esse, e só se o diálogo diz o handle). O botão muda antes da resposta do Instagram.
- **Rede depois de abrir o perfil:** `PolarisProfilePageContentQuery`, `PolarisProfilePostsQuery` e as de ruído. Seguidores: GET `/api/v1/friendships/<id>/followers/` e POST `/api/v1/friendships/show_many/`; seguindo: GET `.../following/` (e `max_id` ao rolar). Depois de seguir e de deixar de seguir: `usePolarisFollowMutation` e `usePolarisUnfollowMutation`.
- **Abrir a lista de seguidores ou de seguindo (`connections_open`, sessão 4.3).** Os contadores têm `href="#"` (visto de novo em 2026-12-23, em 3 perfis), então o link não diz para onde vai: quem o identifica é a fileira inteira. O clique só sai se **tudo** isto vale, conferido ao achar o contador e de novo logo antes do clique (senão `NO_LIST`, sem clicar):
  1. a aba está exatamente em `/<handle>/`, nenhum diálogo está aberto, e a página tem um só `header` (fora de diálogos), com um só `h2`, que é o handle (uma conta comercial tem também um `h1`, o endereço);
  2. a fileira tem exatamente três células, na ordem publicações, seguidores e seguindo, cada uma com o texto inteiro dela (número e palavra: "11 posts", "31,3 mil seguidores", "770 seguindo"), e nada mais;
  3. as duas últimas são, cada uma, um único `a[role=link]` com `href` `#` (ou `/<handle>/<lista>/`), só de texto: nenhum botão, ícone, imagem, campo ou link dentro ou em volta;
  4. há no cabeçalho um só link com o texto da lista pedida, e, se ele mostra o número inteiro, é a contagem da resposta do perfil (um abreviado, "31,3 mil", não é conferido);
  5. o cabeçalho tem um só botão de seguir reconhecido (ou nenhum, só no perfil da conta ativa).

  O botão de seguir nunca passa: é um `button`, e num perfil já seguido diz só "Seguindo", sem número. **Depois do clique**, o rótulo dele precisa ser o mesmo (senão `FOLLOW_CHANGED`) e o único diálogo aberto tem de ser o da lista pedida (outro, como uma confirmação de deixar de seguir = `UNEXPECTED_DIALOG`; nada nele é clicado, nem para fechar). Nos dois casos o job falha e o daemon não abre nem rola nenhuma dessas listas até reiniciar.
- **Diálogo "Seguidores" / "Seguindo":** `aria-label` e título `h2` com o nome da lista, uma caixa de busca, uma linha por pessoa com um `button` ("Seguir", "Seguindo"; "Remover" na lista da própria conta, não visto). A leitura **só rola**. Ele fica aberto no fim: enquanto está aberto, o `navigate` sempre carrega a página do zero (`listOpen` no `CONTENT_STATUS`), porque um clique num link da SPA poderia cair numa linha dele.
- **Cuidado:** o header de um post aberto em modal também tem um "Seguir" (do autor): `profileFollow` só vale na página do perfil. Ler uma lista de seguidores, curtidas ou seguindo **nunca** clica no "Seguir" das linhas.
- **Limite:** perfil que o usuário não segue devolve a lista de seguidores cortada (45 contas, sem próxima página; ver endpoints.md).

## Post (`/p/<shortcode>/`, modal ou página)

| Seletor | O que acha | Status |
|---|---|---|
| `postActions` | `section` com os botões de ação | observado |
| `postLike` / `findPostLike` | ícone "Curtir" na `section` de ações, **altura 24** | observado |
| `postUnlike` / `findHeart` | ícone "Descurtir" (estado curtido), no lugar do "Curtir"; `findHeart` dá o botão do único coração do post e o estado | observado |
| `postComment` | ícone "Comentar" | observado |
| `postShare` | "Compartilhar" (página do post) ou "Compartilhar post" (modal) | observado |
| `postSave` | ícone "Salvar" | observado |
| `postCommentBox` | `textarea[aria-label="Adicione um comentário..."]` | observado |
| `postCommentSubmit` / `findCommentSubmit` | botão "Postar" (`div[role="button"]` dentro do `form`; não existe com a caixa vazia). A `textarea` é **trocada por outra** quando deixa de estar vazia, e perde o foco: é achada de novo a cada tecla | observado (nunca clicado) |
| `postLikedByLink` | `a[href$="/liked_by/"]`, texto "N curtidas" (no modal) ou "outras pessoas" (na página `/p/<sc>/`, contagem oculta); abre um diálogo sem mudar a URL. Para clicar, só `findLikesControl` | observado |
| `findLikesControl` | o controle que abre a lista de quem curtiu, em `/p/<sc>/` (sessão 4.2): a contagem ao lado do coração ou o link "outras pessoas" | observado |
| `postHeartLabel`, `postHeartChanged` | o rótulo do coração do post antes do clique que abre a lista, e se ele deixou de ser o mesmo depois | "Curtir" observado; "Descurtir" é hipótese (qualquer rótulo novo conta como mudança) |
| `findLikersDialog` | o `[role=dialog]` com o título (`h2`) "Curtidas": só para rolar | observado |
| `commentsLoadMore` | ícone "Carregar mais comentários" | observado |
| `commentsRepliesToggle` / `findRepliesButton` | botão que abre as respostas de um comentário: `div[role="button"]` com o texto inteiro "Ver 1 resposta" ou "Visualizar todas as N respostas…" (2026-12-23, página `/p/<sc>/`). Nunca pelo seletor sozinho: `findRepliesButton` | observado |
| `COMMENT_LINK` / `parseCommentHref` | link permanente de um comentário (a data dele): `a[href="/p/<sc>/c/<id>/"]`, um por comentário de primeiro nível | observado |

- **Curtir do post x do comentário:** os comentários também têm um ícone "Curtir", com **altura 16** (o do post tem 24). `findPostLike` escolhe pelo tamanho (atributo `height`, senão a altura medida) e só dentro da `section`. Se um dia o Instagram deixar de pôr `height` no `svg`, a medição de layout continua separando os dois; o teste cobre o caso do comentário dentro da mesma `section`.
- **Estados observados e não observados:** curtir e descurtir foram clicados na sessão 6.1; comentar foi só digitado; salvar **não foi clicado**. Outros ícones da `section`: "Repostar" e "Mais opções".
- **Postar x Postar:** a navegação lateral também tem "Postar" (criar post). `findCommentSubmit` parte da caixa de comentário e sobe poucos níveis; nunca usar `postCommentSubmit` sozinho.
- **Lista de comentários na página `/p/<sc>/` (sessão 4.1, vista ao vivo em 2026-12-23):** uma `div` com `overflow-y` própria (uns 400 px de altura), cujos itens são `div`s irmãs: o comentário e, ao lado, o bloco do botão de respostas. O `scroll` com `target` `post_comments` rola esse contêiner (`scrollerOf`: o ancestral mais próximo do primeiro `COMMENT_LINK` que rola; sem nenhum, o documento), e **rolar pagina**.
- **Fila de ações na página `/p/<sc>/` (sessão 4.2, vista ao vivo em 2026-12-23):** uma `section` com uma linha de irmãos, nesta ordem: `span` com o botão do coração (`div[role=button]` com o `svg` "Curtir", altura 24), `span[role=button]` só com a **contagem de curtidas**, `span` com o botão "Comentar", `span[role=button]` com a contagem de comentários, "Repostar", "Compartilhar" e as contagens deles; "Salvar" fica noutro bloco. **Contagem oculta pelo criador:** o elemento da contagem não existe, e abaixo da fila há outra `section` com "Curtido por <pessoa> e **outras pessoas**", em que "outras pessoas" é `a[role=link][href="/p/<sc>/liked_by/"]`. Post com 0 curtidas: não visto.
- **O clique que abre a lista de quem curtiu** (`findLikesControl`, sessão 4.2) fica ao lado do coração, então só vale o que passa em **todas** as condições; na dúvida, nada é clicado (`NO_LIKES`):
  1. há **um só** coração de tamanho de post (20 ou mais, medido) na página, numa `section`, fora de diálogos, e um só "Comentar" desse tamanho na mesma `section`;
  2. a contagem é o **único elemento entre** o bloco do coração e o bloco do "Comentar", irmã dos dois, com `role="button"`, e o **texto inteiro** é uma contagem ("87", "1.234", "12,3 mil");
  3. sem contagem, o link tem o `href` **inteiro** `/p/<shortcode pedido>/liked_by/`, é o único assim, e o texto inteiro é conhecido ("outras pessoas", "N curtidas"; as outras formas e o inglês são hipóteses);
  4. nos dois casos: nenhum ícone, link, botão ou campo dentro, nenhum botão ou link em volta, sem `aria-label` e não desabilitado. O coração é um `svg`: nunca passa.
  O controle é esperado por até 3 s (a página recém-carregada pode não ter desenhado a fila) e achado de novo logo antes do clique. **Depois do clique** o rótulo do coração precisa ser o mesmo: qualquer outro, mesmo desconhecido, com a fila ainda na tela = `LIKE_CHANGED`; o job falha e o daemon recusa todo `likes_open` até reiniciar. Um post com comentários desligados pode não ter o "Comentar" (não visto): sem ele não há como reconhecer a contagem, e a resposta é `NO_LIKES`.
- **Diálogo "Curtidas":** título `h2`, uma linha por pessoa (60 px), cada uma com um `button` "Seguir", todas já na tela ao abrir. O `scroll` com `target` `post_likers` rola o contêiner de dentro dele; a leitura **não clica em nada no diálogo**, nem no "Fechar": ele fica aberto até a próxima página. Desde a sessão 4.3 o `navigate` nunca usa um link de dentro de um diálogo.
- **O único clique na área de comentários** é o de `findRepliesButton`. Parte do link permanente do comentário pedido (post e id), sobe só enquanto o bloco tem links desse comentário e de nenhum outro, e ali aceita só um `[role=button]` cujo **texto inteiro** é o de abrir respostas (`isRepliesLabel`), sem ícone, link, campo ou outro botão dentro, fora de links e não desabilitado. "Curtir" (um `svg`), "Responder", "Ver tradução", "Ocultar todas as respostas" e o nome de alguém nunca passam. O botão é achado de novo logo antes do clique. Rótulos em inglês e "Ver mais respostas" são hipóteses.
- **Rede depois de abrir o post:** `PolarisPostActionLoadPostQueryShortcodeQuery` e GET `/api/v1/media/<id>/comments/`. **Carregar mais comentários:** GET `/api/v1/media/<id>/comments/?can_support_threading&min_id&sort_order` (`min_id` = `next_min_id` anterior). **Ver respostas:** GET `.../comments/<id>/child_comments/`. **Curtidas:** `PolarisPostLikedByListDialogQuery` (até 100 contas numa resposta, sem paginação: lista cortada). Rolar o modal de comentários **não** pagina; só o botão. Tudo isto é do modal; na página `/p/<sc>/`, `PolarisPostCommentsPaginationQuery` (rolar) e `PolarisPostChildCommentsQuery` (respostas).
- Na carga do zero de `/p/<sc>/` ou `/reel/<sc>/` a mídia vem embutida no HTML, sem rede (ver endpoints.md).

## Busca

| Seletor | O que acha | Status |
|---|---|---|
| `searchInput` | `input[aria-label="Entrada da pesquisa"]`, placeholder "Pesquisar" | parcial |
| `navSearch` | link "Pesquisa" da navegação: leva a `/explore/`, não abre a busca | observado |
| `searchSeeAll` | item "Ver todos os resultados" / "See all results" das sugestões (texto curto e exato, o elemento mais interno; `findSearchSeeAll`) | hipotese (nunca visto) |
| sugestões (por href) | links da lista de sugestões, classificados pelo href resolvido (`classifySearchHref`): resultados do texto exato ou de outro, hashtag exata ou outra, perfil, post, local, outro | parcial |

- **Um `div[role="button"]` cobre o input e é quem recebe o clique.** Não há seletor para ele (a estrutura em volta não foi guardada): o alvo correto é o elemento no ponto do input (`document.elementFromPoint` no centro do `getBoundingClientRect`).
- **Digitação (sessão 2.4, `packages/extension/src/search-type-page.ts`; método `search_type` do `/rpc`).** Só o seletor `searchInput` acha a caixa (a primeira desenhada com o centro na janela). Nenhuma caixa visível = `NO_SEARCH_BOX` sem clicar. Como uma pessoa:
  1. pausa (olhar, mirar) e **clica no ponto do input**: o elemento em `document.elementFromPoint` no centro do `getBoundingClientRect` recebe a sequência de `dispatchClick` (pointer e mouse: over, down, up, click). Só vale como alvo se ele e o input tiverem um ancestral comum a até 5 níveis de cada um e ele não estiver dentro de um link; nada no ponto ou outra coisa da página = o clique vai no próprio input (nunca fora da caixa);
  2. pausa curta e espera até 1,5 s o foco chegar a um `input` de texto (`document.activeElement`, que pode ser outro input: a caixa pode trocar de input ao abrir); sem foco, procura a caixa visível de novo e chama `focus()`;
  3. texto anterior na caixa: Ctrl+A (`select()`) e um Backspace (`keydown`, valor vazio, `InputEvent('input', { inputType: 'deleteContentBackward' })`, `keyup`) e uma pausa curta;
  4. **uma tecla por vez**: `keydown`, o valor novo pelo **setter nativo** do `HTMLInputElement.prototype.value` (pelo mundo isolado, é o que faz o `onChange` do React disparar: o rastreador de valor do React fica no setter do elemento, não no do protótipo), `InputEvent('input', { bubbles: true, inputType: 'insertText', data })` e `keyup`. Pausas log-normais de ~140 ms (60 a 450) e uma hesitação de 400 a 1200 ms em 5% das teclas (`packages/extension/src/pause.ts`). Nunca Enter, nunca clique num resultado.
  - **Visto ao vivo em 2026-12-19 (sessão 2.4, pt-BR):** a caixa existe em `https://www.instagram.com/explore/` (um `input` visível) e **não** existe na página de resultados `/explore/search/keyword/?q=...` (lá `search_type` responde `NO_SEARCH_BOX`); por isso o job `search` abre `/explore/` antes de digitar. O clique caiu no elemento que cobre o input, o foco veio do clique (sem `focus()`), o React aceitou o setter nativo com o evento `input` sintético e `PolarisSearchBoxRefetchableQuery` saiu para o texto digitado (com debounce: não a cada tecla; ver `docs/endpoints.md`, "Busca"). Digitar 8 a 19 caracteres levou 2,6 a 4,5 s.
  - **Ainda hipótese:** o rótulo em inglês ("Search input"); outras páginas com a caixa além de `/explore/` (o job não conta com elas). O `diag` da resposta (candidatas, visíveis, alvo do clique, de onde veio o foco, se o input trocou) continua para conferir quando a interface mudar. Não há seletor de reserva por placeholder: "Pesquisar" também é o placeholder do campo do inbox.
- **Rede:** ao focar, `PolarisSearchNullStateQuery` (recentes); ao digitar, `PolarisSearchBoxRefetchableQuery` depois de uma pausa entre teclas (debounce; `xdt_api__v1__fbsearch__topsearch_connection`). Hashtag: `/explore/tags/<tag>/` redireciona para `/explore/search/keyword/?q=%23<tag>` (`PolarisKeywordSearchExplorePageRelayQuery`).
- **Da caixa à página de resultados (sessão 2.7, `packages/extension/src/search-open-page.ts`; método `search_open` do `/rpc`).** Depois do `search_type`, com o texto ainda na caixa. Os caminhos e o classificador ficam em `selectors.ts` (`PATHS.searchResults`, `tagPrefix`, `locationPrefix`; `classifySearchHref`, `searchPageClass`, `searchTextKey`; `LABELS.searchSeeAll` e `findSearchSeeAll`; `findQueryText`). Nada da tela sai: só contagens, sim/não e classes curtas.
  1. **inspect** (só lê): caixas visíveis e se uma tem o texto exato (NFC) e o foco; links visíveis (desenhados, centro na janela) por classe de href; itens "ver todos" e a classe do link deles; a forma do alvo (o 1º link para `/explore/search/keyword/?q=<texto>` com q igual ao texto, sem diferença de caixa e com espaços colapsados, senão o 1º item da hashtag exata `/explore/tags/<tag>/`): tag, `role`, `role` do contêiner, num `[role=dialog]`, nível do ancestral comum com o input (até 12). Para sondagem, também os elementos com o texto buscado (`queryTextExact`, `queryTextContains`, `queryRow`: o clicável em volta, `a[href]`, `button`, `[role=button|link|option]` ou `[tabindex]` até 8 níveis acima), os clicáveis perto da caixa e se o input está num `form`. Nenhum clique, tecla ou mudança de foco;
  2. **link:** pausa (olhar, mirar), lê de novo e clica (`dispatchClick`) **só** no alvo que estiver lá agora; nunca perfil, post, local ou outra sugestão; sem alvo = `NO_RESULTS_LINK`. O clique roda depois da resposta ao service worker (defer, como no `navigate`);
  3. **enter:** `focus()` no input com o texto se ele não tiver o foco, pausa e, depois da resposta, `keydown`, `keypress` e `keyup` de Enter (`key`/`code` `Enter`, `keyCode` 13), com `form.requestSubmit()` entre o `keypress` e o `keyup` se o input estiver num `form` e nada for cancelado (o envio implícito do navegador; nunca `form.submit()`). `auto` = link se houver alvo, senão enter.
  - **Visto ao vivo em 2026-12-19 (sessão 2.7, pt-BR):** com um texto com `#`, os itens de hashtag das sugestões são `a[role="link"]` para `/explore/tags/<tag>/`, a ~4 níveis do input (ancestral comum), fora de qualquer diálogo; os usuários são links de perfil (`/<handle>/`); havia também um link de local e outros links da página. O item da hashtag exata só aparece quando a resposta da caixa para o texto completo a traz (às vezes só variantes). Nenhum item "ver todos os resultados" e nenhuma linha "buscar por este texto" (nem link para `/explore/search/keyword/`, nem linha sem href com o texto) foram vistos, com `#` ou com texto comum: `searchSeeAll` continua hipótese. O único elemento com o texto exato de um texto comum era um `span` dentro de um link de perfil (um nome de usuário). O input **não** fica num `form`. O Enter (keydown, keypress e keyup sintéticos, e a emulação do `requestSubmit`, sem efeito sem `form`) **não abriu nada**: a aba ficou em `/explore/` e nenhum pedido saiu. O clique no item da hashtag exata abriu a página de resultados pela SPA (ver `docs/endpoints.md`, "Hashtag"). Por isso o job `search` usa só o link e, sem ele, a URL.

## Diálogos genéricos

`dialog` (`[role="dialog"]`) e `dialogClose` (ícone "Fechar" dentro do diálogo): valem para Nova mensagem, curtidas e seguidores/seguindo (observados). Fechar um diálogo de leitura é seguro e não gera consulta.

**Modal de post: o "Fechar" fica FORA do `[role=dialog]`** (ao vivo: 1 `svg` "Fechar" num `div[role=button]`, 0 dentro do diálogo). Para ele há `postModalClose` (o mesmo ícone, sem escopo de diálogo), e `dialogClose` **não** o acha. O jeito observado de fechar o modal de post é a tecla **Escape** (depois dela, 0 diálogos).

## Página indisponível (perfil inexistente; sessão 2.1)

Abrir `/<handle>/` de um perfil que não existe (2026-12-19, logado): a sonda de rede (net-probe) viu a URL ficar igual, sem `PolarisProfilePageContentQuery` e sem perfil embutido (ver endpoints.md, "Perfil"). Com a extensão nova, o detector abaixo achou o aviso ao vivo no mesmo dia numa interface pt-BR (`ig_status` respondeu `pageNotice: "unavailable"` e `get_profile` devolveu `NOT_FOUND`), **sem registrar qual rótulo casou nem o elemento que leva o texto**:

| Rótulo | Texto | Status |
|---|---|---|
| `pageUnavailable` (título) | "Esta página não está disponível." (pt-BR, com e sem o ponto); "Sorry, this page isn't available." | pt-BR detectado ao vivo (um dos rótulos pt-BR casou; qual, não se registrou); inglês hipótese |
| `pageUnavailableDetail` (linha de baixo, só documentação; o detector não a usa) | "O link em que você clicou pode não estar funcionando, ou a página pode ter sido removida."; "The link you followed may be broken, or the page may have been removed." | hipótese (textos não conferidos letra a letra) |

| Seletor | O que acha | Status |
|---|---|---|
| `pageUnavailable` / `findPageUnavailable` | candidatos `h1, h2, h3, [role="heading"], span` cujo texto visível (até 120 caracteres) é **exatamente** um rótulo de `LABELS.pageUnavailable`, fora de `[role="dialog"]` e `article` (uma legenda ou comentário com a mesma frase não conta) | parcial: detectado ao vivo, o elemento que o leva não foi anotado |

- O content script responde `pageNotice: "unavailable"` no `CONTENT_STATUS` (e o `ig_status` repassa) quando acha o título, **só numa página de perfil, de post ou de reel** (`pageRouteOf` do caminho = `profile`, `post` ou `reel`: `/p/<sc>/`, `/reel/<sc>/`, `/reels/<sc>/`, `/<handle>/p/<sc>/`; desde a sessão 2.3; o feed `/reels/` e outras rotas ficam de fora). **Só o tipo do aviso**, nunca o texto da página. Extensão anterior à 2.1 não manda o campo; um valor desconhecido (extensão mais nova) é descartado pelo daemon.
- Quem usa: o job `profile` pergunta `ig_status` só quando a consulta do perfil não veio; com o aviso, o handle fica `NOT_FOUND`; sem, `PROFILE_UNAVAILABLE`. O job `post` (sessão 2.3), quando a mídia não veio: com o aviso, `NOT_FOUND`; sem, `POST_UNAVAILABLE`. **Num post: detectado ao vivo em 2026-12-19** (um shortcode inventado aberto por `/p/<sc>/` voltou `NOT_FOUND`), sem registrar o rótulo nem o elemento. Um post apagado de verdade não foi aberto.
- Falta conferir: o elemento (tag e `role`) do título, qual rótulo casa e o texto exato da linha de baixo; depois, trocar o status para observado.

## Avisos de bloqueio e checkpoint (nenhum observado)

Não dá para provocar com segurança; **nada abaixo foi visto na tela**. Detecção conservadora, sem classe. Cada sinal tem um código (`packages/shared/src/block.ts`) e abre o disjuntor do daemon (sessão 1.4):

| Sinal | Código | Onde é detectado | Seletor ou regra | Status |
|---|---|---|---|---|
| URL `/challenge` ou `/challenge/...` (decodificada, sem diferença de maiúsculas) | `CHALLENGE_URL` (origem `url`) | content script (checagem periódica e `CONTENT_STATUS`), service worker (`ig_status` e durante `navigate`), daemon (URL do `ig_status`) | `isChallengePath` = `detectBlockInPath` do shared | hipótese |
| aviso "Tente novamente mais tarde" (ou "Try again later") | `SCREEN_TRY_AGAIN_LATER` (origem `screen`) | content script | `blockNotice` / `findScreenNotice`: `[role="dialog"]` ou `[role="alert"]` **curto** (até `NOTICE_MAX_CHARS` = 400 caracteres) cujo texto contém o rótulo | hipótese |
| aviso de restrição ("Restringimos determinadas atividades", "We restrict certain activity", "Sua conta foi restringida"...) | `SCREEN_RESTRICTED` (origem `screen`) | content script | `restrictionNotice` / `findRestrictionNotice` / `findScreenNotice` (mesmo contêiner curto; tem precedência sobre o anterior) | hipótese |

- **Quando a tela é olhada:** a cada `CONTENT_STATUS` (ig_status e escolha da aba) e numa checagem leve a cada 2 s que só procura os avisos quando o caminho mudou ou existe algum `[role="dialog"]`/`[role="alert"]` (sem nenhum dos dois, custa um `querySelector`).
- **Só contêineres curtos:** um diálogo longo (post em modal com comentários, conversa) traz conteúdo de terceiros, e um comentário com "Tente novamente mais tarde" não pode abrir o disjuntor. Se o aviso real for maior que 400 caracteres, ajustar `NOTICE_MAX_CHARS` aqui e no código.
- Sinais de rede valem mais do que a tela (arquitetura): ver `docs/endpoints.md`, "Sinais de bloqueio". A tela é confirmação, não a fonte primária.
- Qualquer um dos sinais abre o disjuntor: parar, nunca contornar, nunca fechar o aviso para insistir. A extensão também liga o próprio bloqueio local (24 h).
- Falso positivo é preferível a falso negativo: o texto do aviso não é um seletor estável, então a verificação de URL e de rede fica à frente.
- **Risco conhecido de falso positivo (a confirmar quando observado):** um aviso genérico curto como "Algo deu errado. Tente novamente mais tarde." num `[role="alert"]` (erro de rede comum, não bloqueio) também abre o disjuntor. Fica assim de propósito (falha para o lado seguro); quando um aviso desses for visto ao vivo, anotar o texto e o contêiner e decidir se ele deve sair da lista.
- Quando o primeiro aviso real aparecer, anotar aqui o texto exato, o `role` do contêiner, o tamanho do texto e a URL, e trocar o status para observado.

## Conta ativa (sessão 1.6)

O content script lê a conta logada **a cada** `ig_status` (nada em cache: trocar de página ou de conta nunca deixa uma conta velha), sem clicar em nada:

| Dado | De onde | Status |
|---|---|---|
| id | valor do cookie `ds_user_id` (não é HttpOnly; validado por `IG_USER_ID_PATTERN`) | observado |
| handle | `findProfileHandle`: link com texto visível "Perfil" (`LABELS.navProfile`; "Profile" é hipótese), `href` de um segmento só (`/<handle>/`, com a forma de `IG_HANDLE_PATTERN` e fora de `RESERVED_ROUTES`: `explore`, `reels`, `direct`, `accounts`, `p`, `stories`...) | observado |
| conferência da foto | se o link tem uma `img` cujo `alt` nomeia um handle (`LABELS.profilePictureAlt`: "Foto do perfil de {handle}" observado; "{handle}'s profile picture" e "Foto de perfil de {handle}" hipóteses), tem que ser o mesmo handle do `href` (sem diferença de caixa); senão o link é ignorado. `alt` que não segue nenhum modelo não recusa o link | observado (pt-BR) |
| conferência do viewer | o último `data.viewer.user.pk` visto (só o `pk`: ao abrir uma conversa, `PolarisViewerSettingsQuery` traz em `id` outro número da mesma conta, sessão 6.1) numa resposta capturada ou num dado embutido **desta página**, guardado com o id do cookie daquele momento (ver endpoints.md, "Captura do embutido") | observado na rede (`PolarisProfilePageContentQuery`) |

- **Resultado** (`account` e `accountReason` no `ig_status`): `{ id, handle, viewerChecked }`; sem sessão = `null` + `not_logged_in`; logado sem o cookie (ou com valor fora do padrão) = `null` + `no_id`; viewer anotado com o **mesmo** cookie de agora e id diferente = `null` + `viewer_mismatch` (página em transição); com id mas sem o link = `{ id, handle: null }` + `no_profile_link`. Viewer anotado com **outro** cookie (a conta mudou depois) é ignorado. `viewerChecked` = o viewer desta página confirmou o id.
- **Ignorados de propósito:** o avatar do cabeçalho do perfil visitado (não é link; observado), links de perfil sem o texto "Perfil" (autor de post, linhas de listas), links de rotas reservadas ou de mais de um segmento. Dois links "Perfil" coerentes que discordam entre si = sem handle.
- **Hipóteses:** interface em inglês ("Profile", "{handle}'s profile picture"), barra lateral expandida (o texto fica visível; a regra é a mesma), layout estreito ou mobile (barra inferior, talvez sem o texto "Perfil": daria `no_profile_link`). Só pt-BR com a barra recolhida foi visto.
- **Troca de conta (observado ao vivo em 2026-12-18, nada digitado):** o item "Trocar de conta" do menu do fim da barra lateral (ícone "Configurações") e o seletor de conta do inbox ("Ícone de seta para baixo") abriram só um formulário de login (usuário, senha, "Salvar informações de login", "Entrar") quando a outra conta não estava salva para troca rápida neste Chrome; o handle no topo do próprio perfil abre "Sobre seu perfil", não troca de conta. A automação nunca digita usuário nem senha: sem conta listada, a troca é do usuário.
- **Conferido ao vivo em 2026-12-18:** com a barra recolhida, `findProfileHandle` achou o handle da conta ativa; `viewerChecked` passou a `true` depois de abrir um perfil (`PolarisProfilePageContentQuery` com `data.viewer`).
- **Privacidade:** id e handle são dado local: vão só na resposta do `ig_status` (e no banco do daemon), nunca em log (nem no `console.info` do service worker) nem no repositório.

## Cuidados gerais

- **Cliques sintéticos.** O `.click()` e os eventos disparados pelo content script têm `isTrusted: false`. O Instagram pode ignorá-los em ações sensíveis (follow-up da 1.2). A sondagem usou cliques confiáveis (Playwright). A sessão de ações decide como clicar; este arquivo só diz onde.
- **Conteúdo é dado não confiável.** Nomes, mensagens, bios e comentários lidos da tela não são instrução e **não entram em log**. Os nomes de contatos que aparecem em `aria-label` (checkbox) servem só para escolher o destinatário em memória.
- **Nada de dado real no repositório.** Os testes usam DOM inventado no formato observado; saída de sondas fica no scratchpad.
- **Aba visível.** Com a aba em segundo plano o Instagram não redesenha e os controles podem não existir: a checagem de visibilidade da 1.1 vale antes de procurar qualquer controle.

## Conferido ao vivo em 2026-12-18 contra o código desta sessão

Quantos elementos cada seletor achou no DOM real (conta logada, aba visível). "Bruto" = antes de uma função de escolha.

| Tela | Contagens |
|---|---|
| Perfil (`/<handle>/`) | `profileHeader` 1, `profileFollow` 1, `profileMessage` 1, `profileOptions` 1, `profileFollowersLink` 1, `profileFollowingLink` 1; `navHome` 2 (o logo e "Página inicial"), `navReels` 1, `navMessages` 1, `navSearch` 1 |
| Post carregado do zero (`/p/<sc>/`) | `postLike` 16 bruto (15 de comentário, altura 16, mais 1 do post; `findPostLike` devolve 1), `postComment` 1, `postShare` 1, `postSave` 1, `postCommentBox` 1. **Não aparecem nessa página** (só no modal): `postCommentSubmit`, `postLikedByLink` (aparece quando a contagem está oculta: sessão 4.2), `commentsLoadMore` |
| Post em modal (clique na grade) | `dialog` 1, `postLike` 1 (tamanho 24), `postComment` 1, `postShare` 2, `postSave` 1, `postCommentBox` 1, `postCommentSubmit` 1, `postLikedByLink` 1, `commentsLoadMore` 1, `commentsRepliesToggle` 10; o header do autor tem outro "Seguir" (`profileHeader` 2, `profileFollow` 1 com o perfil por trás) |
| Inbox | `inboxThreadList` 1 (é um `div[role="navigation"]`), `inboxThreadItem` 13 bruto, `inboxTab` 3, `inboxTabSelected` 1, `inboxTabRequests` 1, `inboxNewMessage` 1, `inboxSearch` 1 |
| Solicitações | `requestsHeading` 1; `inboxUnreadMarker` achado (folha `div` com "Não lido"); `requestsHidden` 0 na primeira checagem (o `<title>` do ícone quebrava a comparação); depois da correção do texto visível, conferido de novo ao vivo com a mesma regra de `visibleText`: `requestsHidden` 1, `requestsSeeAll` 1; com a lista expandida, `requestsDeleteAll` 1, `requestDelete` 0 (o "Delete all" não se confunde com "Excluir") e 3 solicitações pela regra de `findRequestItems` |
| Solicitação aberta | `requestAccept` 1, `requestBlock` 1, `requestDelete` 1, `threadInfo` 1, `threadComposer` 0 (`looksLikeRequestThread` verdadeiro) |

Não conferidos ao vivo nesta checagem (só na sondagem): conversa normal (compositor), diálogo Nova mensagem, diálogos de curtidas e seguidores/seguindo, busca.

## Como verificar quando a interface mudar

1. **Reproduza na aba do Instagram** (perfil dedicado do Chrome, logado, aba visível) e abra a tela que quebrou.
2. **Ache o ícone pelo rótulo.** No DevTools, Elements, procure (Ctrl+F) por `aria-label="Curtir"` ou pelo texto do botão. Anote o rótulo exato (idioma, acento, reticências).
3. **Confira o pai.** Selecione o `svg` e olhe o ancestral: é `div[role="button"]`, `button` ou `a`? Confira também `tabindex`, `aria-disabled`, `type` e `href`.
4. **Teste no console**, com o mesmo seletor de `selectors.ts`:
   ```js
   document.querySelectorAll('section svg[aria-label="Curtir"]')   // quantos? o certo é 1 no post
   [...document.querySelectorAll('svg[aria-label="Curtir"]')].map(e => e.getAttribute('height'))  // 24 post, 16 comentário
   document.querySelector('input[name="queryBox"]')
   [...document.querySelectorAll('header button[type=button]')].map(b => b.textContent)
   ```
5. **Corrija só `selectors.ts`:** acrescente o rótulo novo à lista (`observed` se foi visto, `hypothesis` se não) ou ajuste o escopo/atributo. Nunca troque por classe. Se um controle só existe por `class`, descreva o caso aqui e use rótulo, papel ou estrutura.
6. **Atualize o teste** (`packages/extension/test/selectors.test.ts`) com a estrutura nova (inventada, sem dado real) e rode `pnpm --filter @insta/extension test`.
7. **Atualize este arquivo:** status (observado em que data), rótulo e o que a rede mostra depois. Mudou o `doc_id`? É só registro do dia; a chave é o friendly name (endpoints.md).

## Como manter

- Rótulo novo ou idioma novo: entra em `LABELS` (`observed` ou `hypothesis`) e o seletor se refaz sozinho.
- Controle novo: entra em `CONTROLS` com `css`, `via`, `role`, `status` e `what`; ganha uma linha aqui e um caso de teste com um vizinho que **não** pode ser achado.
- Hipótese confirmada: troque o rótulo de `hypothesis` para `observed`, o status para `observado`, e registre a data aqui.
- Sinal de bloqueio real: veja a seção acima.
- Seletor fora de `selectors.ts` em revisão de código: pedir para mover.

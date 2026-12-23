---
status: review
priority: P2
estimate: S
depends_on: [session-3.5]
---
# Sessão 3.6 — Mínimo de views pelo tamanho das contas

## Objetivo
Numa run de contas pequenas, o mínimo absoluto para um post se destacar acompanha o tamanho das contas: o diretor do /viral escolhe os tamanhos de conta da run no brief, o score usa o mínimo de cada tamanho, e o padrão de 50 mil views continua quando o brief não diz nada; --min-views segue valendo para o agente ajustar.

## Contexto
Na validação da sessão 3.5, com o mínimo padrão de 50 mil views nenhum reel fora da grade foi selecionado numa run de freelancers que fazem sites (contas pequenas); com 40 mil, 2 foram. Decisão do usuário (23/12/2026): para perfis pequenos o mínimo pode ser menor; o padrão pode continuar, mas o agente pode mudar o parâmetro ou escolher o tamanho das contas que quer. Mudança no pipeline do video-script aprovada pelo usuário. Ler `../video-script/config.json` (scoring.tiers e selection), `../video-script/scripts/score.py`, `../video-script/.claude/skills/viral/SKILL.md`, `../video-script/.claude/agents/vf-scout.md` e o registro da sessão 3.5.

## Tarefas
- [x] **T1 — Mínimo por tamanho de conta.** config.json ganha mínimos de views e de engajamento por tamanho (micro, small, mid, large, pelas faixas de scoring.tiers); score.py usa o mínimo do tamanho de cada conta quando o brief tem a linha Account sizes; sem ela, 50 mil e 1.500 como hoje; --min-views e --min-engagement continuam acima de tudo.
- [x] **T2 — Brief e agentes.** Skill viral e vf-scout: o diretor escolhe os tamanhos de conta da run pelo pedido e escreve a linha Account sizes no brief; o scout procura contas desses tamanhos; o diretor pode passar --min-views e diz por quê.
- [x] **T3 — Validação sem reler contas.** Na cópia 2026-12-22-web-freelancers-large-hidden-reels, com Account sizes micro e small no brief: pontuar de novo, contar selecionados (com os reels fora da grade) e rodar check_run e status; nenhuma leitura do Instagram.

## Detalhes
### T1 — Mínimo por tamanho de conta
- Proposta de partida (o subcoordenador pode calibrar pela run de validação e diz por quê): views micro 3.000, small 10.000, mid 30.000, large 50.000; engajamento micro 100, small 300, mid 800, large 1.500.
- O tamanho de cada conta vem da média dela (scoring.tiers), como o score já calcula.
### T3 — Validação sem reler contas
- Numa cópia nova dessa run ou na própria cópia; a run original não muda.

## Fora do escopo
- Ler o Instagram de novo.
- Modos de TikTok, LinkedIn e X.

## Pronto quando
- `py_compile` e `check_run.py` ok; sem a linha Account sizes, a seleção da run original sai igual à de antes.
- Na cópia, com Account sizes micro e small, o score seleciona hits de contas pequenas (com reels fora da grade quando passam do mínimo do tamanho).

## Registro da sessão
<!-- Adicionado pelo Claude ao fim da sessão: data, o que foi feito, decisões, próximos passos. -->

### 2026-12-22 — Claude (subcoordenador)

Sessão feita pelo subcoordenador (execução autônoma), para revisão do coordenador. Nada commitado nem enviado em nenhum dos dois repositórios. Todo o código está no video-script (editado no lugar, sobre o HEAD 3f4fcaf).

#### O que foi feito
- **T1:** `config.json` ganha `selection.min_outlier_by_size` (views e engagement por micro, small, mid, large) e o `_doc` explica a regra e a calibração. `score.py` lê a linha opcional `**Account sizes:** micro, small` do brief (tamanhos listados um a um, separados por vírgula; `all` = todos; texto depois de `(` é comentário; palavra desconhecida gera aviso; linha vazia não lê a linha seguinte). Uma conta cujo tier (o mesmo que o score já calcula pela média dela, por métrica) está na linha usa o mínimo do seu tamanho; contas de outros tamanhos e sem tier (views/seguidores) ficam com 50 mil views e 1.500 curtidas+comentários. `--min-views` e `--min-engagement` continuam acima de tudo, cada um na sua métrica. Uma linha nova no stdout diz o mínimo usado (e a origem: config ou flag) e, com a linha, quantos outliers saíram de cada tamanho. status.py, check_run.py e render.py não mostram o mínimo, então não mudaram.
- **T2:** skill viral: valor `sizes` no passo 0 (o diretor escolhe os tamanhos pelo pedido, escreve a linha no brief, pode passar `--min-views`/`--min-engagement` e escreve o valor e o porquê nas notas da run e no relatório), a linha entra na lista do brief e o scout a recebe. vf-scout: procura sobretudo contas dos tamanhos da linha (dica de tamanho no prescreen pela mediana de curtidas+comentários do grid, porque o prescreen não traz views), lê a linha no passo do score e só passa `--min-views` quando o diretor pedir. CLAUDE.md do video-script cita a linha.
- **T3:** validação sem nenhuma leitura do Instagram (daemon não iniciado), na cópia nova `runs/2026-12-22-web-freelancers-large-account-sizes` (cópia da `-hidden-reels` com a linha `micro, small` no brief e uma nota). Score, aggregate e render refeitos.

#### Mínimos escolhidos e por quê
- Views: micro 3.000, small 10.000, mid 30.000, large 50.000 (os da proposta). Engajamento: micro 100, small 300, mid 800, large 1.500 (os da proposta).
- Na run de validação, micro 3.000 (igual ao peer.min_views) mantém 68 dos 78 hits de contas micro (11 de 15 contas); small 10.000 (a borda de cima do tier small) mantém 59 de 68; mid 30.000 é 3x a borda de baixo do tier mid; large fica no padrão. O engajamento segue a razão do padrão (cerca de 33 views por curtida+comentário); a run é só de reels, então ele não foi calibrado.
- Nesta run, o mínimo de cada tamanho não decide a seleção: o pool de candidatos passa de 64 para 177, mas o teto de 40 outliers põe o corte em 17,1x, e nenhum hit micro abaixo de 3.000 views nem small abaixo de 10.000 chega perto disso (o máximo possível com o suavizador é cerca de 6x). Baixar o micro para 2.000 não mudaria nada aqui, então mantive a proposta.

#### Medições
- **Sem a linha, seleção igual à de antes:** `score.py` do HEAD e o novo, rodados em cópias descartáveis, deram `selection.json` e `scores.json` byte a byte iguais em 8 runs: a original, a hidden-reels com `--min-views 40000`, 2 de carrosséis, 2 de LinkedIn e 2 de X. A seleção da original (74 itens) é igual à salva nela: mesmos ids, papéis e notas; a salva só não tem o campo `date_estimated` da 3.5. Com a linha (todos os tamanhos), LinkedIn, X e a run com `--min-views 40000` ficaram idênticos (a linha é ignorada ou sobreposta), e os carrosséis usaram os mínimos de engajamento por tamanho.
- **Com micro e small, na cópia:** 80 selecionados (40 outliers, 30 de contraste, 10 pares micro; antes eram 74, com 24 de contraste). Outliers por tamanho: micro 8, small 19, mid 8, sem tier 5 (antes 5, 21, 8, 6). Contas com outlier: micro 5 (antes 3), small 7 (antes 6). Hits de contas pequenas: 27 dos 40 outliers, mais os 10 pares. Em relação à original, 17 entram e 11 saem.
- **Reels fora da grade:** dos 239 reels da run sem data antes da 3.5, 9 passam o mínimo do seu tamanho com nota de 3x ou mais. 2 são small (45,7 mil e 49,9 mil views, notas 16,25 e 17,69, já com data real porque a 3.5 os baixou) e 7 são micro, com data estimada (3,3 mil a 6,7 mil views, notas 3,2 a 5,9). Foi selecionado 1, o small de 17,69x. O outro small ficou 0,9 abaixo do corte de 17,1x, e os 7 micro ficaram longe dele. O status mostra 0 selecionados com data estimada, porque o selecionado já tem a data real.
- `py_compile` ok em score, status, check_run, render, fetch, download e common; o JSON do config é válido. O teste do leitor da linha cobre vírgula, "e"/"and", comentário, `all`, palavra desconhecida, linha vazia e brief ausente.
- `status.py` na cópia: 80 selecionados, 66 com prep e análise, 14 a analisar. `check_run.py` na cópia: 14 erros (breakdown faltando nos 14 selecionados novos, que não foram baixados nem analisados porque a validação não lê o Instagram) e 1 aviso (sem entrada no run-learnings), o mesmo tipo de falha da cópia da 3.5. `check_run.py` na original: 0 erros, 0 avisos.
- A run original não mudou (sha256 dos 27 arquivos conferido antes e depois). A cópia hidden-reels e a library não mudaram. `data/apify-spend.jsonl` ficou com o mesmo sha256 (f7cced60…9636). As cópias descartáveis foram apagadas.

#### Revisão independente
- Um subagente revisor (Opus, só leitura) reproduziu a identidade byte a byte em 6 runs e não achou erro na lógica. Corrigi os 3 pontos menores que ele apontou: uma linha vazia lia a linha seguinte; a origem do mínimo era mostrada errada quando só uma das flags era passada; a skill não dizia que não há faixas como "micro a small". Também troquei as contagens do `_doc` por "cerca de 9 em 10" (ele contou 58/67 no small porque tirou os posts novos). Depois das correções, conferi de novo a identidade e a seleção da cópia (igual).

#### Decisões e desvios
- A linha só muda o mínimo dos tamanhos listados. Uma conta de outro tamanho que apareça na run continua precisando de 50 mil views, que é o caminho mais conservador. Para baixar tudo, o diretor lista todos os tamanhos ou passa `--min-views`.
- TikTok usa o mesmo código do Instagram, então a linha vale para ele também. LinkedIn e X ficam como estavam (o score imprime uma nota se a linha estiver no brief).
- Validação numa cópia nova, para não mudar a evidência da 3.5 na cópia hidden-reels. Os 14 selecionados novos não foram baixados (isso custaria page views).

#### Em aberto (sugestões de mudança no pipeline, não feitas)
- Com muitos candidatos, quem decide a seleção é o teto de 40 outliers, não o mínimo. Numa run de contas pequenas, os hits micro de 3x a 6x nunca entram como outlier; entram só como pares (até 10). Se o usuário quiser mais hits micro, o caminho seria um teto por tamanho ou mais vagas de par, não um mínimo menor.
- Os mínimos de engajamento (carrosséis) não foram calibrados com dados.
- O aviso do run-learnings sobre peer.min_views fixo em 3.000 para contas muito pequenas continua aberto.

#### Para o usuário
- No video-script ficam sem commit: `config.json`, `scripts/score.py`, `CLAUDE.md`, `.claude/skills/viral/SKILL.md`, `.claude/agents/vf-scout.md` e a cópia `runs/2026-12-22-web-freelancers-large-account-sizes/`. Nela, os 14 selecionados novos não foram analisados (o check_run falha por isso), e patterns.json, topics.json e apply.json são os da run de origem.
- Uso: no brief, `**Account sizes:** micro, small`. Sem a linha, nada muda.

### 2026-12-22 — Claude (coordenador)

#### Revisão do coordenador (execução autônoma)
- Conferi eu mesmo: py_compile do score.py e config.json válido; numa cópia descartável da run original, o score.py novo sem a linha Account sizes deu a mesma seleção da salva (74 de 74 com os mesmos ids, papéis e notas); check_run.py da original: 0 erros, 0 avisos; data/apify-spend.jsonl com o mesmo hash (f7cced60...); a biblioteca não mudou.
- Mínimos aceitos como propostos (views micro 3.000, small 10.000, mid 30.000, large 50.000). Fica para o usuário: o teto de 40 outliers decide a seleção nas runs grandes, então hits micro de 3x a 6x só entram como pares (teto por tamanho ou mais vagas de pares seria outra decisão de pipeline).
- Aceita; fica em review para o usuário. Commits nos dois repositórios e push, como o usuário pediu para este trabalho.

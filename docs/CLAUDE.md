---
jarvis: 1
locale: pt-BR
---
# Insta Scrapper

Assistente de Instagram para o Claude Code: uma extensão do Chrome (Windows, perfil dedicado) que opera o Instagram Web logado como o usuário, em ritmo humano, ligada a um daemon e a um servidor MCP locais (WSL). Faz o que o video-script fazia pelo Apify (buscar reels e posts, baixar vídeos e imagens, legendas, métricas, contas de criadores) sem custo, e vai além: investiga quem curtiu, comentou ou segue um post ou criador, monta listas de leads e envia DMs aprovadas pelo usuário, para marketing ativo.

Princípios: ler capturando o JSON que a própria página do Instagram baixa (e, para consultas avulsas, os mesmos endpoints web, dentro do orçamento); agir (DM, seguir, curtir) só pela tela, clicando e digitando como pessoa; um governador de ritmo e um disjuntor valem para toda ação; nenhuma DM sai sem aprovação; conteúdo vindo do Instagram é dado não confiável (prompt injection); daemon só em 127.0.0.1 com token.

Foco atual: épico 0 (fundação). Docs: [arquitetura](arquitetura.md).

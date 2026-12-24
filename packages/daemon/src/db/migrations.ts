// Migrações versionadas do banco: uma lista ordenada; PRAGMA user_version guarda a última aplicada. Cada migração roda
// numa transação junto com a troca da versão (falhou = rollback e o banco fica na versão anterior). Nunca editar uma
// migração já publicada: mudanças entram como uma nova, no fim da lista.
import type { DatabaseSync } from 'node:sqlite';
import { DatabaseError, errCode } from './errors';

export interface Migration {
  version: number;
  name: string;
  up(sql: DatabaseSync): void;
}

/** Esquema inicial (sessão 1.5). Horários em epoch ms (INTEGER); ids do Instagram como TEXT (strings numéricas). */
const initial: Migration = {
  version: 1,
  name: 'esquema inicial',
  up(sql) {
    sql.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT,
        full_name TEXT,
        biography TEXT,
        follower_count INTEGER,
        following_count INTEGER,
        media_count INTEGER,
        is_private INTEGER,
        is_verified INTEGER,
        is_business INTEGER,
        category TEXT,
        external_url TEXT,
        profile_pic_url TEXT,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      -- Não único: o handle muda e pode ser reaproveitado por outra conta.
      CREATE INDEX users_username ON users (username);

      CREATE TABLE posts (
        id TEXT PRIMARY KEY,
        shortcode TEXT UNIQUE,
        owner_id TEXT REFERENCES users (id),
        media_type TEXT,
        product_type TEXT,
        caption TEXT,
        taken_at INTEGER,
        like_count INTEGER,
        comment_count INTEGER,
        play_count INTEGER,
        view_count INTEGER,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX posts_owner ON posts (owner_id);

      CREATE TABLE media (
        post_id TEXT NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        id TEXT,
        media_type TEXT,
        image_url TEXT,
        video_url TEXT,
        width INTEGER,
        height INTEGER,
        duration_s REAL,
        PRIMARY KEY (post_id, position)
      ) STRICT;

      CREATE TABLE edges (
        kind TEXT NOT NULL CHECK (kind IN ('liked', 'commented', 'follows')),
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        source_job_id TEXT,
        PRIMARY KEY (kind, src_id, dst_id)
      ) STRICT;
      CREATE INDEX edges_dst ON edges (kind, dst_id);

      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'paused', 'done', 'failed', 'cancelled')),
        params TEXT NOT NULL,
        cursor TEXT,
        progress TEXT,
        summary TEXT,
        pause_reason TEXT,
        error_code TEXT,
        retry_at INTEGER,
        result_path TEXT,
        rev INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      ) STRICT;
      CREATE INDEX jobs_status ON jobs (status, created_at);

      CREATE TABLE job_items (
        job_id TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('user', 'post', 'edge')),
        ref_id TEXT NOT NULL,
        PRIMARY KEY (job_id, seq)
      ) STRICT;

      -- Espelho indexado do JSONL de auditoria (a fonte continua sendo o JSONL): as mesmas linhas da lista branca.
      CREATE TABLE audit (
        id INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        event TEXT NOT NULL,
        class TEXT,
        target TEXT,
        result TEXT,
        code TEXT,
        source TEXT,
        grant_id TEXT,
        job_id TEXT,
        waited_ms INTEGER,
        retry_at INTEGER,
        closes_at INTEGER
      ) STRICT;
      CREATE INDEX audit_ts ON audit (ts);
      CREATE INDEX audit_job ON audit (job_id);
      CREATE INDEX audit_class ON audit (class, ts);
    `);
  },
};

/**
 * Conta ativa (sessão 1.6): a tabela accounts (as contas do Instagram logadas no Chrome do usuário que já rodaram um job;
 * id = ds_user_id, username = o handle lido na barra lateral), a conta de cada job (jobs.account_id) e a proveniência dos
 * dados (read_by em users, posts e edges: a conta que leu a linha por último). Handle e id da conta são dado local: só
 * aqui e na resposta das tools, nunca em log nem na auditoria. Linhas de antes desta migração ficam com null.
 */
const accounts: Migration = {
  version: 2,
  name: 'conta ativa',
  up(sql) {
    sql.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        username TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      ) STRICT;
      ALTER TABLE jobs ADD COLUMN account_id TEXT REFERENCES accounts (id);
      ALTER TABLE users ADD COLUMN read_by TEXT REFERENCES accounts (id);
      ALTER TABLE posts ADD COLUMN read_by TEXT REFERENCES accounts (id);
      ALTER TABLE edges ADD COLUMN read_by TEXT REFERENCES accounts (id);
    `);
  },
};

/**
 * Perfil de uma conta (sessão 2.1): users.profile_read_at (epoch ms da última leitura completa do perfil: a data da coleta)
 * e profile_lookups, o resultado da última consulta de cada handle (em minúsculas). code null = perfil lido; senão PRIVATE
 * (lido, sem posts), NOT_FOUND ou PROFILE_UNAVAILABLE (user_id null). read_by = a conta que leu (como em users).
 */
const profiles: Migration = {
  version: 3,
  name: 'perfil de uma conta',
  up(sql) {
    sql.exec(`
      ALTER TABLE users ADD COLUMN profile_read_at INTEGER;
      CREATE TABLE profile_lookups (
        handle TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users (id),
        code TEXT,
        read_at INTEGER NOT NULL,
        job_id TEXT,
        read_by TEXT REFERENCES accounts (id)
      ) STRICT;
    `);
  },
};

/**
 * Posts de uma conta (sessão 2.2): os campos do Post que o map_ig do video-script usa e que a v1 não guardava. hashtags e
 * mentions = JSON array de strings (extraídas da legenda); music = JSON { title, artist, audioId, original }; is_pinned e
 * is_paid_partnership = 0/1; video_duration em segundos. Linhas de antes desta migração ficam com null (desconhecido).
 */
const postFields: Migration = {
  version: 4,
  name: 'posts de uma conta',
  up(sql) {
    sql.exec(`
      ALTER TABLE posts ADD COLUMN hashtags TEXT;
      ALTER TABLE posts ADD COLUMN mentions TEXT;
      ALTER TABLE posts ADD COLUMN video_duration REAL;
      ALTER TABLE posts ADD COLUMN music TEXT;
      ALTER TABLE posts ADD COLUMN is_pinned INTEGER;
      ALTER TABLE posts ADD COLUMN is_paid_partnership INTEGER;
      ALTER TABLE posts ADD COLUMN combined_view_count INTEGER;
      ALTER TABLE posts ADD COLUMN reshare_count INTEGER;
      ALTER TABLE posts ADD COLUMN carousel_count INTEGER;
    `);
  },
};

/**
 * Post avulso (sessão 2.3): post_lookups, o resultado da última consulta de cada shortcode por get_post (code null = lido,
 * com post_id; NOT_FOUND ou POST_UNAVAILABLE, sem post; comments_read 0/1 = a primeira página de comentários veio nessa
 * consulta), e comments, os comentários lidos (primeiro nível por enquanto: parent_id null; a paginação e as respostas são da
 * sessão 4.1). Em posts, location = JSON { id, name } e coauthor_ids = JSON array dos ids dos coautores (gravados em users).
 * Textos de comentário são conteúdo do Instagram (dado não confiável): só aqui e na resposta das tools, nunca em log.
 */
const postLookups: Migration = {
  version: 5,
  name: 'post avulso',
  up(sql) {
    sql.exec(`
      ALTER TABLE posts ADD COLUMN location TEXT;
      ALTER TABLE posts ADD COLUMN coauthor_ids TEXT;
      CREATE TABLE post_lookups (
        shortcode TEXT PRIMARY KEY,
        post_id TEXT REFERENCES posts (id),
        code TEXT,
        read_at INTEGER NOT NULL,
        job_id TEXT,
        read_by TEXT REFERENCES accounts (id),
        comments_read INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE comments (
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users (id),
        parent_id TEXT,
        text TEXT,
        created_at INTEGER,
        like_count INTEGER,
        child_comment_count INTEGER,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        read_by TEXT REFERENCES accounts (id)
      ) STRICT;
      CREATE INDEX comments_post ON comments (post_id);
    `);
  },
};

/**
 * Busca (sessão 2.4): searches, uma linha por busca (id = o id do job que a fez), com o tipo, o texto normalizado (dado do
 * usuário: só no banco e na resposta da tool), o kind (null em accounts), o limit pedido (result_limit: LIMIT é palavra
 * reservada do SQL), horários, a parada e o código, quantas mídias ou entradas foram vistas antes do filtro (seen), quantos
 * resultados (result_count), se a hashtag existe (tag_found 0/1, só hashtag) e a conta que leu; e search_results, os
 * resultados em ordem (position 1, 2, ...): um usuário (user_id, com os seguidores aproximados que a caixa mostrou), uma
 * hashtag (nome e media_count) ou uma mídia (post_id). Usuários e posts ficam em users e posts (users.follower_count nunca
 * recebe a aproximação).
 */
const busca: Migration = {
  version: 6,
  name: 'busca',
  up(sql) {
    sql.exec(`
      CREATE TABLE searches (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('accounts', 'hashtag', 'keyword')),
        query TEXT NOT NULL,
        kind TEXT CHECK (kind IN ('reels', 'posts')),
        result_limit INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        code TEXT,
        stop TEXT,
        seen INTEGER NOT NULL DEFAULT 0,
        result_count INTEGER NOT NULL DEFAULT 0,
        tag_found INTEGER,
        read_by TEXT REFERENCES accounts (id)
      ) STRICT;
      CREATE INDEX searches_query ON searches (type, query, kind, started_at);
      CREATE TABLE search_results (
        search_id TEXT NOT NULL REFERENCES searches (id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        item_type TEXT NOT NULL CHECK (item_type IN ('user', 'hashtag', 'post')),
        user_id TEXT REFERENCES users (id),
        post_id TEXT REFERENCES posts (id),
        hashtag TEXT,
        media_count INTEGER,
        followers_approx INTEGER,
        PRIMARY KEY (search_id, position)
      ) STRICT;
    `);
  },
};

/**
 * Views de reels (sessão 2.5): posts.views_read_at, quando uma leitura trouxe play_count ou view_count (epoch ms). Sem
 * backfill: as linhas de antes ficam com null (data desconhecida). Uma leitura sem views nunca apaga (upsertPost).
 */
const viewsDeReels: Migration = {
  version: 7,
  name: 'views de reels',
  up(sql) {
    sql.exec('ALTER TABLE posts ADD COLUMN views_read_at INTEGER;');
  },
};

/**
 * Download de mídia (sessão 3.1): media.dash_video_url e media.dash_audio_url (a maior representação de vídeo e a de áudio
 * do manifesto DASH, para juntar quando não há progressiva ou ela veio sem áudio) e posts.has_audio (0/1, o has_audio do
 * Instagram). Como as outras colunas, null nunca apaga (COALESCE no upsert). Linhas de antes ficam com null (desconhecido).
 */
const downloadDeMidia: Migration = {
  version: 8,
  name: 'download de mídia',
  up(sql) {
    sql.exec(`
      ALTER TABLE media ADD COLUMN dash_video_url TEXT;
      ALTER TABLE media ADD COLUMN dash_audio_url TEXT;
      ALTER TABLE posts ADD COLUMN has_audio INTEGER;
    `);
  },
};

/**
 * Contas parecidas e marcações (sessão 4.4): edges aceita kind suggested (perfil → conta sugerida) e tagged (usuário → post em que
 * foi marcado) e ganha position (o lugar na lista de sugeridas). O CHECK de kind não muda com ALTER TABLE: a tabela é refeita com
 * as mesmas linhas (nenhuma outra tabela aponta para ela).
 */
const parecidasEMarcacoes: Migration = {
  version: 9,
  name: 'contas parecidas e marcações',
  up(sql) {
    sql.exec(`
      CREATE TABLE edges_new (
        kind TEXT NOT NULL CHECK (kind IN ('liked', 'commented', 'follows', 'suggested', 'tagged')),
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        source_job_id TEXT,
        read_by TEXT REFERENCES accounts (id),
        position INTEGER,
        PRIMARY KEY (kind, src_id, dst_id)
      ) STRICT;
      INSERT INTO edges_new (kind, src_id, dst_id, first_seen_at, last_seen_at, source_job_id, read_by)
        SELECT kind, src_id, dst_id, first_seen_at, last_seen_at, source_job_id, read_by FROM edges;
      DROP TABLE edges;
      ALTER TABLE edges_new RENAME TO edges;
      CREATE INDEX edges_dst ON edges (kind, dst_id);
    `);
  },
};

/**
 * Comentários (sessão 4.1): job_comments, os comentários e respostas que cada job leu, na ordem (seq). É o resultado de um job
 * 'comments' ou 'audience' (as pessoas saem de comments.user_id); as linhas de comments são do post, de qualquer leitura.
 */
const comentariosDeJobs: Migration = {
  version: 10,
  name: 'comentários de jobs',
  up(sql) {
    sql.exec(`
      CREATE TABLE job_comments (
        job_id TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
        comment_id TEXT NOT NULL REFERENCES comments (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        PRIMARY KEY (job_id, comment_id)
      ) STRICT;
      CREATE INDEX job_comments_seq ON job_comments (job_id, seq);
    `);
  },
};

/**
 * Enriquecimento e filtros (sessão 4.5): users.account_type (o inteiro do Instagram; linhas de antes ficam com null) e as listas que um
 * filtro salva: people_lists (de onde vieram as pessoas, os filtros e as contagens, em JSON) e people_list_items (quem passou, na
 * ordem, com a nota e de onde veio cada ponto). Só ids e termos da config do usuário: nome e bio ficam em users.
 */
const listasDePessoas: Migration = {
  version: 11,
  name: 'listas de pessoas',
  up(sql) {
    sql.exec(`
      ALTER TABLE users ADD COLUMN account_type INTEGER;
      CREATE TABLE people_lists (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        origin TEXT NOT NULL,
        criteria TEXT NOT NULL,
        counts TEXT NOT NULL
      ) STRICT;
      CREATE TABLE people_list_items (
        list_id TEXT NOT NULL REFERENCES people_lists (id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        user_id TEXT NOT NULL REFERENCES users (id),
        score TEXT,
        PRIMARY KEY (list_id, position)
      ) STRICT;
    `);
  },
};

/** Migração 12 (sessão 4.3): audit.people, quantas pessoas de uma lista de seguidores ou de seguindo uma resposta trouxe (evento people_read). */
const pessoasNaAuditoria: Migration = {
  version: 12,
  name: 'pessoas-na-auditoria',
  up: (sql) => sql.exec("ALTER TABLE audit ADD COLUMN people INTEGER; CREATE INDEX audit_people ON audit (ts) WHERE event = 'people_read';"),
};

/**
 * Leads (sessão 5.1). leads: uma linha por pessoa (user_id = users.id); updated_at = a última atividade nela (origem, lista, etiqueta, nota
 * ou status). lead_sources: de onde veio; target_id = o post (commented, liked), o criador (follower, following, suggested) ou '' (manual).
 * lists e lead_lists: as listas nomeadas (key = o nome em minúsculas). lead_status_history: cada mudança com data e motivo.
 * suppressions: quem nunca recebe DM, lead ou não; person = o id do Instagram, ou '@handle' enquanto o id não é conhecido. Não aponta para
 * users de propósito: sobrevive à retenção, só com quem, por que e quando. lead_past_contacts: quem já foi contatado e a retenção apagou
 * (só o id, até onde o contato foi e se estava descartado), para um novo cadastro não passar por alguém nunca contatado. Os índices do fim são
 * das colunas que apontam para users, posts e comments: sem eles, cada linha apagada percorreria as tabelas inteiras.
 */
const leads: Migration = {
  version: 13,
  name: 'leads',
  up(sql) {
    sql.exec(`
      CREATE TABLE leads (
        user_id TEXT PRIMARY KEY REFERENCES users (id),
        status TEXT NOT NULL CHECK (status IN ('novo', 'qualificado', 'aprovado', 'contatado', 'respondeu', 'convertido', 'descartado')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX leads_status ON leads (status, updated_at);
      CREATE TABLE lead_sources (
        lead_id TEXT NOT NULL REFERENCES leads (user_id) ON DELETE CASCADE,
        interaction TEXT NOT NULL,
        target_id TEXT NOT NULL,
        job_id TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (lead_id, interaction, target_id)
      ) STRICT;
      CREATE TABLE lists (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE lead_lists (
        list_id INTEGER NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
        lead_id TEXT NOT NULL REFERENCES leads (user_id) ON DELETE CASCADE,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (list_id, lead_id)
      ) STRICT;
      CREATE INDEX lead_lists_lead ON lead_lists (lead_id);
      CREATE TABLE lead_tags (
        lead_id TEXT NOT NULL REFERENCES leads (user_id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (lead_id, tag)
      ) STRICT;
      CREATE INDEX lead_tags_tag ON lead_tags (tag);
      CREATE TABLE lead_notes (
        id INTEGER PRIMARY KEY,
        lead_id TEXT NOT NULL REFERENCES leads (user_id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX lead_notes_lead ON lead_notes (lead_id);
      CREATE TABLE lead_status_history (
        id INTEGER PRIMARY KEY,
        lead_id TEXT NOT NULL REFERENCES leads (user_id) ON DELETE CASCADE,
        from_status TEXT,
        to_status TEXT NOT NULL,
        reason TEXT NOT NULL,
        correction INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX lead_status_history_lead ON lead_status_history (lead_id, id);
      CREATE TABLE suppressions (
        person TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('opt_out', 'declined', 'blocked', 'customer')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (person, reason)
      ) STRICT;
      CREATE TABLE lead_past_contacts (
        user_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('contatado', 'respondeu', 'convertido')),
        discarded INTEGER NOT NULL,
        at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX comments_user ON comments (user_id);
      CREATE INDEX job_comments_comment ON job_comments (comment_id);
      CREATE INDEX profile_lookups_user ON profile_lookups (user_id);
      CREATE INDEX post_lookups_post ON post_lookups (post_id);
      CREATE INDEX search_results_user ON search_results (user_id);
      CREATE INDEX search_results_post ON search_results (post_id);
      CREATE INDEX people_list_items_user ON people_list_items (user_id);
    `);
  },
};

/**
 * Mensagens a enviar (sessão 6.1). messages: cada DM (user_id e handle de quem recebe) ou comentário (shortcode; user_id = quem publicou, quando se
 * sabe). Nada aponta para users nem leads: a retenção apaga os textos sem esbarrar nas chaves. text_hash: o texto sem diferença de caixa nem de
 * espaços, em sha256; fica depois da retenção, para ninguém receber o mesmo texto duas vezes. message_approvals: cada aprovação, com quem
 * aprovou, quando, e o texto e a pessoa como eram; só vale enquanto forem iguais aos da mensagem e revoked_at for null.
 */
const mensagens: Migration = {
  version: 14,
  name: 'mensagens',
  up(sql) {
    sql.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('dm', 'comment')),
        user_id TEXT,
        handle TEXT,
        shortcode TEXT,
        text TEXT,
        text_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'sending', 'sent', 'failed', 'uncertain', 'cancelled')),
        code TEXT,
        confirmed_by TEXT CHECK (confirmed_by IN ('both', 'network', 'user')),
        class TEXT,
        account_id TEXT,
        thread_id TEXT,
        remote_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        sending_at INTEGER,
        sent_at INTEGER,
        CHECK ((kind = 'dm' AND user_id IS NOT NULL AND shortcode IS NULL) OR (kind = 'comment' AND shortcode IS NOT NULL))
      ) STRICT;
      CREATE INDEX messages_user ON messages (user_id, status);
      CREATE INDEX messages_status ON messages (status, updated_at);
      CREATE TABLE message_approvals (
        id INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
        user_id TEXT,
        text TEXT,
        approved_by TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        revoked_at INTEGER
      ) STRICT;
      CREATE INDEX message_approvals_message ON message_approvals (message_id, id);
    `);
  },
};

/**
 * Campanhas (sessão 6.2). campaigns: o texto-base, a conta de que sai (accounts.id), o prazo e next_at, antes de quando nenhuma campanha envia. key = o
 * nome em minúsculas. campaign_entries: um lead da campanha (só o id, sem apontar para leads nem users: a retenção não esbarra) e a mensagem dele;
 * code = pulado sem ter mensagem; job_id = o único job que pode enviá-la agora; text_key = o hash do que sobra do texto sem o nome da pessoa, para dois
 * leads não receberem a mesma. campaign_reviews: o que foi mostrado para aprovar, só com hashes. Os dois saem junto com a mensagem.
 * message_approvals.via: por onde o usuário aprovou; null = de antes desta versão.
 */
const campanhas: Migration = {
  version: 15,
  name: 'campanhas',
  up(sql) {
    sql.exec(`
      CREATE TABLE campaigns (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        base_text TEXT NOT NULL,
        account_id TEXT NOT NULL,
        warmup TEXT NOT NULL CHECK (warmup IN ('none', 'like', 'follow')),
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done')),
        code TEXT,
        deadline INTEGER NOT NULL,
        next_at INTEGER,
        fails INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE campaign_entries (
        id INTEGER PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'first' CHECK (kind IN ('first', 'follow_up')),
        message_id TEXT UNIQUE REFERENCES messages (id) ON DELETE CASCADE,
        text_key TEXT,
        code TEXT,
        job_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        warmup TEXT,
        warm_job_id TEXT,
        warmed_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (campaign_id, user_id, kind)
      ) STRICT;
      CREATE INDEX campaign_entries_user ON campaign_entries (user_id);
      CREATE INDEX campaign_entries_key ON campaign_entries (text_key);
      CREATE TABLE campaign_reviews (
        review TEXT NOT NULL,
        message_id TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
        campaign_id TEXT NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
        seen TEXT NOT NULL,
        PRIMARY KEY (review, message_id)
      ) STRICT;
      CREATE INDEX campaign_reviews_message ON campaign_reviews (message_id);
      ALTER TABLE message_approvals ADD COLUMN via TEXT CHECK (via IN ('chat', 'terminal', 'page'));
    `);
  },
};

/**
 * Respostas às DMs (sessão 6.3): só de quem é lead ou recebeu uma mensagem daqui, por conta. A conversa e as horas (epoch ms, as do Instagram; seen_at: quando
 * se viu aqui), nunca o texto. first_at: a primeira que se viu. Não aponta para leads nem users: a retenção apaga a linha junto com o lead.
 */
const respostas: Migration = {
  version: 16,
  name: 'respostas',
  up(sql) {
    sql.exec(`
      CREATE TABLE dm_replies (
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, account_id)
      ) STRICT;
    `);
  },
};

/** dm_replies.shown_at (sessão 6.3): até que resposta (last_at) o usuário já foi avisado. null = de nenhuma: ela é nova até uma tool a mostrar. */
const respostasMostradas: Migration = {
  version: 17,
  name: 'respostas_mostradas',
  up(sql) {
    sql.exec('ALTER TABLE dm_replies ADD COLUMN shown_at INTEGER;');
  },
};

/**
 * Follow-up (sessão 6.5): uma campanha só de follow-ups. follow_up_of: a campanha das primeiras mensagens; follow_up_days: dias entre a primeira mensagem de cada
 * pessoa e o follow-up dela; follow_up_open: o usuário deixou abrir uma conversa que não está na primeira página do inbox. As mensagens dela têm kind follow_up.
 */
const followUp: Migration = {
  version: 18,
  name: 'follow_up',
  up(sql) {
    sql.exec(`
      ALTER TABLE campaigns ADD COLUMN follow_up_of TEXT REFERENCES campaigns (id);
      ALTER TABLE campaigns ADD COLUMN follow_up_days INTEGER;
      ALTER TABLE campaigns ADD COLUMN follow_up_open INTEGER NOT NULL DEFAULT 0;
    `);
  },
};

export const MIGRATIONS: readonly Migration[] = [
  initial, accounts, profiles, postFields, postLookups, busca, viewsDeReels, downloadDeMidia, parecidasEMarcacoes, comentariosDeJobs, listasDePessoas, pessoasNaAuditoria, leads, mensagens, campanhas, respostas, respostasMostradas, followUp,
];

/** Última versão que este código conhece. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export function userVersion(sql: DatabaseSync): number {
  const row = sql.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined;
  return typeof row?.user_version === 'number' ? row.user_version : 0;
}

/**
 * Aplica as migrações pendentes, cada uma numa transação com a troca de user_version. Versão do banco maior que a última
 * conhecida = DatabaseError (código antigo sobre banco novo). Devolve a versão final.
 */
export function migrate(
  sql: DatabaseSync,
  transaction: <T>(fn: () => T) => T,
  migrations: readonly Migration[],
  path: string,
): number {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error('migrações fora de ordem: esperada a versão ' + (i + 1));
  });
  const latest = migrations.length;
  const current = userVersion(sql);
  if (current > latest) {
    throw new DatabaseError(
      path + ': banco na versão ' + current + ', mais nova que a deste código (' + latest + '). Atualize o projeto; não apague o banco.',
    );
  }
  for (const m of migrations.slice(current)) {
    try {
      transaction(() => {
        m.up(sql);
        sql.exec('PRAGMA user_version = ' + m.version);
      });
    } catch (err) {
      throw new DatabaseError(path + ': a migração ' + m.version + ' (' + m.name + ') falhou (' + errCode(err) + '); o banco ficou na versão ' + userVersion(sql));
    }
  }
  return userVersion(sql);
}

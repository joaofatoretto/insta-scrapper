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

export const MIGRATIONS: readonly Migration[] = [initial];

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

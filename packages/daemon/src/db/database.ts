// Banco local (SQLite pelo node:sqlite) em <dataDir>/insta.db: perfis, posts, mídias, arestas (curtiu, comentou, segue),
// jobs e o espelho indexado da auditoria. Fica fora do repositório (pasta de dados, 700; arquivo 600). WAL, chaves
// estrangeiras ligadas e espera em vez de erro quando outro processo segura a trava. Esquema por migrações versionadas
// (PRAGMA user_version); banco de uma versão mais nova que o código, ou ilegível, = o daemon não sobe (como o estado
// ilegível da sessão 1.4). Conteúdo do Instagram guardado aqui é dado não confiável.
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir } from '../state-file';
import { MIGRATIONS, migrate } from './migrations';
import type { Migration } from './migrations';
import { DatabaseError, errCode } from './errors';

export { DatabaseError, errCode } from './errors';

/** Quanto uma escrita espera a trava de outro processo antes de falhar (ms). */
export const DB_BUSY_TIMEOUT_MS = 5_000;

export function dbPath(dataDir: string): string {
  return join(dataDir, 'insta.db');
}

export interface Db {
  /** Conexão crua (node:sqlite). */
  readonly sql: DatabaseSync;
  readonly path: string;
  /** Versão do esquema depois das migrações. */
  readonly version: number;
  /** Roda fn numa transação (aninhável: as internas viram savepoints). Erro = rollback e o erro sobe. */
  transaction<T>(fn: () => T): T;
  readonly open: boolean;
  close(): void;
}

export interface OpenDatabaseOptions {
  /** Migrações (testes); padrão MIGRATIONS. */
  migrations?: readonly Migration[];
}

/** Abre (ou cria) <dataDir>/insta.db, aplica as migrações pendentes e devolve o banco pronto. Lança DatabaseError. */
export function openDatabase(dataDir: string, opts: OpenDatabaseOptions = {}): Db {
  const path = dbPath(dataDir);
  try {
    ensurePrivateDir(dataDir);
    // O arquivo nasce 600; o SQLite cria o -wal e o -shm com as mesmas permissões do banco.
    if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600, flag: 'a' });
    chmodSync(path, 0o600);
  } catch (err) {
    throw new DatabaseError(path + ': não foi possível preparar o arquivo (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + ')');
  }
  let sql: DatabaseSync;
  try {
    sql = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: DB_BUSY_TIMEOUT_MS });
  } catch (err) {
    throw new DatabaseError(path + ': não foi possível abrir o banco (' + errCode(err) + ')');
  }
  let depth = 0;
  let open = true;
  const transaction = <T>(fn: () => T): T => {
    const name = 'sp' + depth;
    sql.exec(depth === 0 ? 'BEGIN IMMEDIATE' : 'SAVEPOINT ' + name);
    depth++;
    try {
      const out = fn();
      depth--;
      sql.exec(depth === 0 ? 'COMMIT' : 'RELEASE ' + name);
      return out;
    } catch (err) {
      depth--;
      try {
        if (depth === 0) sql.exec('ROLLBACK');
        else sql.exec('ROLLBACK TO ' + name + '; RELEASE ' + name);
      } catch {
        // Rollback que falha (transação já desfeita pelo SQLite): o erro original é o que importa.
      }
      throw err;
    }
  };
  let version: number;
  try {
    sql.exec('PRAGMA journal_mode = WAL');
    sql.exec('PRAGMA foreign_keys = ON');
    sql.exec('PRAGMA busy_timeout = ' + DB_BUSY_TIMEOUT_MS);
    version = migrate(sql, transaction, opts.migrations ?? MIGRATIONS, path);
  } catch (err) {
    try {
      sql.close();
    } catch {
      // já fechado
    }
    if (err instanceof DatabaseError) throw err;
    throw new DatabaseError(path + ': banco ilegível (' + errCode(err) + ')');
  }
  for (const suffix of ['-wal', '-shm']) {
    try {
      if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
    } catch {
      // O SQLite já cria com as permissões do banco; isto é só reforço.
    }
  }
  return {
    sql,
    path,
    version,
    transaction,
    get open() {
      return open;
    },
    close() {
      if (!open) return;
      open = false;
      sql.close();
    },
  };
}

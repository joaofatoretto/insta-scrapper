// Arquivos de estado do daemon (governador, disjuntor) em <dataDir>/state: JSON gravado de forma atômica (arquivo
// temporário + rename), pasta 700 e arquivo 600. Nunca dentro do repositório.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function stateDir(dataDir: string): string {
  return join(dataDir, 'state');
}

/** Cria a pasta (e as que faltam) com 700; uma pasta que já existia fica com as permissões que tem. */
export function ensurePrivateDir(dir: string): void {
  if (existsSync(dir)) return;
  ensurePrivateDir(dirname(dir));
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
}

let seq = 0;

/** Grava JSON de forma atômica: escreve um temporário 600 na mesma pasta e renomeia por cima. */
export function writeJsonAtomic(path: string, value: unknown): void {
  ensurePrivateDir(dirname(path));
  const tmp = path + '.' + process.pid + '.' + ++seq + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Estado ilegível: o daemon não sobe (zerar os contadores sem avisar seria pior que parar). */
export class StateFileError extends Error {
  override name = 'StateFileError';
}

/** Lê um JSON de estado; null se não existe. JSON ilegível = StateFileError com o caminho. */
export function readJsonState(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StateFileError(path + ': não foi possível ler (' + ((err as NodeJS.ErrnoException).code ?? 'erro') + ')');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new StateFileError(path + ': JSON inválido');
  }
}

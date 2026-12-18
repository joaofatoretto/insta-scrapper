// Utilidades só para Node (daemon e mcp). Não importar na extensão.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_PORT, EXTENSION_ID, EXTENSION_ID_PATTERN } from './constants';

/** Pasta de configuração: INSTA_CONFIG_DIR ou ~/.config/insta. */
export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.INSTA_CONFIG_DIR || join(homedir(), '.config', 'insta');
}

/**
 * Pasta de dados de execução (estado do governador e do disjuntor, auditoria, banco): INSTA_DATA_DIR ou
 * ~/.local/share/insta. Fica sempre fora do repositório.
 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.INSTA_DATA_DIR || join(homedir(), '.local', 'share', 'insta');
}

/** Porta do daemon: INSTA_PORT ou 47822. */
export function resolvePort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INSTA_PORT;
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0 || n > 65535) throw new Error('INSTA_PORT inválida: ' + raw);
  return n;
}

/** Id da extensão aceito no WebSocket: INSTA_EXTENSION_ID ou o fixo do manifest. */
export function resolveExtensionId(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.INSTA_EXTENSION_ID;
  if (!raw) return EXTENSION_ID;
  if (!EXTENSION_ID_PATTERN.test(raw)) throw new Error('INSTA_EXTENSION_ID inválido (32 letras de a a p)');
  return raw;
}

export function tokenPath(configDir: string): string {
  return join(configDir, 'token');
}

/** Lê o token; null se o arquivo não existe ou está vazio. */
export function readToken(configDir: string): string | null {
  try {
    const t = readFileSync(tokenPath(configDir), 'utf8').trim();
    return t.length > 0 ? t : null;
  } catch {
    return null;
  }
}

/**
 * Devolve o token existente ou cria um novo (32 bytes aleatórios em hex). O arquivo do token fica sempre 600.
 * A pasta só recebe 700 se for criada aqui: uma pasta que já existia (INSTA_CONFIG_DIR apontando para uma pasta sua)
 * fica com as permissões que tem; a proteção do segredo é o 600 do arquivo.
 */
export function ensureToken(configDir: string): string {
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    chmodSync(configDir, 0o700);
  }
  const existing = readToken(configDir);
  if (existing) {
    chmodSync(tokenPath(configDir), 0o600);
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenPath(configDir), token + '\n', { mode: 0o600 });
  chmodSync(tokenPath(configDir), 0o600);
  return token;
}

/** Caminho absoluto normalizado, com links resolvidos (no próprio caminho se existir, senão no ancestral mais próximo que existe). */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(canonicalPath(parent), abs.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
}

/**
 * child é igual a parent ou fica dentro dele (caminhos já canônicos). Mesma regra do deploy:win
 * (packages/extension/src/deploy-safety.ts, que fica à parte porque o deploy-win.mjs a importa sem bundler).
 */
export function isPathWithin(child: string, parent: string): boolean {
  const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
  const a = trim(child);
  const b = trim(parent);
  return a === b || a.startsWith(b === '/' ? '/' : b + '/');
}

import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT, EXTENSION_ID } from '../src/index';
import { ensureToken, readToken, resolveConfigDir, resolveDataDir, resolveExtensionId, resolvePort, tokenPath } from '../src/node';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'insta-shared-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('configuração por ambiente', () => {
  it('pasta: INSTA_CONFIG_DIR ou ~/.config/insta', () => {
    expect(resolveConfigDir({})).toBe(join(homedir(), '.config', 'insta'));
    expect(resolveConfigDir({ INSTA_CONFIG_DIR: '/x/y' })).toBe('/x/y');
  });
  it('dados: INSTA_DATA_DIR ou ~/.local/share/insta', () => {
    expect(resolveDataDir({})).toBe(join(homedir(), '.local', 'share', 'insta'));
    expect(resolveDataDir({ INSTA_DATA_DIR: '/x/dados' })).toBe('/x/dados');
  });
  it('porta: INSTA_PORT ou 47822, e recusa valor inválido', () => {
    expect(resolvePort({})).toBe(DEFAULT_PORT);
    expect(resolvePort({ INSTA_PORT: '5000' })).toBe(5000);
    expect(resolvePort({ INSTA_PORT: '0' })).toBe(0);
    for (const bad of ['abc', '-1', '70000', '1.5', '12e3']) expect(() => resolvePort({ INSTA_PORT: bad })).toThrow('INSTA_PORT');
  });
  it('id da extensão: INSTA_EXTENSION_ID ou o fixo', () => {
    expect(resolveExtensionId({})).toBe(EXTENSION_ID);
    expect(resolveExtensionId({ INSTA_EXTENSION_ID: 'b'.repeat(32) })).toBe('b'.repeat(32));
    expect(() => resolveExtensionId({ INSTA_EXTENSION_ID: 'z'.repeat(32) })).toThrow('INSTA_EXTENSION_ID');
    expect(() => resolveExtensionId({ INSTA_EXTENSION_ID: 'abc' })).toThrow('INSTA_EXTENSION_ID');
  });
});

describe('token', () => {
  it('cria 32 bytes hex, pasta 700 e arquivo 600', () => {
    const dir = join(tempDir(), 'insta');
    const t = ensureToken(dir);
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(tokenPath(dir)).mode & 0o777).toBe(0o600);
    expect(readFileSync(tokenPath(dir), 'utf8').trim()).toBe(t);
  });
  it('reaproveita o token existente e corrige um arquivo de token frouxo para 600', () => {
    const dir = tempDir();
    const t = ensureToken(dir);
    chmodSync(tokenPath(dir), 0o644);
    expect(ensureToken(dir)).toBe(t);
    expect(statSync(tokenPath(dir)).mode & 0o777).toBe(0o600);
  });
  it('não mexe nas permissões de uma pasta que já existia (só na que cria)', () => {
    const dir = tempDir();
    chmodSync(dir, 0o755);
    ensureToken(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(statSync(tokenPath(dir)).mode & 0o777).toBe(0o600);
    const created = join(dir, 'nova', 'insta');
    ensureToken(created);
    expect(statSync(created).mode & 0o777).toBe(0o700);
  });
  it('tokens diferentes em pastas diferentes', () => {
    expect(ensureToken(tempDir())).not.toBe(ensureToken(tempDir()));
  });
  it('readToken: null sem arquivo ou com arquivo vazio', () => {
    const dir = tempDir();
    expect(readToken(dir)).toBeNull();
    writeFileSync(tokenPath(dir), '  \n');
    expect(readToken(dir)).toBeNull();
    expect(ensureToken(dir)).toMatch(/^[0-9a-f]{64}$/);
  });
});

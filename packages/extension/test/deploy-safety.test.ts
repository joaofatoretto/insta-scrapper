import { describe, expect, it } from 'vitest';
import { EXTENSION_RELOAD_PENDING_FILE } from '@insta/shared';
import { DEPLOY_MARKER, RELOAD_LATER_REASONS, RELOAD_PENDING_FILE, deployDecision, isWindowsPath } from '../src/deploy-safety';
import type { DeployCheck } from '../src/deploy-safety';

// Caminhos inventados.
const REPO = '/srv/projetos/insta-scrapper';
const DEFAULT = '/mnt/c/perfil-inventado/insta-extension';
const base: DeployCheck = {
  dest: DEFAULT,
  repoRoot: REPO,
  defaultDest: DEFAULT,
  exists: false,
  entries: [],
  manifestName: null,
  expectedName: 'Insta Scrapper',
};
const check = (over: Partial<DeployCheck>) => deployDecision({ ...base, ...over });

describe('deployDecision', () => {
  it('destino que não existe ou vazio: copia sem apagar nada', () => {
    expect(check({})).toEqual({ ok: true, wipe: false });
    expect(check({ exists: true, entries: [] })).toEqual({ ok: true, wipe: false });
    expect(check({ dest: '/tmp/outro-destino', exists: true })).toEqual({ ok: true, wipe: false });
  });
  it('pasta com o marcador de um deploy anterior: apaga e recria', () => {
    expect(check({ dest: '/tmp/qualquer', exists: true, entries: ['manifest.json', DEPLOY_MARKER] })).toEqual({ ok: true, wipe: true });
  });
  it('migração: o destino padrão com o manifest desta extensão, sem marcador, é aceito', () => {
    expect(check({ exists: true, entries: ['manifest.json'], manifestName: 'Insta Scrapper' })).toEqual({ ok: true, wipe: true });
    expect(check({ dest: DEFAULT + '/', exists: true, entries: ['manifest.json'], manifestName: 'Insta Scrapper' })).toEqual({ ok: true, wipe: true });
  });
  it('fora do destino padrão, só o nome no manifest não basta (ex.: INSTA_WIN_DEST=dist do pacote)', () => {
    const r = check({ dest: '/tmp/outra', exists: true, entries: ['manifest.json'], manifestName: 'Insta Scrapper' });
    expect(r.ok).toBe(false);
  });
  it('pasta com outra coisa: recusa', () => {
    expect(check({ exists: true, entries: ['fotos'], manifestName: null }).ok).toBe(false);
    expect(check({ exists: true, entries: ['manifest.json'], manifestName: 'Outra Extensão' }).ok).toBe(false);
  });
  it('nunca o repositório, nada dentro dele, nem algo que o contenha (mesmo com marcador)', () => {
    const marked = { exists: true, entries: [DEPLOY_MARKER, 'manifest.json'], manifestName: 'Insta Scrapper' };
    for (const dest of [REPO, REPO + '/', REPO + '/packages/extension', REPO + '/packages/extension/dist', '/srv/projetos', '/srv', '/']) {
      const r = check({ dest, ...marked });
      expect(r, dest).toMatchObject({ ok: false });
    }
    expect(check({ dest: REPO + '-copia', ...marked })).toEqual({ ok: true, wipe: true });
  });
  it('caminho relativo: recusa', () => {
    for (const dest of ['.', 'dist', '../x', 'C:\\perfil\\x']) expect(check({ dest }).ok).toBe(false);
  });
});

describe('isWindowsPath', () => {
  it('reconhece C:\\... e \\\\servidor\\...', () => {
    expect(isWindowsPath('C:\\perfil-inventado\\insta-extension')).toBe(true);
    expect(isWindowsPath('d:/pasta')).toBe(true);
    expect(isWindowsPath('\\\\wsl.localhost\\Ubuntu\\tmp')).toBe(true);
    expect(isWindowsPath('/mnt/c/perfil-inventado')).toBe(false);
    expect(isWindowsPath('dist')).toBe(false);
  });
});

describe('recarga pendente (sessão 1.7)', () => {
  it('o marcador do deploy:win tem o mesmo nome que o daemon procura; só daemon parado e extensão desconectada ficam pendentes', () => {
    expect(RELOAD_PENDING_FILE).toBe(EXTENSION_RELOAD_PENDING_FILE);
    expect([...RELOAD_LATER_REASONS]).toEqual(['daemon_down', 'not_connected']);
  });
});

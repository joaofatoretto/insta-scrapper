// Regras de segurança do deploy:win (que apaga e recria a pasta de destino). Puro, sem APIs do Node: o deploy-win.mjs
// importa este arquivo direto (Node 24 roda TypeScript simples) e os testes cobrem cada caso.

/**
 * Marcador de recarga pendente (sessão 1.7), gravado em <dataDir>/state quando o deploy:win não consegue pedir a recarga ao
 * daemon (parado, ou extensão desconectada): o daemon pede a recarga quando a extensão conectar. Mesmo nome que
 * EXTENSION_RELOAD_PENDING_FILE em @insta/shared (um teste confere).
 */
export const RELOAD_PENDING_FILE = 'extension-reload-pending';

/** Motivos de recarga que não deu na hora e que o daemon resolve sozinho depois (com o marcador). */
export const RELOAD_LATER_REASONS = ['daemon_down', 'not_connected'] as const;

/** Arquivo que o deploy:win grava no destino: só uma pasta com ele (ou vazia) pode ser apagada. */
export const DEPLOY_MARKER = '.insta-extension-deploy';

export interface DeployCheck {
  /** Destino já resolvido: absoluto, normalizado e, se existir, com links resolvidos (caminho do WSL). */
  dest: string;
  /** Raiz do repositório (resolvida do mesmo jeito). */
  repoRoot: string;
  /** Destino padrão (%USERPROFILE%\insta-extension visto do WSL), se conhecido; aceito uma vez sem marcador (migração). */
  defaultDest: string | null;
  exists: boolean;
  /** Nomes dentro do destino (vazio se não existe). */
  entries: string[];
  /** name do manifest.json no destino, se houver. */
  manifestName: string | null;
  /** name do manifest desta extensão. */
  expectedName: string;
}

export type DeployDecision = { ok: true; wipe: boolean } | { ok: false; reason: string };

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** a é igual a b ou fica dentro de b. */
function within(a: string, b: string): boolean {
  return a === b || a.startsWith(b === '/' ? '/' : b + '/');
}

/** Pode apagar e recriar o destino? wipe = há algo a apagar antes de copiar. */
export function deployDecision(c: DeployCheck): DeployDecision {
  if (!c.dest.startsWith('/')) return { ok: false, reason: 'o destino precisa ser um caminho absoluto' };
  const dest = trimSlash(c.dest);
  const root = trimSlash(c.repoRoot);
  if (dest === '/') return { ok: false, reason: 'destino é a raiz do sistema' };
  if (within(dest, root)) return { ok: false, reason: 'o destino fica dentro do repositório' };
  if (within(root, dest)) return { ok: false, reason: 'o destino contém o repositório' };
  if (!c.exists || c.entries.length === 0) return { ok: true, wipe: false };
  if (c.entries.includes(DEPLOY_MARKER)) return { ok: true, wipe: true };
  // Primeira migração: a cópia antiga no destino padrão, de antes do marcador, com o manifest desta extensão.
  if (c.defaultDest !== null && dest === trimSlash(c.defaultDest) && c.manifestName === c.expectedName) return { ok: true, wipe: true };
  return { ok: false, reason: 'a pasta não está vazia e não tem o marcador ' + DEPLOY_MARKER + ' de um deploy anterior' };
}

/** Caminho do Windows (C:\... ou \\servidor\...) que precisa de wslpath -u. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

// Copia a extensão compilada para o Windows (%USERPROFILE%\insta-extension) e pede ao daemon que ela se recarregue.
// Uso: pnpm --filter @insta/extension deploy:win (no WSL).
// INSTA_WIN_DEST troca o destino (caminho absoluto do WSL ou do Windows, C:\...); INSTA_NO_RELOAD=1 pula a recarga;
// INSTA_DEPLOY_DRY_RUN=1 só mostra o que faria.
// Segurança: nunca apaga o repositório nem algo que o contenha; só apaga uma pasta vazia, uma com o marcador gravado por um
// deploy anterior, ou (migração) a cópia antiga no destino padrão com o manifest desta extensão. Regras em src/deploy-safety.ts.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPLOY_MARKER, RELOAD_LATER_REASONS, RELOAD_PENDING_FILE, deployDecision, isWindowsPath } from './src/deploy-safety.ts';

/** Erro esperado: mensagem clara, sem stack. */
function fail(message) {
  console.error(message);
  process.exit(1);
}

const PKG_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = realpathSync(resolve(PKG_DIR, '..', '..'));
const EXTENSION_NAME = JSON.parse(readFileSync(join(PKG_DIR, 'manifest.json'), 'utf8')).name;
const DIR_NAME = 'insta-extension';
const DIST = join(PKG_DIR, 'dist');

function wslpath(winPath) {
  try {
    return execFileSync('wslpath', ['-u', winPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return fail('Não consegui converter ' + winPath + ' com wslpath (rode no WSL ou use um caminho do WSL).');
  }
}

/** %USERPROFILE%\insta-extension do Windows, visto do WSL; null fora do WSL. */
function windowsDefault() {
  try {
    const profile = execFileSync('cmd.exe', ['/c', 'echo %USERPROFILE%'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: '/',
    }).trim();
    if (!profile || profile.includes('%')) return null;
    return { linux: join(wslpath(profile), DIR_NAME), windows: profile + '\\' + DIR_NAME };
  } catch {
    return null;
  }
}

/** Caminho absoluto normalizado, com links resolvidos (no próprio destino se existir, senão no pai mais próximo que existe). */
function canonical(p) {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(canonical(parent), abs.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
}

const def = windowsDefault();
let target;
const override = process.env.INSTA_WIN_DEST;
if (override) {
  if (isWindowsPath(override)) target = { linux: wslpath(override), windows: override };
  else if (isAbsolute(override)) target = { linux: override, windows: override };
  else fail('INSTA_WIN_DEST precisa ser um caminho absoluto (do WSL, /mnt/c/..., ou do Windows, C:\\...).');
} else {
  if (!def) fail('Não achei o perfil do Windows (rode no WSL ou defina INSTA_WIN_DEST com o caminho de destino).');
  target = def;
}
const dest = canonical(target.linux);
if (!existsSync(join(DIST, 'manifest.json'))) fail('dist/ não existe; rode o build antes.');

function manifestNameAt(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).name ?? null;
  } catch {
    return null;
  }
}

const exists = existsSync(dest);
const decision = deployDecision({
  dest,
  repoRoot: REPO_ROOT,
  defaultDest: def ? canonical(def.linux) : null,
  exists,
  entries: exists ? readdirSync(dest) : [],
  manifestName: exists ? manifestNameAt(dest) : null,
  expectedName: EXTENSION_NAME,
});
if (!decision.ok) fail('Recusando apagar ' + dest + ': ' + decision.reason + '.');
if (process.env.INSTA_DEPLOY_DRY_RUN) {
  // Só mostra a decisão, sem apagar nem copiar nada.
  console.log('Simulação: copiaria para ' + dest + (decision.wipe ? ' (apagando a cópia anterior)' : '') + '.');
  process.exit(0);
}
if (decision.wipe) rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
cpSync(DIST, dest, { recursive: true });
writeFileSync(join(dest, DEPLOY_MARKER), 'Pasta gerada por pnpm --filter @insta/extension deploy:win; pode ser apagada e recriada por ele.\n');
console.log('Extensão copiada para ' + target.windows + '.');

/** Pede à extensão (pelo daemon) que se recarregue. Devolve null se deu certo, ou { code, text } com o motivo. */
async function reloadViaDaemon() {
  const configDir = process.env.INSTA_CONFIG_DIR || join(homedir(), '.config', 'insta');
  const port = Number(process.env.INSTA_PORT) || 47822;
  let token;
  try {
    token = readFileSync(join(configDir, 'token'), 'utf8').trim();
  } catch {
    return { code: 'daemon_down', text: 'sem token: o daemon ainda não rodou nenhuma vez (pnpm daemon)' };
  }
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'reload_extension' }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    if (body.ok) return null;
    if (body.error.code === 'EXTENSION_NOT_CONNECTED') return { code: 'not_connected', text: 'a extensão não está conectada ao daemon' };
    if (body.error.code === 'UNKNOWN_METHOD') return { code: 'unknown_method', text: 'a versão carregada no Chrome ainda não sabe se recarregar' };
    return { code: 'other', text: body.error.code };
  } catch {
    return { code: 'daemon_down', text: 'daemon fora do ar' };
  }
}

/** Deixa o marcador para o daemon pedir a recarga quando a extensão conectar. true = gravado. */
function leaveReloadPending() {
  const dataDir = process.env.INSTA_DATA_DIR || join(homedir(), '.local', 'share', 'insta');
  try {
    const dir = join(dataDir, 'state');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, RELOAD_PENDING_FILE), new Date().toISOString() + '\n', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

if (process.env.INSTA_NO_RELOAD) {
  console.log('Recarregue a extensão em chrome://extensions (perfil dedicado do Instagram).');
} else {
  const why = await reloadViaDaemon();
  if (why === null) {
    console.log('Extensão recarregada pelo daemon; as abas do Instagram abertas ganham o content script novo sem recarregar a página.');
  } else if (RELOAD_LATER_REASONS.includes(why.code) && leaveReloadPending()) {
    console.log(
      'Ainda não deu para recarregar (' + why.text + '): a recarga fica pendente e acontece sozinha quando ' +
        (why.code === 'daemon_down' ? 'o daemon subir (pnpm daemon no WSL) e ' : '') + 'a extensão conectar. Nada a fazer no Chrome.',
    );
  } else {
    console.log('Não deu para recarregar sozinho (' + why.text + '): recarregue a extensão em chrome://extensions, no perfil dedicado do Instagram.');
  }
}

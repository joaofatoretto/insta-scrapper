import { fileURLToPath } from 'node:url';
import { resolveConfigDir, resolveDataDir, resolveExtensionId, resolvePort, tokenPath } from '@insta/shared/node';
import { createDaemon } from './daemon';
import { GovernorConfigError, loadGovernorConfig } from './governor/config';
import type { GovernorConfig } from './governor/config';
import { AudienceConfigError } from './people/audience-weights';
import { StateFileError } from './state-file';
import { DatabaseError } from './db/errors';
import { LibraryConfigError, resolveLibraryDir } from './media/library';
import { VideoScriptConfigError, looksLikeVideoScript, resolveVideoScriptDir } from './video-script/config';

const tag = '[insta-daemon] ';
const say = (m: string) => console.error(tag + m);

let port: number;
let extensionId: string;
const configDir = resolveConfigDir();
const dataDir = resolveDataDir();
try {
  port = resolvePort();
  extensionId = resolveExtensionId();
} catch (err) {
  say((err as Error).message);
  process.exit(1);
}

// Config do governador: inválida = não sobe (nunca volta para os padrões em silêncio).
let governorConfig: GovernorConfig;
try {
  governorConfig = loadGovernorConfig(configDir);
} catch (err) {
  say(err instanceof GovernorConfigError ? err.message : 'falha ao ler a config: ' + ((err as Error).name ?? 'erro'));
  process.exit(1);
}

// Pasta da biblioteca (download_media, sessão 3.1): inválida = não sobe.
let libraryDir: string;
try {
  libraryDir = resolveLibraryDir(configDir, dataDir);
} catch (err) {
  say(err instanceof LibraryConfigError ? err.message : 'falha ao ler a pasta da biblioteca: ' + ((err as Error).name ?? 'erro'));
  process.exit(1);
}

// Pasta do video-script (export_to_video_script, sessão 3.2): inválida = não sobe; ausente = o método responde
// VIDEO_SCRIPT_NOT_CONFIGURED.
let videoScriptDir: string | null;
try {
  videoScriptDir = resolveVideoScriptDir(configDir);
} catch (err) {
  say(err instanceof VideoScriptConfigError ? err.message : 'falha ao ler a pasta do video-script: ' + ((err as Error).name ?? 'erro'));
  process.exit(1);
}

let daemon: ReturnType<typeof createDaemon>;
try {
  daemon = createDaemon({ port, configDir, dataDir, extensionId, governorConfig, logger: say, download: { libraryDir }, videoScript: { dir: videoScriptDir }, reviewDir: fileURLToPath(new URL('./review', import.meta.url)) });
} catch (err) {
  if (err instanceof StateFileError) say('estado inválido: ' + err.message);
  else if (err instanceof AudienceConfigError) say(err.message);
  else if (err instanceof DatabaseError) say('banco inválido: ' + err.message);
  else say('não foi possível preparar o token em ' + configDir + ' ou os dados em ' + dataDir + ': ' + ((err as NodeJS.ErrnoException).code ?? 'erro'));
  process.exit(1);
}

try {
  const bound = await daemon.listen();
  say('ouvindo em 127.0.0.1:' + bound);
  say('token em ' + tokenPath(configDir) + ' (cole na página de opções da extensão)');
  const h = governorConfig.activeHours;
  const hours = h.window === null ? 'dia inteiro (sem janela)' : h.window.start + '–' + h.window.end;
  say('governador: horário ativo ' + hours + ' (' + h.timeZone + '); estado em ' + dataDir);
  say('biblioteca de mídia (download_media) em ' + libraryDir);
  say(
    videoScriptDir === null
      ? 'video-script (export_to_video_script): não configurado (INSTA_VIDEO_SCRIPT_DIR ou videoScript.dir no config.json)'
      : 'video-script (export_to_video_script) em ' + videoScriptDir + (looksLikeVideoScript(videoScriptDir) ? '' : ' (AVISO: faltam scripts/fetch.py e scripts/common.py)'),
  );
} catch (err) {
  const code = (err as NodeJS.ErrnoException).code;
  say(
    code === 'EADDRINUSE'
      ? 'a porta ' + port + ' já está em uso: o daemon já está rodando? Para outra porta, use INSTA_PORT (e a mesma na extensão e no MCP).'
      : 'falha ao iniciar: ' + (code ?? (err as Error).message),
  );
  process.exit(1);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    say('encerrando');
    void daemon.close().finally(() => process.exit(0));
  });
}

import { resolveConfigDir, resolveExtensionId, resolvePort, tokenPath } from '@insta/shared/node';
import { createDaemon } from './daemon';

const tag = '[insta-daemon] ';
const say = (m: string) => console.error(tag + m);

let port: number;
let extensionId: string;
const configDir = resolveConfigDir();
try {
  port = resolvePort();
  extensionId = resolveExtensionId();
} catch (err) {
  say((err as Error).message);
  process.exit(1);
}

let daemon: ReturnType<typeof createDaemon>;
try {
  daemon = createDaemon({ port, configDir, extensionId, logger: say });
} catch (err) {
  say('não foi possível preparar o token em ' + configDir + ': ' + ((err as NodeJS.ErrnoException).code ?? 'erro'));
  process.exit(1);
}

try {
  const bound = await daemon.listen();
  say('ouvindo em 127.0.0.1:' + bound);
  say('token em ' + tokenPath(configDir) + ' (cole na página de opções da extensão)');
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

// pnpm review: ver review/opener.ts.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { readToken, resolveConfigDir, resolvePort } from '@insta/shared/node';
import { runOpener } from './review/opener';
import { httpRpc } from './rpc-client';

const RPC_TIMEOUT_MS = 5_000;
/** Depois disto, um daemon que não terminou sozinho é morto. */
const STOP_MS = 8_000;

const stop = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => stop.abort());

try {
  const port = resolvePort();
  process.exitCode = await runOpener({
    port,
    rpc: () => {
      const token = readToken(resolveConfigDir());
      if (token === null) throw new Error('token não encontrado em ' + resolveConfigDir() + ' (o daemon o cria ao subir).');
      return httpRpc(port, token, RPC_TIMEOUT_MS);
    },
    answers: () =>
      new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2_000 }, (res) => {
          res.resume();
          resolve(true);
        });
        req.on('timeout', () => req.destroy());
        req.on('error', () => resolve(false));
      }),
    startDaemon: () => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url))], { stdio: ['ignore', 'inherit', 'inherit'] });
      const exit = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
      let exited = false;
      void exit.then(() => (exited = true));
      return {
        get exited() {
          return exited;
        },
        async stop() {
          if (exited) return;
          child.kill('SIGTERM');
          const timer = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
          await exit;
          clearTimeout(timer);
        },
      };
    },
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    sleep: (ms) =>
      new Promise((resolve) => {
        if (stop.signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          stop.signal.removeEventListener('abort', done);
          resolve();
        }
        stop.signal.addEventListener('abort', done, { once: true });
      }),
    signal: stop.signal,
    holder: randomBytes(8).toString('hex'),
  });
} catch (err) {
  console.error('review: ' + (err instanceof Error ? err.message : 'erro inesperado'));
  process.exitCode = 1;
}

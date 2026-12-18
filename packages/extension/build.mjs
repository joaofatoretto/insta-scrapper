import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

await build({
  // hook.js roda no main world da página: sem zod (só @insta/shared/constants) e tudo dentro da IIFE.
  entryPoints: { background: 'src/background.ts', content: 'src/content.ts', hook: 'src/hook.ts', options: 'src/options.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  sourcemap: false,
  logLevel: 'info',
});

cpSync('manifest.json', 'dist/manifest.json');
cpSync('options.html', 'dist/options.html');

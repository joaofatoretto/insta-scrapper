import { copyFileSync } from 'node:fs';
import { build } from 'esbuild';

await build({
  // net-probe: a sonda da captura de rede (pnpm net-probe na raiz).
  // breaker-cli: status e reset manual do disjuntor (pnpm breaker na raiz; o reset só num terminal).
  // insta-cli: comandos para scripts (pnpm -s insta export na raiz: exportação para o video-script, sessão 3.2).
  // review-cli: abre a página de revisão e a mantém aberta (pnpm review na raiz, sessão 6.4).
  entryPoints: { cli: 'src/cli.ts', 'net-probe': 'src/net-probe.ts', 'breaker-cli': 'src/breaker-cli.ts', 'insta-cli': 'src/insta-cli.ts', 'review-cli': 'src/review-cli.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['ws'],
  sourcemap: true,
  logLevel: 'info',
});

// A página de revisão (sessão 6.4), que o daemon serve de dist/review: um script para o navegador e os arquivos como estão.
await build({
  entryPoints: { app: 'review-page/app.ts' },
  outdir: 'dist/review',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome123',
  charset: 'utf8',
  logLevel: 'info',
});
for (const f of ['index.html', 'style.css', 'icon.svg']) copyFileSync('review-page/' + f, 'dist/review/' + f);

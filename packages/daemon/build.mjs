import { build } from 'esbuild';

await build({
  // net-probe: a sonda da captura de rede (pnpm net-probe na raiz).
  // breaker-cli: status e reset manual do disjuntor (pnpm breaker na raiz; o reset só num terminal).
  // insta-cli: comandos para scripts (pnpm -s insta export na raiz: exportação para o video-script, sessão 3.2).
  entryPoints: { cli: 'src/cli.ts', 'net-probe': 'src/net-probe.ts', 'breaker-cli': 'src/breaker-cli.ts', 'insta-cli': 'src/insta-cli.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['ws'],
  sourcemap: true,
  logLevel: 'info',
});

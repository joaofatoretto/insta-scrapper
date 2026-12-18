import { build } from 'esbuild';

await build({
  // net-probe: a sonda da captura de rede (pnpm net-probe na raiz).
  entryPoints: { cli: 'src/cli.ts', 'net-probe': 'src/net-probe.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['ws'],
  sourcemap: true,
  logLevel: 'info',
});

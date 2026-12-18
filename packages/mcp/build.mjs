import { build } from 'esbuild';

await build({
  entryPoints: { index: 'src/index.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['@modelcontextprotocol/sdk', '@modelcontextprotocol/sdk/*'],
  sourcemap: true,
  logLevel: 'info',
});

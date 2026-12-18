// Recompila packages/mcp/dist antes dos testes (o stdio.test.ts roda o dist/index.js, como o Claude Code).
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export default function setup(): void {
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  execFileSync(process.execPath, ['build.mjs'], { cwd: pkgRoot, stdio: ['ignore', 'ignore', 'inherit'] });
}

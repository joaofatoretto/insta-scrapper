// O hook.js roda no main world da página: tem que ser pequeno, sem zod e sem nada fora da IIFE.
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

describe('bundle do hook (src/hook.ts, como no build.mjs)', () => {
  it('pequeno, sem zod, só uma IIFE e sem APIs do Chrome', async () => {
    const out = await build({
      entryPoints: ['src/hook.ts'],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome120',
      write: false,
      logLevel: 'silent',
    });
    const code = out.outputFiles[0]!.text;
    // Desde a sessão 2.6 leva também os nomes do pedido e a chamada direta (modelos, canal de pedidos): ~46 KB sem minificar.
    expect(code.length).toBeLessThan(60_000);
    expect(code).not.toMatch(/zod|ZodError|\$ZodType/);
    expect(code).not.toMatch(/chrome\.(runtime|tabs|scripting|storage)/);
    expect(code).not.toMatch(/\bimport\s*\(/);
    // Tudo dentro de uma IIFE: nenhuma declaração no topo do script (nada vaza para o window da página).
    const lines = code.trim().split('\n');
    expect(lines[0]).toBe('"use strict";');
    expect(lines[1]).toBe('(() => {');
    expect(lines.at(-1)).toBe('})();');
  });
});

describe('bundle do content script (src/content.ts, como no build.mjs)', () => {
  it('embutido: sem zod e sem os parsers (só o extrator do JSON embutido e o do data.viewer), tudo numa IIFE', async () => {
    const out = await build({
      entryPoints: ['src/content.ts'],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome120',
      write: false,
      logLevel: 'silent',
    });
    const code = out.outputFiles[0]!.text;
    expect(code).not.toMatch(/zod|ZodError|\$ZodType/);
    // Os parsers e o registry (com o formato completo das respostas) ficam no daemon.
    expect(code).not.toMatch(/parseMediaInfo|parseNetEntry|parseClipsFeed/);
    expect(code).toMatch(/extractEmbeddedData/);
    expect(code).toMatch(/viewerIdOfBody/);
    expect(code).not.toMatch(/\bimport\s*\(/);
    const lines = code.trim().split('\n');
    expect(lines[0]).toBe('"use strict";');
    expect(lines[1]).toBe('(() => {');
    expect(lines.at(-1)).toBe('})();');
  });
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Um daemon e um SQLite de verdade por teste: os maiores passam de 5 s (o padrão) com a máquina carregada.
    testTimeout: 30_000,
    // Compila o dist antes dos testes: o stdio.test.ts roda o servidor compilado e não pode pegar código velho.
    globalSetup: ['./test/global-setup.ts'],
  },
});

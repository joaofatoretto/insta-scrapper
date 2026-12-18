import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Compila o dist antes dos testes: o stdio.test.ts roda o servidor compilado e não pode pegar código velho.
    globalSetup: ['./test/global-setup.ts'],
  },
});

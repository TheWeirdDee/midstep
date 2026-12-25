import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{contract,controller,services/host,bench,shim,fixtures,web,scripts}/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});

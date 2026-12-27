import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{contract,controller,services/host,bench,shim,fixtures,web,scripts}/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Many tests run real shells and servers next to the test itself, so one worker for each processor is too many.
    maxWorkers: '50%',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});

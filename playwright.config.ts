import { defineConfig, devices } from '@playwright/test';

export const CONNECTED = 'http://127.0.0.1:8791';
/** The real program, started with no configuration at all: what somebody sees who has just cloned the repository. */
export const BARE = 'http://127.0.0.1:8792';

export default defineConfig({
  testDir: 'e2e',
  // One server holds one state, so the tests take turns.
  workers: 1,
  fullyParallel: false,
  forbidOnly: process.env['CI'] !== undefined,
  reporter: [['list']],
  use: { baseURL: CONNECTED, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'phone',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 740 }, hasTouch: true },
      testMatch: 'pages.spec.ts',
    },
    {
      name: 'tablet',
      use: { ...devices['Desktop Chrome'], viewport: { width: 820, height: 1180 }, hasTouch: true },
      testMatch: 'pages.spec.ts',
    },
  ],
  webServer: [
    { command: 'node e2e/server.ts', url: `${CONNECTED}/healthz`, reuseExistingServer: false },
    {
      command: 'node controller/src/main.ts',
      url: `${BARE}/healthz`,
      reuseExistingServer: false,
      env: { MIDSTEP_PORT: '8792', MIDSTEP_PUBLIC_ORIGIN: BARE, MIDSTEP_DATABASE: 'var/e2e.db', MIDSTEP_LOG_LEVEL: 'silent' },
    },
  ],
});

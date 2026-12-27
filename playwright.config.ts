import { defineConfig, devices } from '@playwright/test';

export const CONNECTED = 'http://127.0.0.1:8791';
/** The real program, started with no configuration at all: what somebody sees who has just cloned the repository. */
export const BARE = 'http://127.0.0.1:8792';
/** The same, before anybody has recorded a run. */
export const UNMEASURED = 'http://127.0.0.1:8793';

const program = (url: string, env: Record<string, string> = {}) => ({
  command: 'node controller/src/main.ts',
  url: `${url}/healthz`,
  reuseExistingServer: false,
  env: { MIDSTEP_PORT: new URL(url).port, MIDSTEP_PUBLIC_ORIGIN: url, MIDSTEP_LOG_LEVEL: 'silent', ...env },
});

export default defineConfig({
  testDir: 'e2e',
  // One server holds one state, so the tests take turns.
  workers: 1,
  fullyParallel: false,
  forbidOnly: process.env['CI'] !== undefined,
  reporter: [['list']],
  // Contrast cannot be measured while something fades in. The one test about motion asks for it.
  use: { baseURL: CONNECTED, contextOptions: { reducedMotion: 'reduce' }, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'phone',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 740 }, hasTouch: true },
    },
    {
      name: 'tablet',
      use: { ...devices['Desktop Chrome'], viewport: { width: 820, height: 1180 }, hasTouch: true },
    },
  ],
  webServer: [
    { command: 'node e2e/server.ts', url: `${CONNECTED}/healthz`, reuseExistingServer: false },
    program(BARE, { MIDSTEP_DATABASE: 'var/e2e.db' }),
    program(UNMEASURED, { MIDSTEP_DATABASE: 'var/e2e-unmeasured.db', MIDSTEP_RESULTS_DIR: 'var/e2e-no-results' }),
  ],
});

import { createHash } from 'node:crypto';
import { test as base, expect, type Page } from '@playwright/test';

/** Problems a page may not have, whatever else a test is about. */
export const test = base.extend<{ quiet: { allow: RegExp[] } }>({
  // Every test has an address of its own, so that they do not use up one another's rate limit.
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern.
  extraHTTPHeaders: async ({}, use, info) => {
    const n = createHash('sha256').update(info.testId).digest().readUInt16BE();
    await use({ 'x-forwarded-for': `10.1.${n >> 8}.${n % 256}` });
  },
  quiet: [
    async ({ page }, use) => {
      const problems: string[] = [];
      const quiet = { allow: [] as RegExp[] };
      page.on('pageerror', (error) => problems.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text());
      });
      await use(quiet);
      expect(problems.filter((text) => !quiet.allow.some((pattern) => pattern.test(text)))).toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

/** The browser logs every answer above 399. Asking who is signed in is how the page finds out that nobody is. */
export const NOBODY = /status of 401/;

export async function signIn(page: Page): Promise<void> {
  await page.goto('/auth/github/start');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

/** The one job that e2e/server.ts holds. */
export async function openRun(page: Page): Promise<string> {
  await page.getByRole('link', { name: 'orders' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'orders' })).toBeVisible();
  return new URL(page.url()).pathname;
}

import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { evidenceReport, publicRun, walkthrough } from '@midstep/contract';
import type { Page } from '@playwright/test';
import { BARE, UNMEASURED } from '../playwright.config.ts';
import { expect, NOBODY, openRun, signIn, test } from './fixtures.ts';

const PUBLIC = [
  '/',
  '/walkthrough',
  '/runs',
  '/report',
  ...[
    'mechanism',
    'install',
    'github-app',
    'coverage',
    'security',
    'operations',
    'reliability',
    'api',
    'benchmarks',
    'capabilities',
    'architecture',
  ].map((name) => `/docs/${name}`),
  '/no/such/page',
];

/** What has to hold on every page at every size. */
async function holds(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.getByText(/^Loading /)).toHaveCount(0);
  await expect(page).toHaveTitle(/ · Midstep$/);
  const wide = await page.evaluate(() => {
    const room = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= room) return [];
    return [...document.querySelectorAll('body *')]
      .filter((e) => e.getBoundingClientRect().right > room + 1 && e.closest('.scroll, pre') === null)
      .map((e) => `${e.tagName}.${e.className}`);
  });
  expect(wide, 'nothing is wider than the screen').toEqual([]);
  const small = await page.evaluate(() =>
    [...document.querySelectorAll('button, input, select, summary, a.button, nav a')]
      .map((e) => ({ what: `${e.tagName} ${e.textContent.trim().slice(0, 30)}`, box: e.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && box.left >= 0 && box.top > -100 && (box.height < 24 || box.width < 24))
      .map(({ what, box }) => `${what} ${Math.round(box.width)}x${Math.round(box.height)}`),
  );
  // The box of a checkbox is small, but its whole label can be pressed.
  expect(
    small.filter((s) => !s.startsWith('INPUT')),
    'everything can be hit with a finger',
  ).toEqual([]);
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

for (const path of PUBLIC) {
  test(`public page ${path}`, async ({ page }) => {
    await page.goto(path);
    await holds(page);
  });
}

test('the page to sign in', async ({ page, quiet }) => {
  quiet.allow.push(NOBODY);
  await page.goto('/app');
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
  await holds(page);
});

test('the owner’s pages', async ({ page, quiet }) => {
  await signIn(page);
  await holds(page);
  const run = await openRun(page);
  await holds(page);
  const pages = ['/app/runs', '/app/runs?open=7002-1&page=2', '/app/points', '/app/cluster', '/app/evidence', '/app/settings'];
  for (const path of [`${run}/inspect`, `${run}/replays`, ...pages]) {
    await page.goto(path);
    await holds(page);
  }
  quiet.allow.push(/status of 404/);
  await page.goto('/app/runs/no-such-run');
  await expect(page.getByRole('alert')).toBeVisible();
  await holds(page);
});

test('a copy of the repository with no configuration says what is missing', async ({ page, quiet }) => {
  quiet.allow.push(NOBODY);
  await page.goto(BARE);
  await expect(page.getByRole('contentinfo')).toContainText('Infrastructure not connected');
  await holds(page);
  await page.goto(`${BARE}/app`);
  await expect(page.getByText('Nobody can sign in yet.')).toBeVisible();
  await holds(page);
});

test('a copy of the repository shows the run that is recorded in it, and nothing else', async ({ page }) => {
  const recorded = evidenceReport.parse(JSON.parse(readFileSync('results/summary.json', 'utf8')));
  const github = evidenceReport.parse(JSON.parse(readFileSync('results/github/summary.json', 'utf8')));
  await page.goto(`${BARE}/report`);
  for (const [name, { checks }] of [
    ['The mechanism, without GitHub', recorded],
    ['A real GitHub job', github],
  ] as const) {
    const section = page.getByRole('region', { name, exact: true }).first();
    await expect(section.getByText(`${checks.filter((c) => c.result === 'pass').length} of ${checks.length} passed.`)).toBeVisible();
    for (const { title } of checks) await expect(section.getByRole('rowheader', { name: title, exact: true })).toBeVisible();
  }
  await expect(page.getByRole('link', { name: 'The job on GitHub' })).toHaveAttribute('href', github.job!.url);
  await holds(page);
  // The start page leads with the real job, not with the driver's timings.
  await page.goto(BARE);
  const real = page.getByRole('region', { name: 'A real GitHub job' });
  await expect(real.getByRole('link', { name: 'The job on GitHub' })).toHaveAttribute('href', github.job!.url);
  await expect(real.getByRole('link', { name: `${github.checks.length} of ${github.checks.length} checks` })).toBeVisible();
  await holds(page);
});

test('of a long run only what failed is open, and the runs can be told apart', async ({ page }) => {
  const runs = ['results/github/run.json', 'results/driver-run.json'].map((file) =>
    publicRun.parse(JSON.parse(readFileSync(file, 'utf8'))),
  );
  await page.goto(`${BARE}/runs`);
  const shown = page.getByRole('region', { name: /^Run / });
  await expect(shown).toHaveCount(2);
  await holds(page);
  for (const [index, run] of runs.entries()) {
    const section = shown.nth(index);
    // This copy of the repository has never had a machine, so nothing in it may look as if one could be opened.
    await expect(section.getByText('History only.')).toBeVisible();
    await expect(section.getByText('Ready', { exact: true })).toHaveCount(0);
    const failed = run.steps.findIndex((step) => step.state === 'failed');
    await expect(
      section
        .getByRole('listitem')
        .filter({ hasText: `Covered step ${run.steps[failed]!.ordinal}` })
        .first(),
    ).toBeVisible();
    const before = section.getByText(`${failed} steps before it: all passed`);
    const first = section.getByRole('list', { name: new RegExp(`^${failed} steps before it`) });
    await expect(first).toBeHidden();
    await before.focus();
    await page.keyboard.press('Enter');
    await expect(first.getByRole('listitem')).toHaveCount(failed);
    await expect(first).toBeVisible();
    // The same step run again is one line, however often it was asked for.
    await expect(section.getByText(/^Covered step \d+, unchanged:$/)).toHaveCount(1);
  }
  await holds(page);

  await page.getByRole('button', { name: 'GitHub jobs 1' }).click();
  await expect(page).toHaveURL(/show=github$/);
  await expect(shown).toHaveCount(1);
  await expect(shown.getByRole('heading', { level: 2 })).toHaveText(/GitHub job$/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'GitHub jobs 1' })).toHaveAttribute('aria-pressed', 'true');
  await expect(shown).toHaveCount(1);
  await page.getByRole('button', { name: 'Without GitHub 1' }).click();
  await expect(shown.getByRole('heading', { level: 2 })).toHaveText(/without GitHub$/);
});

test('anybody can walk through the recorded job, without signing in and without a machine', async ({ page }) => {
  const file = 'results/github/walkthrough.json';
  const recorded = walkthrough.parse(JSON.parse(readFileSync(file, 'utf8')));
  const asked: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' || /\/api\/(?!status$|public\/)/.test(request.url())) asked.push(request.url());
  });
  await page.goto(BARE);
  await page.getByRole('link', { name: 'See inside a failed job' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Inside a failed job' })).toBeFocused();
  // One part at a time, with the arrow keys as in any row of tabs.
  await page.getByRole('tab', { name: 'It fails' }).focus();
  for (const name of ['Open it', 'Run it again', 'What stayed as it was']) {
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name })).toBeFocused();
    await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('This part was not recorded.')).toHaveCount(0);
    await holds(page);
  }
  await page.goto(`${BARE}/walkthrough?part=2`);
  const lines = (text: string) => text.trim().split('\n');
  for (const [name, scene] of [
    ['Rows in Postgres', 'copy.postgres'],
    ['A value held only in memory', 'copy.memory'],
    ['Running processes', 'copy.processes'],
    ['The workspace', 'copy.workspace'],
    ['Ways out of the copy', 'copy.network'],
  ] as const) {
    const button = page.getByRole('button', { name });
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    const text = await page.getByRole('group', { name, exact: true }).innerText();
    expect(lines(text)).toEqual(lines(recorded.scenes[scene]!));
    await holds(page);
  }
  expect(asked).toEqual([]);
});

test('when a part of the site cannot be loaded, the rest of it still works', async ({ page, quiet }) => {
  quiet.allow.push(/ERR_FAILED|Failed to fetch dynamically imported module|error loading dynamically imported/i);
  await page.goto(BARE);
  await page.route('**/assets/report-*.js', (route) => route.abort());
  await page.getByRole('link', { name: 'Report', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'This page could not be shown' })).toBeVisible();
  await holds(page);
  await page.getByRole('link', { name: 'Runs', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Recorded runs' })).toBeVisible();
  await page.goBack();
  await page.unroute('**/assets/report-*.js');
  await page.getByRole('button', { name: 'Load it again' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Report' })).toBeVisible();
});

test('without a recorded run the pages say so', async ({ page }) => {
  await page.goto(`${UNMEASURED}/report`);
  await expect(page.getByText('No live run has been recorded yet').first()).toBeVisible();
  await holds(page);
  await page.goto(`${UNMEASURED}/walkthrough`);
  await expect(page.getByText('Nothing has been recorded yet.')).toBeVisible();
  await holds(page);
  await page.goto(UNMEASURED);
  await expect(page.getByText('No job from GitHub has been looked at on this installation yet.')).toBeVisible();
  await holds(page);
  await page.goto(`${UNMEASURED}/runs`);
  await expect(page.getByText('No run has been published yet.')).toBeVisible();
  await holds(page);
});

test('the keyboard is enough', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to the content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main$/);
  await page.keyboard.press('Tab');
  const first = page.getByRole('link', { name: 'See inside a failed job' });
  await expect(first).toBeFocused();
  expect(await first.evaluate((e) => getComputedStyle(e).outlineStyle)).not.toBe('none');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Inside a failed job' })).toBeFocused();
});

test('a box is a stop for the keyboard only while it has something to scroll to', async ({ page }) => {
  await page.goto(BARE);
  const change = page.getByLabel('Change to a workflow file');
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(change).toHaveAttribute('tabindex', '-1');
  await page.setViewportSize({ width: 320, height: 800 });
  await change.evaluate((e) => (e.style.whiteSpace = 'pre'));
  await change.evaluate((e) => e.append('x'.repeat(200)));
  await expect(change).toHaveAttribute('tabindex', '0');
  await change.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => change.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
});

test('every link inside the site leads to a page', async ({ page, request }) => {
  const seen = new Set<string>();
  const queue = ['/'];
  const broken: string[] = [];
  while (queue.length > 0) {
    const path = queue.shift()!;
    await page.goto(path);
    await expect(page.getByText(/^Loading /)).toHaveCount(0);
    if (await page.getByRole('heading', { level: 1, name: 'There is no such page' }).isVisible()) broken.push(path);
    const hash = path.split('#')[1];
    if (hash !== undefined && (await page.locator(`[id="${hash}"]`).count()) === 0) broken.push(path);
    for (const href of await page.locator('a[href^="/"]').evaluateAll((all) => all.map((a) => a.getAttribute('href') ?? ''))) {
      if (seen.has(href) || href.startsWith('/app') || href.startsWith('/auth')) continue;
      seen.add(href);
      queue.push(href);
    }
  }
  expect(broken).toEqual([]);
  expect(seen.size).toBeGreaterThan(12);
  expect((await request.get('/assets/no-such-file.js')).status()).toBe(404);
});

test('the life of a job can be stepped through, and shows only what was recorded', async ({ page }) => {
  const { scenes } = walkthrough.parse(JSON.parse(readFileSync('results/github/walkthrough.json', 'utf8')));
  await page.goto(BARE);
  const track = page.locator('.track');
  const stages = track.getByRole('tab');
  await expect(stages).toHaveCount(5);
  await expect(track.getByText('Recording', { exact: true })).toBeVisible();
  // Somebody who asked for less motion gets none that they did not start.
  await expect(stages.first()).toHaveAttribute('aria-selected', 'true');
  await expect(track.getByRole('button', { name: 'Play' })).toBeVisible();
  await stages.first().focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(track.getByRole('heading', { name: 'Captured again as it failed' })).toBeVisible();
  await expect(track.getByLabel('What the failed step printed on GitHub')).toHaveText(scenes['log.failed']!.trim());
  await page.keyboard.press('End');
  await expect(stages.last()).toBeFocused();
  await holds(page);
});

test.describe('with motion', () => {
  test.use({ contextOptions: { reducedMotion: 'no-preference' } });
  test('the life of a job plays once, and stops for whoever wants to look', async ({ page }) => {
    await page.goto(BARE);
    const track = page.locator('.track');
    await track.scrollIntoViewIfNeeded();
    await expect(track.getByRole('tab', { name: 'Before' })).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await track.getByRole('button', { name: 'Pause' }).click();
    await expect(track.getByRole('button', { name: 'Play' })).toBeVisible();
    await track.getByRole('tab', { name: 'Open it' }).click();
    await page.waitForTimeout(4_000);
    await expect(track.getByRole('tab', { name: 'Open it' })).toHaveAttribute('aria-selected', 'true');
  });
});

import { existsSync, readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { evidenceReport, publicRun, walkthrough } from '@midstep/contract';
import type { Locator, Page } from '@playwright/test';
import { BARE, UNMEASURED } from '../playwright.config.ts';
import { expect, NOBODY, openRun, signIn, test } from './fixtures.ts';

const PUBLIC = [
  '/',
  '/walkthrough',
  '/live',
  '/runs',
  '/report',
  ...[
    'mechanism',
    'virtax',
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
    'onset',
    'cold-copies',
    'another-worker',
  ].map((name) => `/docs/${name}`),
  '/no/such/page',
];

/** On a phone the links of the site are behind a button. */
async function links(page: Page): Promise<Locator> {
  const button = page.getByRole('button', { name: 'Menu', exact: true });
  if ((await button.isVisible()) && (await button.getAttribute('aria-expanded')) === 'false') await button.click();
  return page.getByRole('navigation', { name: 'Main' });
}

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
  const pages = [
    '/app/runs',
    '/app/runs?open=7002-1&page=2',
    '/app/points',
    '/app/cluster',
    '/app/evidence',
    '/app/settings',
    '/app/repositories',
    '/app/repositories/connect',
  ];
  for (const path of [`${run}/inspect`, `${run}/replays`, ...pages]) {
    await page.goto(path);
    await holds(page);
  }
  await page.goto('/app/repositories');
  await page.getByRole('link', { name: 'owner/fixture' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'owner/fixture' })).toBeVisible();
  await holds(page);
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
  // The start page says the same as the records, and tells the real job from the driver.
  await page.goto(BARE);
  const proof = page.getByRole('region', { name: 'Measured on a real virtax cluster.' });
  await expect(proof.getByRole('link', { name: 'The job on GitHub' })).toHaveAttribute('href', github.job!.url);
  const broker = evidenceReport.parse(JSON.parse(readFileSync('results/broker/summary.json', 'utf8')));
  for (const [name, { checks, gitSha }] of [
    ['A real job of GitHub Actions', github],
    ['The driver, on a stock image', recorded],
    ['The driver, through the host broker', broker],
  ] as const) {
    const row = proof.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
    await expect(row).toContainText(`${checks.filter((c) => c.result === 'pass').length} of ${checks.length}`);
    await expect(row).toContainText(gitSha!.slice(0, 7));
  }
  for (const metric of ['capture_ready_ms', 'inspect_launch_ms', 'replay_launch_ms']) {
    const { median, n } = github.stats.find((s) => s.metric === metric)!;
    await expect(proof.getByText(`${median} msmedian of ${n}`)).toBeVisible();
  }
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
  await page.getByRole('link', { name: 'Explore a recorded run' }).first().click();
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
  await (await links(page)).getByRole('link', { name: 'Evidence', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'This page could not be shown' })).toBeVisible();
  await holds(page);
  await page.getByRole('link', { name: 'Recorded runs', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Recorded runs' })).toBeVisible();
  await page.goBack();
  await page.unroute('**/assets/report-*.js');
  await page.getByRole('button', { name: 'Load it again' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Evidence' })).toBeVisible();
});

test('the start page and the evidence show the searches as they were recorded, the wrong ones too', async ({ page }) => {
  const read = (file: string) => JSON.parse(readFileSync(`results/${file}`, 'utf8')) as { verdict: { last: Side; first: Side } };
  interface Side {
    passed: number;
    failed: number;
  }
  const { last, first } = read('onset/draw.json').verdict;
  await page.goto('/');
  const finding = page.getByRole('region', { name: 'A copy keeps the state, and not the timing. We measured it.' });
  await expect(finding.getByRole('link', { name: 'virtax confirmed it' })).toBeVisible();
  await expect(finding.getByRole('row', { name: /as released/ })).toHaveCount(2);
  await expect(finding.getByRole('row', { name: /Our lab, with our patch/ })).toContainText('24 of 24');
  await expect(page.getByRole('region', { name: 'Why virtax?' }).getByRole('row')).toHaveCount(7);
  const flaky = page.getByRole('region', { name: 'When did the flaky test go wrong?' });
  await expect(flaky).toContainText(`${last.passed} of ${last.passed + last.failed} copies still passed`);
  await expect(flaky).toContainText(`${first.passed} of ${first.passed + first.failed} did`);
  await flaky.getByText('Every moment that was tried').click();
  await expect(flaky.getByRole('list', { name: 'Moments of the recorded run' })).toContainText('The pass was lost in here');
  await holds(page);
  await flaky.getByRole('link', { name: 'Every search' }).click();
  const searches = page.getByRole('region', { name: 'Searches for a moment that is known', exact: true });
  await expect(searches).toContainText('right 7 of 7 times on our server');
  await expect(searches.getByRole('table')).toHaveCount(4);
  await expect(searches.getByText('No', { exact: true })).toHaveCount(5);
  await expect(searches.getByRole('row', { name: /with our patch/ })).toContainText('24 of 24');
  await holds(page);
});

test('a failed machine on another worker is shown as it was recorded, and as no more than that', async ({ page }) => {
  const record = JSON.parse(readFileSync('results/portable/cross-worker.json', 'utf8')) as {
    routes: { summary: [{ good: number; of: number }] }[];
  };
  await page.goto('/');
  const part = page.getByRole('region', { name: 'The worker died too? Open the machine on another one.' });
  for (const [i, { summary }] of record.routes.entries())
    await expect(part.getByRole('row').nth(i + 1)).toContainText(`${summary[0].good} of ${summary[0].of}`);
  await expect(part).toContainText('the loss of a worker, and not of a server');
  await part.getByRole('link', { name: 'The evidence' }).click();
  await expect(page.getByRole('region', { name: 'On another worker', exact: true })).toContainText(
    'The server itself and the storage were never lost',
  );
});

test('without a recorded run the pages say so', async ({ page }) => {
  await page.goto(`${UNMEASURED}/report`);
  await expect(page.getByText('No live run has been recorded yet').first()).toBeVisible();
  await holds(page);
  await page.goto(`${UNMEASURED}/walkthrough`);
  await expect(page.getByText('Nothing has been recorded yet.')).toBeVisible();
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
  await expect(page.getByRole('link', { name: 'Open a failed machine' }).first()).toBeFocused();
  await page.keyboard.press('Tab');
  const first = page.getByRole('link', { name: 'Explore a recorded run' }).first();
  await expect(first).toBeFocused();
  expect(await first.evaluate((e) => getComputedStyle(e).outlineStyle)).not.toBe('none');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Inside a failed job' })).toBeFocused();
});

test('a box is a stop for the keyboard only while it has something to scroll to', async ({ page }) => {
  await page.goto(BARE);
  const change = page.getByLabel('What the failed step printed on GitHub');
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

test('the start page opens with the recorded job, whole and still', async ({ page }) => {
  const job = evidenceReport.parse(JSON.parse(readFileSync('results/github/summary.json', 'utf8'))).job!;
  const asked: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/(?!status$)/.test(request.url())) asked.push(request.url());
  });
  await page.goto(BARE);
  const shown = page.getByRole('figure', { name: 'Job orders of Midstep demo' });
  await expect(shown.getByText('Recorded demonstration')).toBeVisible();
  await expect(shown.getByRole('link', { name: 'The job on GitHub' })).toHaveAttribute('href', job.url);
  await expect(shown.locator('.stations > li')).toHaveCount(5);
  await expect(shown.getByText('20 of 20 exit 1')).toBeVisible();
  await expect(shown.getByText('refund -1250')).toBeVisible();
  // On a screen as wide as a laptop's, all that somebody needs in order to go on is there without scrolling.
  const { width, height } = page.viewportSize()!;
  for (const what of [
    page.getByRole('heading', { level: 1 }),
    page.getByRole('link', { name: 'Explore a recorded run' }).first(),
    ...(width >= 1024 ? [shown] : []),
  ]) {
    const box = (await what.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  }
  // What the page tells came with the page.
  expect(asked).toEqual([]);
});

test('the start page is whole a moment later, and whoever comes back finds their place', async ({ page }) => {
  await page.goto(BARE);
  // Without these two, a slow phone lays the page out in a font of its own first, which takes it seconds.
  await expect(page.locator('link[rel=preload][as=font]')).toHaveCount(2);
  const last = page.getByRole('region', { name: 'See what a failed job leaves behind.' });
  await last.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(1000);
  await last.getByRole('link', { name: 'Explore a recorded run' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Inside a failed job' })).toBeVisible();
  await page.goBack();
  await expect(last).toBeInViewport();
});

test('each step of the mechanism can be reached at once, and says where it is written', async ({ page }) => {
  await page.goto(`${BARE}/#how-it-works`);
  const flow = page.locator('.flow');
  const steps = flow.locator('.node');
  await expect(steps).toHaveCount(9);
  await expect(flow.locator('[aria-expanded="true"]')).toHaveCount(0);
  await holds(page);
  const documents = new Set<string>();
  await flow.getByRole('button', { name: 'Go through it step by step' }).click();
  for (let n = 1; n <= 9; n++) {
    await expect(steps.nth(n - 1)).toHaveAttribute('aria-expanded', 'true');
    await expect(flow.locator('[aria-expanded="true"]')).toHaveCount(1);
    await expect(flow.getByRole('status')).toContainText(`Step ${n} of 9`);
    await expect(flow.getByText('What has to hold')).toBeVisible();
    const files = await flow.locator('.about a.mono').allInnerTexts();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(existsSync(file), file).toBe(true);
    documents.add((await flow.locator('.about a:not(.mono)').getAttribute('href'))!);
    // The button that was pressed is gone with the last step. The keyboard finds its successor in the same place.
    if (n < 9) {
      const next = flow.getByRole('button', { name: 'Next' });
      await expect(next).toBeFocused();
      await page.keyboard.press('Enter');
    }
  }
  await holds(page);
  await flow.getByRole('button', { name: 'Show full flow' }).click();
  await expect(flow.locator('[aria-expanded="true"]')).toHaveCount(0);
  await steps.nth(6).click();
  await expect(flow.getByRole('heading', { name: 'A copy with no network' })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(steps.nth(7)).toBeFocused();
  await expect(steps.nth(7)).toHaveAttribute('aria-expanded', 'true');
  for (const path of documents) {
    await page.goto(BARE + path);
    await expect(page.getByRole('heading', { level: 1, name: 'There is no such page' })).toHaveCount(0);
    const hash = path.split('#')[1];
    if (hash !== undefined) await expect(page.locator(`[id="${hash}"]`)).toBeInViewport();
  }
});

test('the example is the workflow file, and can be copied', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BARE });
  await page.goto(BARE);
  const section = page.getByRole('region', { name: 'Add Midstep to a supported GitHub Actions job.' });
  await section.getByRole('button', { name: 'Copy' }).click();
  await expect(section.getByRole('status')).toHaveText('Copied');
  const copied = (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n');
  const file = readFileSync('.github/workflows/midstep-demo.yml', 'utf8').replaceAll('\r\n', '\n');
  expect(copied).toMatch(/^jobs:\n/);
  expect(file.endsWith(copied)).toBe(true);
  await expect(section.locator('mark')).toHaveText([/runs-on: \[self-hosted, midstep\]/, /defaults:/, /run:/, /shell: \/opt\/midstep/]);
});

test('the links at the top lead to their places, and the menu of a phone gets out of the way', async ({ page }) => {
  await page.goto(`${BARE}/docs/security`);
  await (await links(page)).getByRole('link', { name: 'How it works' }).click();
  await expect(page).toHaveURL(`${BARE}/#how-it-works`);
  await expect(page.getByRole('heading', { name: 'A CI runner cannot be allowed to wake up twice.' })).toBeInViewport();
  const button = page.getByRole('button', { name: 'Menu', exact: true });
  if (!(await button.isVisible())) return;
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  await holds(page);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Why virtax' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(button).toBeFocused();
  await button.click();
  await page.getByRole('heading', { name: 'A CI runner cannot be allowed to wake up twice.' }).click();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

test.describe('with motion', () => {
  test.use({ contextOptions: { reducedMotion: 'no-preference' } });
  test('the picture at the top plays once, in less than three seconds, and hides nothing meanwhile', async ({ page }) => {
    await page.goto(BARE);
    const again = page.getByRole('button', { name: 'Replay animation' });
    await again.click();
    const runs = await page.evaluate(() =>
      document.getAnimations().map((animation) => {
        const { endTime, iterations } = animation.effect!.getComputedTiming();
        return { end: Number(endTime), iterations };
      }),
    );
    expect(runs.length).toBeGreaterThan(5);
    expect(Math.max(...runs.map(({ end }) => end))).toBeLessThan(3000);
    expect(runs.every(({ iterations }) => iterations === 1)).toBe(true);
    for (const text of await page.locator('.specimen').locator('.name, .says, dt, dd, h2').all()) {
      expect(await text.evaluate((e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true }))).toBe(true);
    }
  });
});
test('without motion there is nothing to replay', async ({ page }) => {
  await page.goto(BARE);
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  await expect(page.getByRole('button', { name: 'Replay animation' })).toHaveCount(0);
});

test('a visitor opens the failed machine, asks it, and runs the step again, without signing in', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('main').getByRole('link', { name: 'Open a failed machine, live' })).toBeVisible();
  await (await links(page)).getByRole('link', { name: 'Try it live' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Open a failed machine' })).toBeVisible();
  await expect(page.getByText('The state is the same, and the timing is not')).toBeVisible();
  await page.getByRole('button', { name: 'Open the failed machine' }).click();
  await expect(page.getByText(/seconds after you pressed/)).toBeVisible();
  await page.getByRole('button', { name: /Running processes/ }).click();
  await expect(page.getByLabel(/Running processes/)).toContainText('postgres');
  await holds(page);
  await page.getByRole('button', { name: 'Delete this copy' }).click();
  await expect(page.getByText('That copy is deleted.')).toBeVisible();
  await page.getByRole('button', { name: 'Run it unchanged, 3 times' }).click();
  await expect(page.getByText(/^(It failed again|It passed|\d of 3 passed)/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('What the step printed')).toHaveCount(3);
  await holds(page);
});

test('where no failed machine is open, the page says so and the start page does not offer it', async ({ page }) => {
  await page.goto(`${BARE}/`);
  await expect(page.getByRole('link', { name: 'Explore a recorded run' }).first()).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Open a failed machine' })).toHaveCount(0);
  await expect((await links(page)).getByRole('link', { name: 'Try it live' })).toHaveCount(0);
  await page.goto(`${BARE}/live`);
  await expect(page.getByText('No failed machine is open here just now.')).toBeVisible();
});

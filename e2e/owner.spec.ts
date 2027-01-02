import type { JobDetail, MeResponse } from '@midstep/contract';
import type { Page } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { expect, menu, NOBODY, openRun, signIn, test } from './fixtures.ts';

/** From now on the server says that every point of the job has run out. */
async function runOut(page: Page): Promise<void> {
  await page.route(/\/api\/jobs\/job_[0-9a-f]+$/, async (route) => {
    const answer = await route.fetch();
    const run = (await answer.json()) as JobDetail;
    for (const step of run.steps) {
      for (const point of step.points) {
        Object.assign(point, { state: 'deleted', reason: 'expired', usable: false, unusableReason: 'The retention period ended.' });
      }
    }
    await route.fulfill({ response: answer, json: run });
  });
}

/** Longer than any retention time of the test server. */
const THREE_DAYS_MS = 72 * 3_600_000;

test('somebody who is not signed in sees how to, and why it did not work', async ({ page, quiet }) => {
  quiet.allow.push(NOBODY);
  await page.goto('/app');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  const reasons = {
    not_approved: 'has not been approved',
    sign_in_expired: 'expired',
    sign_in_canceled: 'not finished',
    github_sign_in_failed: 'did not confirm',
    something_else: 'did not work',
  };
  for (const [code, words] of Object.entries(reasons)) {
    await page.goto(`/app?sign-in=${code}`);
    await expect(page.getByRole('alert')).toContainText(words);
  }
  await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  await (await menu(page)).getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
});

test('a run says what was covered and what was not', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await expect(page.getByText('2 of 4 covered.')).toBeVisible();
  await expect(page.getByText('3 of 3 points can be used.')).toBeVisible();
  const steps = page.getByRole('region', { name: 'Steps' });
  for (const name of ['Set up job', 'Run actions/checkout', 'Start Postgres and the keeper', 'Check the orders']) {
    await expect(steps.getByText(name, { exact: true })).toBeVisible();
  }
  await expect(steps.getByRole('link', { name: 'Open the failed machine' })).toHaveCount(1);
  // The job kept every point, so the step that passed can be run again too.
  await expect(steps.getByRole('link', { name: 'Run this step again' })).toHaveCount(2);
  await expect(page.getByRole('link', { name: 'Run on GitHub' })).toHaveAttribute('href', /^https:\/\/github\.com\//);
});

test('the failed machine can be opened, looked at, used and ended', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Open the failed machine' }).click();
  await page.getByRole('button', { name: 'Open the failed machine' }).click();
  await expect(page.getByText('Time left:')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('This copy cannot send anything out.')).toBeVisible();

  await page
    .getByRole('button', { name: /process/i })
    .first()
    .click();
  await expect(page.getByText('keeper.sh')).toBeVisible();

  await page.getByRole('button', { name: 'Open a terminal' }).click();
  await page.getByLabel('Command').fill('ls -la /tmp');
  await page.keyboard.press('Enter');
  const screen = page.getByRole('log', { name: 'Terminal output' });
  await expect(screen).toContainText('ls -la /tmp');
  // Colour codes are taken out, not shown and not obeyed.
  await expect(screen).toHaveText(/^runner@copy:~\$ ls -la \/tmp/);
  await page.getByRole('button', { name: 'Close the terminal' }).click();
  await expect(page.getByText('The terminal ended')).toBeVisible();

  // The address leads back to the same copy.
  await page.reload();
  await expect(page.getByText('Time left:')).toBeVisible();

  // The question gets the focus, not the answer that deletes the copy, and the button gets it back.
  const end = page.getByRole('button', { name: 'Delete this copy' });
  await end.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.confirm')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Delete it', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Keep it open' }).click();
  await expect(end).toBeFocused();
  await expect(page.getByText('Time left:')).toBeVisible();
  await page.getByRole('button', { name: 'Delete this copy' }).click();
  await page.getByRole('button', { name: 'Delete it', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Ended' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Open another copy' })).toBeVisible();

  // Only the copy is gone. The step can be run again from here, without looking for the way.
  const onward = page.getByRole('region', { name: 'Go on from here' });
  await expect(onward.getByText('Ready', { exact: true })).toHaveCount(2);
  await onward.getByRole('link', { name: 'Run this step again' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Run a step again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run it unchanged' })).toBeEnabled();
});

test('several pasted lines are shown before any of them is run', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Open the failed machine' }).click();
  await page.getByRole('button', { name: 'Open the failed machine' }).click();
  await expect(page.getByText('Time left:')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Open a terminal' }).click();
  const field = page.getByLabel('Command', { exact: true });
  const screen = page.getByRole('log', { name: 'Terminal output' });
  await expect(screen).toContainText('runner@copy');
  const paste = (text: string) =>
    field.evaluate((element, data) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text', data);
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);

  await paste('Your server is ready.\n\n- Open the page (it is live).\n- Then look at the orders.\n');
  const box = page.getByRole('group', { name: 'What was pasted' });
  await expect(box).toContainText('This reads like text, not like commands.');
  await box.getByRole('button', { name: 'Do not send' }).click();
  await expect(screen).not.toContainText('Your server');

  await paste('```sh\n$ echo first\n$ echo second\n```\n');
  await expect(box.getByLabel('Lines to send')).toHaveText('echo first\necho second');
  await box.getByRole('button', { name: 'Run 2 lines' }).click();
  await expect(screen).toContainText('echo second');

  // The arrow keys bring back what was typed.
  await field.fill('uptime');
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('');
  await page.keyboard.press('ArrowUp');
  await expect(field).toHaveValue('uptime');
  await page.keyboard.press('ArrowDown');
  await expect(field).toHaveValue('');
  await page.getByRole('button', { name: 'Delete this copy' }).click();
  await page.getByRole('button', { name: 'Delete it', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open another copy' })).toBeEnabled({ timeout: 15_000 });
});

test('a step can be run again, and each attempt is counted as it ended', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Run this step again' }).last().click();
  await page.getByRole('spinbutton', { name: 'Attempts' }).fill('2');
  await page.getByRole('button', { name: 'Run it unchanged' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Mixed outcomes: 1 of 2 completed replays failed.' })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByText('Output of attempt 1').click();
  await expect(page.getByLabel('Output of attempt 1')).toHaveText(/order 7 has the kind refund|every order is accounted for/);
});

test('the moment at which a step was lost is found, shown as a picture and in words, and kept with the run', async ({ page }, info) => {
  test.slow();
  await signIn(page);
  const run = await openRun(page);
  await page.getByRole('link', { name: 'Find the moment it was lost' }).last().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Find the moment it was lost' })).toBeVisible();
  await page.getByRole('button', { name: 'Find the moment' }).click();
  await expect(page.getByRole('button', { name: 'Cancel the search' })).toBeVisible();
  const answer = page.getByRole('heading', { name: /^The pass was lost between 0\.\d\d s and \d\.\d\d s\.$/ });
  await expect(answer).toBeVisible({ timeout: 60_000 });

  const moments = page.getByRole('list', { name: 'Moments of the recorded run' });
  const rows = await moments.getByRole('listitem').allInnerTexts();
  const lost = rows.findIndex((row) => row.includes('The pass was lost in here'));
  expect(rows[0]).toMatch(/Before the step\s+\d+ of 12 passed, a plain replay/);
  // Twelve, or six more at a time as long as the two did not differ clearly.
  expect(rows[lost - 1]).toMatch(/[1-9]\d* of (12|18|24|30) passed/);
  expect(rows[lost + 1]).toMatch(/\b0 of (12|18|24|30) passed/);
  // On a phone the list is the picture.
  await expect(page.locator('.run-picture')).toBeVisible({ visible: info.project.name !== 'phone' });
  const changed = page.getByRole('region', { name: /^What changed from/ });
  await expect(changed.getByText('reporter')).toBeVisible();
  await expect(changed.getByText('/work/counter')).toBeVisible();

  // Nothing is wider than the screen, and nothing is hidden from a screen reader that the picture shows.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);

  await page.goto(run);
  await page
    .getByRole('region', { name: 'Copies made from this run' })
    .getByText(/The pass was lost between/)
    .first()
    .waitFor();
});

test('a search for the moment can be canceled', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Find the moment it was lost' }).last().click();
  await page.getByRole('spinbutton', { name: 'Copies of each moment' }).fill('40');
  await page.getByRole('button', { name: 'Find the moment' }).click();
  await page.getByRole('button', { name: 'Cancel the search' }).click();
  await page.getByRole('button', { name: 'Stop it', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Canceled' })).toBeVisible();
});

test('a source change is checked before it can be used', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Run this step again' }).last().click();
  // The commits that came after the one that the job ran, newest first. Choosing one checks it.
  const commits = page.getByLabel('Commit to test');
  await expect(commits.getByRole('option')).toHaveText([
    'None: run it unchanged',
    'ccccccc Update a dependency',
    'bbbbbbb Accept refunds',
    'Another commit, by its hash',
  ]);
  await commits.selectOption('c'.repeat(40));
  await expect(page.getByText('It cannot be used here.')).toBeVisible();
  await expect(page.getByText('package.json')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run it unchanged' })).toBeDisabled();

  // One that is not in the list can be named, and is checked in the same way.
  await commits.selectOption('Another commit, by its hash');
  const check = page.getByRole('button', { name: 'Check this change' });
  await expect(check).toBeDisabled();
  await page.getByLabel('Its hash').fill('b'.repeat(40));
  await check.click();
  await expect(page.getByText('It can be used. It changes 1 file: src/check.sh')).toBeVisible();
  // The change is shown inside the form, however long its lines are.
  const inside = await commits.evaluate((select) => {
    const [field, form] = [select.closest('fieldset')!, select.closest('form')!];
    return field.getBoundingClientRect().right <= form.getBoundingClientRect().right;
  });
  expect(inside).toBe(true);
  await page.getByRole('spinbutton', { name: 'Attempts' }).fill('1');
  await page.getByRole('button', { name: 'Run it with bbbbbbb' }).click();
  await expect(page.getByRole('heading', { name: /Check the orders with bbbbbbb/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Run the full workflow' })).toHaveAttribute(
    'href',
    /^https:\/\/github\.com\/owner\/fixture\/actions$/,
  );
  // What was tried is shown line by line, and next to what the step did on GitHub.
  await expect(page.getByLabel('The source change').locator('ins')).toHaveText(/^\+new/);
  const compared = page.getByRole('region', { name: 'Next to the original' });
  await expect(compared.getByRole('row', { name: /^In the job/ })).toContainText('Failed');
  await expect(compared.getByRole('row', { name: /^With bbbbbbb/ })).toBeVisible();
});

test('attempts that wait can be canceled', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Run this step again' }).last().click();
  await page.getByRole('spinbutton', { name: 'Attempts' }).fill('20');
  await page.getByRole('button', { name: 'Run it unchanged' }).click();
  await page.getByRole('button', { name: 'Cancel what is left' }).click();
  await page.getByRole('button', { name: 'Stop them' }).click();
  await expect(page.locator('.attempts').getByText('Canceled').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Cancel what is left' })).toHaveCount(0, { timeout: 20_000 });
});

test('a run is public only after the owner says so, and without the names of its steps', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('button', { name: 'Publish this run' }).click();
  await page.getByRole('button', { name: 'Do not publish' }).click();
  await page.getByRole('button', { name: 'Publish this run' }).click();
  await page.getByRole('button', { name: 'Publish it' }).click();
  await expect(page.getByText('This run is on the public page.')).toBeVisible();
  const run = page.url();

  await page.goto('/runs');
  await expect(page.getByRole('heading', { name: /GitHub job/ })).toBeVisible();
  await expect(page.getByText(/^\d+ points are still kept,$/)).toBeVisible();
  await expect(page.getByText('Check the orders')).toHaveCount(0);
  await expect(page.getByText('refund')).toHaveCount(0);

  await page.goto(run);
  await page.getByRole('button', { name: 'Take it off the public page' }).click();
  await page.getByRole('button', { name: 'Remove it' }).click();
  await expect(page.getByRole('button', { name: 'Publish this run' })).toBeVisible();
  await page.goto('/runs');
  await expect(page.getByText('No run has been published yet.')).toBeVisible();
});

test('a repository is connected from the list that GitHub gave, and its page says what is still missing', async ({ page }, info) => {
  const mine = `owner/shop-${info.project.name}`;
  await signIn(page);
  await (await menu(page)).getByRole('link', { name: 'Repositories' }).click();
  await page.getByRole('link', { name: 'Connect a repository' }).click();
  await expect(page.getByRole('link', { name: /^Install .+ on GitHub$/ })).toHaveAttribute('href', /^https:\/\/github\.com\/apps\//);

  // Signing in once more is how the list is read again, and it leads back here.
  await page.getByRole('link', { name: 'Read the list again' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Connect a repository' })).toBeVisible();
  const list = page.getByLabel('Repository', { exact: true });
  await expect(list.getByRole('option', { name: 'owner/fixture (connected already)' })).toBeDisabled();
  await list.selectOption({ label: `${mine}, private` });

  // A branch that GitHub does not know cannot be connected.
  const connect = page.getByRole('button', { name: `Connect ${mine}` });
  await page.getByLabel('Branch').fill('nowhere');
  await expect(page.getByText('GitHub knows no branch “nowhere”')).toBeVisible();
  await expect(connect).toBeDisabled();
  await page.getByLabel('Branch').fill('main');
  const file = page.getByLabel('Workflow file', { exact: true });
  await expect(file.getByRole('option')).toHaveText(['ci.yml', 'lint.yml', 'A new file for Midstep']);

  // With no file yet, there is one to commit. The link carries it to GitHub's own page.
  await file.selectOption('A new file for Midstep');
  await expect(page.getByRole('group', { name: 'The workflow file' })).toContainText('midstep-shell {0}');
  const url = await page.getByRole('link', { name: 'Open it as a new file on GitHub' }).getAttribute('href');
  expect(url).toMatch(new RegExp(`^https://github\\.com/${mine}/new/main\\?filename=`));
  expect(new URL(url!).searchParams.get('value')).toContain('runs-on: [self-hosted, midstep]');

  // Nothing is connected without the word that no secret is in it.
  await connect.click();
  await expect(page.getByRole('checkbox')).toBeFocused();
  await page.getByRole('checkbox').check();
  await connect.click();
  await expect(page.getByRole('heading', { level: 1, name: mine })).toBeVisible();
  await expect(page.getByText('Takes jobs')).toBeVisible();
  const setup = page.getByRole('region', { name: 'From a push to a captured job' });
  await expect(setup.getByRole('listitem').filter({ hasText: 'Workflow file' })).toContainText('Not there');
  await expect(setup.getByRole('link', { name: 'Start the workflow on GitHub' })).toHaveAttribute(
    'href',
    `https://github.com/${mine}/actions/workflows/midstep.yml`,
  );
  await expect(page.getByText('Nothing about a job for Midstep.')).toBeVisible();

  // Another file of it, which is there but is not one for Midstep, and what is wrong with it.
  const policy = page.getByRole('form', { name: 'What is trusted and kept' });
  await policy.getByLabel('Workflow file').fill('lint.yml');
  await policy.getByRole('button', { name: 'Save' }).click();
  await expect(setup.getByText('To fix').first()).toBeVisible();
  await expect(setup.getByRole('link', { name: /^Line \d+$/ }).first()).toHaveAttribute('href', /lint\.yml\?plain=1#L\d+$/);
});

test('the page of a repository shows what GitHub reported, saves its settings and turns it off and on', async ({ page, quiet }) => {
  await signIn(page);
  await (await menu(page)).getByRole('link', { name: 'Repositories' }).click();
  await page.getByRole('link', { name: 'owner/fixture' }).click();
  const setup = page.getByRole('region', { name: 'From a push to a captured job' });
  await expect(setup.getByText('In order', { exact: true })).toHaveCount(2);
  await expect(setup.getByText('1 of 2 steps covered')).toBeVisible();
  await expect(setup.getByRole('link', { name: 'orders' })).toBeVisible();
  const events = page.getByRole('region', { name: 'Events from GitHub' });
  await expect(events.getByRole('row')).not.toHaveCount(1);
  await expect(events.getByText('Taken').first()).toBeVisible();

  const policy = page.getByRole('form', { name: 'What is trusted and kept' });
  const save = policy.getByRole('button', { name: 'Save' });
  await expect(save).toBeDisabled();
  const hours = (await policy.getByLabel('Keep points for').inputValue()) === '48' ? '36' : '48';
  await policy.getByLabel('Keep points for').fill(hours);
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(policy.getByLabel('Keep points for')).toHaveValue(hours);

  await page.getByRole('button', { name: 'Stop taking its jobs' }).click();
  await page.getByRole('button', { name: 'Refuse them' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'You turned it off.' })).toBeVisible();
  await page.getByRole('button', { name: 'Take jobs again' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Takes jobs' })).toBeVisible();

  // Somebody else has changed the settings meanwhile. What was typed stays, and nothing is overwritten.
  quiet.allow.push(/status of 409/);
  await page.route('**/api/repos/*', async (route) => {
    const body = route.request().postDataJSON() as { policyVersion: number };
    await route.continue({ postData: JSON.stringify({ ...body, policyVersion: body.policyVersion - 1 }) });
  });
  await policy.getByLabel('Keep points for').fill('12');
  await save.click();
  await expect(policy.getByRole('alert')).toContainText('changed somewhere else');
  await expect(policy.getByLabel('Keep points for')).toHaveValue('12');
});

test('somebody with no repository is told how to start, and a guest cannot publish', async ({ page }) => {
  await page.route('**/api/repos', (route) => route.fulfill({ json: { repos: [] } }));
  await signIn(page);
  await expect(page.getByText('No repository is connected yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Connect a repository' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Connect a repository' })).toBeVisible();
  await page.unroute('**/api/repos');

  await page.route('**/api/me', async (route) => {
    const answer = await route.fetch();
    const me = (await answer.json()) as MeResponse;
    await route.fulfill({ response: answer, json: { ...me, user: { ...me.user, role: 'guest' } } });
  });
  await page.goto('/app/settings');
  await expect(page.getByText('Guest', { exact: true })).toBeVisible();
  await page.goto('/app');
  await openRun(page);
  await expect(page.getByRole('button', { name: 'Publish this run' })).toHaveCount(0);
});

test('when the controller does not answer, the page says so and can try again', async ({ page, quiet }) => {
  quiet.allow.push(/ERR_FAILED/);
  await signIn(page);
  await page.route('**/api/jobs/*', (route) => route.abort());
  await page.getByRole('link', { name: 'Details' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.unroute('**/api/jobs/*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('2 of 4 covered.')).toBeVisible();
});

test('a session that has ended leads back to the page to sign in', async ({ page, context, quiet }) => {
  quiet.allow.push(NOBODY);
  await signIn(page);
  await context.clearCookies();
  await page.getByRole('link', { name: 'Details' }).click();
  await expect(page.getByRole('link', { name: 'Go to sign-in' })).toBeVisible();
  await page.getByRole('link', { name: 'Go to sign-in' }).click();
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
});

test('the overview leads with the failure that can still be opened', async ({ page }) => {
  await signIn(page);
  const failure = page.getByRole('article', { name: 'orders' });
  await expect(page.getByRole('heading', { name: 'Failed, and can still be opened' })).toBeVisible();
  await expect(failure.getByRole('list', { name: 'How it failed' }).getByRole('listitem')).toHaveCount(3);
  await expect(failure.getByText('Can be opened for')).toBeVisible();
  await failure.getByRole('link', { name: 'Open the failed machine' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'The failed machine' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open the failed machine' })).toBeEnabled();
});

test('runs can be found, chosen, opened and turned over, and the address keeps all of it', async ({ page }) => {
  await signIn(page);
  await (await menu(page)).getByRole('link', { name: 'Runs' }).click();
  const list = page.getByRole('list', { name: 'Runs' });
  const rows = list.locator(':scope > li');
  await expect(rows).toHaveCount(20);
  await expect(page.getByRole('button', { name: 'Newer' })).toBeDisabled();
  await page.getByRole('button', { name: 'Older' }).click();
  await expect(page.getByText('Page 2 of 2')).toBeVisible();
  await expect(rows).toHaveCount(3);

  // Several jobs of one run are one line until somebody opens it.
  const many = page.getByRole('button', { name: '3 jobs in one run' });
  await expect(many).toHaveAttribute('aria-expanded', 'false');
  await many.focus();
  await page.keyboard.press('Enter');
  const jobs = page.getByRole('region', { name: 'Jobs of this run' });
  await expect(jobs.getByRole('row')).toHaveCount(4);
  await page.reload();
  await expect(jobs.getByRole('link', { name: 'round 2' })).toBeVisible();
  await many.click();
  await expect(jobs).toHaveCount(0);

  await page.getByRole('button', { name: /^Failed/ }).click();
  await expect(rows).toHaveCount(2);
  await expect(page).toHaveURL(/outcome=failed/);
  await page.getByRole('button', { name: /^All/ }).click();
  await page.getByRole('searchbox', { name: 'Search runs' }).fill('round');
  await expect(rows).toHaveCount(1);
  await expect(page).toHaveURL(/q=round/);
  await page.getByRole('searchbox').fill('no such thing');
  await expect(page.getByText('No run fits this.')).toBeVisible();
});

test('a run whose points have run out is history, and nothing offers to open it', async ({ page }) => {
  await signIn(page);
  await page.goto('/app/runs?q=7001');
  await page.getByRole('link', { name: 'orders' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'orders' })).toBeVisible();
  await expect(page.getByText('This page updates by itself')).toHaveCount(0);
  const run = page.url();
  await expect(page.getByText('Run this step again')).not.toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open the failed machine' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Run this step again' })).toHaveCount(0);
  await page.goto(`${run}/inspect`);
  await expect(page.getByRole('button', { name: 'Open the failed machine' })).toBeDisabled();
  await page.goto(`${run}/replays`);
  await expect(page.getByRole('button', { name: 'Run it unchanged' })).toBeDisabled();
});

test('a point that runs out while a page is open closes every way to it', async ({ page }) => {
  await page.clock.install();
  await signIn(page);
  const failure = page.getByRole('article', { name: 'orders' });
  await expect(failure.getByRole('link', { name: 'Open the failed machine' })).toBeVisible();
  await page.clock.fastForward(THREE_DAYS_MS);
  await expect(page.getByRole('heading', { name: 'No retained checkpoints' })).toBeVisible();
  await expect(failure.getByRole('link', { name: 'Open the failed machine' })).toHaveCount(0);

  await page.clock.setSystemTime(new Date());
  await page.goto('/app');
  const run = await openRun(page);
  await expect(page.getByText('3 of 3 points can be used.')).toBeVisible();
  await page.clock.fastForward(THREE_DAYS_MS);
  await expect(page.getByText('History only.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open the failed machine' })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Run this step again' })).toHaveCount(0);

  for (const [path, name] of [
    ['inspect', 'Open the failed machine'],
    ['replays', 'Run it unchanged'],
  ] as const) {
    await page.clock.setSystemTime(new Date());
    await page.goto(`${run}/${path}`);
    await expect(page.getByRole('button', { name })).toBeEnabled();
    await page.clock.fastForward(THREE_DAYS_MS);
    await expect(page.getByRole('button', { name })).toBeDisabled();
    await expect(page.getByText('The retention period ended.').first()).toBeVisible();
  }
});

test('when a point ran out between the page and the click, the page says so and asks again', async ({ page, quiet }) => {
  quiet.allow.push(/status of 409/);
  await signIn(page);
  const run = await openRun(page);
  const refusal = { error: { code: 'point_evicted', message: 'The retention period ended.', correlationId: 'test', retryable: false } };
  for (const [path, api, name] of [
    ['inspect', '**/steps/*/inspect', 'Open the failed machine'],
    ['replays', '**/steps/*/replays', 'Run it unchanged'],
  ] as const) {
    await page.goto(`${run}/${path}`);
    const button = page.getByRole('button', { name });
    await expect(button).toBeEnabled();
    await page.route(api, (route) => route.fulfill({ status: 409, json: refusal }));
    await runOut(page);
    await button.click();
    await expect(page.getByRole('alert')).toContainText('The retention period ended.');
    await expect(button).toBeDisabled();
    // What happened stays, and only the way to a copy is gone.
    await expect(page.getByRole('link', { name: 'orders' })).toBeVisible();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('after a copy has ended, another one is offered only while there is a point for it', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Open the failed machine' }).click();
  await page.getByRole('button', { name: 'Open the failed machine' }).click();
  await expect(page.getByText('Time left:')).toBeVisible({ timeout: 15_000 });
  await runOut(page);
  await page.getByRole('button', { name: 'Delete this copy' }).click();
  await page.getByRole('button', { name: 'Delete it', exact: true }).click();
  const another = page.getByRole('button', { name: 'Open another copy' });
  await expect(another).toBeDisabled({ timeout: 15_000 });
  await expect(another).toHaveAccessibleDescription('The retention period ended.');
});

test('what is typed before the terminal is open reaches it, and a lost one can be opened again', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Open the failed machine' }).click();
  await page.getByRole('button', { name: 'Open the failed machine' }).click();
  await expect(page.getByText('Time left:')).toBeVisible({ timeout: 15_000 });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/terminal-ticket', async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Open a terminal' }).click();
  await expect(page.getByLabel('Command')).toBeFocused();
  await page.keyboard.type('echo early');
  await page.keyboard.press('Enter');
  release();
  const screen = page.getByRole('log', { name: 'Terminal output' });
  await expect(screen).toContainText('echo early');
  await page.getByRole('button', { name: 'Close the terminal' }).click();
  const again = page.getByRole('button', { name: 'Connect again' });
  await expect(again).toBeFocused();
  await again.click();
  await page.getByLabel('Command').fill('echo late');
  await page.keyboard.press('Enter');
  await expect(screen).toContainText('echo late');
  // What was there before is still there.
  await expect(screen).toContainText('echo early');
  await page.getByRole('button', { name: 'Delete this copy' }).click();
  await page.getByRole('button', { name: 'Delete it', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open another copy' })).toBeEnabled({ timeout: 15_000 });
});

test('points, cluster and evidence show what is there now', async ({ page }) => {
  await signIn(page);
  await (await menu(page)).getByRole('link', { name: 'Points' }).click();
  const points = page.getByRole('region', { name: 'Points' });
  // Only those of today. The ones of yesterday are gone.
  await expect(points.getByRole('row')).toHaveCount(4);
  await expect(points.getByRole('link', { name: 'Run the step again' })).toHaveCount(2);
  await expect(points.getByRole('link', { name: 'Open the machine' })).toHaveCount(1);
  await (await menu(page)).getByRole('link', { name: 'Cluster' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Cluster' })).toBeVisible();
  await expect(page.getByText('Nothing is waiting to be deleted.')).toBeVisible();
  await expect(page.getByText('An open copy', { exact: true })).toBeVisible();
  await (await menu(page)).getByRole('link', { name: 'Evidence' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Evidence' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Evidence for each capability' }).getByRole('row')).not.toHaveCount(1);
});

test('each page of the console says so when its data does not come, and loads it on request', async ({ page, quiet }) => {
  quiet.allow.push(/ERR_FAILED/);
  await signIn(page);
  for (const [path, api] of [
    ['/app', '**/api/overview'],
    ['/app/runs', '**/api/runs?*'],
    ['/app/points', '**/api/points'],
    ['/app/cluster', '**/api/cluster'],
    ['/app/repositories', '**/api/repos'],
    ['/app/repositories/connect', '**/api/github'],
    ['/app/settings', '**/api/overview'],
  ] as const) {
    await page.route(api, (route) => route.abort());
    await page.goto(path);
    await expect(page.getByRole('alert').first()).toBeVisible();
    await page.unroute(api);
    await page.getByRole('button', { name: 'Try again' }).first().click();
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
});

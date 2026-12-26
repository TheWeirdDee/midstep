import { expect, NOBODY, openRun, signIn, test } from './fixtures.ts';

test('somebody who is not signed in sees how to, and why it did not work', async ({ page, quiet }) => {
  quiet.allow.push(NOBODY);
  await page.goto('/app');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  const reasons = {
    not_an_owner: 'not an owner',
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
  await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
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
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByText('The terminal ended')).toBeVisible();

  // The address leads back to the same copy.
  await page.reload();
  await expect(page.getByText('Time left:')).toBeVisible();

  // The question gets the focus, not the answer that deletes the copy, and the button gets it back.
  const end = page.getByRole('button', { name: 'End the session' });
  await end.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.confirm')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Delete the copy' })).toBeVisible();
  await page.getByRole('button', { name: 'Keep it open' }).click();
  await expect(end).toBeFocused();
  await expect(page.getByText('Time left:')).toBeVisible();
  await page.getByRole('button', { name: 'End the session' }).click();
  await page.getByRole('button', { name: 'Delete the copy' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Ended' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Open another copy' })).toBeVisible();
});

test('a step can be run again, and each attempt is counted as it ended', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Run this step again' }).last().click();
  await page.getByRole('spinbutton', { name: 'Attempts' }).fill('2');
  await page.getByRole('button', { name: 'Run it unchanged' }).click();
  await expect(page.getByText('Mixed outcomes: 1 of 2 completed replays failed.')).toBeVisible({ timeout: 20_000 });
  await page.getByText('Output of attempt 1').click();
  await expect(page.getByLabel('Output of attempt 1')).toHaveText(/order 7 has the kind refund|every order is accounted for/);
});

test('a source change is checked before it can be used', async ({ page }) => {
  await signIn(page);
  await openRun(page);
  await page.getByRole('link', { name: 'Run this step again' }).last().click();
  const check = page.getByRole('button', { name: 'Check this change' });
  await expect(check).toBeDisabled();
  await page.getByLabel('Commit to test').fill('c'.repeat(40));
  await check.click();
  await expect(page.getByText('It cannot be used here.')).toBeVisible();
  await expect(page.getByText('package.json')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run it unchanged' })).toBeDisabled();

  await page.getByLabel('Commit to test').fill('b'.repeat(40));
  await check.click();
  await expect(page.getByText('It can be used. It changes 1 file: src/check.sh')).toBeVisible();
  await page.getByRole('spinbutton', { name: 'Attempts' }).fill('1');
  await page.getByRole('button', { name: 'Run it with bbbbbbb' }).click();
  await expect(page.getByRole('heading', { name: /Check the orders with bbbbbbb/ })).toBeVisible();
  await expect(page.getByText('Run the full workflow before you rely on the change.')).toBeVisible();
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

test('settings are saved, and a refused form keeps what was typed', async ({ page, quiet }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Settings' }).click();
  const policy = page.getByRole('form', { name: 'owner/fixture' });
  await expect(policy.getByRole('button', { name: 'Save' })).toBeDisabled();
  await policy.getByLabel('Keep points for').fill('48');
  await policy.getByRole('button', { name: 'Save' }).click();
  await expect(policy.getByRole('button', { name: 'Save' })).toBeDisabled();
  await page.reload();
  await expect(policy.getByLabel('Keep points for')).toHaveValue('48');

  quiet.allow.push(/status of 4\d\d/);
  const add = page.getByRole('region', { name: 'Add a repository' });
  await add.getByLabel('Repository', { exact: true }).fill('owner/fixture');
  await add.getByLabel('Repository id').fill('1001');
  await add.getByLabel('Workflow file').fill('ci.yml');
  await add.getByRole('checkbox').check();
  await add.getByRole('button', { name: 'Add the repository' }).click();
  await expect(add.getByRole('alert')).toBeVisible();
  await expect(add.getByLabel('Workflow file')).toHaveValue('ci.yml');
});

test('when the controller does not answer, the page says so and can try again', async ({ page, quiet }) => {
  quiet.allow.push(/ERR_FAILED/);
  await signIn(page);
  await page.route('**/api/jobs/*', (route) => route.abort());
  await page.getByRole('link', { name: 'orders' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.unroute('**/api/jobs/*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('2 of 4 covered.')).toBeVisible();
});

test('a session that has ended leads back to the page to sign in', async ({ page, context, quiet }) => {
  quiet.allow.push(NOBODY);
  await signIn(page);
  await context.clearCookies();
  await page.getByRole('link', { name: 'orders' }).click();
  await expect(page.getByRole('link', { name: 'Go to sign-in' })).toBeVisible();
  await page.getByRole('link', { name: 'Go to sign-in' }).click();
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
});

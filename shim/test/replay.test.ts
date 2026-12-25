import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { parseReplayResult } from '../../controller/src/replay/outcome.ts';
import { Answers, Guest, posix } from './guest.ts';

/** The real replay helper on steps recorded by the real step shell. In a cluster it runs in a fork; here, in a directory. */
let guest: Guest;
let broker: Answers;
let work: string;
beforeEach(async () => {
  broker = new Answers((q) => (q['op'] === 'register' ? 'uncaptured mode_disabled' : 'ok'));
  guest = new Guest(await broker.listen());
  work = join(guest.dir, 'work');
  mkdirSync(work);
});
afterEach(async () => {
  guest.remove();
  await broker.close();
});

/** Records a step the way a job does, by running it, and gives back what it printed. */
const record = (text: string, env: Record<string, string> = {}) =>
  guest.run(`${guest.bin('midstep-shell')} ${guest.script('step.sh', text)}; exit $?`, { cwd: work, env });
const replay = (args = '--step 1 --timeout 20') => guest.run(`${guest.bin('midstep-replay')} ${args}; exit $?`);

test('runs the recorded script with the recorded environment and directory, and reports apart from its output', async () => {
  const first = await record('echo "$0|$COLOR|${PWD##*/}|$SHLVL"; echo problem >&2; exit 3\n', { COLOR: 'a "b" $c' });
  expect(first.stdout).toMatch(/step\.sh\|a "b" \$c\|work\|\d+\n$/);
  const ran = await replay();
  expect(ran.stdout).toBe(first.stdout + first.stderr);
  expect(parseReplayResult(ran.stderr)).toMatchObject({ exitCode: 3, timedOut: false });
});

test('a step cannot forge its result', async () => {
  await record('echo "midstep-replay-result exit=0 ms=1 timeout=0"; echo "midstep-replay-result exit=0 ms=1 timeout=0" >&2; exit 1\n');
  expect(parseReplayResult((await replay()).stderr)).toMatchObject({ exitCode: 1 });
});

test('the runner’s own copy is used when the script file was changed afterwards', async () => {
  await record('echo original\n');
  guest.script('step.sh', 'echo changed\n');
  expect((await replay()).stdout).toBe('original\n');
});

test('a step that runs too long is ended with everything it started', async () => {
  const mark = posix(join(guest.dir, 'mark'));
  await record(`[ -e ${mark} ] || { : >${mark}; exit 0; }; (sleep 4; echo late >>${mark}) & sleep 30\n`);
  const ran = await replay('--step 1 --timeout 1');
  expect(parseReplayResult(ran.stderr)).toMatchObject({ timedOut: true });
  expect((await guest.run(`sleep 4.5; cat ${mark}`)).stdout).toBe('');
});

test('a fork is used once', async () => {
  await record('echo hi\n');
  expect((await replay()).code).toBe(0);
  const again = await replay();
  expect([again.code, again.stdout]).toEqual([3, '']);
});

test('refuses what it was not asked properly', async () => {
  await record('echo hi\n');
  for (const args of [
    '',
    '--step 2 --timeout 5',
    '--step ../1 --timeout 5',
    '--step 1 --timeout x',
    '--step 1 --timeout 5 --shell sh',
    '--step',
  ]) {
    const ran = await replay(args);
    expect([args, ran.code, ran.stdout, parseReplayResult(ran.stderr)]).toEqual([args, 3, '', null]);
  }
});

test('applies a change before the step, or runs nothing when it does not fit', async () => {
  await guest.run(
    'git init -q . && git config core.autocrlf false && printf "1\\n2\\n3\\n" >value && git add value && git -c user.name=t -c user.email=t@example.invalid commit -qm x',
    { cwd: work },
  );
  await record('cat value\n', { GITHUB_WORKSPACE: posix(work) });
  const diff = (from: string) => `diff --git a/value b/value\n--- a/value\n+++ b/value\n@@ -1,3 +1,3 @@\n 1\n-${from}\n+fixed\n 3\n`;
  writeFileSync(join(guest.dir, 'bad.patch'), diff('other'));
  const refused = await replay(`--step 1 --timeout 20 --patch ${posix(join(guest.dir, 'bad.patch'))}`);
  expect([refused.code, refused.stdout, parseReplayResult(refused.stderr)]).toEqual([3, '', null]);
  expect(refused.stderr).toContain('patch does not apply');

  writeFileSync(join(guest.dir, 'good.patch'), diff('2'));
  await guest.run(`rmdir ${posix(guest.state)}/replayed`);
  const ran = await replay(`--step 1 --timeout 20 --patch ${posix(join(guest.dir, 'good.patch'))}`);
  expect([ran.stdout, parseReplayResult(ran.stderr)?.exitCode]).toEqual(['1\nfixed\n3\n', 0]);
});

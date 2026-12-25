import { basename } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { Answers, Guest, posix, until, type Question } from './guest.ts';

/**
 * The real step shell, run as real processes, beside plain `bash` started the way GitHub's runner starts it. Only the
 * broker's answers are scripted. No machine is captured here.
 */
let guest: Guest;
let broker: Answers;

const obliging = (question: Question): string =>
  ({ register: `registered bar_${question['kind']}`, arm: 'wait', poll: 'release', finish: 'ok', abandon: 'ok' })[question['op'] ?? ''] ??
  'ok';

async function setup(answer: (q: Question, asked: readonly Question[]) => string | null = obliging, settings = {}): Promise<void> {
  broker = new Answers(answer);
  guest = new Guest(await broker.listen(), settings);
}
afterEach(async () => {
  guest.remove();
  await broker.close();
});

// Started by a shell that stays and passes the code on, so that a death by signal reads the same on every platform.
const plain = (script: string) => `bash --noprofile --norc -e -o pipefail ${script}; exit $?`;
const midstep = (script: string) => `${guest.bin('midstep-shell')} ${script}; exit $?`;

describe('the step shell behaves like the shell it replaces', () => {
  const cases: Record<string, { text: string; env?: Record<string, string>; input?: string }> = {
    success: { text: 'echo out; echo err >&2' },
    'an exit code': { text: 'echo before; exit 37' },
    'the first failing command ends it': { text: 'echo one; false; echo two' },
    pipefail: { text: 'false | cat; echo unreachable' },
    'death by a signal': { text: 'kill -KILL $$' },
    'a syntax error': { text: 'if then' },
    'its own path and arguments': { text: 'echo "$0" "$#" "$PWD"' },
    'standard input': { text: 'read -r a; read -r b; echo "$b-$a"', input: 'x\ny\n' },
    'binary-ish output without a newline': { text: "printf 'a\\001b'" },
    'umask and options': { text: 'umask; shopt -o | grep on$; echo "$-"' },
    'the environment, exactly': {
      text: 'env | grep -vE "^(_|PWD|OLDPWD|WINDIR)=" | sort',
      env: { 'INPUT_WITH-DASH': 'kept', MULTI: 'a\nb', EMPTY: '', QUOTE: `'"$(id)`, 'BASH_FUNC_hello%%': '() { echo hi; }' },
    },
    'an exported function': { text: 'hello', env: { 'BASH_FUNC_hello%%': '() { echo hi; }' } },
    'shell nesting level': { text: 'echo "$SHLVL"', env: { SHLVL: '3' } },
  };
  for (const [name, { text, env, input }] of Object.entries(cases)) {
    test(name, async () => {
      await setup();
      const script = guest.script('step.sh', `${text}\n`);
      const options = { ...(env ? { env } : {}), ...(input ? { input } : {}) };
      let expected = await guest.run(plain(script), options);
      const actual = await guest.run(midstep(script), options);
      // Here the test's own shell reports the death of plain bash. Nobody but the runner sees either process.
      if (name === 'death by a signal') expected = { ...expected, stderr: '' };
      expect(actual).toEqual(expected);
    });
  }

  test('BASH_ENV runs once, for the step and not for the wrapper', async () => {
    await setup();
    const log = posix(`${guest.dir}/bash-env.log`);
    const hook = guest.script('hook.sh', `echo ran >>${log}\n`);
    const script = guest.script('step.sh', `cat ${log}\n`);
    const ran = await guest.run(`export BASH_ENV=${hook}; ${midstep(script)}`);
    expect(ran).toEqual({ code: 0, stdout: 'ran\n', stderr: '' });
  });

  test('a PATH that hides the usual commands reaches the step and does not break the wrapper', async () => {
    await setup();
    guest.script('bin/sleep', '#!/bin/bash\necho hijacked >&2\n');
    const script = guest.script('step.sh', 'echo "$PATH"\n');
    const path = `${posix(guest.dir)}/bin:/usr/bin:/bin`;
    const ran = await guest.run(`export PATH=${path}; ${midstep(script)}`);
    expect(ran).toEqual({ code: 0, stdout: `${path}\n`, stderr: '' });
    expect(guest.read('shim.log')).not.toContain('hijacked');
  });
});

describe('one step, two questions', () => {
  test('a passing step asks before and reports after, and runs once', async () => {
    await setup();
    const count = posix(`${guest.dir}/count`);
    const script = guest.script('step.sh', `echo x >>${count}; cat ${count}\n`);
    const ran = await guest.run(midstep(script), { env: { GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '2' } });
    expect(ran.stdout).toBe('x\n');
    expect(broker.ops()).toEqual(['register:pre', 'arm', 'poll', 'finish']);
    expect(broker.asked[0]).toMatchObject({ ordinal: '1', run: '77', attempt: '2', shim: '1' });
    expect(broker.asked[0]!['nonce']).toMatch(/^[0-9a-f]{32}$/);
    expect(broker.asked[0]!['script']).toMatch(/^[0-9a-f]{64}$/);
    expect(broker.asked.at(-1)).toMatchObject({ exit: '0' });
  });

  test('a failing step asks again after it failed, and still returns its own exit code', async () => {
    await setup();
    const ran = await guest.run(midstep(guest.script('step.sh', 'exit 5\n')));
    expect(ran.code).toBe(5);
    expect(broker.ops()).toEqual(['register:pre', 'arm', 'poll', 'finish', 'register:failure', 'arm', 'poll']);
  });

  test('steps are numbered in order and leave what a replay needs', async () => {
    await setup();
    const script = guest.script('step.sh', 'echo hi\n');
    await guest.run(midstep(script), { env: { NAMED: 'value' } });
    await guest.run(midstep(script));
    expect(broker.asked.filter((q) => q['op'] === 'register').map((q) => q['ordinal'])).toEqual(['1', '2']);
    expect(guest.read('steps/1/script')).toBe('echo hi\n');
    expect(guest.read('steps/1/path')).toBe(script);
    expect(guest.read('steps/1/cwd').toLowerCase()).toMatch(new RegExp(`/${basename(guest.dir)}$`, 'i'));
    expect(guest.read('steps/1/env').split('\0')).toContain('NAMED=value');
  });

  test('the step does not start before it is released', async () => {
    let release = false;
    await setup((q) => (q['op'] === 'poll' && !release ? 'wait' : obliging(q)));
    const mark = posix(`${guest.state}/mark`);
    const running = guest.start(midstep(guest.script('step.sh', `echo ran >${mark}\n`)));
    await until(() => broker.ops().filter((op) => op === 'poll').length > 5);
    expect(guest.read('mark')).toBe('');
    release = true;
    expect((await running.ended).code).toBe(0);
    expect(guest.read('mark')).toBe('ran\n');
  });
});

describe('a copy never runs the step', () => {
  const mark = () => posix(`${guest.state}/mark`);
  const step = () => guest.script('step.sh', `echo ran >>${mark()}\n`);
  const held = async (running: { ended: Promise<unknown> }) => {
    await until(() => guest.read('shim.log').includes('hold:'));
    const outcome = await Promise.race([running.ended.then(() => 'ended'), new Promise((r) => setTimeout(() => r('still held'), 700))]);
    expect(outcome).toBe('still held');
    expect(guest.read('mark')).toBe('');
  };

  test('when the broker says hold in the middle of waiting', async () => {
    let copied = false;
    await setup((q) => (copied ? 'hold not_original' : q['op'] === 'poll' ? 'wait' : obliging(q)));
    const running = guest.start(midstep(step()));
    await until(() => broker.ops().includes('poll'));
    copied = true;
    await held(running);
  });

  test('when the broker is out of reach and the machine has another name and address', async () => {
    let gone = false;
    await setup((q) => (gone ? null : q['op'] === 'poll' ? 'wait' : obliging(q)), { polls: '6' });
    const running = guest.start(midstep(step()));
    await until(() => broker.ops().includes('poll'));
    gone = true;
    guest.identity('runner-2 10.64.0.9');
    await held(running);
  });

  test('when it gives up waiting and is told it is not the original', async () => {
    await setup((q) => (q['op'] === 'abandon' ? 'hold not_original' : q['op'] === 'poll' ? 'wait' : obliging(q)), { polls: '3' });
    await held(guest.start(midstep(step())));
  });

  test('an answer it does not understand is no permission', async () => {
    await setup((q) => (q['op'] === 'poll' ? 'release; rm -rf /' : q['op'] === 'abandon' ? 'hold not_original' : obliging(q)), {
      polls: '3',
    });
    await held(guest.start(midstep(step())));
  });
});

describe('when there is no point to be had', () => {
  const cases: Record<string, (q: Question) => string | null> = {
    'the broker is down': () => null,
    'the controller declines before arming': (q) => (q['op'] === 'register' ? 'uncaptured mode_disabled' : obliging(q)),
    'the capture fails': (q) => (q['op'] === 'poll' ? 'uncaptured capture_deadline' : obliging(q)),
    'the job is never confirmed': (q) => (q['op'] === 'register' ? 'wait assignment_unconfirmed' : obliging(q)),
    'nobody ever decides': (q) => (q['op'] === 'poll' ? 'wait' : obliging(q)),
  };
  for (const [name, answer] of Object.entries(cases)) {
    test(`the original still runs its step: ${name}`, async () => {
      await setup(answer, { polls: '4' });
      const ran = await guest.run(midstep(guest.script('step.sh', 'echo ran; exit 4\n')));
      expect(ran).toEqual({ code: 4, stdout: 'ran\n', stderr: '' });
    });
  }

  test('an original that lost the broker while armed goes on, because nothing about it has changed', async () => {
    let gone = false;
    await setup((q) => (gone ? null : q['op'] === 'poll' ? ((gone = true), 'wait') : obliging(q)), { polls: '3' });
    const ran = await guest.run(midstep(guest.script('step.sh', 'echo ran\n')));
    expect(ran).toEqual({ code: 0, stdout: 'ran\n', stderr: '' });
  });
});

describe('cancellation', () => {
  /** Signals only the wrapper, as the runner does, and prints how it ended. */
  const signalled = (signal: string, script: string, ready: string) =>
    `set -m; ${script} & pid=$!; until [ -e ${ready} ]; do sleep 0.05; done; kill -${signal} $pid; wait $pid; echo "code $?"`;

  test.each(['INT', 'TERM'])('%s reaches the step, whose own handler decides', async (signal) => {
    await setup();
    const ready = posix(`${guest.dir}/ready`);
    const text = `trap 'echo caught; exit 9' ${signal}; : >${ready}; for i in {1..100}; do sleep 0.1; done\n`;
    const script = guest.script('step.sh', text);
    const actual = await guest.run(signalled(signal, `${guest.bin('midstep-shell')} ${script}`, ready));
    expect(actual.stdout).toBe('caught\ncode 9\n');
    expect(broker.ops()).toEqual(['register:pre', 'arm', 'poll', 'finish']);
  });

  test('TERM without a handler ends the step the same way', async () => {
    await setup();
    const ready = posix(`${guest.dir}/ready`);
    const script = guest.script('step.sh', `: >${ready}; for i in {1..100}; do sleep 0.1; done\n`);
    const actual = await guest.run(signalled('TERM', `${guest.bin('midstep-shell')} ${script}`, ready));
    expect(actual.stdout).toBe('code 143\n');
  });

  test('a job canceled while waiting never runs its step', async () => {
    await setup((q) => (q['op'] === 'poll' ? 'wait' : obliging(q)), { polls: '1000' });
    const mark = posix(`${guest.dir}/mark`);
    const ready = posix(`${guest.state}/shim.pid`);
    const script = guest.script('step.sh', `: >${mark}\n`);
    const actual = await guest.run(
      `${signalled('INT', `${guest.bin('midstep-shell')} ${script}`, ready)}; ls ${mark} 2>&1 | grep -c 'No such'`,
    );
    expect(actual.stdout).toBe('code 130\n1\n');
  });
});

/**
 * Runs the guest's scripts for real in a Linux container: the step shell, the mailbox, Postgres, the keeper, the replay
 * helper and the probes.
 *
 *   node fixtures/test/container.ts IMAGE
 *
 * This is a test of scripts. A container has no memory to capture and no fork to start, so nothing here says anything
 * about virtax. It needs Docker, which CI has.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { answerLine, readQuestion } from '@midstep/contract';
import { parseReplayResult } from '../../controller/src/replay/outcome.ts';
import type { ExecResult, ExecSpec, VirtaxPort } from '../../controller/src/virtax/port.ts';
import { DriverGuest, readRepoFile, STATE } from '../../bench/src/guest.ts';

const image = process.argv[2];
if (image === undefined) throw new Error('usage: container.ts IMAGE');

function docker(args: readonly string[], input?: string | Uint8Array): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 128, stdout: Buffer.concat(out), stderr: Buffer.concat(err), truncated: false }));
    child.stdin.end(input);
  });
}
const ok = async (args: readonly string[], input?: string | Uint8Array): Promise<string> => {
  const result = await docker(args, input);
  assert.equal(result.code, 0, `docker ${args.slice(0, 3).join(' ')}: ${Buffer.from(result.stderr).toString()}`);
  return Buffer.from(result.stdout).toString();
};

const container = (await ok(['run', '-d', '--rm', '--entrypoint', '/bin/sleep', image, '600'])).trim();
const port = {
  exec: (id: string, command: readonly string[], options: ExecSpec) => docker(['exec', '-u', options.user ?? 'root', id, ...command]),
  writeFile: async (id: string, path: string, data: string | Uint8Array, options: { mode?: number; user?: string } = {}) => {
    const owner = options.user ?? 'root';
    await ok(
      [
        'exec',
        '-i',
        id,
        '/bin/bash',
        '-c',
        'cat >"$1" && chmod "$2" "$1" && chown "$3" "$1"',
        '-',
        path,
        (options.mode ?? 0o644).toString(8),
        owner,
      ],
      data,
    );
  },
} as unknown as VirtaxPort;

const guest = new DriverGuest(port, container);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (title: string) => console.log(`ok    ${title}`);

/** Runs one step through the real step shell and answers its questions from `verdicts`, in order. */
async function through(name: string, script: string, user: string): Promise<{ code: number; ops: string[]; out: string }> {
  const file = `${STATE}/driver/${name}.sh`;
  await port.writeFile(container, file, script, { mode: 0o644, user });
  await guest.must(['/opt/midstep/fixture/run-step', name, file], { user });
  const ops: string[] = [];
  for (let i = 0; i < 300; i += 1) {
    for (const { id, fields } of await guest.questions()) {
      const question = readQuestion(fields, { machine: 'mch_container', labelRole: 'original' });
      assert.ok(question, 'the question is one the controller reads');
      ops.push(question.op === 'register' ? `register:${question.kind}` : question.op);
      const waits = ops.at(-1) === 'arm';
      await guest.answer(
        id,
        answerLine(
          question.op === 'register'
            ? { verdict: 'registered', barrier: `bar_${question.kind}` }
            : question.op === 'finish'
              ? { verdict: 'ok' }
              : { verdict: waits ? 'wait' : 'release' },
        ),
      );
    }
    const code = (await guest.exec(['/bin/cat', `${STATE}/driver/${name}.code`])).text.trim();
    if (/^\d+$/.test(code)) return { code: Number(code), ops, out: await guest.must(['/bin/cat', `${STATE}/driver/${name}.out`]) };
    await sleep(100);
  }
  throw new Error(`step ${name} did not end: ${(await guest.exec(['/bin/cat', `${STATE}/shim.log`])).text}`);
}

try {
  const user = await guest.install();
  step(`installed, steps run as ${user}`);

  await guest.must(['/bin/bash', '-c', 'cd /work && exec ./fixtures/demo/setup.sh'], { user });
  const before = await guest.facts();
  assert.match(before.nonce, /^[0-9a-f]{32}$/);
  assert.match(before.keeper, /^\d+:\d+$/);
  assert.deepEqual([before.checkRuns, before.orders.length], [0, 5]);
  const later = await guest.facts();
  assert.deepEqual([later.nonce, later.keeper, later.postgresStarted], [before.nonce, before.keeper, before.postgresStarted]);
  assert.ok(later.count > before.count);
  // The value has to be in memory only, or finding it again in a fork would prove nothing.
  const files = await guest.exec(['/bin/bash', '-c', `grep -rlF ${before.nonce} /tmp /run /work /var /home /opt 2>/dev/null | head`]);
  assert.equal(files.text, '', 'the value is in a file');
  step('postgres and the keeper are up, and the value is in no file');

  const fine = await through('fine', 'echo "hello $GITHUB_WORKSPACE"\n', user);
  assert.deepEqual(fine, { code: 0, ops: ['register:pre', 'arm', 'poll', 'finish'], out: 'hello /work\n' });
  const failing = await through('assert', './fixtures/demo/assert-order.sh\n', user);
  assert.equal(failing.code, 1);
  assert.match(failing.out, /4\|refund\|-1250/);
  assert.deepEqual(failing.ops, ['register:pre', 'arm', 'poll', 'finish', 'register:failure', 'arm', 'poll']);
  assert.equal((await guest.facts()).checkRuns, 1);
  step('the failing step ran once, between two barriers, and kept its exit code');

  for (const probe of ['processes', 'step', 'sockets', 'orders', 'nonce']) {
    const answer = await guest.must(['/opt/midstep/bin/midstep-probe', probe]);
    assert.notEqual(answer.trim(), '', probe);
    if (probe === 'processes') assert.match(answer, /postgres/);
    if (probe === 'step') assert.match(answer, /assert-order\.sh/);
  }
  assert.equal((await guest.exec(['/opt/midstep/bin/midstep-probe', 'processes; id'])).code, 2);
  step('the probes answer, and take nothing else');

  const { reached, tried } = await guest.reach();
  assert.ok(reached.includes('ipv4') && reached.includes('dns'), `reached only ${reached.join(', ')}`);
  step(`the way-out test works: ${reached.length} of ${tried} reached from here`);
  await guest.must(['/bin/bash', '-c', 'cd /work && ./fixtures/negative/network-step.sh'], { user });

  await guest.must(['/opt/midstep/bin/midstep-quarantine']);
  assert.equal((await guest.facts()).nonce, before.nonce);
  step('quarantine leaves the fixture alone');

  const replay = async (...args: string[]) => {
    await guest.must(['/bin/rm', '-rf', `${STATE}/replayed`]);
    const ran = await guest.exec(['/opt/midstep/bin/midstep-replay', '--step', '2', '--timeout', '30', ...args]);
    return { ran, result: parseReplayResult(Buffer.from(ran.stderr).toString()) };
  };
  const same = await replay();
  assert.equal(same.result?.exitCode, 1, same.ran.text);
  assert.equal((await guest.facts()).checkRuns, 2);
  step('a replay runs the recorded step again with the same result');

  if ((await guest.exec(['/bin/bash', '-c', 'type git'])).code === 0) {
    await port.writeFile(container, `${STATE}/replay.patch`, readRepoFile('fixtures/demo/fix.patch'), { mode: 0o600, user: 'root' });
    const fixed = await replay('--patch', `${STATE}/replay.patch`);
    assert.equal(fixed.result?.exitCode, 0, fixed.ran.text);
    step('with the fix applied it passes');
  } else console.log('skip  the image has no git, so the patch was not tried');
} finally {
  await docker(['rm', '-f', container]);
}

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { connect } from 'virtax';
import { control } from 'virtax/testing';
import { expect, test, vi } from 'vitest';
import { answerLine, evidenceReport, readQuestion } from '@midstep/contract';
import { loadConfig } from '../../controller/src/config.ts';
import { openDatabase, type Db } from '../../controller/src/db/open.ts';
import { adoptEvidence } from '../../controller/src/domain/capabilities.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { sdkPort } from '../../controller/src/virtax/sdk.ts';
import { CHECKS } from '../src/checks.ts';
import { drive } from '../src/driver.ts';
import { readPacket, weigh } from '../src/packets.ts';
import { archive, build, markdown, write } from '../src/report.ts';
import { pace } from '../src/wait.ts';
import { simulateGuests, type Broker, type Faults } from './simulated-guest.ts';

// Each test here goes through the whole mechanism, and takes seconds where others take milliseconds. On a computer that is
// short of memory that was ten times as long, so this file alone has a longer limit.
vi.setConfig({ testTimeout: 120_000 });
Object.assign(pace, { lookMs: 5, settleMs: 100, roundMs: 10 });

/** The driver against a pretend cluster. What is tested is whether it can tell a good cluster from a bad one. */
async function attempt(
  faults: Faults = {},
  options: { captures?: number; pairs?: number; broker?: boolean; lifecycle?: boolean; patienceMs?: number } = {},
  brokerRuns = true,
  hold?: (db: Db, jobId: string) => void,
) {
  const cluster = await control();
  const client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
  const db = openDatabase(':memory:');
  const config = loadConfig({
    LIVE_INFRA_APPROVED: 'true',
    LIVE_INFRA_TARGET: 'x',
    VIRTAX_API: 'x',
    VIRTAX_API_KEY: 'x',
    MIDSTEP_NAMESPACE: 'midstep-driver',
    MIDSTEP_REPLAY_TIMEOUT_SECONDS: '1',
  });
  const real = sdkPort(client, 'midstep-driver');
  const broker: Broker = (machine, role, fields) =>
    role === 'original'
      ? answerLine(runtime.checkpoints.handle(readQuestion(fields, { machine, labelRole: role })!))
      : answerLine({ verdict: 'hold', reason: 'not_original' });
  const port = simulateGuests(real, faults, options.broker === true && brokerRuns ? broker : null);
  const runtime: Runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
  const { checks } = await drive(runtime, {
    image: 'registry.example/postgres:test',
    replays: 3,
    captures: 0,
    pairs: 0,
    broker: false,
    lifecycle: false,
    packets: false,
    patienceMs: 5000,
    commit: null,
    log: () => undefined,
    ...(hold === undefined ? {} : { hold: async (jobId: string) => hold(db, jobId) }),
    ...options,
  });
  const failed = checks.filter((c) => c.result === 'fail').map((c) => c.id);
  const left = await real.inventory();
  const enabled = runtime.capabilities
    .features()
    .filter((f) => f.enabled)
    .map((f) => f.key);
  // The controller has a database of its own, and works from what the driver found out.
  const own = openDatabase(':memory:');
  const controller = new Runtime({ db: own, config, clock: systemClock, port: real, github: null });
  await controller.capabilities.refresh();
  const before = controller.capabilities.features().filter((f) => f.enabled);
  adoptEvidence(db, own);
  const adopted = controller.capabilities
    .features()
    .filter((f) => f.enabled)
    .map((f) => f.key);
  await client.close();
  await cluster.close();
  return { checks, failed, left, enabled, db, before, adopted };
}

test('on a cluster that does what it says, every check passes and nothing is left', async () => {
  const { checks, left, enabled, db, before, adopted } = await attempt({}, { captures: 2, pairs: 2, lifecycle: true });
  expect(checks.filter((c) => c.result !== 'pass')).toEqual([]);
  expect(checks.map((c) => c.id)).toEqual(Object.keys(CHECKS).filter((id) => id !== 'fork.packets'));
  expect(left).toEqual([]);
  expect(enabled).toEqual(expect.arrayContaining(['inspect', 'replay', 'terminal']));
  expect(before).toEqual([]);
  expect(adopted).toEqual(enabled);

  // And the report made of it is whole, and holds nothing that names the cluster's things.
  const host = {
    virtaxBuild: '0.0.0-test',
    sdkVersion: 'x',
    architecture: 'x86-64',
    workers: 1,
    virtualization: 'unknown',
    apiMs: 1,
  } as const;
  const report = build(
    { startedAt: '', finishedAt: '2026-12-25T00:00:00.000Z', gitSha: null, image: 'x', channel: 'management', host, checks, run: null },
    db,
    new Date(),
  );
  expect(report.stats.find((s) => s.metric === 'step_wall_ms:disabled')).toMatchObject({ n: 2, failures: 0 });
  expect(report.stats.find((s) => s.metric === 'replay_run_ms')).toMatchObject({ n: 4, median: 20, p95: null });
  const dir = mkdtempSync(join(tmpdir(), 'midstep-report-'));
  expect(write(dir, report, null)).toEqual(
    expect.arrayContaining([
      'summary.json',
      'survival.json',
      'fork-safety.json',
      'replay.json',
      'checkpoint-overhead.json',
      'cleanup.json',
      'README.md',
    ]),
  );
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    if (file.endsWith('.json')) evidenceReport.parse(JSON.parse(text));
    expect(text).not.toMatch(/\b(mch|pnt|dsk|net|slot|ses)_[a-z0-9]{6}/);
  }
  rmSync(dir, { recursive: true });
});

test.each([
  ['memory does not survive', { memoryLost: true }, ['survival.memory'], ['inspect', 'replay']],
  ['Postgres is started again', { postgresRestarted: true }, ['survival.postgres'], ['inspect', 'replay']],
  ['a fork can reach the internet', { forkHasNetwork: true }, ['fork.isolation', 'survival.network'], ['inspect', 'replay', 'terminal']],
  ['a copied step shell runs the step', { copyRunsStep: true }, ['fork.role'], ['inspect', 'replay', 'terminal']],
  ['a copied runner lives on', { runnerSurvives: true }, ['fork.role'], ['inspect', 'replay', 'terminal']],
  ['machines share a database', { sharedDatabase: true }, ['fork.divergence'], ['inspect', 'replay']],
] as [string, Faults, string[], string[]][])('when %s, the check fails and forks stay switched off', async (_, faults, expected, off) => {
  const { failed, left, enabled, checks } = await attempt(faults);
  expect(failed).toEqual(expect.arrayContaining(expected));
  for (const feature of off) expect(enabled).not.toContain(feature);
  expect(checks.find((c) => c.id === 'replay.same')!.result).toBe('fail');
  expect(left).toEqual([]);
});

test.each([
  ['a replay is not stopped in time', { timeoutIgnored: true }, 'limits.timeout'],
  ['a machine of any size is accepted', { roomForAnything: true }, 'refusal.no_room'],
] as [string, Faults, string][])('when %s, only that check fails', async (_, faults, expected) => {
  const { failed, left } = await attempt(faults, { lifecycle: true });
  expect(failed).toEqual([expected]);
  expect(left).toEqual([]);
});

test('when copies are not removed, no check about their end passes', async () => {
  const { checks } = await attempt({ copiesStay: true }, { lifecycle: true, patienceMs: 1500 });
  for (const id of ['fork.cleanup', 'limits.cancel', 'limits.session', 'cleanup.all'])
    expect([id, checks.find((c) => c.id === id)?.result]).not.toEqual([id, 'pass']);
}, 90_000);

test('the failed run can be kept open for the person at this computer, and is removed afterwards', async () => {
  let seen: unknown;
  const { checks, left } = await attempt({}, {}, true, (db, jobId) => {
    seen = db
      .prepare(
        `SELECT j.state, u.kind, (SELECT count(*) FROM points p WHERE p.job_id = j.id AND p.state = 'ready') AS points
         FROM jobs j JOIN repo_members m ON m.repo_id = j.repo_id JOIN users u ON u.id = m.user_id WHERE j.id = ?`,
      )
      .all(jobId);
  });
  expect(seen).toEqual([{ state: 'failed', kind: 'local-operator', points: 2 }]);
  expect(checks.filter((c) => c.result !== 'pass')).toEqual([]);
  expect(left).toEqual([]);
});

test('with a host broker the step shells ask by themselves, and the copy is told to hold', async () => {
  const { checks, left } = await attempt({}, { broker: true });
  expect(checks.filter((c) => c.result !== 'pass')).toEqual([]);
  expect(checks.find((c) => c.id === 'fork.role')!.detail).toMatch(/asked the host broker, was told to hold/);
  expect(left).toEqual([]);
});

test('an image whose step shell asks no broker is refused in that mode', async () => {
  const { checks } = await attempt({}, { broker: true }, false);
  expect(checks.find((c) => c.id === 'boot.machine')).toMatchObject({ result: 'fail', detail: expect.stringContaining('no step shell') });
});

test('a call that is refused while the machine is being captured is made again', async () => {
  const { checks } = await attempt({ heldDuringCapture: true }, { captures: 2 });
  expect(checks.filter((c) => c.result !== 'pass')).toEqual([]);
});

test('a change that does not apply fails that check alone', async () => {
  const { failed } = await attempt({ patchRefused: true });
  expect(failed).toEqual(['replay.patch']);
});

test('an image without git, where none can be installed, stops the run and says why', async () => {
  const { failed, checks, left } = await attempt({ noGit: true });
  expect(failed[0]).toBe('boot.machine');
  expect(checks.find((c) => c.id === 'boot.machine')!.detail).toMatch(/no git/);
  expect(left).toEqual([]);
});

test('a new record moves the one before it to the history, whole and as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'midstep-archive-'));
  const history = join(dir, 'history');
  expect(archive(dir, history)).toBeNull();
  const report = { ...build(null, null, new Date('2026-12-29T17:48:54Z')), mode: 'driver', channel: 'broker', gitSha: 'c'.repeat(40) };
  mkdirSync(join(dir, 'raw'));
  for (const [name, text] of [
    ['summary.json', JSON.stringify(report)],
    ['README.md', 'as it was'],
    ['raw/driver.json', '{}'],
  ] as const) {
    writeFileSync(join(dir, name), text);
  }
  const to = join(history, '2026-12-29-1748-ccccccc-broker');
  expect(archive(dir, history)).toBe(to);
  expect(readdirSync(to).sort()).toEqual(['README.md', 'raw.json', 'summary.json']);
  expect(readFileSync(join(to, 'summary.json'), 'utf8')).toBe(JSON.stringify(report));
  // A report that says that nothing was measured is not a record.
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(build(null, null, new Date())));
  expect(archive(dir, history)).toBeNull();
  rmSync(dir, { recursive: true });
});

test('a packet that stays in the server is told apart from one that leaves it', () => {
  // Real lines, from a run on the cluster. `?` is the device of one machine, `eth0` leads out of the server.
  const original = `
09:13:42.605173 ?     In  IP 10.64.0.2.37482 > 1.1.1.1.443: Flags [S], seq 2636869688, win 64860, length 0
09:13:42.605201 virtax-net0 In  IP 10.64.0.2.37482 > 1.1.1.1.443: Flags [S], seq 2636869688, win 64860, length 0
09:13:42.605243 eth0  Out IP 10.33.85.161.37482 > 1.1.1.1.443: Flags [S], seq 2636869688, win 64860, length 0
09:13:42.606416 eth0  In  IP 1.1.1.1.443 > 10.33.85.161.37482: Flags [S.], seq 2134578239, ack 2636869689, win 65535, length 0
09:13:42.632547 ?     In  IP 10.64.0.2.58215 > 10.64.0.1.53: 38459+ A? example.com. (29)
09:13:42.633038 eth0  Out IP 10.33.85.161.38304 > 1.1.1.1.53: 38459+ A? example.com. (29)`;
  const copy = `
09:13:51.713807 ?     In  IP 10.64.0.3.59156 > 1.1.1.1.443: Flags [S], seq 3504626450, win 64860, length 0
09:13:54.722110 ?     In  IP 10.64.0.3.55000 > 10.64.0.1.53: 5530+ A? example.com. (29)
09:13:54.722132 virtax-net0 In  IP 10.64.0.3.55000 > 10.64.0.1.53: 5530+ A? example.com. (29)
09:13:54.722302 ?     Out IP 10.64.0.1.53 > 10.64.0.3.55000: 5530 NXDomain 0/0/0 (29)
09:13:55.000000 eth0  Out IP 10.33.85.161.36241 > 10.33.0.1.53: 13574+ [1au] AAAA? api.github.com. (44)
09:13:55.100000 eth0  Out IP6 fe80::1 > ff02::2: ICMP6, router solicitation, length 16`;
  const read = (text: string) => text.split('\n').flatMap((line) => readPacket(line) ?? []);
  expect(weigh(read(original), ['10.64.0.2', '10.64.0.3'], ['eth0'])).toEqual({ tried: 2, left: 2 });
  expect(weigh(read(copy), ['10.64.0.2', '10.64.0.3'], ['eth0'])).toEqual({ tried: 2, left: 0 });
  // A job may reach the internet and no private network. Only what it sent there counts then.
  const closed = `
09:13:42.605173 ?     In  IP 10.64.0.2.37482 > 1.1.1.1.443: Flags [S], seq 1, win 64860, length 0
09:13:42.605243 eth0  Out IP 10.33.85.161.37482 > 1.1.1.1.443: Flags [S], seq 1, win 64860, length 0
09:13:43.605173 ?     In  IP 10.64.0.2.37484 > 10.20.30.40.443: Flags [S], seq 2, win 64860, length 0`;
  const open = `${closed}
09:13:43.605243 eth0  Out IP 10.33.85.161.37484 > 10.20.30.40.443: Flags [S], seq 2, win 64860, length 0`;
  expect(weigh(read(closed), ['10.64.0.2'], ['eth0'], ['10.20.30.40'])).toEqual({ tried: 1, left: 0 });
  expect(weigh(read(open), ['10.64.0.2'], ['eth0'], ['10.20.30.40'])).toEqual({ tried: 1, left: 1 });
});

test('with nothing recorded the report says that nothing was measured', () => {
  const report = build(null, null, new Date(0));
  expect(report).toMatchObject({ mode: 'none', host: null, stats: [], checks: [] });
  expect(markdown(report)).toMatch(/\*\*Not measured\.\*\*/);
});

test('without an approval no command contacts or makes anything, and each says what is missing', async () => {
  const run = (...args: string[]) =>
    new Promise<{ status: number | string | null | undefined; stdout: string; stderr: string }>((resolve) => {
      // Credentials alone are not an approval.
      const env = {
        PATH: process.env['PATH'],
        SYSTEMROOT: process.env['SYSTEMROOT'],
        VIRTAX_API: '10.0.0.1',
        VIRTAX_API_KEY: 'secret-value',
      };
      execFile(process.execPath, ['bench/src/cli.ts', ...args], { env }, (error, stdout, stderr) =>
        resolve({ status: error === null ? 0 : error.code, stdout, stderr }),
      );
    });
  const commands = ['capabilities', 'judge', 'test-live', 'judge-full', 'cleanup-plan', 'cleanup-owned'];
  const wrong = [
    ['nonsense'],
    ['judge', '--replays', '99'],
    ['judge-full', '--replays', 'two'],
    ['judge', '--nonsense'],
    ['judge', '--open', '--broker'],
  ];
  const [known, unknown] = await Promise.all([Promise.all(commands.map((c) => run(c))), Promise.all(wrong.map((args) => run(...args)))]);
  expect(unknown.map((ran) => ran.status)).toEqual(wrong.map(() => 2));
  for (const ran of unknown) expect(ran.stderr + ran.stdout).not.toMatch(/\n\s+at /);
  expect(known.map((ran) => ran.status)).toEqual(commands.map(() => 3));
  for (const ran of known) {
    expect(ran.stderr).toContain('LIVE_INFRA_APPROVED=true');
    expect(ran.stdout + ran.stderr).not.toContain('secret-value');
  }
});

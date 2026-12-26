import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { connect } from 'virtax';
import { control } from 'virtax/testing';
import { expect, test } from 'vitest';
import { answerLine, evidenceReport, readQuestion } from '@midstep/contract';
import { loadConfig } from '../../controller/src/config.ts';
import { openDatabase, type Db } from '../../controller/src/db/open.ts';
import { adoptEvidence } from '../../controller/src/domain/capabilities.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { sdkPort } from '../../controller/src/virtax/sdk.ts';
import { drive } from '../src/driver.ts';
import { build, markdown, write } from '../src/report.ts';
import { simulateGuests, type Broker, type Faults } from './simulated-guest.ts';

/** The driver against a pretend cluster. What is tested is whether it can tell a good cluster from a bad one. */
async function attempt(
  faults: Faults = {},
  options: { captures?: number; pairs?: number; broker?: boolean } = {},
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
  const { checks, left, enabled, db, before, adopted } = await attempt({}, { captures: 2, pairs: 2 });
  expect(checks.filter((c) => c.result !== 'pass')).toEqual([]);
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

test('with nothing recorded the report says that nothing was measured', () => {
  const report = build(null, null, new Date(0));
  expect(report).toMatchObject({ mode: 'none', host: null, stats: [], checks: [] });
  expect(markdown(report)).toMatch(/\*\*Not measured\.\*\*/);
});

test('without an approval no command contacts or makes anything, and each says what is missing', () => {
  for (const command of ['capabilities', 'judge', 'test-live', 'judge-full', 'cleanup-plan', 'cleanup-owned']) {
    const ran = spawnSync(process.execPath, ['bench/src/cli.ts', command], {
      encoding: 'utf8',
      // Credentials alone are not an approval.
      env: {
        PATH: process.env['PATH'],
        SYSTEMROOT: process.env['SYSTEMROOT'],
        VIRTAX_API: '10.0.0.1',
        VIRTAX_API_KEY: 'secret-value',
      },
    });
    expect([command, ran.status]).toEqual([command, 3]);
    expect(ran.stderr).toContain('LIVE_INFRA_APPROVED=true');
    expect(ran.stdout + ran.stderr).not.toContain('secret-value');
  }
  expect(spawnSync(process.execPath, ['bench/src/cli.ts', 'nonsense'], { encoding: 'utf8' }).status).toBe(2);
});

import { connect } from 'virtax';
import { control } from 'virtax/testing';
import { expect, test } from 'vitest';
import { publicRun, SCENES } from '@midstep/contract';
import { loadConfig } from '../../controller/src/config.ts';
import { openDatabase } from '../../controller/src/db/open.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import type { JobRow } from '../../controller/src/domain/rows.ts';
import { Evidence } from '../../controller/src/evidence/evidence.ts';
import type { WorkflowJob } from '../../controller/src/github/webhook.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { sdkPort } from '../../controller/src/virtax/sdk.ts';
import { GITHUB_CHECKS } from '../src/checks.ts';
import { drive } from '../src/driver.ts';
import { examine, type Examined, type GitHubRecords } from '../src/github.ts';
import { buildGitHub, markdown } from '../src/report.ts';
import { pace } from '../src/wait.ts';
import { SHA, simulateGuests, type Faults } from './simulated-guest.ts';

Object.assign(pace, { lookMs: 5, settleMs: 100, roundMs: 10 });

const RUN = 'https://github.com/owner/fixture/actions/runs/7/job/8';
interface Story {
  /** What GitHub answers, changed from what it should be. */
  readonly job?: Partial<WorkflowJob>;
  readonly log?: (log: string) => string;
  /** Whether GitHub's record is another one after the replays. */
  readonly changes?: boolean;
  /** Whether GitHub still has the runner's registration. */
  readonly registered?: boolean;
  /** What becomes of each check on the commit by the time of the second look. */
  readonly later?: (check: Awaited<ReturnType<GitHubRecords['checkRuns']>>[number]) => Awaited<ReturnType<GitHubRecords['checkRuns']>>;
  /** Faults that begin when the driver is done and the job is looked at. */
  readonly faults?: Faults;
}

/** A failed run of the driver's on a pretend cluster, given out for a job of GitHub's. The judge has to see what is wrong with it. */
async function examined(story: Story = {}) {
  const cluster = await control();
  const client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
  const db = openDatabase(':memory:');
  const config = loadConfig({ LIVE_INFRA_APPROVED: 'true', LIVE_INFRA_TARGET: 'x', VIRTAX_API: 'x', VIRTAX_API_KEY: 'x' });
  const faults: Faults = {};
  const guests = simulateGuests(sdkPort(client, 'midstep-dev'), faults);
  let printed = '';
  const port: typeof guests = {
    ...guests,
    async exec(machine, command, options) {
      const result = await guests.exec(machine, command, options);
      if (command.some((word) => word.includes('setup.sh'))) printed = new TextDecoder().decode(result.stdout);
      return result;
    },
  };
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
  let found!: Examined;
  let report = '';
  await drive(runtime, {
    image: 'registry.example/postgres:test',
    replays: 1,
    captures: 0,
    pairs: 0,
    broker: false,
    lifecycle: false,
    packets: false,
    patienceMs: 5000,
    commit: null,
    log: () => undefined,
    hold: async (id) => {
      Object.assign(faults, story.faults);
      db.prepare(`UPDATE repos SET installation_id = 77`).run();
      db.prepare(
        `UPDATE jobs SET source = 'github', github_job_id = 8, github_run_id = 7, head_sha = ?, run_url = ?, runner_id = 9, runner_name = 'midstep-abc' WHERE id = ?`,
      ).run(SHA, RUN, id);
      const step = (number: number, name: string, conclusion: string) => ({
        number,
        name,
        conclusion,
        status: 'completed',
        started_at: `2026-12-26T09:00:0${number}Z`,
        completed_at: `2026-12-26T09:00:0${number + 1}Z`,
      });
      const job: WorkflowJob = {
        id: 8,
        run_id: 7,
        run_attempt: 1,
        name: 'orders',
        head_sha: SHA,
        head_branch: 'main',
        html_url: RUN,
        labels: [],
        runner_id: 9,
        runner_name: 'midstep-abc',
        conclusion: 'failure',
        steps: [
          step(1, 'Set up job', 'success'),
          step(2, 'Run actions/checkout@v7', 'success'),
          step(3, 'Start', 'success'),
          step(4, 'Check', 'failure'),
          step(5, 'Complete job', 'success'),
        ],
        ...story.job,
      };
      const lines = [
        '##[group]Run ./fixtures/demo/setup.sh',
        'shell: /opt/midstep/bin/midstep-shell {0}',
        '##[endgroup]',
        ...printed.trimEnd().split('\n'),
        '##[group]Run ./fixtures/demo/assert-order.sh',
        '##[endgroup]',
        '4|refund|-1250',
        '##[error]Process completed with exit code 1.',
        'Post job cleanup.',
      ];
      const text = lines.map((line) => `2026-12-26T09:00:03.0000000Z ${line}\r\n`).join('');
      let asked = 0;
      let looked = 0;
      const github: GitHubRecords = {
        job: async () => ({ status: 'completed', job: { ...job, run_attempt: (asked += 1) > 1 && story.changes === true ? 2 : 1 } }),
        knowsRunner: async () => story.registered === true,
        jobLog: async () => (story.log ?? ((log) => log))(text),
        // Another workflow of the same commit ends in the meantime. That is not a change of ours.
        checkRuns: async () => {
          const first = (looked += 1) === 1;
          return [
            { id: 1, name: 'orders', app: 'github-actions', conclusion: 'failure' },
            { id: 2, name: 'lint', app: 'github-actions', conclusion: 'success' },
            { id: 3, name: 'check', app: 'github-actions', conclusion: first ? null : 'success' },
            { id: 4, name: 'Midstep evidence', app: 'midstep-app', conclusion: 'neutral' },
          ].flatMap((check) => (first ? [check] : (story.later ?? ((c) => [c]))(check)));
        },
      };
      const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow;
      found = await examine(runtime, github, row, { replays: 3, packets: false, patienceMs: 5000, log: () => undefined });
      const host = {
        virtaxBuild: 'x',
        sdkVersion: 'x',
        architecture: 'x86-64',
        workers: 1,
        virtualization: 'unknown',
        apiMs: 1,
      } as const;
      const at = '2026-12-26T09:00:00.000Z';
      const recorded = {
        startedAt: at,
        finishedAt: at,
        gitSha: null,
        image: '',
        channel: 'broker',
        host,
        checks: found.checks,
        run: null,
      } as const;
      report =
        markdown(buildGitHub({ ...recorded, checks: found.checks }, found.job!, db, id)) +
        JSON.stringify(publicRun.parse(new Evidence(db, systemClock, 'none').document(id)));
      expect(db.prepare('SELECT count(*) AS n FROM published_runs').get()).toEqual({ n: 0 });
    },
  });
  await client.close();
  await cluster.close();
  const failed = found.checks.filter((c) => c.result !== 'pass').map((c) => c.id);
  return { failed, checks: found.checks, job: found.job, report, scenes: found.scenes };
}

test('a real job that is what it should be passes every check, and its report names nothing private', async () => {
  const { failed, checks, job, report, scenes } = await examined();
  expect(failed).toEqual([]);
  expect(checks.map((c) => c.id)).toEqual(Object.keys(GITHUB_CHECKS).filter((id) => id !== 'copy.packets'));
  expect(job).toEqual({ url: RUN, sha: SHA, attempt: 1, seconds: 5 });
  expect(report).toContain(RUN);
  expect(report).toMatch(/\| The whole job, for comparison \| 1 \| 0 \| 5000 \|/);
  expect(report).toMatch(/\| Replay fork ready \| 6 \|/);
  expect(report).not.toMatch(/\b(mch|pnt|dsk|net|slot|ses|att)_[a-z0-9]{6}|midstep-abc/);

  // The walkthrough has every scene, in the words of the job and of its copies.
  expect(SCENES.filter((scene) => scenes[scene] === undefined)).toEqual([]);
  expect(scenes['log.failed']).toBe('4|refund|-1250\nError: Process completed with exit code 1.');
  expect(scenes['log.start']).not.toContain('midstep-shell');
  const hash = /memory_sha256=([0-9a-f]{64})/;
  expect(hash.exec(scenes['copy.memory']!)?.[1]).toBe(hash.exec(scenes['log.start']!)?.[1]);
  expect(scenes['copy.memory']).not.toContain('nonce');
  expect(scenes['copy.network']).toMatch(/blocked ipv4[\s\S]*reached_count=0/);
  expect(JSON.stringify(scenes)).not.toMatch(/\b(mch|pnt|dsk|net|slot|ses|att)_[a-z0-9]{6}|midstep-abc/);
});

test('nothing that looks like a key gets into the walkthrough', async () => {
  const leaky = await examined({ log: (log) => log.replace('4|refund|-1250', `4|refund|-1250 ghs_${'a'.repeat(36)}`) });
  expect(leaky.scenes['log.failed']).toBeUndefined();
  expect(leaky.scenes['copy.memory']).toBeDefined();
});

test('nothing of a job that is not the demo gets into the walkthrough', async () => {
  expect((await examined({ log: (log) => log.replace(/memory_sha256=.*/, '') })).scenes).toEqual({});
}, 90_000);

test.each([
  ['GitHub says that it passed', { job: { conclusion: 'success' } }, ['github.conclusion']],
  ['another runner had the job', { job: { runner_name: 'somebody-else' } }, ['github.runner']],
  ['the log has another value in memory', { log: (l) => l.replace(/memory_sha256=./, 'memory_sha256=x') }, ['inspect.memory']],
  ['Postgres was started at another time', { log: (l) => l.replace('10:00:00', '09:00:00') }, ['inspect.postgres']],
  ['GitHub got another exit code', { log: (l) => l.replace('exit code 1', 'exit code 2') }, ['github.once']],
  ['GitHub’s record changes', { changes: true }, ['github.unchanged']],
  ['a finished check turns green', { later: (c) => (c.name === 'orders' ? [{ ...c, conclusion: 'success' }] : [c]) }, ['github.unchanged']],
  ['a finished check goes away', { later: (c) => (c.name === 'lint' ? [] : [c]) }, ['github.unchanged']],
  ['the job reports twice', { later: (c) => (c.name === 'orders' ? [c, { ...c, id: 9 }] : [c]) }, ['github.unchanged']],
  ['a copy has a network', { faults: { forkHasNetwork: true } }, ['copy.isolation']],
  ['the runner lives on in a copy', { faults: { runnerSurvives: true } }, ['copy.runner']],
  ['GitHub still knows the runner', { registered: true }, ['copy.registration']],
  ['the key of the runner is in a copy', { faults: { keyStays: true } }, ['copy.registration']],
  ['the change does not apply', { faults: { patchRefused: true } }, ['job.patch']],
] as [string, Story, string[]][])('when %s, only the check for that fails', async (_, story, expected) => {
  expect((await examined(story)).failed).toEqual(expected);
});

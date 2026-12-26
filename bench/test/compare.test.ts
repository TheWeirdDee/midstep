import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { openDatabase } from '../../controller/src/db/open.ts';
import type { WorkflowJob } from '../../controller/src/github/webhook.ts';
import { armOf, compare, markdown, readJob, readTimes, type ComparedJob } from '../src/compare.ts';
import { cpuMs, memoryMiB, usedBetween, writtenMiB } from '../src/samples.ts';

const START = Date.parse('2026-12-26T20:00:00Z');
const stamp = (ms: number) => new Date(START + ms).toISOString().replace('Z', '4321Z');

/** A log as GitHub gives it: the work takes 900, 6000 and 25000 ms, and `wait` ms go by before each step. */
function log(wait: number, { without = '' } = {}): string {
  let now = 0;
  const lines = [`${stamp(0)} Current runner version: '2.339.1'`, `${stamp(400)} ##[group]Run actions/checkout@abc`];
  const step = (command: string, work: number | null) => {
    now += 1000;
    lines.push(`${stamp(now)} ##[group]Run ${command}`, `${stamp(now)} ${command}`, `${stamp(now)} ##[endgroup]`);
    now += wait;
    if (work !== null) {
      lines.push(`${stamp(now + work)} work rounds=1 rows=20000 began=${START + now} ended=${START + now + work}`);
      now += work;
    }
  };
  step('./fixtures/demo/setup.sh', null);
  step('./fixtures/bench/work.sh 1', 900);
  step('./fixtures/bench/work.sh 8', 6000);
  step('./fixtures/bench/work.sh 30', 25_000);
  now += 1000;
  lines.push(`${stamp(now)} Post job cleanup.`, `${stamp(now + 500)} Cleaning up orphan processes`);
  return `\uFEFF${lines.filter((line) => without === '' || !line.includes(without)).join('\r\n')}\r\n`;
}

test('the times of a job come from its log, step by step', () => {
  expect(readTimes(log(150))).toEqual({
    began: START,
    ended: START + 5 * 1000 + 4 * 150 + 31_900 + 500,
    steps: { setup: 1150, short: 2050, medium: 7150, long: 26_150 },
    work: { short: 900, medium: 6000, long: 25_000 },
  });
});

test.each(['work.sh 8', 'began=', 'setup.sh', 'Post job cleanup.'])('a log without "%s" is not used', (without) => {
  expect(readTimes(log(0, { without }))).toBeNull();
});

test('only the jobs of the comparison count', () => {
  expect(armOf('round 12, capture on')).toEqual({ round: 12, capture: 'on' });
  expect(armOf('plan')).toBeNull();
  expect(armOf('round 12, capture maybe')).toBeNull();
});

test('the kernel’s counters are read as it writes them', () => {
  expect(cpuMs('cpu  100 2 30 9999 50 4 6 0 80 0\ncpu0 1 1 1 1 1 1 1 0 0 0\n')).toBe(1420);
  const disks = ' 253 0 vda 1 2 3 4 5 6 4096 8 9\n   7 0 loop0 1 2 3 4 5 6 4096 8 9\n 253 1 vda1 1 2 3 4 5 6 4096 8 9\n';
  expect(writtenMiB(disks, new Set(['vda']))).toBe(2);
  expect(memoryMiB('MemTotal:       4194304 kB\nMemFree: 1 kB\nMemAvailable:   1048576 kB\n')).toBe(3072);
});

test('what a job used is taken between the samples around it', () => {
  const samples = [0, 1, 2, 3].map((n) => ({
    at: n * 1000,
    cpuMs: n * 500,
    writtenMiB: n * 10,
    memoryMiB: [100, 400, 300, 100][n]!,
    diskMiB: [50, 60, 90, 50][n]!,
  }));
  expect(usedBetween(samples, 500, 2500)).toEqual({ cpuMs: 1500, writtenMiB: 30, memoryPeakMiB: 300, diskPeakMiB: 40 });
  expect(usedBetween(samples, 500, 9000)).toBeNull();
  expect(usedBetween([], 1, 2)).toBeNull();
});

test('the report counts failed jobs, compares inside a round, and says what each number is', () => {
  const db = openDatabase(':memory:');
  const job = (round: number, capture: string, wait: number | null, conclusion = 'success'): ComparedJob => {
    const row: WorkflowJob = {
      id: round * 10 + (capture === 'on' ? 1 : 2),
      run_id: 5,
      run_attempt: 1,
      name: `round ${round}, capture ${capture}`,
      head_sha: 'a'.repeat(40),
      head_branch: 'main',
      html_url: `https://github.com/owner/repo/actions/runs/5/job/${round}`,
      labels: [],
      runner_id: 1,
      runner_name: 'x',
      conclusion,
      steps: [
        { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success', started_at: stamp(0), completed_at: stamp(1000) },
        { number: 2, name: 'Work', status: 'completed', conclusion: 'success', started_at: stamp(1000), completed_at: stamp(38_000) },
      ],
    };
    // One that never got a runner has no steps and no log.
    return wait === null ? readJob({ ...row, steps: [] }, '', db, [])! : readJob(row, log(wait), db, [])!;
  };
  const jobs = [job(1, 'on', 150), job(1, 'off', 0), job(2, 'off', 10), job(2, 'on', 130), job(3, 'on', 0, 'failure'), job(3, 'off', 20)];
  expect(jobs[0]).toMatchObject({ round: 1, capture: 'on', githubMs: 38_000, uncaptured: 0, captureMs: [], mode: null, used: null });
  const stats = compare(jobs);
  const stat = (title: string) => stats.find((s) => s.title === title);
  expect(stat('The whole job, captured')).toMatchObject({ n: 2, failures: 1, p95: null });
  expect(stat('The whole job, not captured')).toMatchObject({ n: 3, failures: 0 });
  // Four waits in a job. The round with the failed job gives no difference.
  expect(stat('The whole job, difference')).toMatchObject({ n: 2, failures: 1, min: 480, max: 600 });
  expect(stat('Short work, difference')).toMatchObject({ min: 120, max: 150 });
  expect(stat('Short work, only the work, difference')).toMatchObject({ min: 0, max: 0 });

  const never = job(4, 'on', null, 'cancelled');
  expect(never).toMatchObject({ round: 4, wholeMs: null, githubMs: null, steps: null, used: null });
  expect(compare([...jobs, never]).find((s) => s.title === 'The whole job, captured')).toMatchObject({ n: 2, failures: 2 });

  const text = markdown({
    schema: 'midstep.comparison.v1',
    generatedAt: '2026-12-26T21:00:00Z',
    run: { url: 'https://github.com/owner/repo/actions/runs/5', sha: 'a'.repeat(40) },
    gitSha: null,
    host: { virtaxBuild: 'x', sdkVersion: 'y', virtualization: 'nested', processors: 8 },
    stats,
    jobs,
  });
  expect(text).toContain('Failed: 1 of 3 captured jobs, 0 of 3 others');
  expect(text).toContain('| Most memory in use, over the start (MiB) | n/a (n/a to n/a, n=0) |');
});

test('the workflow runs the steps that the report looks for', () => {
  const file = readFileSync('.github/workflows/midstep-compare.yml', 'utf8');
  const run = [...file.matchAll(/^ {8}run: (\.\/.+)$/gm)].map((match) => match[1]);
  expect(run).toEqual([
    './fixtures/demo/setup.sh',
    './fixtures/bench/work.sh 1',
    './fixtures/bench/work.sh 8',
    './fixtures/bench/work.sh 30',
  ]);
});

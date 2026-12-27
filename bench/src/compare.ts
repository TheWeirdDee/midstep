import type { Stat } from '@midstep/contract';
import type { Db } from '../../controller/src/db/open.ts';
import { describe, nearestRank } from '../../controller/src/evidence/stats.ts';
import type { WorkflowJob } from '../../controller/src/github/webhook.ts';
import { usedBetween, type Sample, type Used } from './samples.ts';

/** The steps of midstep-compare.yml that run a script, by what the runner writes above their output. */
const STEPS = [
  { key: 'setup', title: 'Start Postgres and the keeper', command: './fixtures/demo/setup.sh' },
  { key: 'short', title: 'Short work', command: './fixtures/bench/work.sh 1' },
  { key: 'medium', title: 'Medium work', command: './fixtures/bench/work.sh 8' },
  { key: 'long', title: 'Long work', command: './fixtures/bench/work.sh 30' },
] as const;
type StepKey = (typeof STEPS)[number]['key'];
const WORK: readonly StepKey[] = ['short', 'medium', 'long'];
export type Arm = 'on' | 'off';

/** What the log of one job says about time. All of it is from the clock of the job's own machine. */
export interface Timed {
  readonly began: number;
  readonly ended: number;
  /** From the start of a step to the start of what comes next, with the wait for a point in it. */
  readonly steps: Record<StepKey, number>;
  /** The same work, timed by the script itself, which does not see the wait. */
  readonly work: Partial<Record<StepKey, number>>;
}
/** One job of the comparison. Written down as it is, so that anybody can work the numbers out again. */
export interface ComparedJob {
  readonly round: number;
  readonly capture: Arm;
  readonly url: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  /** By GitHub's clock, which counts whole seconds. */
  readonly githubMs: number | null;
  readonly wholeMs: number | null;
  readonly steps: Timed['steps'] | null;
  readonly work: Timed['work'] | null;
  /** How long each point took, by the controller's clock. */
  readonly captureMs: readonly number[];
  /** How long the steps stood still for them, by the same clock. */
  readonly heldMs: readonly number[];
  readonly uncaptured: number;
  /** Which points the controller was set to take and keep. */
  readonly mode: string | null;
  readonly used: Used | null;
}
export interface Comparison {
  readonly schema: 'midstep.comparison.v1';
  readonly generatedAt: string;
  readonly run: { readonly url: string; readonly sha: string };
  readonly gitSha: string | null;
  readonly host: {
    readonly virtaxBuild: string;
    readonly sdkVersion: string;
    readonly virtualization: string;
    readonly processors: number;
  };
  readonly stats: readonly Stat[];
  readonly jobs: readonly ComparedJob[];
}

/** Reads the times out of a job's log. Null if a part that has to be there is missing. */
export function readTimes(log: string): Timed | null {
  const lines = log.split(/\r?\n/).flatMap((line) => {
    const match = /^\uFEFF?(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/.exec(line);
    return match === null ? [] : [{ at: Date.parse(match[1]!), text: match[2]! }];
  });
  // What the runner itself writes between two steps. A script cannot start a line of its own with this by accident.
  const marks = lines.filter(({ text }) => text.startsWith('##[group]Run ') || text === 'Post job cleanup.');
  const steps: Partial<Record<StepKey, number>> = {};
  const work: Partial<Record<StepKey, number>> = {};
  for (const { key, command } of STEPS) {
    const at = marks.findIndex(({ text }) => text === `##[group]Run ${command}`);
    const next = marks[at + 1];
    if (at < 0 || next === undefined) return null;
    const from = marks[at]!.at;
    steps[key] = next.at - from;
    if (!WORK.includes(key)) continue;
    const said = lines.find((line) => line.at >= from && line.at <= next.at && line.text.startsWith('work rounds='))?.text;
    const times = / began=(\d+) ended=(\d+)$/.exec(said ?? '');
    if (times === null) return null;
    work[key] = Number(times[2]) - Number(times[1]);
  }
  return { began: lines[0]!.at, ended: lines.at(-1)!.at, steps: steps as Timed['steps'], work };
}

/** Which round a job belongs to and whether its steps were captured. Null for a job of another kind, such as the plan. */
export function armOf(name: string): { round: number; capture: Arm } | null {
  const match = /^round (\d+), capture (on|off)$/.exec(name);
  return match === null ? null : { round: Number(match[1]), capture: match[2] as Arm };
}

/** Puts what GitHub, the controller and the server know about one job together. */
export function readJob(job: WorkflowJob, log: string, db: Db, samples: readonly Sample[]): ComparedJob | null {
  const arm = armOf(job.name);
  if (arm === null) return null;
  const times = readTimes(log);
  const of = <T>(sql: string) => db.prepare(sql).all(job.id) as T[];
  const measured = (metric: 'capture_ready_ms' | 'step_held_ms') =>
    of<{ value: number | null }>(
      `SELECT m.value FROM measurements m JOIN points p ON p.id = m.subject JOIN jobs j ON j.id = p.job_id
       WHERE m.metric = '${metric}' AND j.github_job_id = ?`,
    ).flatMap(({ value }) => (value === null ? [] : [value]));
  const [counted] = of<{ n: number }>(
    `SELECT count(*) AS n FROM barriers b JOIN jobs j ON j.id = b.job_id WHERE b.state != 'released' AND j.github_job_id = ?`,
  );
  const first = job.steps[0]?.started_at;
  const last = job.steps.at(-1)?.completed_at;
  return {
    ...arm,
    url: job.html_url ?? '',
    conclusion: job.conclusion,
    startedAt: first ?? null,
    githubMs: first && last ? Date.parse(last) - Date.parse(first) : null,
    wholeMs: times === null ? null : times.ended - times.began,
    steps: times?.steps ?? null,
    work: times?.work ?? null,
    captureMs: measured('capture_ready_ms'),
    heldMs: measured('step_held_ms'),
    uncaptured: counted?.n ?? 0,
    mode: of<{ mode: string }>('SELECT effective_mode AS mode FROM jobs WHERE github_job_id = ?')[0]?.mode ?? null,
    used: times === null ? null : usedBetween(samples, times.began, times.ended),
  };
}

const good = (job: ComparedJob) => job.conclusion === 'success' && job.steps !== null;
const NAMES: Record<Arm, string> = { on: 'captured', off: 'not captured' };

/** A job that did not succeed is counted as a failure of its kind, and its times are left out. */
export function compare(jobs: readonly ComparedJob[]): Stat[] {
  const stats: Stat[] = [];
  const both = (
    metric: string,
    title: string,
    unit: Stat['unit'],
    method: string,
    value: (job: ComparedJob) => number | null | undefined,
  ) => {
    for (const arm of ['on', 'off'] as const) {
      const all = jobs.filter((job) => job.capture === arm);
      const values = all.filter(good).flatMap((job) => value(job) ?? []);
      stats.push(
        describe({
          metric: `${metric}:${arm}`,
          title: `${title}, ${NAMES[arm]}`,
          unit,
          method,
          values,
          failures: all.length - values.length,
        }),
      );
    }
  };
  const extra = (metric: string, title: string, method: string, value: (job: ComparedJob) => number | null | undefined) => {
    const rounds = [...new Set(jobs.map((job) => job.round))];
    const differences = rounds.flatMap((round) => {
      const [on, off] = (['on', 'off'] as const).map((arm) => jobs.find((job) => job.round === round && job.capture === arm && good(job)));
      const [a, b] = [on && value(on), off && value(off)];
      return typeof a === 'number' && typeof b === 'number' ? [a - b] : [];
    });
    stats.push(describe({ metric, title, unit: 'ms', method, values: differences, failures: rounds.length - differences.length }));
  };
  const PAIR = 'The captured job of a round less the other one of the same round. Below zero means that the captured one was faster.';

  both('compare_job_ms', 'The whole job', 'ms', 'From the first to the last line of its log on GitHub.', (job) => job.wholeMs);
  extra('compare_job_extra_ms', 'The whole job, difference', PAIR, (job) => job.wholeMs);
  for (const { key, title } of STEPS) {
    both(
      `compare_${key}_ms`,
      title,
      'ms',
      'From the start of the step to the start of the next, with any wait.',
      (job) => job.steps?.[key],
    );
    extra(`compare_${key}_extra_ms`, `${title}, difference`, PAIR, (job) => job.steps?.[key]);
  }
  for (const key of WORK) {
    const { title } = STEPS.find((step) => step.key === key)!;
    const only = `${title}, only the work`;
    both(
      `compare_${key}_work_ms`,
      only,
      'ms',
      'The work as the script timed it. It does not see the wait before the step.',
      (job) => job.work?.[key],
    );
    extra(`compare_${key}_work_extra_ms`, `${only}, difference`, PAIR, (job) => job.work?.[key]);
  }
  stats.push(
    describe({
      metric: 'compare_capture_ready_ms',
      title: 'Point ready',
      unit: 'ms',
      method: 'From the capture request until the point was ready, on the controller’s clock, for every point of these jobs.',
      values: jobs.flatMap((job) => job.captureMs),
      failures: jobs.reduce((sum, job) => sum + job.uncaptured, 0),
    }),
    describe({
      metric: 'compare_step_held_ms',
      title: 'Step held',
      unit: 'ms',
      method: 'From the first question of a step until it was told to go on, on the controller’s clock, for every step that was captured.',
      values: jobs.flatMap((job) => job.heldMs),
      failures: 0,
    }),
  );
  return stats;
}

const RESOURCES = [
  ['cpuMs', 'Processor time of the server', 's', 1000],
  ['writtenMiB', 'Written to its disk', 'MiB', 1],
  ['diskPeakMiB', 'Most disk in use, over the start', 'MiB', 1],
  ['memoryPeakMiB', 'Most memory in use, over the start', 'MiB', 1],
] as const;

export function markdown(comparison: Comparison): string {
  const { jobs, stats, host } = comparison;
  const rounds = new Set(jobs.map((job) => job.round)).size;
  const cell = (value: number | null | undefined) => (value === null || value === undefined ? 'n/a' : String(value));
  const row = (s: Stat) => `| ${s.title} | ${s.n} | ${s.failures} | ${cell(s.median)} | ${cell(s.p95)} | ${cell(s.min)} | ${cell(s.max)} |`;
  const used = (arm: Arm, key: keyof Used, scale: number) => {
    const values = jobs
      .filter((job) => job.capture === arm && good(job))
      .flatMap((job) => (job.used === null ? [] : [job.used[key] / scale]))
      .sort((a, b) => a - b);
    const text = (value: number | null) => (value === null ? 'n/a' : value.toFixed(scale === 1 ? 0 : 1));
    return `${text(nearestRank(values, 50))} (${text(values[0] ?? null)} to ${text(values.at(-1) ?? null)}, n=${values.length})`;
  };
  return [
    '# What the points cost a whole job',
    '',
    'Written by `npm run compare -- report`, from the logs that GitHub keeps, the controller’s database and samples of the server. Nothing in it is typed in by hand. This is GitHub Actions from start to end. The driver’s timings are in [another report](../README.md).',
    '',
    `- The run on GitHub: ${comparison.run.url} (commit ${comparison.run.sha})`,
    `- Report made: ${comparison.generatedAt}, written by the code of commit ${comparison.gitSha ?? 'unknown'}`,
    `- virtax ${host.virtaxBuild}, SDK ${host.sdkVersion}, ${host.virtualization}, a server with ${host.processors} processors`,
    `- ${rounds} rounds. In each, one job had Midstep’s step shell and one had GitHub’s bash. Workflow, runner image and machine size were the same, who went first changed from round to round, and one job ran at a time`,
    `- Capture mode: ${[...new Set(jobs.map((job) => job.mode ?? 'unknown'))].join(', ')}`,
    `- Failed: ${jobs.filter((j) => j.capture === 'on' && !good(j)).length} of ${jobs.filter((j) => j.capture === 'on').length} captured jobs, ${jobs.filter((j) => j.capture === 'off' && !good(j)).length} of ${jobs.filter((j) => j.capture === 'off').length} others`,
    '',
    '## Time',
    '',
    'Milliseconds. The median and p95 are nearest-rank, so they are values that were measured. p95 is left out below 20 samples.',
    '',
    '| What | n | failed | median | p95 | min | max |',
    '|---|---|---|---|---|---|---|',
    ...stats.map(row),
    '',
    'A difference is taken inside each round, so its median need not be the difference of the two medians.',
    '',
    '## What the server used during a job',
    '',
    'Sampled once a second, from the first to the last line of the job’s log: median (lowest to highest).',
    '',
    '| What | captured | not captured |',
    '|---|---|---|',
    ...RESOURCES.map(([key, title, unit, scale]) => `| ${title} (${unit}) | ${used('on', key, scale)} | ${used('off', key, scale)} |`),
    '',
    '## Every job',
    '',
    '| Round | Capture | Conclusion | Whole job (ms) | Points | Without a point |',
    '|---|---|---|---|---|---|',
    ...jobs.map(
      (job) =>
        `| [${job.round}](${job.url}) | ${job.capture} | ${job.conclusion} | ${cell(job.wholeMs)} | ${job.captureMs.length} | ${job.uncaptured} |`,
    ),
    '',
  ].join('\n');
}

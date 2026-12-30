import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  evidenceReport,
  publicRun,
  walkthrough,
  type EvidenceReport,
  type PublicRun,
  type Stat,
  type Walkthrough,
} from '@midstep/contract';
import type { Db } from '../../controller/src/db/open.ts';
import { describe } from '../../controller/src/evidence/stats.ts';
import type { Check } from './checks.ts';

/** What a live run leaves behind for the reports: the checks, the host and which code it was. Kept in an ignored directory. */
export interface Recorded {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly gitSha: string | null;
  readonly image: string;
  readonly channel: 'management' | 'broker';
  readonly host: NonNullable<EvidenceReport['host']>;
  readonly checks: Check[];
  readonly run: PublicRun | null;
}

const METRICS: Record<string, { file: string; title: string; method: string }> = {
  capture_accept_ms: {
    file: 'checkpoint-overhead',
    title: 'Capture accepted',
    method: 'From the capture request to its acceptance, on the controller’s monotonic clock.',
  },
  capture_ready_ms: {
    file: 'checkpoint-overhead',
    title: 'Capture ready',
    method: 'From the capture request until the point was ready, on the controller’s monotonic clock.',
  },
  step_held_ms: {
    file: 'checkpoint-overhead',
    title: 'Step held',
    method:
      'From the first question of a step until it was told to go on, on the controller’s clock. This is what the job waits for a point.',
  },
  'step_wall_ms:rolling': {
    file: 'checkpoint-overhead',
    title: 'Empty step, captured',
    method:
      'A step that only prints a line, from before its shell starts until it has ended, on the guest’s uptime. Paired with the next row on one machine.',
  },
  'step_wall_ms:disabled': {
    file: 'checkpoint-overhead',
    title: 'Empty step, not captured',
    method: 'The same step on the same machine with capture off.',
  },
  driver_cold_start_ms: {
    file: 'replay',
    title: 'Cold start of a machine',
    method: 'From the request until the machine runs, including the image import if it was not there.',
  },
  runner_cold_start_ms: {
    file: 'replay',
    title: 'Cold start of a GitHub runner',
    method: 'From the request until the runner had its registration.',
  },
  inspect_launch_ms: { file: 'replay', title: 'Inspection fork ready', method: 'Network, disk copies, start and quarantine of the fork.' },
  replay_launch_ms: {
    file: 'replay',
    title: 'Replay fork ready',
    method: 'Network, disk copies, start and quarantine of the fork, without the time in the queue.',
  },
  replay_run_ms: { file: 'replay', title: 'Replayed step', method: 'The step itself, on the fork’s own uptime.' },
  cleanup_ms: { file: 'cleanup', title: 'Clean-up', method: 'From the end of the run until the cluster listed nothing of ours.' },
};
const CHECK_FILES: Record<string, string> = {
  survival: 'survival',
  fork: 'fork-safety',
  cleanup: 'cleanup',
  retention: 'limits',
  limits: 'limits',
  refusal: 'limits',
  replay: 'replay',
  capture: 'checkpoint-overhead',
};

/** What a job's timings are filed under: its machine, its points, and every copy that was made of it. */
const SUBJECTS_OF_JOB = `SELECT slot FROM jobs WHERE id = @job UNION SELECT id FROM points WHERE job_id = @job
  UNION SELECT id FROM inspection_sessions WHERE job_id = @job
  UNION SELECT a.id FROM replay_attempts a JOIN replay_batches b ON b.id = a.batch_id WHERE b.job_id = @job`;

/** Every number comes from the measurements table. A metric that was never recorded is not in the report. */
export function stats(db: Db, jobId: string | null = null): Stat[] {
  const only = jobId === null ? '' : ` AND subject IN (${SUBJECTS_OF_JOB})`;
  return Object.entries(METRICS).flatMap(([metric, { title, method }]) => {
    const rows = db.prepare(`SELECT value, failure FROM measurements WHERE metric = @metric${only}`).all({ metric, job: jobId }) as {
      value: number | null;
      failure: string | null;
    }[];
    if (rows.length === 0) return [];
    const values = rows.flatMap((row) => (row.failure === null && row.value !== null ? [row.value] : []));
    return [describe({ metric, title, unit: 'ms', method, values, failures: rows.length - values.length })];
  });
}

export function build(recorded: Recorded | null, db: Db | null, now: Date): EvidenceReport {
  return evidenceReport.parse({
    schema: 'midstep.evidence.v1',
    generatedAt: (recorded === null ? now : new Date(recorded.finishedAt)).toISOString(),
    gitSha: recorded?.gitSha ?? null,
    mode: recorded === null ? 'none' : 'driver',
    channel: recorded?.channel ?? null,
    host: recorded?.host ?? null,
    job: null,
    notMeasured: recorded === null ? 'No live run has been recorded yet, so nothing has been measured.' : null,
    stats: recorded === null || db === null ? [] : stats(db),
    checks: recorded?.checks ?? [],
  } satisfies EvidenceReport);
}

/** The report about one real GitHub job. The length of the whole job is put next to that of a replay. */
export function buildGitHub(recorded: Recorded, job: NonNullable<EvidenceReport['job']>, db: Db, jobId: string): EvidenceReport {
  const whole = describe({
    metric: 'github_job_ms',
    title: 'The whole job, for comparison',
    unit: 'ms',
    method: 'From the start of its first step to the end of its last, by GitHub’s clock, which counts whole seconds.',
    values: [job.seconds * 1000],
  });
  return evidenceReport.parse({ ...build(recorded, null, new Date()), mode: 'github', job, stats: [...stats(db, jobId), whole] });
}

export function writeGitHub(dir: string, report: EvidenceReport, run: PublicRun, scenes: Walkthrough['scenes']): string[] {
  mkdirSync(dir, { recursive: true });
  const seen = walkthrough.parse({
    schema: 'midstep.walkthrough.v1',
    recordedAt: report.generatedAt,
    job: { url: report.job?.url ?? '', sha: report.job?.sha ?? '' },
    scenes,
  } satisfies Walkthrough);
  const files = {
    'summary.json': `${JSON.stringify(report, null, 2)}\n`,
    'run.json': `${JSON.stringify(publicRun.parse(run), null, 2)}\n`,
    'walkthrough.json': `${JSON.stringify(seen, null, 2)}\n`,
    'README.md': markdown(report),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return Object.keys(files);
}

/**
 * Puts the record that is in `dir` into `results/history`, as it is, so that the next one can take its place. Its folder
 * is named after the time, the commit and the kind. Gives back that folder, or null if there was nothing to keep.
 */
export function archive(dir: string, history: string): string | null {
  const summary = join(dir, 'summary.json');
  if (!existsSync(summary)) return null;
  const { mode, channel, generatedAt, gitSha } = evidenceReport.parse(JSON.parse(readFileSync(summary, 'utf8')));
  if (mode === 'none') return null;
  const kind = mode === 'github' ? 'github' : channel === 'broker' ? 'broker' : 'driver';
  const to = join(history, `${generatedAt.slice(0, 16).replace('T', '-').replace(':', '')}-${(gitSha ?? 'unknown').slice(0, 7)}-${kind}`);
  mkdirSync(to, { recursive: true });
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (file.isFile()) copyFileSync(join(dir, file.name), join(to, file.name));
  }
  // What the driver's report was made from.
  const raw = join(dir, 'raw', 'driver.json');
  if (existsSync(raw)) copyFileSync(raw, join(to, 'raw.json'));
  return to;
}

/** Writes the public files. Without a recorded run there is one file, which says that nothing was measured. */
export function write(dir: string, report: EvidenceReport, run: PublicRun | null): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const put = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    written.push(name);
  };
  const names = [...new Set([...Object.values(METRICS).map((m) => m.file), ...Object.values(CHECK_FILES)])].sort((a, b) =>
    a.localeCompare(b, 'en'),
  );
  for (const name of ['summary', ...names, 'driver-run']) rmSync(join(dir, `${name}.json`), { force: true });
  if (report.notMeasured === null) {
    const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
    put('summary.json', json(report));
    for (const name of names) {
      const part = {
        ...report,
        stats: report.stats.filter((s) => METRICS[s.metric]?.file === name),
        checks: report.checks.filter((c) => CHECK_FILES[c.id.split('.')[0]!] === name),
      };
      if (part.stats.length + part.checks.length > 0) put(`${name}.json`, json(part));
    }
    if (run !== null) put('driver-run.json', json(publicRun.parse(run)));
  }
  put('README.md', markdown(report));
  return written;
}

const number = (value: number | null): string => (value === null ? 'n/a' : String(value));

export function markdown(report: EvidenceReport): string {
  const lines = ['# Measured results', '', 'Written by the program that ran the checks. Nothing in it is typed in by hand.', ''];
  if (report.notMeasured !== null || report.host === null) {
    return [
      ...lines,
      `**Not measured.** ${report.notMeasured ?? ''}`,
      '',
      '`make judge` against an approved virtax cluster records a run.',
      '',
    ].join('\n');
  }
  const { host } = report;
  const passed = report.checks.filter((c) => c.result === 'pass').length;
  lines.push(
    `- Run finished: ${report.generatedAt}`,
    `- Mode: ${report.mode} (${report.mode === 'driver' ? 'the mechanism without GitHub' : 'a real GitHub job'})`,
    ...(report.job === null ? [] : [`- The job: ${report.job.url} (attempt ${report.job.attempt}, commit ${report.job.sha})`]),
    `- The step shell asked: ${report.channel === 'broker' ? 'the host broker, from the runner image' : 'over the management channel, from a stock image'}`,
    `- Midstep commit: ${report.gitSha ?? 'unknown'}`,
    `- virtax ${host.virtaxBuild}, SDK ${host.sdkVersion}, ${host.workers} worker${host.workers === 1 ? '' : 's'}, ${host.architecture}, ${host.virtualization}`,
    `- From where this ran, virtax's API answers in ${host.apiMs} ms. Every timing on the controller’s clock has that in it, more than once`,
    '',
    `## Checks: ${passed} of ${report.checks.length} passed`,
    '',
    '| Check | Result | What was seen |',
    '|---|---|---|',
    ...report.checks.map((c) => `| ${c.title} | ${{ pass: 'pass', fail: '**fail**', not_run: 'not run' }[c.result]} | ${c.detail} |`),
    '',
    '## Timings',
    '',
    'Milliseconds. The median and p95 are nearest-rank, so they are values that were measured. p95 is left out below 20 samples.',
    '',
    '| What | n | failed | median | p95 | min | max | How |',
    '|---|---|---|---|---|---|---|---|',
    ...report.stats.map(
      (s) =>
        `| ${s.title} | ${s.n} | ${s.failures} | ${number(s.median)} | ${number(s.p95)} | ${number(s.min)} | ${number(s.max)} | ${s.method} |`,
    ),
    '',
  );
  return lines.join('\n');
}

export function load(path: string): Recorded | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  return JSON.parse(text) as Recorded;
}

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  comparison,
  evidenceReport,
  publicRun,
  walkthrough,
  type EvidenceRecord,
  type EvidenceReport,
  type PublicResults,
  type PublicRun,
} from '@midstep/contract';
import { summarize } from '@midstep/contract/outcome';
import type { Db } from '../db/open.ts';
import { AppError, audit, notFound, type Clock, VISITOR } from '../domain/core.ts';
import type { AttemptRow, BatchRow, JobRow, PointRow, StepRow } from '../domain/rows.ts';
import { countAttempts } from '../replay/outcome.ts';
import { unusable } from '../retention/retention.ts';

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());

/** What the public side shows: a report file that a live run wrote, and runs an owner chose to publish. Nothing else. */
export class Evidence {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #resultsDir: string;

  constructor(db: Db, clock: Clock, resultsDir: string) {
    this.#db = db;
    this.#clock = clock;
    this.#resultsDir = resultsDir;
  }

  results(): PublicResults {
    const rows = this.#db.prepare('SELECT document_json FROM published_runs ORDER BY published_at DESC LIMIT 100').all() as {
      document_json: string;
    }[];
    const published = rows.map((row) => publicRun.parse(JSON.parse(row.document_json)));
    // The runs that `make judge-full` and `make judge` recorded.
    const recorded = ['github/run.json', 'driver-run.json'].flatMap((file) => this.#file(file, publicRun) ?? []);
    const runs = [...published, ...recorded.filter((run) => !published.some(({ id }) => id === run.id))];
    const github = this.#file('github/summary.json', evidenceReport);
    return {
      report: this.report(),
      github: github?.mode === 'github' ? github : null,
      walkthrough: this.#file('github/walkthrough.json', walkthrough),
      comparison: this.#file('workflow/summary.json', comparison),
      records: this.#records(),
      runs,
      kept: runs.flatMap(({ id }) => this.#kept(id)),
    };
  }

  /** A new record never replaces an old one: `archive` in bench/src/report.ts moves that to `history` first. */
  #records(): EvidenceRecord[] {
    const history = join(this.#resultsDir, 'history');
    const earlier = existsSync(history) ? readdirSync(history).map((name) => `history/${name}`) : [];
    return ['github', 'broker', '', ...earlier]
      .flatMap((folder): EvidenceRecord[] => {
        const report = this.#file(join(folder, 'summary.json'), evidenceReport);
        if (report === null || report.mode === 'none') return [];
        const count = (result: string) => report.checks.filter((check) => check.result === result).length;
        return [
          {
            folder,
            mode: report.mode,
            channel: report.channel,
            generatedAt: report.generatedAt,
            gitSha: report.gitSha,
            virtaxBuild: report.host?.virtaxBuild ?? null,
            sdkVersion: report.host?.sdkVersion ?? null,
            jobUrl: report.job?.url ?? null,
            passed: count('pass'),
            failed: count('fail'),
            notRun: count('not_run'),
            current: !folder.startsWith('history/'),
          },
        ];
      })
      .toSorted((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  }

  /** A record outlives the points it tells of. This looks up which of them a copy could still start from. */
  #kept(jobId: string): PublicResults['kept'] {
    const now = this.#clock.now();
    const points = (this.#db.prepare('SELECT * FROM points WHERE job_id = ?').all(jobId) as PointRow[]).filter(
      (point) => unusable(point, now) === null,
    );
    if (points.length === 0) return [];
    return [{ runId: jobId, points: points.length, until: new Date(Math.min(...points.map((p) => p.expires_at ?? now))).toISOString() }];
  }

  /** Something that a live run wrote. What does not fit its schema counts as not there. */
  #file<T>(file: string, schema: { parse: (value: unknown) => T }): T | null {
    try {
      return schema.parse(JSON.parse(readFileSync(join(this.#resultsDir, file), 'utf8')));
    } catch {
      return null;
    }
  }

  /** A missing report says so. A report that does not fit the schema is not shown at all, not patched up. */
  report(): EvidenceReport {
    if (!existsSync(join(this.#resultsDir, 'summary.json')))
      return this.#nothing('No live run has been recorded yet, so nothing has been measured.');
    return this.#file('summary.json', evidenceReport) ?? this.#nothing('The recorded report could not be read, so none of it is shown.');
  }

  #nothing(reason: string): EvidenceReport {
    return {
      schema: 'midstep.evidence.v1',
      generatedAt: new Date(this.#clock.now()).toISOString(),
      gitSha: null,
      mode: 'none',
      channel: null,
      host: null,
      job: null,
      notMeasured: reason,
      stats: [],
      checks: [],
    };
  }

  /** What `publish` would make public of a run, without doing it. */
  document(jobId: string): PublicRun {
    const job = this.#db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    if (job === undefined) throw notFound('The run');
    if (!['passed', 'failed', 'canceled', 'infra_error', 'expired'].includes(job.state)) {
      throw new AppError(409, 'run_not_finished', 'Only a finished run can be published.');
    }
    return this.#sanitize(job, this.#clock.now());
  }

  publish(jobId: string, actor: string): PublicRun {
    const document = this.document(jobId);
    this.#db
      .prepare(
        `INSERT INTO published_runs (job_id, document_json, published_by, published_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET document_json = excluded.document_json, published_by = excluded.published_by, published_at = excluded.published_at`,
      )
      .run(jobId, JSON.stringify(document), actor, this.#clock.now());
    audit(this.#db, this.#clock, { actor, action: 'run.publish', target: jobId, outcome: 'allowed' });
    return document;
  }

  unpublish(jobId: string, actor: string): void {
    this.#db.prepare('DELETE FROM published_runs WHERE job_id = ?').run(jobId);
    audit(this.#db, this.#clock, { actor, action: 'run.unpublish', target: jobId, outcome: 'allowed' });
  }

  /** Copies named fields only. Step names, logs and provider ids can hold anything a job wrote, so they stay private. */
  #sanitize(job: JobRow, now: number): PublicRun {
    // In the order GitHub ran them. The two kinds of steps are counted separately, so their own numbers do not give it.
    const steps = this.#db
      .prepare('SELECT * FROM steps WHERE job_id = ? ORDER BY COALESCE(github_number, 100000 + ordinal), ordinal')
      .all(job.id) as StepRow[];
    const points = this.#db.prepare('SELECT * FROM points WHERE job_id = ?').all(job.id) as PointRow[];
    const batches = this.#db
      .prepare('SELECT * FROM replay_batches WHERE job_id = ? AND actor_id <> ? ORDER BY created_at')
      .all(job.id, VISITOR) as BatchRow[];
    return publicRun.parse({
      id: job.id,
      mode: job.source,
      publishedAt: iso(now),
      startedAt: iso(job.started_at),
      outcome: job.state,
      captureMode: job.effective_mode,
      runUrl: job.run_url,
      headSha: job.head_sha,
      steps: steps.map((step) => ({
        ordinal: step.ordinal,
        coverage: step.coverage,
        state: step.state,
        exitCode: step.exit_code,
        durationMs: step.duration_ms,
        points: points
          .filter((point) => point.step_id === step.id)
          .map((point) => ({
            role: point.role,
            state: point.state,
            acceptMs: point.accept_ms,
            readyMs: point.ready_ms,
            expiresAt: iso(point.expires_at),
          })),
      })),
      replays: batches.map((batch) => {
        const attempts = this.#db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ?').all(batch.id) as AttemptRow[];
        const counts = countAttempts(attempts.map((a) => ({ state: a.state, launched: a.launch_ms !== null })));
        return {
          stepOrdinal: steps.find((step) => step.id === batch.step_id)?.ordinal ?? 0,
          patched: batch.patch_id !== null,
          counts,
          summary: summarize(counts),
        };
      }),
    } satisfies Record<keyof PublicRun, unknown>);
  }
}

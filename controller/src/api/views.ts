import type {
  AttemptView,
  BatchView,
  JobDetail,
  JobSummary,
  OnsetSummary,
  OnsetView,
  PatchView,
  PointView,
  RepoView,
  SessionView,
  StepView,
} from '@midstep/contract';
import { describeOnset } from '@midstep/contract/moment';
import { onsetDifferences, onsetVerdict } from '@midstep/contract/onset';
import { summarize } from '@midstep/contract/outcome';
import type { Db } from '../db/open.ts';
import { notFound, VISITOR } from '../domain/core.ts';
import type { AttemptRow, BatchRow, JobRow, OnsetRow, OnsetRunRow, PointRow, RepoRow, SessionRow, StepRow } from '../domain/rows.ts';
import type { Settled } from '../onset/guest.ts';
import { progressOf } from '../onset/progress.ts';
import type { Tally } from '../onset/search.ts';
import { DEMO_PROBES, PROBES, printable } from '../replay/inspect.ts';
import { countAttempts } from '../replay/outcome.ts';
import { unusable } from '../retention/retention.ts';

export const iso = (at: number): string => new Date(at).toISOString();
const DEMO_WORKFLOW = '.github/workflows/midstep-demo.yml';
const isoOrNull = (at: number | null): string | null => (at === null ? null : iso(at));

const parsed = <T>(schema: { parse: (value: unknown) => T }, json: string | null): T | null =>
  json === null ? null : schema.parse(JSON.parse(json));

/** Rows as the owner sees them. Provider ids never leave the controller. */
export class Views {
  readonly #db: Db;
  constructor(db: Db) {
    this.#db = db;
  }

  repo(row: RepoRow): RepoView {
    return {
      id: row.id,
      fullName: row.full_name,
      trustedRef: row.trusted_ref,
      trustedWorkflow: row.trusted_workflow,
      eligibility: row.eligibility,
      eligibilityReason: row.eligibility_reason,
      captureMode: row.capture_mode,
      retentionHours: row.retention_hours,
      policyVersion: row.policy_version,
    };
  }

  jobSummary(job: JobRow, now: number): JobSummary {
    const repo = this.#db.prepare('SELECT full_name FROM repos WHERE id = ?').get(job.repo_id) as { full_name: string };
    return {
      id: job.id,
      source: job.source,
      repo: repo.full_name,
      name: printable(job.name),
      ref: job.ref,
      headSha: job.head_sha,
      runUrl: job.run_url,
      state: job.state,
      errorCode: job.error_code,
      effectiveMode: job.effective_mode,
      coveredSteps: (
        this.#db.prepare(`SELECT COUNT(*) AS n FROM steps WHERE job_id = ? AND coverage = 'observed'`).get(job.id) as { n: number }
      ).n,
      demo: this.#isDemo(job.id),
      kept: this.#kept(job.id, now),
      queuedAt: iso(job.queued_at),
      startedAt: isoOrNull(job.started_at),
      finishedAt: isoOrNull(job.finished_at),
    };
  }

  lastJob(repoId: string, now: number): JobSummary | null {
    const job = this.#db.prepare('SELECT * FROM jobs WHERE repo_id = ? ORDER BY queued_at DESC, rowid DESC LIMIT 1').get(repoId) as
      JobRow | undefined;
    return job === undefined ? null : this.jobSummary(job, now);
  }

  #kept(jobId: string, now: number): JobSummary['kept'] {
    const points = this.#db.prepare(`SELECT * FROM points WHERE job_id = ? AND state = 'ready'`).all(jobId) as PointRow[];
    const usable = points.filter((point) => unusable(point, now) === null);
    const ends = usable.flatMap((point) => point.expires_at ?? []);
    return { points: usable.length, until: ends.length === 0 ? null : iso(Math.min(...ends)) };
  }

  jobDetail(job: JobRow, now: number): JobDetail {
    const steps = this.#db
      .prepare(`SELECT * FROM steps WHERE job_id = ? ORDER BY COALESCE(github_number, 100000 + ordinal), ordinal`)
      .all(job.id) as StepRow[];
    const batches = this.#db
      .prepare('SELECT * FROM replay_batches WHERE job_id = ? AND actor_id <> ? ORDER BY created_at DESC')
      .all(job.id, VISITOR) as BatchRow[];
    const sessions = this.#db
      .prepare('SELECT * FROM inspection_sessions WHERE job_id = ? AND actor_id <> ? ORDER BY created_at DESC')
      .all(job.id, VISITOR) as SessionRow[];
    return {
      job: this.jobSummary(job, now),
      steps: steps.map((step) => this.step(step, now)),
      batches: batches.map((batch) => this.batch(batch)),
      sessions: sessions.map((session) => this.session(session)),
      onsets: this.#onsets(job.id),
      published: this.#db.prepare('SELECT 1 FROM published_runs WHERE job_id = ?').get(job.id) !== undefined,
    };
  }

  step(step: StepRow, now: number): StepView {
    const points = this.#db.prepare('SELECT * FROM points WHERE step_id = ? ORDER BY requested_at').all(step.id) as PointRow[];
    return {
      id: step.id,
      ordinal: step.ordinal,
      name: step.name === null ? null : printable(step.name),
      kind: step.kind,
      coverage: step.coverage,
      unsupportedReason: step.unsupported_reason,
      state: step.state,
      exitCode: step.exit_code,
      startedAt: isoOrNull(step.started_at),
      finishedAt: isoOrNull(step.finished_at),
      durationMs: step.duration_ms,
      points: points.map((point) => this.point(point, now)),
    };
  }

  point(point: PointRow, now: number): PointView {
    const blocked = unusable(point, now);
    return {
      id: point.id,
      role: point.role,
      state: point.state,
      requestedAt: iso(point.requested_at),
      readyAt: isoOrNull(point.ready_at),
      acceptMs: point.accept_ms,
      readyMs: point.ready_ms,
      expiresAt: isoOrNull(point.expires_at),
      reason: point.reason,
      usable: blocked === null,
      unusableReason: blocked?.message ?? null,
    };
  }

  batch(batch: BatchRow): BatchView {
    const attempts = this.#db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ? ORDER BY ordinal').all(batch.id) as AttemptRow[];
    const counts = countAttempts(attempts.map((a) => ({ state: a.state, launched: a.launch_ms !== null })));
    const patch =
      batch.patch_id === null
        ? null
        : (this.#db.prepare('SELECT id, source_sha, target_sha, files_json FROM patches WHERE id = ?').get(batch.patch_id) as {
            id: string;
            source_sha: string;
            target_sha: string;
            files_json: string;
          });
    return {
      id: batch.id,
      jobId: batch.job_id,
      stepId: batch.step_id,
      pointId: batch.point_id,
      state: batch.state,
      createdAt: iso(batch.created_at),
      finishedAt: isoOrNull(batch.finished_at),
      patch:
        patch === null
          ? null
          : { id: patch.id, sourceSha: patch.source_sha, targetSha: patch.target_sha, files: JSON.parse(patch.files_json) as string[] },
      counts,
      summary: summarize(counts),
      attempts: attempts.map((a): AttemptView => ({
        id: a.id,
        ordinal: a.ordinal,
        state: a.state,
        exitCode: a.exit_code,
        errorCode: a.error_code,
        launchMs: a.launch_ms,
        runMs: a.run_ms,
        log: a.log === null ? null : printable(a.log),
        logTruncated: a.log_truncated === 1,
      })),
    };
  }

  #onsets(jobId: string): OnsetSummary[] {
    const rows = this.#db.prepare('SELECT * FROM onset_searches WHERE job_id = ? ORDER BY created_at DESC').all(jobId) as OnsetRow[];
    return rows.map((row) => {
      const verdict = parsed(onsetVerdict, row.verdict_json);
      return {
        id: row.id,
        stepId: row.step_id,
        state: row.state,
        createdAt: iso(row.created_at),
        kind: verdict?.kind ?? null,
        headline: verdict === null ? null : describeOnset(verdict).headline,
      };
    });
  }

  onset(search: OnsetRow): OnsetView {
    const { moments, control, endMs } = progressOf(this.#db, search);
    const runs = this.#db.prepare('SELECT * FROM onset_runs WHERE search_id = ? ORDER BY ordinal').all(search.id) as OnsetRunRow[];
    const settled = runs.flatMap(({ settle_json }) => (settle_json === null ? [] : [JSON.parse(settle_json) as Settled]));
    const stops = settled.map(({ stoppedMs }) => stoppedMs).sort((a, b) => a - b);
    const ready = this.#db.prepare('SELECT ready_ms FROM onset_captures WHERE id = ?').pluck();
    const shown = ({ open, ...tally }: Tally) => ({ ...tally, running: open });
    return {
      id: search.id,
      jobId: search.job_id,
      stepId: search.step_id,
      state: search.state,
      errorCode: search.error_code,
      createdAt: iso(search.created_at),
      finishedAt: isoOrNull(search.finished_at),
      copies: search.copies,
      copiesMax: search.copies_max,
      maxRecordings: search.max_recordings,
      settle: search.settle,
      recordings: runs
        .filter(({ kind }) => kind === 'recording')
        .map((run) => ({ state: run.state, exitCode: run.exit_code, runMs: run.run_ms })),
      moments: moments.map(({ id, ordinal, atMs, untilMs, tally }) => ({
        ordinal,
        atMs,
        untilMs,
        readyMs: ready.get(id) as number,
        ...shown(tally),
      })),
      control: shown(control),
      endMs,
      settled:
        stops.length === 0
          ? null
          : {
              copies: stops.length,
              stoppedMs: stops[Math.ceil(stops.length / 2) - 1]!,
              stoppedMsMax: stops.at(-1)!,
              partial: settled.filter(({ partial }) => partial).length,
            },
      verdict: parsed(onsetVerdict, search.verdict_json),
      differences: parsed(onsetDifferences, search.differences_json),
    };
  }

  session(session: SessionRow): SessionView {
    return {
      id: session.id,
      jobId: session.job_id,
      pointId: session.point_id,
      state: session.state,
      createdAt: iso(session.created_at),
      expiresAt: iso(session.expires_at),
      errorCode: session.error_code,
      probes: Object.entries({ ...PROBES, ...(this.#isDemo(session.job_id) ? DEMO_PROBES : {}) }).map(([key, title]) => ({ key, title })),
    };
  }

  /** The demo workflow of this repository leaves things in its machine that only it has. The driver runs the same demo. */
  #isDemo(jobId: string): boolean {
    return (
      this.#db
        .prepare(`SELECT 1 FROM jobs j JOIN repos r ON r.id = j.repo_id WHERE j.id = ? AND (j.source = 'driver' OR r.trusted_workflow = ?)`)
        .get(jobId, DEMO_WORKFLOW) !== undefined
    );
  }

  patch(id: string): PatchView {
    const row = this.#db.prepare('SELECT * FROM patches WHERE id = ?').get(id) as
      | {
          id: string;
          status: 'accepted' | 'rejected';
          source_sha: string;
          target_sha: string;
          files_json: string;
          diff: string | null;
          reasons_json: string;
        }
      | undefined;
    if (row === undefined) throw notFound('The patch');
    return {
      id: row.id,
      status: row.status,
      sourceSha: row.source_sha,
      targetSha: row.target_sha,
      files: JSON.parse(row.files_json) as string[],
      diff: row.diff === null ? null : printable(row.diff),
      reasons: JSON.parse(row.reasons_json) as PatchView['reasons'],
    };
  }
}

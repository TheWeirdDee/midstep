import type {
  CleanupView,
  ClusterResponse,
  FailureView,
  JobsResponse,
  OverviewResponse,
  PointsResponse,
  RunOutcome,
  runsQuery,
  RunsResponse,
  RunView,
} from '@midstep/contract';
import { ACTIVE_JOB_STATES } from '@midstep/contract/states';
import type { z } from 'zod';
import type { User } from '../auth/auth.ts';
import type { Db } from '../db/open.ts';
import type { Clock } from '../domain/core.ts';
import type { Resources } from '../domain/resources.ts';
import type { JobRow, PointRow, StepRow } from '../domain/rows.ts';
import type { Ledger, Purpose } from '../queue/ledger.ts';
import { printable } from '../replay/inspect.ts';
import { iso, type Views } from './views.ts';

const PAGE = 20;
const RECENT = 6;
const FAILURES = 5;

const ACTIVE = ACTIVE_JOB_STATES.map((state) => `'${state}'`).join(', ');
/** Jobs of one GitHub run belong together. A job from the driver has no run and stands alone. */
const KEY = `COALESCE(j.github_run_id || '-' || j.run_attempt, j.id)`;

/** One row for each workflow run of this owner. The search looks at every job of a run and then takes the whole run. */
const RUNS = `
  WITH runs AS (
    SELECT ${KEY} AS key, MIN(j.queued_at) AS queued_at, COUNT(*) AS jobs,
           CASE WHEN SUM(j.state IN (${ACTIVE})) > 0 THEN 'active'
                WHEN SUM(j.state = 'failed') > 0 THEN 'failed'
                WHEN SUM(j.state != 'passed') > 0 THEN 'incomplete'
                ELSE 'passed' END AS outcome
    FROM jobs j JOIN repo_members m ON m.repo_id = j.repo_id AND m.user_id = @user JOIN repos r ON r.id = j.repo_id
    GROUP BY key
    HAVING MAX(j.name LIKE @like ESCAPE '\\' OR j.ref LIKE @like ESCAPE '\\' OR r.full_name LIKE @like ESCAPE '\\'
               OR j.head_sha LIKE @start ESCAPE '\\' OR CAST(j.github_run_id AS TEXT) LIKE @start ESCAPE '\\') = 1
  )`;

interface RunRow {
  key: string;
  jobs: number;
  outcome: RunOutcome;
}

/** What the pages of the console show that is more than one job. */
export class Console {
  readonly #d: { readonly db: Db; readonly clock: Clock; readonly views: Views; readonly ledger: Ledger; readonly resources: Resources };

  constructor(deps: { db: Db; clock: Clock; views: Views; ledger: Ledger; resources: Resources }) {
    this.#d = deps;
  }

  runs(user: User, { q, outcome, page }: z.output<typeof runsQuery>): RunsResponse {
    const { db } = this.#d;
    const text = q.trim().replace(/[\\%_]/g, '\\$&');
    const search = { user: user.id, like: `%${text}%`, start: `${text}%` };
    const counts = { all: 0, active: 0, failed: 0, incomplete: 0, passed: 0 };
    for (const row of db.prepare(`${RUNS} SELECT outcome, COUNT(*) AS n FROM runs GROUP BY outcome`).all(search) as {
      outcome: RunOutcome;
      n: number;
    }[]) {
      counts[row.outcome] = row.n;
      counts.all += row.n;
    }
    const pages = Math.max(1, Math.ceil(counts[outcome ?? 'all'] / PAGE));
    // A list can get shorter while somebody looks at its last page.
    const at = Math.min(page, pages);
    const rows = db
      .prepare(`${RUNS} SELECT * FROM runs WHERE @outcome IS NULL OR outcome = @outcome ORDER BY queued_at DESC, key DESC LIMIT ? OFFSET ?`)
      .all({ ...search, outcome: outcome ?? null }, PAGE, (at - 1) * PAGE) as RunRow[];
    return { runs: rows.map((row) => this.#run(user, row)), page: at, pages, counts };
  }

  jobsOf(user: User, key: string): JobsResponse {
    const now = this.#d.clock.now();
    return { jobs: this.#jobs(user, key).map((job) => this.#d.views.jobSummary(job, now)) };
  }

  #jobs(user: User, key: string): JobRow[] {
    return this.#d.db
      .prepare(
        `SELECT j.* FROM jobs j JOIN repo_members m ON m.repo_id = j.repo_id AND m.user_id = ? WHERE ${KEY} = ? ORDER BY j.queued_at, j.rowid`,
      )
      .all(user.id, key) as JobRow[];
  }

  #run(user: User, { key, outcome }: RunRow): RunView {
    const jobs = this.#jobs(user, key);
    const states: RunView['states'] = {};
    for (const { state } of jobs) states[state] = (states[state] ?? 0) + 1;
    const ends = jobs.map((job) => job.finished_at);
    return {
      key,
      outcome,
      jobs: jobs.length,
      states,
      job: this.#d.views.jobSummary(jobs.find((job) => job.state === 'failed') ?? jobs[0]!, this.#d.clock.now()),
      queuedAt: iso(jobs[0]!.queued_at),
      finishedAt: outcome === 'active' || ends.includes(null) ? null : iso(Math.max(...(ends as number[]))),
    };
  }

  overview(user: User): OverviewResponse {
    const cleanup = { going: 0, stuck: 0, foreign: 0 };
    for (const { state } of this.#cleanup(user)) cleanup[state] += 1;
    const recent = this.#d.db.prepare(`${RUNS} SELECT * FROM runs ORDER BY queued_at DESC, key DESC LIMIT ?`);
    return {
      limits: this.#d.ledger.view(),
      failures: this.#failures(user),
      recent: (recent.all({ user: user.id, like: '%', start: '%' }, RECENT) as RunRow[]).map((row) => this.#run(user, row)),
      cleanup,
    };
  }

  /** The failed jobs that somebody can still do something about. Without any, the last one, as history. */
  #failures(user: User): FailureView[] {
    const { db, clock, views } = this.#d;
    const mine = 'SELECT j.* FROM jobs j JOIN repo_members m ON m.repo_id = j.repo_id AND m.user_id = @user WHERE';
    const kept = `p.state = 'ready' AND p.barrier_confirmed = 1 AND (p.expires_at IS NULL OR p.expires_at > @now)`;
    const newest = 'ORDER BY j.queued_at DESC, j.rowid DESC LIMIT @n';
    const open = db
      .prepare(
        // A job whose machine was lost after a step had failed keeps the points of that step too.
        `${mine} j.state IN ('failed', 'infra_error') AND EXISTS (
           SELECT 1 FROM points p JOIN steps s ON s.id = p.step_id WHERE p.job_id = j.id AND s.state = 'failed' AND ${kept}) ${newest}`,
      )
      .all({ user: user.id, now: clock.now(), n: FAILURES }) as JobRow[];
    const jobs = open.length > 0 ? open : (db.prepare(`${mine} j.state = 'failed' ${newest}`).all({ user: user.id, n: 1 }) as JobRow[]);
    // The last step that failed, but one that can still be opened goes before one that cannot.
    const step = db.prepare(
      `SELECT s.* FROM steps s WHERE s.job_id = @job AND s.coverage = 'observed' AND s.state = 'failed'
       ORDER BY EXISTS (SELECT 1 FROM points p WHERE p.step_id = s.id AND ${kept}) DESC, s.ordinal DESC LIMIT 1`,
    );
    return jobs.map((job) => {
      const row = step.get({ job: job.id, now: clock.now() }) as StepRow | undefined;
      return { job: views.jobSummary(job, clock.now()), step: row === undefined ? null : views.step(row, clock.now()) };
    });
  }

  cluster(user: User): ClusterResponse {
    const { db, ledger } = this.#d;
    const held = db
      .prepare(
        `SELECT r.*, j.id AS job_id, j.name AS job_name
         FROM reservations r
         LEFT JOIN inspection_sessions s ON s.id = r.holder
         LEFT JOIN replay_attempts a ON a.id = r.holder
         LEFT JOIN replay_batches b ON b.id = a.batch_id
         LEFT JOIN onset_runs o ON o.id = r.holder
         LEFT JOIN onset_searches f ON f.id = o.search_id
         LEFT JOIN jobs j ON (j.slot = r.holder OR j.id = COALESCE(s.job_id, b.job_id, f.job_id))
           AND EXISTS (SELECT 1 FROM repo_members m WHERE m.repo_id = j.repo_id AND m.user_id = ?)
         WHERE r.released_at IS NULL ORDER BY r.created_at`,
      )
      .all(user.id) as {
      purpose: Purpose;
      cpus: number;
      memory_mib: number;
      created_at: number;
      expires_at: number;
      job_id: string | null;
      job_name: string | null;
    }[];
    return {
      limits: ledger.view(),
      // A guest sees that places are taken, in the limits. What by is for those who run the cluster.
      machines: held
        .filter((row) => user.role === 'owner' || row.job_id !== null)
        .map((row) => ({
          purpose: row.purpose,
          since: iso(row.created_at),
          endsBy: iso(row.expires_at),
          cpus: row.cpus,
          memoryMiB: row.memory_mib,
          job: row.job_id === null ? null : { id: row.job_id, name: printable(row.job_name ?? '') },
        })),
      cleanup: this.#cleanup(user),
    };
  }

  #cleanup(user: User): CleanupView[] {
    if (user.role !== 'owner') return [];
    return this.#d.resources.cleanup().map((row) => {
      // Only what we recorded making has an operation. See `Resources.reconcile`.
      const state = row.operation_id === null ? 'foreign' : row.state === 'quarantined' ? 'stuck' : 'going';
      return {
        kind: row.kind,
        state,
        since: iso(row.created_at),
        attempts: row.attempts,
        nextAttemptAt: state === 'foreign' || row.next_attempt_at === 0 ? null : iso(row.next_attempt_at),
        reason: row.error_code,
      };
    });
  }

  /** Every point of this owner's jobs that is on the cluster and not on its way out. What ends first comes first. */
  points(user: User): PointsResponse {
    const { db, clock, views } = this.#d;
    const rows = db
      .prepare(
        `SELECT p.* FROM points p JOIN jobs j ON j.id = p.job_id JOIN repo_members m ON m.repo_id = j.repo_id AND m.user_id = ?
         WHERE p.state IN ('requested', 'capturing', 'ready') ORDER BY p.expires_at IS NULL, p.expires_at, p.requested_at`,
      )
      .all(user.id) as PointRow[];
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?');
    const step = db.prepare('SELECT * FROM steps WHERE id = ?');
    return {
      points: rows.map((row) => {
        const { id, ordinal, name, state } = views.step(step.get(row.step_id) as StepRow, clock.now());
        return {
          point: views.point(row, clock.now()),
          job: views.jobSummary(job.get(row.job_id) as JobRow, clock.now()),
          step: { id, ordinal, name, state },
        };
      }),
    };
  }
}

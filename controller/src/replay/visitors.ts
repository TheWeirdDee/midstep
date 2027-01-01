import type { LiveCopy, LiveReplay, LiveView, ProbeResult } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import type { Capabilities } from '../domain/capabilities.ts';
import { AppError, notFound, VISITOR, type Clock } from '../domain/core.ts';
import type { BatchRow, JobRow, PointRow, SessionRow, StepRow } from '../domain/rows.ts';
import { unusable } from '../retention/retention.ts';
import { printable, type Inspections, type Question } from './inspect.ts';
import type { Replays } from './replays.ts';

/** What visitors may have at once, all of them together, and how much they may start in an hour. */
const COPIES = 2;
const ATTEMPTS_WAITING = 6;
const STARTS_PER_HOUR = 90;
/** How often an unchanged step is run for one press. With the change, once says enough. */
const UNCHANGED = 3;

/**
 * What can be asked of a copy. Each is a fixed command, and a visitor only names one. The last two mean something in a
 * machine of this one repository only, whose service they ask.
 */
const ANY: Readonly<Record<string, Question>> = {
  processes: { title: 'Running processes and how long each has been up', probe: 'processes' },
  step: { title: 'The step that failed: its script and where it ran', probe: 'step' },
};
const OF: Readonly<Record<string, Readonly<Record<string, Question>>>> = {
  'TheWeirdDee/shop-example': {
    started: { title: 'Ask the service when it was started', command: ['curl', '-sS', '--max-time', '5', 'http://127.0.0.1:4100/health'] },
    cart: {
      title: 'Ask the service for the cart that broke the test',
      command: ['curl', '-sS', '--max-time', '5', 'http://127.0.0.1:4100/carts/c-1002'],
    },
  },
};

interface Deps {
  readonly db: Db;
  readonly clock: Clock;
  readonly capabilities: Capabilities;
  readonly inspections: Inspections;
  readonly replays: Replays;
  readonly liveJob: string | null;
}
interface Shown {
  readonly job: JobRow;
  readonly repo: string;
  readonly step: StepRow;
}

/**
 * The one failed job that an owner has opened to everybody, by its id in the configuration. A visitor can start copies of
 * it, ask them fixed questions and run its failed step again. There is no terminal here and no text of the visitor's
 * reaches a machine. All limits are for visitors together, because an address says little about who somebody is.
 */
export class Visitors {
  readonly #d: Deps;
  constructor(deps: Deps) {
    this.#d = deps;
    if (deps.liveJob !== null) {
      deps.db
        .prepare(`INSERT OR IGNORE INTO users (id, kind, github_user_id, login, created_at) VALUES (?, 'github', NULL, 'visitor', ?)`)
        .run(VISITOR, deps.clock.now());
    }
  }

  /** Whether the site can offer it now. */
  get open(): boolean {
    return this.#shown() !== null;
  }

  view(): LiveView {
    const shown = this.#shown();
    if (shown === null) return { open: false, job: null };
    const { job, repo, step } = shown;
    const change = this.#change(job.id);
    return {
      open: true,
      job: {
        repo,
        step: step.name === null ? null : printable(step.name),
        exitCode: step.exit_code,
        headSha: job.head_sha,
        runUrl: job.run_url,
        startedAt: job.started_at === null ? null : new Date(job.started_at).toISOString(),
        finishedAt: job.finished_at === null ? null : new Date(job.finished_at).toISOString(),
        change: change === null ? null : { targetSha: change.target_sha, diff: printable(change.diff) },
        questions: Object.entries(questions(repo)).map(([key, { title }]) => ({ key, title })),
        attempts: UNCHANGED,
      },
    };
  }

  copy(key: string): LiveCopy {
    const { job, step } = this.#offered();
    const open = this.#count(
      `SELECT COUNT(*) AS n FROM inspection_sessions WHERE actor_id = ? AND idempotency_key <> ? AND state IN ('queued', 'opening', 'ready', 'closing')`,
      key,
    );
    if (open >= COPIES) throw busy('Other visitors have copies open.');
    this.#hourly();
    return this.seeCopy(this.#d.inspections.request({ jobId: job.id, stepId: step.id, actor: VISITOR, key }));
  }

  seeCopy(id: string): LiveCopy {
    const row = this.#session(id);
    return {
      id: row.id,
      state: row.state,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      errorCode: row.error_code,
    };
  }

  ask(id: string, question: string): Promise<ProbeResult> {
    const { repo } = this.#offered();
    this.#session(id);
    const all = questions(repo);
    const chosen = Object.hasOwn(all, question) ? all[question] : undefined;
    if (chosen === undefined) throw new AppError(400, 'unknown_probe', 'That is not something this copy can be asked.');
    return this.#d.inspections.ask(id, question, chosen, VISITOR);
  }

  closeCopy(id: string): LiveCopy {
    this.#session(id);
    this.#d.inspections.close(id, VISITOR);
    return this.seeCopy(id);
  }

  replay(changed: boolean, key: string): LiveReplay {
    const { job, step } = this.#offered();
    const change = changed ? this.#change(job.id) : null;
    if (changed && change === null) throw new AppError(409, 'no_change', 'There is no change to try for this job.');
    const waiting = this.#count(
      `SELECT COUNT(*) AS n FROM replay_attempts a JOIN replay_batches b ON b.id = a.batch_id
       WHERE b.actor_id = ? AND b.idempotency_key <> ? AND a.state IN ('queued', 'launching', 'running')`,
      key,
    );
    if (waiting >= ATTEMPTS_WAITING) throw busy('Other visitors are running the step.');
    this.#hourly();
    const count = changed ? 1 : UNCHANGED;
    return this.seeReplay(
      this.#d.replays.request({ jobId: job.id, stepId: step.id, count, patchId: change?.id ?? null, actor: VISITOR, key }),
    );
  }

  seeReplay(id: string): LiveReplay {
    const batch = this.#d.db
      .prepare('SELECT * FROM replay_batches WHERE id = ? AND actor_id = ? AND job_id = ?')
      .get(id, VISITOR, this.#d.liveJob) as BatchRow | undefined;
    if (batch === undefined) throw notFound('The replay');
    const attempts = this.#d.db
      .prepare('SELECT state, exit_code, launch_ms, run_ms, log FROM replay_attempts WHERE batch_id = ? ORDER BY ordinal')
      .all(id) as {
      state: LiveReplay['attempts'][number]['state'];
      exit_code: number | null;
      launch_ms: number | null;
      run_ms: number | null;
      log: string | null;
    }[];
    return {
      id: batch.id,
      changed: batch.patch_id !== null,
      done: batch.state !== 'open',
      attempts: attempts.map((a) => ({
        state: a.state,
        exitCode: a.exit_code,
        launchMs: a.launch_ms,
        runMs: a.run_ms,
        log: a.log === null ? null : printable(a.log).slice(0, 16_384),
      })),
    };
  }

  /** The job, when everything it needs is there: the points of its failed step, and a cluster on which this was shown. */
  #shown(): Shown | null {
    const { db, clock, capabilities, liveJob } = this.#d;
    if (liveJob === null) return null;
    const job = db.prepare(`SELECT * FROM jobs WHERE id = ? AND state = 'failed'`).get(liveJob) as JobRow | undefined;
    if (job === undefined) return null;
    const step = db
      .prepare(`SELECT * FROM steps WHERE job_id = ? AND coverage = 'observed' AND state = 'failed' ORDER BY ordinal DESC LIMIT 1`)
      .get(job.id) as StepRow | undefined;
    if (step === undefined) return null;
    const points = db.prepare('SELECT * FROM points WHERE step_id = ?').all(step.id) as PointRow[];
    const both = (['pre', 'failure'] as const).every((role) =>
      points.some((point) => point.role === role && unusable(point, clock.now()) === null),
    );
    if (!both || !capabilities.status('').infrastructure.connected) return null;
    try {
      capabilities.require('inspect');
      capabilities.require('replay');
    } catch {
      return null;
    }
    const { full_name: repo } = db.prepare('SELECT full_name FROM repos WHERE id = ?').get(job.repo_id) as { full_name: string };
    return { job, repo, step };
  }

  #offered(): Shown {
    const shown = this.#shown();
    if (shown === null) throw new AppError(409, 'not_offered', 'No failed machine is open to visitors just now.');
    return shown;
  }

  /** The newest change that an owner has had checked for this job. A visitor cannot bring one. */
  #change(jobId: string): { id: string; target_sha: string; diff: string } | null {
    const row = this.#d.db
      .prepare(
        `SELECT id, target_sha, diff FROM patches WHERE job_id = ? AND status = 'accepted' AND diff IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
      )
      .get(jobId) as { id: string; target_sha: string; diff: string } | undefined;
    return row ?? null;
  }

  #session(id: string): SessionRow {
    const row = this.#d.db
      .prepare('SELECT * FROM inspection_sessions WHERE id = ? AND actor_id = ? AND job_id = ?')
      .get(id, VISITOR, this.#d.liveJob) as SessionRow | undefined;
    if (row === undefined) throw notFound('The copy');
    return row;
  }

  #hourly(): void {
    const since = this.#d.clock.now() - 3_600_000;
    const { n } = this.#d.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM inspection_sessions WHERE actor_id = @who AND created_at > @since)
              + (SELECT COUNT(*) FROM replay_batches WHERE actor_id = @who AND created_at > @since) AS n`,
      )
      .get({ who: VISITOR, since }) as { n: number };
    if (n >= STARTS_PER_HOUR) throw busy('Visitors have started as many copies as one hour allows.');
  }

  #count(sql: string, key: string): number {
    return (this.#d.db.prepare(sql).get(VISITOR, key) as { n: number }).n;
  }
}

const questions = (repo: string): Readonly<Record<string, Question>> => ({ ...ANY, ...(Object.hasOwn(OF, repo) ? OF[repo] : {}) });
const busy = (why: string) =>
  new AppError(429, 'visitors_busy', `${why} Try again in a minute, or look at the recorded walkthrough.`, true);

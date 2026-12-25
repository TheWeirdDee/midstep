import type { Db } from '../db/open.ts';
import type { Clock } from '../domain/core.ts';
import type { JobRow, RepoRow, StepRow } from '../domain/rows.ts';
import { refOf } from '../queue/jobs.ts';
import { GitHubError, type GitHubApi } from './client.ts';
import { CHECK_ACTIONS } from './deliveries.ts';

/** GitHub refuses more than three actions, and longer labels, identifiers or descriptions. */
export const ACTIONS = [
  { label: 'Replay step', identifier: CHECK_ACTIONS.one, description: 'Run the failed step once in a fork' },
  { label: 'Replay step x5', identifier: CHECK_ACTIONS.batch, description: 'Run it in five separate forks' },
] as const;

/**
 * A check of our own beside GitHub's result. It is always neutral: whether the commit is good is for GitHub's own
 * job to say. One is made for each failed job that has a point, and it is only ever updated, not repeated.
 */
export class Checks {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #github: GitHubApi | null;
  readonly #origin: string;
  readonly #notBefore = new Map<string, number>();

  constructor(deps: { db: Db; clock: Clock; github: GitHubApi | null; publicOrigin: string }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#github = deps.github;
    this.#origin = deps.publicOrigin;
  }

  async publish(): Promise<void> {
    if (this.#github === null) return;
    const jobs = this.#db
      .prepare(
        `SELECT * FROM jobs j WHERE j.source = 'github' AND j.state = 'failed' AND j.check_run_id IS NULL AND j.head_sha IS NOT NULL
         AND EXISTS (SELECT 1 FROM points p WHERE p.job_id = j.id AND p.state = 'ready' AND p.barrier_confirmed = 1)`,
      )
      .all() as JobRow[];
    for (const job of jobs) {
      if ((this.#notBefore.get(job.id) ?? 0) > this.#clock.now()) continue;
      const repo = this.#db.prepare('SELECT * FROM repos WHERE id = ?').get(job.repo_id) as RepoRow;
      if (repo.installation_id === null || repo.eligibility !== 'eligible') continue;
      const step = this.#db
        .prepare(`SELECT * FROM steps WHERE job_id = ? AND coverage = 'observed' AND state = 'failed' ORDER BY ordinal DESC LIMIT 1`)
        .get(job.id) as StepRow | undefined;
      const roles = (
        this.#db.prepare(`SELECT role FROM points WHERE step_id = ? AND state = 'ready' AND barrier_confirmed = 1`).all(step?.id ?? '') as {
          role: string;
        }[]
      ).map((row) => row.role);
      if (step === undefined || roles.length === 0) continue;
      const replayable = roles.includes('pre');
      try {
        const id = await this.#github.putCheckRun(refOf(repo), null, {
          headSha: job.head_sha!,
          externalId: job.id,
          detailsUrl: `${this.#origin}/app/runs/${job.id}`,
          title: `Step ${step.ordinal} failed with exit code ${step.exit_code ?? 'unknown'}`,
          summary: [
            roles.includes('failure') ? 'The machine was kept as it was when the step failed.' : 'The failure itself was not captured.',
            replayable
              ? 'The state just before the step was kept too, so the step can be replayed.'
              : 'There is no before-point, so the step cannot be replayed.',
            "This check does not change the job's own result.",
          ].join(' '),
          actions: replayable ? ACTIONS : [],
        });
        this.#db.prepare('UPDATE jobs SET check_run_id = ? WHERE id = ?').run(id, job.id);
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        this.#notBefore.set(job.id, this.#clock.now() + (error.retryAfterMs ?? 60_000));
      }
    }
  }
}

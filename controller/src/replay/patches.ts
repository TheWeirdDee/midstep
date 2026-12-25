import type { User } from '../auth/auth.ts';
import type { Db } from '../db/open.ts';
import { AppError, audit, newId, type Clock } from '../domain/core.ts';
import type { JobRow, RepoRow } from '../domain/rows.ts';
import { GitHubError, type GitHubApi } from '../github/client.ts';
import { refOf } from '../queue/jobs.ts';
import { checkPatch } from './patch.ts';

/** Reads the change between the job's commit and one the owner names, and records whether it may be replayed. */
export class Patches {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #github: GitHubApi | null;

  constructor(db: Db, clock: Clock, github: GitHubApi | null) {
    this.#db = db;
    this.#clock = clock;
    this.#github = github;
  }

  async create(user: User, job: JobRow, targetSha: string): Promise<string> {
    if (this.#github === null)
      throw new AppError(503, 'github_app_not_configured', 'No GitHub App is configured, so the change cannot be read.');
    if (job.source !== 'github' || job.head_sha === null)
      throw new AppError(409, 'no_source_commit', 'This run has no commit to compare with.');
    const repo = this.#db.prepare('SELECT * FROM repos WHERE id = ?').get(job.repo_id) as RepoRow;
    if (repo.eligibility !== 'eligible' || repo.installation_id === null) {
      throw new AppError(409, 'repo_not_eligible', 'This repository is not set up for Midstep.');
    }
    const ref = refOf(repo);
    let diff: string;
    try {
      if (!(await this.#github.isOnBranch(ref, targetSha, repo.trusted_ref.replace(/^refs\/heads\//, '')))) {
        throw new AppError(409, 'untrusted_commit', 'That commit is not on the trusted branch.');
      }
      diff = await this.#github.diff(ref, job.head_sha, targetSha);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      if (error.status === 404) throw new AppError(404, 'commit_not_found', 'GitHub does not know that commit.');
      if (error.status === 413) throw new AppError(409, 'too_large', 'The change is too large to replay. Run the full workflow.');
      throw new AppError(503, 'github_unavailable', 'GitHub is not answering. Try again.', true);
    }
    return this.record(user, job, { source: job.head_sha, target: targetSha, diff });
  }

  /** Checks a change and writes down the outcome. The same check applies wherever the change came from. */
  record(user: Pick<User, 'id'>, job: JobRow, change: { source: string; target: string; diff: string }): string {
    const { diff } = change;
    const { files, reasons } = checkPatch(diff);
    const accepted = reasons.length === 0;
    const id = newId('pat');
    this.#db
      .prepare(
        `INSERT INTO patches (id, job_id, source_sha, target_sha, status, diff, files_json, reasons_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        job.id,
        change.source,
        change.target,
        accepted ? 'accepted' : 'rejected',
        // A refused change may hold a credential. Only the reasons are kept.
        accepted ? diff : null,
        JSON.stringify(files),
        JSON.stringify(reasons),
        user.id,
        this.#clock.now(),
      );
    audit(this.#db, this.#clock, { actor: user.id, action: 'patch.check', target: id, outcome: accepted ? 'allowed' : 'denied' });
    return id;
  }
}

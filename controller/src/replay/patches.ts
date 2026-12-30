import type { CommitsResponse } from '@midstep/contract';
import type { User } from '../auth/auth.ts';
import type { Db } from '../db/open.ts';
import { AppError, audit, newId, type Clock } from '../domain/core.ts';
import type { JobRow, RepoRow } from '../domain/rows.ts';
import { GitHubError, type GitHubApi, type Position, type RepoRef } from '../github/client.ts';
import { asAppError } from '../github/setup.ts';
import { refOf } from '../queue/jobs.ts';
import { checkPatch } from './patch.ts';

/** GitHub shows no difference to a commit that is not later, which would read as if nothing had changed. */
const NOT_LATER: Record<Position, string | null> = {
  ahead: null,
  identical: 'That is the commit of the job itself. Run the step unchanged, or name a later commit.',
  behind: 'That commit is older than the commit of the job. Name a later one.',
  diverged: 'The commit of the job is no longer part of the branch, so its changes since then cannot be told. Run the full workflow.',
};

/** More than this nobody reads in a list. An older commit can still be named. */
const LISTED = 20;

/** Reads what a later commit of the owner's choice changes in the job's commit, and records whether it may be replayed. */
export class Patches {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #github: GitHubApi | null;

  constructor(db: Db, clock: Clock, github: GitHubApi | null) {
    this.#db = db;
    this.#clock = clock;
    this.#github = github;
  }

  /** Where a change for this job could come from. Everything that reads a change goes through here first. */
  #source(job: JobRow): { github: GitHubApi; ref: RepoRef; branch: string; from: string } {
    if (this.#github === null)
      throw new AppError(503, 'github_app_not_configured', 'No GitHub App is configured, so the change cannot be read.');
    if (job.source !== 'github' || job.head_sha === null)
      throw new AppError(409, 'no_source_commit', 'This run has no commit to compare with.');
    const repo = this.#db.prepare('SELECT * FROM repos WHERE id = ?').get(job.repo_id) as RepoRow;
    if (repo.eligibility !== 'eligible' || repo.installation_id === null) {
      throw new AppError(409, 'repo_not_eligible', 'This repository is not set up for Midstep.');
    }
    const branch = repo.trusted_ref.replace(/^refs\/heads\//, '');
    return { github: this.#github, ref: refOf(repo), branch, from: job.head_sha };
  }

  /** What was committed to the trusted branch after the job's own commit, newest first. */
  async later(job: JobRow): Promise<CommitsResponse> {
    const { github, ref, branch, from } = this.#source(job);
    try {
      const commits = await github.commits(ref, branch, LISTED + 1);
      const own = commits.findIndex(({ sha }) => sha === from);
      return { commits: commits.slice(0, own === -1 ? LISTED : own), branch, more: own === -1 };
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return { commits: [], branch, more: false };
      throw asAppError(error);
    }
  }

  async create(user: User, job: JobRow, targetSha: string): Promise<string> {
    const { github, ref, branch: trusted, from } = this.#source(job);
    let diff: string;
    try {
      // The branch has to contain the commit, so that a change can only come from where the owner trusts it.
      const branch = await github.position(ref, targetSha, trusted);
      if (branch !== 'ahead' && branch !== 'identical') {
        throw new AppError(409, 'untrusted_commit', 'That commit is not on the trusted branch.');
      }
      const refusal = NOT_LATER[await github.position(ref, from, targetSha)];
      if (refusal !== null) throw new AppError(409, 'commit_not_later', refusal);
      diff = await github.diff(ref, from, targetSha);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      if (error.status === 404) throw new AppError(404, 'commit_not_found', 'GitHub does not know that commit.');
      if (error.status === 413) throw new AppError(409, 'too_large', 'The change is too large to replay. Run the full workflow.');
      throw new AppError(503, 'github_unavailable', 'GitHub is not answering. Try again.', true);
    }
    return this.record(user, job, { source: from, target: targetSha, diff });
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

import type { enrollRequest, UpdateRepoRequest } from '@midstep/contract';
import type { z } from 'zod';
import type { User } from '../auth/auth.ts';
import type { Db } from '../db/open.ts';
import { GitHubError, type GitHubApi } from '../github/client.ts';
import { AppError, audit, newId, notFound, type Clock } from './core.ts';
import type { RepoRow } from './rows.ts';

type Enroll = z.output<typeof enrollRequest>;

/** Which repositories may use Midstep, and how. Every one is added by an owner, by hand. */
export class Repos {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #github: GitHubApi | null;

  constructor(db: Db, clock: Clock, github: GitHubApi | null) {
    this.#db = db;
    this.#clock = clock;
    this.#github = github;
  }

  list(user: User): RepoRow[] {
    return this.#db
      .prepare('SELECT r.* FROM repos r JOIN repo_members m ON m.repo_id = r.id WHERE m.user_id = ? ORDER BY r.full_name')
      .all(user.id) as RepoRow[];
  }

  enroll(user: User, input: Enroll): Promise<RepoRow> {
    return this.#add(user.id, () => [user.id], input);
  }

  /**
   * By whoever runs the server, for the owners it is configured with. Each of them still has to sign in to see it. For a
   * repository that is enrolled already this changes its settings, which workflow and branch are trusted among them.
   */
  enrollOnServer(ownerIds: readonly number[], input: Enroll): Promise<RepoRow> {
    const user = this.#db.prepare(
      `INSERT INTO users (id, kind, github_user_id, login, created_at) VALUES (?, 'github', ?, ?, ?)
       ON CONFLICT (github_user_id) DO UPDATE SET login = login RETURNING id`,
    );
    const members = () => ownerIds.map((id) => (user.get(newId('usr'), id, `github:${id}`, this.#clock.now()) as { id: string }).id);
    return this.#add('server', members, input);
  }

  async #add(actor: string, members: () => string[], input: Enroll): Promise<RepoRow> {
    const { eligibility, reason } = await this.#check(input);
    const now = this.#clock.now();
    return this.#db
      .transaction((): RepoRow => {
        const taken = this.#db
          .prepare('SELECT id, github_repo_id FROM repos WHERE github_repo_id = ? OR full_name = ?')
          .get(input.githubRepoId, input.fullName) as { id: string; github_repo_id: number } | undefined;
        if (actor === 'server' && taken?.github_repo_id === input.githubRepoId) {
          this.#db
            .prepare(
              `UPDATE repos SET installation_id = ?, full_name = ?, trusted_ref = ?, trusted_workflow = ?, eligibility = ?, eligibility_reason = ?,
                                capture_mode = ?, retention_hours = ?, policy_version = policy_version + 1, updated_at = ? WHERE id = ?`,
            )
            .run(
              input.installationId,
              input.fullName,
              input.trustedRef,
              input.trustedWorkflow,
              eligibility,
              reason,
              input.captureMode,
              input.retentionHours,
              now,
              taken.id,
            );
          for (const member of members()) {
            this.#db.prepare('INSERT INTO repo_members (repo_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(taken.id, member);
          }
          const detail = `${input.trustedWorkflow} ${input.trustedRef} ${input.captureMode} ${input.retentionHours}h`;
          audit(this.#db, this.#clock, { actor, action: 'repo.update', target: taken.id, outcome: 'allowed', detail });
          return this.#get(taken.id);
        }
        if (taken !== undefined) throw new AppError(409, 'already_enrolled', 'This repository is already enrolled.');
        const id = newId('repo');
        this.#db
          .prepare(
            `INSERT INTO repos (id, github_repo_id, installation_id, full_name, trusted_ref, trusted_workflow, eligibility,
                                eligibility_reason, capture_mode, retention_hours, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.githubRepoId,
            input.installationId,
            input.fullName,
            input.trustedRef,
            input.trustedWorkflow,
            eligibility,
            reason,
            input.captureMode,
            input.retentionHours,
            now,
            now,
          );
        for (const member of members()) this.#db.prepare('INSERT INTO repo_members (repo_id, user_id) VALUES (?, ?)').run(id, member);
        audit(this.#db, this.#clock, { actor, action: 'repo.enroll', target: id, outcome: 'allowed', detail: eligibility });
        return this.#get(id);
      })
      .immediate();
  }

  /** GitHub has to agree that the App is installed on this very repository, under this name. */
  async #check(input: Enroll): Promise<{ eligibility: RepoRow['eligibility']; reason: string | null }> {
    if (this.#github === null) return { eligibility: 'pending', reason: 'github_app_not_configured' };
    if (input.installationId === null) return { eligibility: 'pending', reason: 'installation_missing' };
    try {
      const found = await this.#github.repository({
        fullName: input.fullName,
        githubRepoId: input.githubRepoId,
        installationId: input.installationId,
      });
      if (found.id !== input.githubRepoId || found.fullName.toLowerCase() !== input.fullName.toLowerCase()) {
        return { eligibility: 'blocked', reason: 'repository_mismatch' };
      }
      return { eligibility: 'eligible', reason: null };
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      if (error.retryable) throw new AppError(503, 'github_unavailable', 'GitHub is not answering. Try again.', true);
      return { eligibility: 'blocked', reason: 'app_has_no_access' };
    }
  }

  /** `policyVersion` is the one the owner was looking at, so two open tabs cannot silently undo each other. */
  update(user: User, id: string, input: UpdateRepoRequest): RepoRow {
    const changed = this.#db
      .prepare(
        `UPDATE repos SET capture_mode = ?, retention_hours = ?, policy_version = policy_version + 1, updated_at = ?
         WHERE id = ? AND policy_version = ?`,
      )
      .run(input.captureMode, input.retentionHours, this.#clock.now(), id, input.policyVersion);
    if (changed.changes !== 1)
      throw new AppError(409, 'policy_changed', 'These settings were changed somewhere else. Reload and try again.');
    audit(this.#db, this.#clock, {
      actor: user.id,
      action: 'repo.update',
      target: id,
      outcome: 'allowed',
      detail: `${input.captureMode} ${input.retentionHours}h`,
    });
    return this.#get(id);
  }

  #get(id: string): RepoRow {
    const row = this.#db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as RepoRow | undefined;
    if (row === undefined) throw notFound('The repository');
    return row;
  }
}

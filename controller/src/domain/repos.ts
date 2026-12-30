import type { enrollRequest, UpdateRepoRequest } from '@midstep/contract';
import type { z } from 'zod';
import type { User } from '../auth/auth.ts';
import type { Grants } from '../auth/grants.ts';
import type { Db } from '../db/open.ts';
import { GitHubError, type GitHubApi } from '../github/client.ts';
import { notGranted } from '../github/setup.ts';
import { AppError, audit, newId, notFound, type Clock } from './core.ts';
import type { RepoRow } from './rows.ts';

type Asked = z.output<typeof enrollRequest>;
/** The name and the installation are never taken from a browser. */
type Enroll = Asked & { readonly fullName: string; readonly installationId: number };
type Standing = Pick<RepoRow, 'eligibility' | 'eligibility_reason'>;
/** A guest shares the cluster with everybody else, so they connect a few repositories and not an organisation. */
export const GUEST_REPOS = 3;
const TURNED_OFF: Standing = { eligibility: 'blocked', eligibility_reason: 'turned_off' };

/** Which repositories may use Midstep, and how. Every one is added by hand, by somebody who administers it on GitHub. */
export class Repos {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #github: GitHubApi | null;
  readonly #grants: Grants;

  constructor(db: Db, clock: Clock, github: GitHubApi | null, grants: Grants) {
    this.#db = db;
    this.#clock = clock;
    this.#github = github;
    this.#grants = grants;
  }

  list(user: User): RepoRow[] {
    return this.#db
      .prepare('SELECT r.* FROM repos r JOIN repo_members m ON m.repo_id = r.id WHERE m.user_id = ? ORDER BY r.full_name')
      .all(user.id) as RepoRow[];
  }

  /** Only what GitHub listed for this very person, so that nobody can name the repository of somebody else. */
  async enroll(user: User, input: Asked): Promise<RepoRow> {
    const grant = await this.#grant(user, input.githubRepoId);
    if (grant === undefined) {
      const target = `github:${input.githubRepoId}`;
      audit(this.#db, this.#clock, { actor: user.id, action: 'repo.enroll', target, outcome: 'denied', detail: 'not_granted' });
      throw notGranted();
    }
    if (user.role === 'guest' && this.list(user).length >= GUEST_REPOS) {
      throw new AppError(409, 'too_many_repositories', `A guest can connect ${GUEST_REPOS} repositories here.`);
    }
    return this.#add(user.id, () => [user.id], { ...input, fullName: grant.fullName, installationId: grant.installationId });
  }

  async #grant(user: User, githubRepoId: number) {
    return (await this.#grants.of(user))?.repositories.find((repo) => repo.githubRepoId === githubRepoId);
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
    const { eligibility, eligibility_reason: reason } = await this.#check(input);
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
          return this.get(taken.id);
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
        return this.get(id);
      })
      .immediate();
  }

  /** GitHub has to agree that the App is installed on this very repository, under this name. */
  async #check({
    fullName,
    githubRepoId,
    installationId,
  }: Pick<Enroll, 'fullName' | 'githubRepoId'> & { installationId: number | null }): Promise<Standing> {
    if (this.#github === null) return { eligibility: 'pending', eligibility_reason: 'github_app_not_configured' };
    if (installationId === null) return { eligibility: 'pending', eligibility_reason: 'installation_missing' };
    try {
      const found = await this.#github.repository({ fullName, githubRepoId, installationId });
      if (found.id !== githubRepoId || found.fullName.toLowerCase() !== fullName.toLowerCase()) {
        return { eligibility: 'blocked', eligibility_reason: 'repository_mismatch' };
      }
      return { eligibility: 'eligible', eligibility_reason: null };
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      if (error.retryable) throw new AppError(503, 'github_unavailable', 'GitHub is not answering. Try again.', true);
      return { eligibility: 'blocked', eligibility_reason: 'app_has_no_access' };
    }
  }

  /** `policyVersion` is the one the owner was looking at, so two open tabs cannot silently undo each other. */
  async update(user: User, id: string, input: UpdateRepoRequest): Promise<RepoRow> {
    const before = this.get(id);
    const wasOff = before.eligibility_reason === TURNED_OFF.eligibility_reason;
    const standing = !input.active ? TURNED_OFF : wasOff ? await this.#check(seen(before)) : before;
    const changed = this.#db
      .prepare(
        `UPDATE repos SET trusted_ref = ?, trusted_workflow = ?, capture_mode = ?, retention_hours = ?, eligibility = ?, eligibility_reason = ?,
                          policy_version = policy_version + 1, updated_at = ?
         WHERE id = ? AND policy_version = ?`,
      )
      .run(
        input.trustedRef,
        input.trustedWorkflow,
        input.captureMode,
        input.retentionHours,
        standing.eligibility,
        standing.eligibility_reason,
        this.#clock.now(),
        id,
        input.policyVersion,
      );
    if (changed.changes !== 1)
      throw new AppError(409, 'policy_changed', 'These settings were changed somewhere else. Reload and try again.');
    audit(this.#db, this.#clock, {
      actor: user.id,
      action: 'repo.update',
      target: id,
      outcome: 'allowed',
      detail: `${input.active ? 'on' : 'off'} ${input.trustedWorkflow} ${input.trustedRef} ${input.captureMode} ${input.retentionHours}h`,
    });
    return this.get(id);
  }

  /**
   * Asks GitHub again whether the App has this repository. A new name or a new installation is taken over only from the
   * list that GitHub gave this person, as when the repository was connected.
   */
  async check(user: User, id: string): Promise<RepoRow> {
    const before = this.get(id);
    if (before.eligibility_reason === TURNED_OFF.eligibility_reason) return before;
    const grant = await this.#grant(user, before.github_repo_id);
    const now = grant === undefined ? seen(before) : grant;
    const { eligibility, eligibility_reason } = await this.#check(now);
    const taken = this.#db.prepare('SELECT 1 FROM repos WHERE full_name = ? AND id != ?').get(now.fullName, id);
    if (taken !== undefined) throw new AppError(409, 'already_enrolled', 'Another repository is connected under this name.');
    this.#db
      .prepare('UPDATE repos SET full_name = ?, installation_id = ?, eligibility = ?, eligibility_reason = ?, updated_at = ? WHERE id = ?')
      .run(now.fullName, now.installationId, eligibility, eligibility_reason, this.#clock.now(), id);
    audit(this.#db, this.#clock, { actor: user.id, action: 'repo.check', target: id, outcome: 'allowed', detail: eligibility });
    return this.get(id);
  }

  get(id: string): RepoRow {
    const row = this.#db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as RepoRow | undefined;
    if (row === undefined) throw notFound('The repository');
    return row;
  }
}

const seen = (row: RepoRow) => ({ fullName: row.full_name, githubRepoId: row.github_repo_id, installationId: row.installation_id });

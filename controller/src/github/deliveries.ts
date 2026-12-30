import { RUNNER_LABELS, TRUSTED_EVENTS } from '@midstep/contract/workflow';
import { roleOf, type User } from '../auth/auth.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/open.ts';
import { AppError, audit, sha256, type Clock } from '../domain/core.ts';
import type { RepoRow } from '../domain/rows.ts';
import { refOf, type Jobs } from '../queue/jobs.ts';
import type { Replays } from '../replay/replays.ts';
import { GitHubError, type GitHubApi } from './client.ts';
import type { CheckRunEvent, Delivery, InstallationEvent, InstallationRepositoriesEvent, WorkflowJobEvent } from './webhook.ts';

/** While GitHub cannot be asked, an event waits. If it is given up on, its job never gets a machine. */
const GIVE_UP_MS = 3_600_000;
const RETRY_MAX_MS = 60_000;
export const CHECK_ACTIONS = { one: 'midstep.replay', batch: 'midstep.replay-5' } as const;

interface Row {
  delivery_id: string;
  event: Delivery['event'];
  payload_json: string;
  attempts: number;
  received_at: number;
}

class Later extends Error {}

/** Webhook events: written down before they are acknowledged, then worked through in the background. */
export class Deliveries {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #jobs: Jobs;
  readonly #replays: Replays;
  readonly #github: GitHubApi | null;
  readonly #config: Config;

  constructor(deps: { db: Db; clock: Clock; jobs: Jobs; replays: Replays; github: GitHubApi | null; config: Config }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#jobs = deps.jobs;
    this.#replays = deps.replays;
    this.#github = deps.github;
    this.#config = deps.config;
  }

  /** `conflict` is one delivery id with two different bodies, which GitHub never sends. */
  receive(deliveryId: string, delivery: Delivery, rawBody: Uint8Array): 'accepted' | 'duplicate' | 'conflict' {
    const digest = sha256(rawBody);
    const inserted = this.#db
      .prepare(
        `INSERT INTO webhook_deliveries (delivery_id, event, body_sha256, state, payload_json, received_at)
         VALUES (?, ?, ?, 'received', ?, ?) ON CONFLICT (delivery_id) DO NOTHING`,
      )
      .run(deliveryId, delivery.event, digest, JSON.stringify(delivery.payload), this.#clock.now());
    if (inserted.changes === 1) return 'accepted';
    // GitHub sends the same id again when somebody presses Redeliver. An event that was given up on gets another chance.
    const again = this.#db
      .prepare(
        `UPDATE webhook_deliveries
         SET state = 'received', attempts = 0, next_attempt_at = 0, outcome = NULL, processed_at = NULL, received_at = ?
         WHERE delivery_id = ? AND body_sha256 = ? AND state = 'failed'`,
      )
      .run(this.#clock.now(), deliveryId, digest);
    if (again.changes === 1) return 'accepted';
    const { body_sha256 } = this.#db.prepare('SELECT body_sha256 FROM webhook_deliveries WHERE delivery_id = ?').get(deliveryId) as {
      body_sha256: string;
    };
    return body_sha256 === digest ? 'duplicate' : 'conflict';
  }

  async process(): Promise<void> {
    const rows = this.#db
      .prepare(`SELECT * FROM webhook_deliveries WHERE state = 'received' AND next_attempt_at <= ? ORDER BY received_at, rowid LIMIT 50`)
      .all(this.#clock.now()) as Row[];
    for (const row of rows) {
      try {
        // It was checked against the event's schema before it was written down.
        const payload = JSON.parse(row.payload_json) as Delivery['payload'];
        const outcome = await this.#handle(row.delivery_id, { event: row.event, payload } as Delivery);
        const ignored = outcome.startsWith('ignored:');
        this.#settle(row.delivery_id, ignored ? 'ignored' : 'processed', ignored ? outcome.slice(8) : outcome);
      } catch (error) {
        const retryable = error instanceof Later || (error instanceof GitHubError && error.retryable);
        const attempts = row.attempts + 1;
        if (retryable && this.#clock.now() - row.received_at < GIVE_UP_MS) {
          const asked = error instanceof GitHubError ? error.retryAfterMs : null;
          const wait = asked ?? Math.min(2 ** attempts * 1000, RETRY_MAX_MS);
          this.#db
            .prepare('UPDATE webhook_deliveries SET attempts = ?, next_attempt_at = ? WHERE delivery_id = ?')
            .run(attempts, this.#clock.now() + wait, row.delivery_id);
          // There was no answer at all. The next event would only wait as long for nothing.
          if (error instanceof GitHubError && error.status === 0) return;
        } else {
          this.#settle(row.delivery_id, 'failed', error instanceof GitHubError ? `github_${error.status}` : 'processing_error');
        }
      }
    }
  }

  async #handle(id: string, { event, payload }: Delivery): Promise<string> {
    switch (event) {
      case 'workflow_job':
        return this.#workflowJob(payload);
      case 'check_run':
        return this.#checkRun(id, payload);
      default:
        return this.#installation(event, payload);
    }
  }

  /**
   * The App lost a repository, so its jobs are refused from here on and those that wait are ended. Getting the App back
   * does not undo that: whoever connected the repository looks at it and says so.
   */
  #installation(event: 'installation' | 'installation_repositories', payload: InstallationEvent | InstallationRepositoriesEvent): string {
    const lost = (reason: string, repositories: readonly number[] | null) => {
      const rows = this.#db
        .prepare(`SELECT id, github_repo_id FROM repos WHERE installation_id = ? AND eligibility = 'eligible'`)
        .all(payload.installation.id) as Pick<RepoRow, 'id' | 'github_repo_id'>[];
      const gone = rows.filter((row) => repositories === null || repositories.includes(row.github_repo_id));
      this.#db.transaction(() => {
        for (const { id } of gone) {
          this.#db
            .prepare(`UPDATE repos SET eligibility = 'blocked', eligibility_reason = ?, updated_at = ? WHERE id = ?`)
            .run(reason, this.#clock.now(), id);
          audit(this.#db, this.#clock, {
            actor: `github:${payload.sender.id}`,
            action: 'repo.block',
            target: id,
            outcome: 'allowed',
            detail: reason,
          });
        }
      })();
      return gone.length === 0 ? 'ignored:not_enrolled' : `blocked:${gone.length}`;
    };
    if (event === 'installation_repositories') {
      if (payload.action !== 'removed') return 'ignored:action';
      return lost(
        'app_removed',
        (payload as InstallationRepositoriesEvent).repositories_removed.map(({ id }) => id),
      );
    }
    if (payload.action === 'deleted') return lost('app_removed', null);
    if (payload.action === 'suspend') return lost('app_suspended', null);
    return 'ignored:action';
  }

  #settle(id: string, state: 'processed' | 'ignored' | 'failed', outcome: string): void {
    this.#db
      .prepare('UPDATE webhook_deliveries SET state = ?, outcome = ?, attempts = attempts + 1, processed_at = ? WHERE delivery_id = ?')
      .run(state, outcome, this.#clock.now(), id);
  }

  #enrolled(payload: WorkflowJobEvent | CheckRunEvent): RepoRow | string {
    // By id, not by name: a repository can be renamed, and another can take the old name.
    const repo = this.#db.prepare('SELECT * FROM repos WHERE github_repo_id = ?').get(payload.repository.id) as RepoRow | undefined;
    if (repo === undefined) return 'ignored:not_enrolled';
    if (repo.installation_id === null || repo.installation_id !== payload.installation?.id) return 'ignored:installation_mismatch';
    if (repo.eligibility !== 'eligible') return 'ignored:not_eligible';
    // Taking somebody off the list ends what their repositories may do here too, not only their sessions.
    if (this.#members(repo.id).length === 0) return 'ignored:nobody_approved';
    return repo;
  }

  /** The people who connected a repository and may still use this installation. */
  #members(repoId: string): { id: string; github_user_id: number | null }[] {
    const rows = this.#db
      .prepare('SELECT u.id, u.kind, u.github_user_id FROM users u JOIN repo_members m ON m.user_id = u.id WHERE m.repo_id = ?')
      .all(repoId) as { id: string; kind: User['kind']; github_user_id: number | null }[];
    return rows.filter((row) => roleOf(this.#config, row) !== null);
  }

  async #workflowJob(payload: WorkflowJobEvent): Promise<string> {
    const repo = this.#enrolled(payload);
    if (typeof repo === 'string') return repo;
    const job = payload.workflow_job;
    const labels = job.labels.map((label) => label.toLowerCase());
    if (!RUNNER_LABELS.every((label) => labels.includes(label))) return 'ignored:labels';
    if (payload.action === 'waiting') return 'ignored:waiting';

    const known = this.#db
      .prepare('SELECT id FROM jobs WHERE repo_id = ? AND github_job_id = ? AND run_attempt = ?')
      .get(repo.id, job.id, job.run_attempt);
    if (known === undefined) {
      const refusal = await this.#untrusted(repo, job.run_id, job.head_sha);
      if (refusal !== null) {
        audit(this.#db, this.#clock, {
          actor: `github:${payload.sender.id}`,
          action: 'job.admit',
          target: `run:${job.run_id}`,
          outcome: 'denied',
          detail: refusal,
        });
        // The runner itself refuses such a job before its first step. This does not depend on that.
        if (payload.action !== 'queued' && this.#jobs.evict(repo, job.runner_name)) return `evicted:${refusal}`;
        return `ignored:${refusal}`;
      }
    }
    if (payload.action === 'queued') return `queued:${this.#jobs.demand(repo, job).id}`;
    if (payload.action === 'in_progress') return this.#jobs.assigned(repo, job);
    return this.#jobs.completed(repo, job);
  }

  /** The event says what ran. Only GitHub's own record of the run says which workflow file and event it came from. */
  async #untrusted(repo: RepoRow, runId: number, headSha: string): Promise<string | null> {
    if (this.#github === null) throw new Later('no GitHub client');
    const run = await this.#github.run(refOf(repo), runId);
    if (run.headRepositoryId !== repo.github_repo_id) return 'outside_repository';
    if (!(TRUSTED_EVENTS as readonly string[]).includes(run.event)) return 'untrusted_event';
    if (run.path !== repo.trusted_workflow) return 'untrusted_workflow';
    if (`refs/heads/${run.headBranch}` !== repo.trusted_ref) return 'untrusted_ref';
    if (run.headSha !== headSha) return 'sha_mismatch';
    return null;
  }

  #checkRun(deliveryId: string, payload: CheckRunEvent): string {
    if (payload.action !== 'requested_action') return 'ignored:action';
    const repo = this.#enrolled(payload);
    if (typeof repo === 'string') return repo;
    const count =
      payload.requested_action?.identifier === CHECK_ACTIONS.one ? 1 : payload.requested_action?.identifier === CHECK_ACTIONS.batch ? 5 : 0;
    if (count === 0) return 'ignored:unknown_action';
    // Being able to press the button on GitHub is not enough. The person has to be an owner here.
    const user = this.#members(repo.id).find((member) => member.github_user_id === payload.sender.id);
    const step = this.#db
      .prepare(
        `SELECT s.id, s.job_id FROM steps s JOIN jobs j ON j.id = s.job_id
         WHERE j.id = ? AND j.repo_id = ? AND j.check_run_id = ? AND s.coverage = 'observed' AND s.state = 'failed' ORDER BY s.ordinal DESC LIMIT 1`,
      )
      .get(payload.check_run.external_id ?? '', repo.id, payload.check_run.id) as { id: string; job_id: string } | undefined;
    if (user === undefined || step === undefined) {
      audit(this.#db, this.#clock, {
        actor: `github:${payload.sender.id}`,
        action: 'check.replay',
        target: `check:${payload.check_run.id}`,
        outcome: 'denied',
        detail: user === undefined ? 'not_an_owner' : 'no_failed_step',
      });
      return `ignored:${user === undefined ? 'not_an_owner' : 'no_failed_step'}`;
    }
    try {
      return `replay:${this.#replays.request({ jobId: step.job_id, stepId: step.id, count, patchId: null, actor: user.id, key: `check:${deliveryId}` })}`;
    } catch (error) {
      if (error instanceof AppError) return `ignored:${error.code}`;
      throw error;
    }
  }
}

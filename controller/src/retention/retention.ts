import type { StepState } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import { AppError, newId, transition, type Clock } from '../domain/core.ts';
import type { Resources } from '../domain/resources.ts';
import type { JobRow, PointRow } from '../domain/rows.ts';
import { evictions, roomMaker, type EvictionReason, type PolicyPoint } from './policy.ts';

const LIVE_MS = 72 * 3_600_000;
type Joined = PointRow & { ordinal: number; step_state: StepState; barrier_state: string | null; leases: number };

export class Retention {
  readonly #db: Db;
  readonly #resources: Resources;
  readonly #clock: Clock;
  readonly #liveJob: string | null;

  constructor(db: Db, resources: Resources, clock: Clock, liveJob: string | null = null) {
    this.#liveJob = liveJob;
    this.#db = db;
    this.#resources = resources;
    this.#clock = clock;
  }

  #points(jobId: string): PolicyPoint[] {
    const rows = this.#db
      .prepare(
        `SELECT p.*, s.ordinal, s.state AS step_state, b.state AS barrier_state,
                (SELECT COUNT(*) FROM point_leases l WHERE l.point_id = p.id AND l.expires_at > ?) AS leases
         FROM points p JOIN steps s ON s.id = p.step_id LEFT JOIN barriers b ON b.point_id = p.id
         WHERE p.job_id = ?`,
      )
      .all(this.#clock.now(), jobId) as Joined[];
    return rows.map((row) => ({
      id: row.id,
      role: row.role,
      state: row.state,
      barrier_confirmed: row.barrier_confirmed,
      expires_at: row.expires_at,
      requested_at: row.requested_at,
      ordinal: row.ordinal,
      stepState: row.step_state,
      barrierSettled: ['released', 'uncaptured', 'abandoned'].includes(row.barrier_state ?? 'abandoned'),
      leased: row.leases > 0,
    }));
  }

  /** Applies the policy to every job that still has points, then hands evicted points to the resource sweep. */
  apply(): void {
    this.#keepLive();
    // Somebody removed it from the cluster, by hand or with `cleanup-owned`. It must not be offered any more.
    for (const { id } of this.#db
      .prepare(
        `SELECT p.id FROM points p JOIN resources r ON r.provider_id = p.provider_id WHERE p.state = 'ready' AND r.state = 'deleted'`,
      )
      .all() as { id: string }[]) {
      this.evict(id, 'vanished');
    }
    const jobs = this.#db
      .prepare(
        `SELECT * FROM jobs WHERE id IN (SELECT DISTINCT job_id FROM points WHERE state IN ('ready', 'evicted', 'deleting', 'failed'))`,
      )
      .all() as JobRow[];
    for (const job of jobs) {
      for (const { id, reason } of evictions({ state: job.state, mode: job.effective_mode }, this.#points(job.id), this.#clock.now())) {
        this.evict(id, reason);
      }
    }
    this.#db.prepare('DELETE FROM point_leases WHERE expires_at <= ?').run(this.#clock.now());
    for (const row of this.#db
      .prepare(`SELECT id, provider_id FROM points WHERE state = 'evicted' AND id NOT IN (SELECT point_id FROM point_leases)`)
      .all() as { id: string; provider_id: string }[]) {
      this.#db
        .transaction(() => {
          transition(this.#db, 'point', row.id, 'deleting');
          this.#resources.releaseOne(row.provider_id);
        })
        .immediate();
    }
    this.#db
      .prepare(
        `UPDATE resources SET state = 'deleting', next_attempt_at = 0
         WHERE state = 'live' AND provider_id IN (SELECT provider_id FROM points WHERE state = 'failed')`,
      )
      .run();
  }

  /**
   * The points of the job that visitors open are kept for as long as the setting names it. Their date moves on, so that
   * they end like any other once it does not.
   */
  #keepLive(): void {
    if (this.#liveJob === null) return;
    const now = this.#clock.now();
    this.#db
      .prepare(
        `UPDATE points SET expires_at = ? WHERE job_id = ? AND state = 'ready' AND expires_at < ?
         AND step_id IN (SELECT id FROM steps WHERE job_id = points.job_id AND state = 'failed')`,
      )
      .run(now + LIVE_MS, this.#liveJob, now + LIVE_MS - 3_600_000);
  }

  /** Notes which points the cluster no longer has. The row outlives the point: it is the record of what was there and why it went. */
  close(): void {
    for (const row of this.#db
      .prepare(
        `SELECT p.id FROM points p JOIN resources r ON r.provider_id = p.provider_id WHERE p.state = 'deleting' AND r.state = 'deleted'`,
      )
      .all() as { id: string }[]) {
      transition(this.#db, 'point', row.id, 'deleted');
    }
  }

  evict(pointId: string, reason: EvictionReason): void {
    transition(this.#db, 'point', pointId, 'evicted', { reason });
  }

  /** Places that are about to be free, of one repository or of all. One whose deletion was given up on is not. */
  #leaving(repoId: string | null = null): number {
    return (
      this.#db
        .prepare(
          `SELECT COUNT(*) AS n FROM (
             SELECT p.state, p.job_id, p.provider_id FROM points p
             UNION ALL
             SELECT c.state, s.job_id, c.provider_id
             FROM onset_captures c JOIN onset_runs r ON r.id = c.run_id JOIN onset_searches s ON s.id = r.search_id
           ) p JOIN jobs j ON j.id = p.job_id LEFT JOIN resources r ON r.provider_id = p.provider_id
           WHERE p.state IN ('evicted', 'deleting') AND r.state IS NOT 'quarantined' AND (@repo IS NULL OR j.repo_id = @repo)`,
        )
        .get({ repo: repoId }) as { n: number }
    ).n;
  }

  /**
   * Gives points up until so many places will be free. False when the policy has not enough to give. With `own`, only
   * that repository's points are given up, and so many places of its own have to become free as well.
   */
  makeRoom(places: number, own: { readonly repoId: string; readonly places: number } | null = null): boolean {
    const short = () => this.#leaving() < places || (own !== null && this.#leaving(own.repoId) < own.places);
    while (short()) if (!this.#giveUpOne(own?.repoId ?? null)) return false;
    return true;
  }

  /** The place counts as free once the cluster confirms. */
  #giveUpOne(repoId: string | null): boolean {
    for (const { job_id } of this.#db
      .prepare(
        `SELECT p.job_id FROM points p JOIN jobs j ON j.id = p.job_id
         WHERE p.state = 'ready' AND (@repo IS NULL OR j.repo_id = @repo) GROUP BY p.job_id ORDER BY MIN(p.requested_at)`,
      )
      .all({ repo: repoId }) as { job_id: string }[]) {
      const id = roomMaker(this.#points(job_id));
      if (id !== null) {
        this.evict(id, 'made_room');
        return true;
      }
    }
    return false;
  }

  /** Starts the clock on a failed job's points. */
  expireAfterFailure(jobId: string, hours: number): void {
    this.#db
      .prepare(`UPDATE points SET expires_at = ? WHERE job_id = ? AND expires_at IS NULL AND state IN ('requested', 'capturing', 'ready')`)
      .run(this.#clock.now() + hours * 3_600_000, jobId);
  }

  /** Holds a point while a machine is started from it. Refuses one that cannot be used, and says why. */
  lease(pointId: string, holder: string, ttlMs: number): PointRow {
    return this.#db
      .transaction((): PointRow => {
        const point = this.#db.prepare('SELECT * FROM points WHERE id = ?').get(pointId) as PointRow | undefined;
        const blocked = unusable(point, this.#clock.now());
        if (point === undefined || blocked !== null) {
          throw new AppError(409, blocked?.code ?? 'point_missing', blocked?.message ?? 'There is no such point.');
        }
        this.#db
          .prepare(
            `INSERT INTO point_leases (id, point_id, holder, expires_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (holder) DO UPDATE SET expires_at = excluded.expires_at`,
          )
          .run(newId('lease'), pointId, holder, this.#clock.now() + ttlMs);
        return point;
      })
      .immediate();
  }

  unlease(holder: string): void {
    this.#db.prepare('DELETE FROM point_leases WHERE holder = ?').run(holder);
  }
}

const EVICTED: Record<string, string> = {
  rolled_forward: 'A later step replaced this point (rolling mode).',
  job_did_not_fail: 'The job did not fail, so its points were removed.',
  step_did_not_fail: 'Only the failed step keeps its points in this mode.',
  expired: 'The retention period ended.',
  barrier_not_confirmed: 'The runner moved on before the point was confirmed, so it cannot be trusted.',
  made_room: 'It was removed to make room for a newer point.',
  vanished: 'It is no longer on the cluster.',
};

/** Why a point cannot start a machine, in words for the owner; null when it can. */
export function unusable(point: PointRow | undefined, now: number): { code: string; message: string } | null {
  if (point === undefined) return { code: 'point_missing', message: 'There is no such point.' };
  switch (point.state) {
    case 'requested':
    case 'capturing':
      return { code: 'point_not_ready', message: 'The point is still being captured.' };
    case 'failed':
      return { code: 'point_failed', message: 'The capture failed, so there is nothing to start from.' };
    case 'evicted':
    case 'deleting':
    case 'deleted':
      return { code: 'point_evicted', message: EVICTED[point.reason ?? ''] ?? 'The point was removed.' };
    case 'ready':
      if (point.barrier_confirmed === 0) {
        return { code: 'point_unconfirmed', message: 'The runner has not confirmed that it was still waiting when this was taken.' };
      }
      if (point.expires_at !== null && point.expires_at <= now) return { code: 'point_evicted', message: EVICTED['expired']! };
      return null;
  }
}

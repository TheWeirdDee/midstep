import type { LimitsView } from '@midstep/contract';
import type { Limits } from '../config.ts';
import type { Db } from '../db/open.ts';
import type { Clock } from '../domain/core.ts';

export type Purpose = 'original' | 'inspection' | 'replay' | 'driver';
export type Admission = { readonly admitted: true } | { readonly admitted: false; readonly code: string };

/**
 * The one place that decides whether another machine may start. It counts reservations, not running machines, so two
 * requests cannot both take the last slot, and a crash leaves the slot held until its lease runs out.
 */
export class Ledger {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #limits: Limits;

  constructor(db: Db, clock: Clock, limits: Limits) {
    this.#db = db;
    this.#clock = clock;
    this.#limits = limits;
  }

  reserve(holder: string, purpose: Purpose, ttlMs: number): Admission {
    const { guest } = this.#limits;
    return this.#db
      .transaction((): Admission => {
        const now = this.#clock.now();
        const held = this.#db.prepare('SELECT purpose, released_at FROM reservations WHERE holder = ?').get(holder) as
          { purpose: Purpose; released_at: number | null } | undefined;
        if (held !== undefined) return held.released_at === null ? { admitted: true } : { admitted: false, code: 'already_released' };
        const used = this.used();
        if (used.machines + 1 > this.#limits.machines) return { admitted: false, code: 'machine_cap' };
        if (purpose === 'original' && used.originals + 1 > this.#limits.originals) return { admitted: false, code: 'original_cap' };
        if (used.cpus + guest.cpus > this.#limits.cpus) return { admitted: false, code: 'cpu_cap' };
        if (used.memoryMiB + guest.memoryMiB > this.#limits.memoryMiB) return { admitted: false, code: 'memory_cap' };
        this.#db
          .prepare('INSERT INTO reservations (holder, purpose, cpus, memory_mib, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(holder, purpose, guest.cpus, guest.memoryMiB, now, now + ttlMs);
        return { admitted: true };
      })
      .immediate();
  }

  release(holder: string): void {
    this.#db.prepare('UPDATE reservations SET released_at = ? WHERE holder = ? AND released_at IS NULL').run(this.#clock.now(), holder);
  }

  used(): { machines: number; originals: number; cpus: number; memoryMiB: number } {
    return this.#db
      .prepare(
        `SELECT COUNT(*) AS machines, COALESCE(SUM(purpose = 'original'), 0) AS originals,
                COALESCE(SUM(cpus), 0) AS cpus, COALESCE(SUM(memory_mib), 0) AS memoryMiB
         FROM reservations WHERE released_at IS NULL`,
      )
      .get() as { machines: number; originals: number; cpus: number; memoryMiB: number };
  }

  /**
   * Since when no place has been given back. Whoever waits behind work that goes on is not waiting in vain, so a time
   * limit counts from here. A place that is held for longer than its lease does not count as work.
   */
  standingSince(): number {
    return (
      this.#db
        .prepare('SELECT COALESCE(MAX(COALESCE(released_at, MIN(expires_at, ?))), 0) AS at FROM reservations')
        .get(this.#clock.now()) as { at: number }
    ).at;
  }

  /**
   * Points that take up room on the cluster, whether or not they are usable yet. Of one repository, or of all. The captures
   * of a search for a moment take up as much as any other.
   */
  livePoints(repoId: string | null = null): number {
    return (
      this.#db
        .prepare(
          `SELECT COUNT(*) AS n FROM (
             SELECT p.state, p.job_id FROM points p
             UNION ALL
             SELECT c.state, s.job_id FROM onset_captures c JOIN onset_runs r ON r.id = c.run_id JOIN onset_searches s ON s.id = r.search_id
           ) p JOIN jobs j ON j.id = p.job_id
           WHERE p.state IN ('requested', 'capturing', 'ready', 'evicted', 'deleting') AND (@repo IS NULL OR j.repo_id = @repo)`,
        )
        .get({ repo: repoId }) as { n: number }
    ).n;
  }

  view(): LimitsView {
    const used = this.used();
    const count = (sql: string) => (this.#db.prepare(sql).get() as { n: number }).n;
    return {
      machines: { used: used.machines, cap: this.#limits.machines },
      cpus: { used: used.cpus, cap: this.#limits.cpus },
      memoryMiB: { used: used.memoryMiB, cap: this.#limits.memoryMiB },
      points: { used: this.livePoints(), cap: this.#limits.points },
      queued:
        count(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued'`) +
        count(`SELECT COUNT(*) AS n FROM replay_attempts WHERE state = 'queued'`) +
        count(`SELECT COUNT(*) AS n FROM inspection_sessions WHERE state = 'queued'`) +
        count(`SELECT COUNT(*) AS n FROM onset_searches WHERE state = 'queued'`),
      minutes: {
        job: this.#limits.jobTtlMs / 60_000,
        queue: this.#limits.queueTtlMs / 60_000,
        session: this.#limits.sessionTtlMs / 60_000,
        replay: this.#limits.replayTimeoutMs / 60_000,
      },
    };
  }
}

import type { ResourceKind } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import { providerCode, type VirtaxPort } from '../virtax/port.ts';
import { transition, type Clock } from './core.ts';
import type { ResourceRow } from './rows.ts';

/** A machine lets go of its disks and network first; a network goes only when nothing is on it. */
const ORDER: Record<ResourceKind, number> = { machine: 0, point: 1, disk: 2, network: 3 };
/** After so many tries it is time that somebody looks. The tries go on. */
const STUCK_AFTER = 8;
const RETRY_MAX_MS = 300_000;
const CALL_MS = 60_000;
/** How long the cluster has to leave a thing out of its lists before we believe that it is gone. */
const GONE_MS = 30_000;

export interface ReconcileReport {
  /** Ours by label, but no ledger row. Adopted for deletion only when its operation is one we recorded. */
  readonly orphansAdopted: number;
  readonly quarantined: number;
  /** Ledger rows whose resource the cluster no longer has. */
  readonly vanished: number;
}

export class Resources {
  readonly #db: Db;
  readonly #port: VirtaxPort;
  readonly #clock: Clock;
  /** Live things that the last list did not have, and since when. */
  readonly #missing = new Map<string, number>();
  /** What is being deleted right now for somebody who waits for it. The sweep leaves these alone. */
  readonly #going = new Set<string>();

  constructor(db: Db, port: VirtaxPort, clock: Clock) {
    this.#db = db;
    this.#port = port;
    this.#clock = clock;
  }

  roleOfMachine(providerId: string): ResourceRow | null {
    return (
      (this.#db.prepare(`SELECT * FROM resources WHERE provider_id = ? AND kind = 'machine'`).get(providerId) as ResourceRow | undefined) ??
      null
    );
  }

  /** Marks everything a holder made for deletion. Points are left out: retention decides about those. */
  releaseHolder(holder: string): void {
    this.#db
      .prepare(`UPDATE resources SET state = 'deleting', next_attempt_at = 0 WHERE holder = ? AND state = 'live' AND kind != 'point'`)
      .run(holder);
  }

  releaseOne(providerId: string): void {
    this.#db
      .prepare(`UPDATE resources SET state = 'deleting', next_attempt_at = 0 WHERE provider_id = ? AND state = 'live'`)
      .run(providerId);
  }

  /** The same, without waiting for the sweep: somebody needs the place now. What does not go at once is left to the sweep. */
  async removeOne(providerId: string): Promise<void> {
    this.releaseOne(providerId);
    const row = this.#db.prepare(`SELECT * FROM resources WHERE provider_id = ? AND state = 'deleting'`).get(providerId) as
      ResourceRow | undefined;
    if (row === undefined || row.operation_id === null || this.#going.has(providerId)) return;
    this.#going.add(providerId);
    try {
      await this.#port.remove(row.kind, providerId, AbortSignal.timeout(CALL_MS));
      transition(this.#db, 'resource', providerId, 'deleted', { deleted_at: this.#clock.now(), error_code: null });
    } catch {
      // It is still marked, and the sweep counts the tries.
    } finally {
      this.#going.delete(providerId);
    }
  }

  /** Whether nothing this holder made is on the cluster, or could still turn up there from a call left unanswered. */
  settled(holder: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM resources WHERE holder = @holder AND kind != 'point' AND state != 'deleted')
              + (SELECT COUNT(*) FROM operations WHERE key LIKE '%:' || @holder || ':%' AND kind != 'point'
                   AND state IN ('intent', 'in_flight', 'unknown')) AS n`,
      )
      .get({ holder }) as { n: number };
    return row.n === 0;
  }

  /** What should be gone and is not, or is not ours to delete. The oldest first. */
  cleanup(): ResourceRow[] {
    return this.#db
      .prepare(`SELECT * FROM resources WHERE state IN ('deleting', 'quarantined') ORDER BY created_at, provider_id`)
      .all() as ResourceRow[];
  }

  /**
   * Deletes what is due, in dependency order. Safe to repeat: a thing that is already gone counts as deleted. What will
   * not go is tried for as long as it takes, because its machine keeps a place until it is gone. Things that we did not
   * make are never tried. Answers with what has just turned out to be stuck.
   */
  async sweep(): Promise<{ kind: ResourceKind; code: string }[]> {
    const going = this.cleanup()
      .filter((row) => row.operation_id !== null && !this.#going.has(row.provider_id))
      .sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    /** For each holder, the first kind of thing that is still there. What comes after it cannot go yet. */
    const stopped = new Map<string, number>();
    const stopAt = (row: ResourceRow) => stopped.set(row.holder, Math.min(ORDER[row.kind], stopped.get(row.holder) ?? Infinity));
    const stuck: { kind: ResourceKind; code: string }[] = [];
    for (const row of going) {
      if ((stopped.get(row.holder) ?? Infinity) < ORDER[row.kind]) continue;
      if (row.next_attempt_at > this.#clock.now()) {
        stopAt(row);
        continue;
      }
      try {
        await this.#port.remove(row.kind, row.provider_id, AbortSignal.timeout(CALL_MS));
        transition(this.#db, 'resource', row.provider_id, 'deleted', { deleted_at: this.#clock.now(), error_code: null });
      } catch (error) {
        stopAt(row);
        const attempts = row.attempts + 1;
        const code = providerCode(error);
        this.#db
          .prepare('UPDATE resources SET attempts = ?, error_code = ?, next_attempt_at = ? WHERE provider_id = ?')
          .run(attempts, code, this.#clock.now() + Math.min(2 ** attempts * 1000, RETRY_MAX_MS), row.provider_id);
        if (row.state === 'deleting' && (attempts >= STUCK_AFTER || code === 'provider_forbidden')) {
          transition(this.#db, 'resource', row.provider_id, 'quarantined');
          stuck.push({ kind: row.kind, code });
        }
      }
    }
    return stuck;
  }

  /**
   * Compares the cluster with the ledger. A resource that carries our namespace but an operation this database never
   * recorded belongs to somebody we cannot identify, perhaps another controller with the same namespace. It is
   * quarantined for the owner to look at and is never deleted here.
   */
  async reconcile(): Promise<ReconcileReport> {
    const seen = await this.#port.inventory();
    const known = new Map(
      (this.#db.prepare('SELECT * FROM resources').all() as ResourceRow[]).map((row) => [row.provider_id, row] as const),
    );
    let orphansAdopted = 0;
    let quarantined = 0;
    let vanished = 0;
    const now = this.#clock.now();
    for (const thing of seen) {
      const row = known.get(thing.id);
      if (row !== undefined) {
        // The cluster still has something the ledger thought was gone, such as a create that landed after its delete.
        if (row.state === 'deleted') {
          this.#db
            .prepare(`UPDATE resources SET state = 'deleting', deleted_at = NULL, next_attempt_at = 0 WHERE provider_id = ?`)
            .run(thing.id);
        }
        continue;
      }
      const op = this.#db.prepare('SELECT id, key, state FROM operations WHERE id = ?').get(thing.operationId ?? '') as
        { id: string; key: string; state: string } | undefined;
      // Its create is still being answered, or is waiting to be settled by `Operations.recover`. Not an orphan yet.
      if (op !== undefined && ['intent', 'in_flight', 'unknown'].includes(op.state)) continue;
      const [role, holder] = op?.key.split(':') ?? [];
      const adopt = op !== undefined && role !== undefined && holder !== undefined;
      this.#db
        .prepare(
          `INSERT INTO resources (provider_id, kind, role, operation_id, holder, state, error_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          thing.id,
          thing.kind,
          adopt ? role : 'fork',
          adopt ? op.id : null,
          adopt ? holder : 'unknown',
          adopt ? 'deleting' : 'quarantined',
          adopt ? 'orphan' : 'unknown_ownership',
          now,
        );
      if (adopt) orphansAdopted += 1;
      else quarantined += 1;
    }
    const present = new Set(seen.map((thing) => thing.id));
    for (const row of known.values()) {
      if (row.state === 'deleted' || present.has(row.provider_id)) {
        this.#missing.delete(row.provider_id);
        continue;
      }
      // A resource made while the inventory was being read is not in it. Give new rows a minute.
      if (now - row.created_at < 60_000) continue;
      // A point that is written off cannot be had back, so one list without it is not enough.
      const since = this.#missing.get(row.provider_id) ?? now;
      this.#missing.set(row.provider_id, since);
      if (row.state === 'live' && now - since < GONE_MS) continue;
      this.#missing.delete(row.provider_id);
      this.#db
        .prepare(`UPDATE resources SET state = 'deleted', deleted_at = ?, error_code = 'vanished' WHERE provider_id = ?`)
        .run(now, row.provider_id);
      vanished += 1;
    }
    this.releaseAbandoned();
    return { orphansAdopted, quarantined, vanished };
  }

  /** Resources adopted after the work that asked for them had already finished and given its reservation back. */
  releaseAbandoned(): void {
    this.#db
      .prepare(
        `UPDATE resources SET state = 'deleting', next_attempt_at = 0
         WHERE state = 'live' AND kind != 'point'
           AND holder IN (SELECT holder FROM reservations WHERE released_at IS NOT NULL)`,
      )
      .run();
    this.#db
      .prepare(
        `UPDATE resources SET state = 'deleting', next_attempt_at = 0
         WHERE state = 'live' AND kind = 'point' AND role = 'original'
           AND provider_id NOT IN (SELECT provider_id FROM points WHERE provider_id IS NOT NULL AND state IN ('capturing', 'ready', 'evicted'))
           AND operation_id NOT IN (
             SELECT o.id FROM operations o JOIN points p ON o.key LIKE 'original:' || p.job_id || ':point:' || p.id || ':%'
             WHERE p.state = 'requested')`,
      )
      .run();
    // The same for the captures of a recorded run, which only a fork can have.
    this.#db
      .prepare(
        `UPDATE resources SET state = 'deleting', next_attempt_at = 0
         WHERE state = 'live' AND kind = 'point' AND role = 'fork'
           AND provider_id NOT IN (SELECT provider_id FROM onset_captures WHERE provider_id IS NOT NULL AND state IN ('capturing', 'ready'))
           AND operation_id NOT IN (
             SELECT o.id FROM operations o JOIN onset_captures c ON o.key LIKE 'fork:' || c.run_id || ':capture:' || c.id || ':%'
             WHERE c.state = 'requested')`,
      )
      .run();
  }
}

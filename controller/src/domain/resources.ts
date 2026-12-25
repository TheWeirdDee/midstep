import type { ResourceKind } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import { providerCode, type VirtaxPort } from '../virtax/port.ts';
import { transition, type Clock } from './core.ts';
import type { ResourceRow } from './rows.ts';

/** A machine lets go of its disks and network first; a network goes only when nothing is on it. */
const ORDER: Record<ResourceKind, number> = { machine: 0, point: 1, disk: 2, network: 3 };
const MAX_ATTEMPTS = 8;
const CALL_MS = 60_000;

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

  /** Deletes what is due, in dependency order. Safe to repeat: a thing that is already gone counts as deleted. */
  async sweep(): Promise<number> {
    const due = (
      this.#db.prepare(`SELECT * FROM resources WHERE state = 'deleting' AND next_attempt_at <= ?`).all(this.#clock.now()) as ResourceRow[]
    ).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    const blocked = new Set<string>();
    let deleted = 0;
    for (const row of due) {
      // Once one thing of a holder will not go, what it depends on will not either. Leave it for the next round.
      if (blocked.has(row.holder)) continue;
      try {
        await this.#port.remove(row.kind, row.provider_id, AbortSignal.timeout(CALL_MS));
        transition(this.#db, 'resource', row.provider_id, 'deleted', { deleted_at: this.#clock.now(), error_code: null });
        deleted += 1;
      } catch (error) {
        blocked.add(row.holder);
        const attempts = row.attempts + 1;
        const code = providerCode(error);
        if (attempts >= MAX_ATTEMPTS || code === 'provider_forbidden') {
          transition(this.#db, 'resource', row.provider_id, 'quarantined', { attempts, error_code: code });
        } else {
          this.#db
            .prepare('UPDATE resources SET attempts = ?, error_code = ?, next_attempt_at = ? WHERE provider_id = ?')
            .run(attempts, code, this.#clock.now() + Math.min(2 ** attempts * 1000, 300_000), row.provider_id);
        }
      }
    }
    return deleted;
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
      if (row.state === 'deleted' || present.has(row.provider_id)) continue;
      // A resource made while the inventory was being read is not in it. Give new rows a minute.
      if (now - row.created_at < 60_000) continue;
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
  }
}

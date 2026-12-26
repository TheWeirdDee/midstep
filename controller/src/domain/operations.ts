import type { ResourceKind } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import { ProviderError, type Tagged, type VirtaxPort } from '../virtax/port.ts';
import { AppError, newId, type Clock } from './core.ts';

interface OperationRow {
  id: string;
  key: string;
  state: 'intent' | 'in_flight' | 'unknown' | 'succeeded' | 'failed';
  provider_id: string | null;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
}

/** Errors that prove the cluster did not carry the call out. Anything else leaves the outcome open. */
const DEFINITE = new Set(['invalid', 'missing', 'conflict', 'exhausted', 'forbidden', 'point_failed']);
const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 3;
/** Most things are asked for once. An image is asked for by every job, so an outage must not use up its tries for good. */
const FORGIVE_MS = 600_000;

export interface CreateSpec {
  /** Names the thing being made, not the call: asking twice with one key gives one resource. */
  readonly key: string;
  readonly kind: ResourceKind;
  readonly role: Tagged['role'];
  readonly holder: string;
  readonly name: string;
}

/**
 * Creates one provider resource at most once.
 *
 * The intent is committed before the call. The operation's id travels as a label inside the create, so when an answer
 * is lost, or the process dies between the create and the write that records it, the resource is found by that label
 * and adopted instead of being made again.
 */
export class Operations {
  readonly #db: Db;
  readonly #port: VirtaxPort;
  readonly #clock: Clock;
  readonly #owner: string;
  readonly #pending = new Map<string, Promise<string>>();

  constructor(db: Db, port: VirtaxPort, clock: Clock, owner: string) {
    this.#db = db;
    this.#port = port;
    this.#clock = clock;
    this.#owner = owner;
  }

  /** Whoever asks while the same thing is being made waits for it. Two first jobs share one image import. */
  create(spec: CreateSpec, call: (tag: Tagged) => Promise<string>): Promise<string> {
    const key = `${spec.role}:${spec.holder}:${spec.key}`;
    const pending = this.#pending.get(key);
    if (pending !== undefined) return pending;
    const made = this.#create(spec, key, call).finally(() => this.#pending.delete(key));
    this.#pending.set(key, made);
    return made;
  }

  /** The cluster no longer has this. Its record is put aside, so the next one to ask gets a new one. */
  forget(providerId: string): void {
    const now = this.#clock.now();
    this.#db
      .transaction(() => {
        this.#db
          .prepare(`UPDATE operations SET key = key || ':gone:' || id, updated_at = ? WHERE provider_id = ? AND key NOT LIKE '%:gone:%'`)
          .run(now, providerId);
        this.#db
          .prepare(
            `UPDATE resources SET state = 'deleted', deleted_at = ?, error_code = 'vanished' WHERE provider_id = ? AND state != 'deleted'`,
          )
          .run(now, providerId);
      })
      .immediate();
  }

  async #create(spec: CreateSpec, key: string, call: (tag: Tagged) => Promise<string>): Promise<string> {
    const op = this.#claim(spec, key);
    if (op.state === 'succeeded' && op.provider_id !== null) return op.provider_id;
    const tag: Tagged = { name: spec.name, operationId: op.id, role: spec.role, holder: spec.holder };

    if (op.state === 'unknown' || op.attempts > 1) {
      const adopted = await this.#find(spec.kind, op.id);
      if (adopted !== null) return this.#succeed(op.id, spec, adopted);
    }
    try {
      return this.#succeed(op.id, spec, await call(tag));
    } catch (error) {
      if (error instanceof ProviderError && DEFINITE.has(error.kind)) {
        this.#settle(op.id, 'failed', error.code);
        throw error;
      }
      this.#settle(op.id, 'unknown', error instanceof ProviderError ? error.code : 'internal_error');
      const adopted = await this.#find(spec.kind, op.id).catch(() => null);
      if (adopted !== null) return this.#succeed(op.id, spec, adopted);
      throw error;
    }
  }

  /** Operations a dead process left open. Each is settled by looking, never by repeating the call. */
  async recover(): Promise<{ adopted: number; closed: number }> {
    const now = this.#clock.now();
    const rows = this.#db
      .prepare(
        `SELECT id, kind, key FROM operations
         WHERE state = 'unknown' OR (state = 'in_flight' AND lease_expires_at < ?) OR (state = 'intent' AND updated_at < ?)`,
      )
      .all(now, now - LEASE_MS) as { id: string; kind: ResourceKind; key: string }[];
    let adopted = 0;
    for (const row of rows) {
      const found = await this.#find(row.kind, row.id);
      if (found === null) {
        this.#settle(row.id, 'failed', 'abandoned');
        continue;
      }
      const [role, holder] = this.#originOf(row.id);
      this.#succeed(row.id, { kind: row.kind, role, holder }, found);
      adopted += 1;
    }
    return { adopted, closed: rows.length - adopted };
  }

  #originOf(operationId: string): [Tagged['role'], string] {
    const row = this.#db.prepare('SELECT key FROM operations WHERE id = ?').get(operationId) as { key: string };
    const [role, holder] = row.key.split(':');
    return [role as Tagged['role'], holder ?? 'unknown'];
  }

  #claim(spec: CreateSpec, key: string): OperationRow {
    const now = this.#clock.now();
    return this.#db
      .transaction((): OperationRow => {
        this.#db
          .prepare(
            `INSERT INTO operations (id, key, kind, state, created_at, updated_at) VALUES (?, ?, ?, 'intent', ?, ?)
             ON CONFLICT (key) DO NOTHING`,
          )
          .run(newId('op'), key, spec.kind, now, now);
        this.#db
          .prepare(`UPDATE operations SET attempts = 0 WHERE key = ? AND state = 'failed' AND updated_at < ?`)
          .run(key, now - FORGIVE_MS);
        const row = this.#db.prepare('SELECT * FROM operations WHERE key = ?').get(key) as OperationRow;
        if (row.state === 'succeeded') return row;
        if (row.state === 'in_flight' && (row.lease_expires_at ?? 0) > now) {
          throw new AppError(409, 'operation_in_progress', 'This is already being done.', true);
        }
        if (row.attempts >= MAX_ATTEMPTS) {
          throw new ProviderError('unavailable', 'attempts-exhausted', 'the operation was tried too many times');
        }
        this.#db
          .prepare(
            `UPDATE operations SET state = 'in_flight', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(this.#owner, now + LEASE_MS, now, row.id);
        // The caller sees the state from before this claim, which says whether the last try is still open.
        return { ...row, state: row.state === 'in_flight' ? 'unknown' : row.state, attempts: row.attempts + 1 };
      })
      .immediate();
  }

  async #find(kind: ResourceKind, operationId: string): Promise<string | null> {
    const found = await this.#port.findByOperation(kind, operationId);
    // Two resources with one operation id cannot happen through this class. If it did, the extra is left to the
    // reconciler, which sees it in the inventory without a ledger row.
    return found[0] ?? null;
  }

  #succeed(operationId: string, spec: Pick<CreateSpec, 'kind' | 'role' | 'holder'>, providerId: string): string {
    const now = this.#clock.now();
    this.#db
      .transaction(() => {
        this.#db
          .prepare(
            `UPDATE operations SET state = 'succeeded', provider_id = ?, error_code = NULL, lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
          )
          .run(providerId, now, operationId);
        this.#db
          .prepare(
            `INSERT INTO resources (provider_id, kind, role, operation_id, holder, state, created_at)
             VALUES (?, ?, ?, ?, ?, 'live', ?) ON CONFLICT (provider_id) DO NOTHING`,
          )
          .run(providerId, spec.kind, spec.role, operationId, spec.holder, now);
      })
      .immediate();
    return providerId;
  }

  #settle(operationId: string, state: 'failed' | 'unknown', code: string): void {
    this.#db
      .prepare(`UPDATE operations SET state = ?, error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`)
      .run(state, code, this.#clock.now(), operationId);
  }
}

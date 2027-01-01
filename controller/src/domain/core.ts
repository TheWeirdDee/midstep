import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { assertTransition, type Machine } from '@midstep/contract';
import type { Db } from '../db/open.ts';

/** Time comes in through here so that every lease, TTL and deadline can be tested without sleeping. */
export interface Clock {
  now(): number;
  monotonic(): number;
}
export const systemClock: Clock = { now: () => Date.now(), monotonic: () => performance.now() };

export type IdPrefix =
  'job' | 'step' | 'pt' | 'bar' | 'op' | 'bat' | 'att' | 'ses' | 'usr' | 'repo' | 'pat' | 'lease' | 'slot' | 'ons' | 'run' | 'cap';
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

export const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** An outcome the caller is told about. `message` is written for people and never carries provider text or secrets. */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}
export const notFound = (what: string): AppError => new AppError(404, 'not_found', `${what} was not found.`);

const TABLES = {
  job: 'jobs',
  step: 'steps',
  point: 'points',
  barrier: 'barriers',
  attempt: 'replay_attempts',
  batch: 'replay_batches',
  session: 'inspection_sessions',
  resource: 'resources',
  onset: 'onset_searches',
  onsetRun: 'onset_runs',
  onsetCapture: 'onset_captures',
} as const satisfies Record<Machine, string>;

type Value = string | number | null;

/**
 * The only way a lifecycle column changes. The update is conditional on the state that was read, so two writers
 * racing from the same state cannot both win.
 */
export function transition(db: Db, machine: Machine, id: string, to: string, set: Readonly<Record<string, Value>> = {}): void {
  const table = TABLES[machine];
  const key = machine === 'resource' ? 'provider_id' : 'id';
  const row = db.prepare(`SELECT state FROM ${table} WHERE ${key} = ?`).get(id) as { state: string } | undefined;
  if (row === undefined) throw notFound(`The ${machine}`);
  assertTransition(machine, row.state, to);
  const columns = Object.keys(set);
  for (const column of columns) if (!/^[a-z_0-9]+$/.test(column)) throw new Error(`bad column ${column}`);
  const assignments = ['state = ?', ...columns.map((column) => `${column} = ?`)].join(', ');
  const result = db
    .prepare(`UPDATE ${table} SET ${assignments} WHERE ${key} = ? AND state = ?`)
    .run(to, ...columns.map((column) => set[column] ?? null), id, row.state);
  if (result.changes !== 1) throw new Error(`the ${machine} ${id} changed while it was being updated`);
}

export function audit(
  db: Db,
  clock: Clock,
  entry: { actor: string; action: string; target: string; outcome: 'allowed' | 'denied' | 'failed'; detail?: string },
): void {
  db.prepare('INSERT INTO audit_events (at, actor, action, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
    clock.now(),
    entry.actor,
    entry.action,
    entry.target,
    entry.outcome,
    entry.detail ?? null,
  );
}

export function measure(db: Db, clock: Clock, entry: { metric: string; subject: string; value?: number; failure?: string }): void {
  db.prepare('INSERT INTO measurements (metric, subject, value, failure, recorded_at) VALUES (?, ?, ?, ?, ?)').run(
    entry.metric,
    entry.subject,
    entry.value ?? null,
    entry.failure ?? null,
    clock.now(),
  );
}

/** Everybody who comes without signing in is this one person, who can never sign in and has no repository. */
export const VISITOR = 'usr_visitor';

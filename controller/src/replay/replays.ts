import type { AttemptState } from '@midstep/contract';
import type { Limits } from '../config.ts';
import type { Db } from '../db/open.ts';
import type { Capabilities } from '../domain/capabilities.ts';
import { AppError, audit, measure, newId, notFound, transition, type Clock } from '../domain/core.ts';
import type { Resources } from '../domain/resources.ts';
import type { AttemptRow, BatchRow, PointRow } from '../domain/rows.ts';
import type { Ledger } from '../queue/ledger.ts';
import type { Shares } from '../queue/shares.ts';
import { unusable, type Retention } from '../retention/retention.ts';
import { providerCode, type VirtaxPort } from '../virtax/port.ts';
import { GUEST, type Forks } from './forks.ts';
import { parseReplayResult } from './outcome.ts';

const LAUNCH_MS = 60_000;
const LOG_BYTES = 128 * 1024;
const PATCH_PATH = '/run/midstep/replay.patch';

interface Deps {
  db: Db;
  port: VirtaxPort;
  forks: Forks;
  ledger: Ledger;
  shares: Shares;
  resources: Resources;
  retention: Retention;
  capabilities: Capabilities;
  clock: Clock;
  limits: Limits;
}

/** Runs a step again from its before-point: one fresh fork for each attempt, each used once. */
export class Replays {
  readonly #d: Deps;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(deps: Deps) {
    this.#d = deps;
  }

  /** The owner's request. Repeating it with the same key gives the same batch. */
  request(input: { jobId: string; stepId: string; count: number; patchId: string | null; actor: string; key: string }): string {
    const { db, clock, capabilities } = this.#d;
    capabilities.require('replay');
    return db
      .transaction((): string => {
        const before = db
          .prepare('SELECT id, job_id, step_id, requested, patch_id FROM replay_batches WHERE actor_id = ? AND idempotency_key = ?')
          .get(input.actor, input.key) as Pick<BatchRow, 'id' | 'job_id' | 'step_id' | 'requested' | 'patch_id'> | undefined;
        if (before !== undefined) {
          const same = before.step_id === input.stepId && before.requested === input.count && before.patch_id === input.patchId;
          if (!same) throw new AppError(409, 'idempotency_mismatch', 'This key was already used for a different replay.');
          return before.id;
        }
        const point = db
          .prepare(`SELECT p.* FROM points p WHERE p.step_id = ? AND p.job_id = ? AND p.role = 'pre'`)
          .get(input.stepId, input.jobId) as PointRow | undefined;
        if (point === undefined) {
          throw new AppError(409, 'no_before_point', 'This step has no before-point, so it can be inspected but not replayed.');
        }
        const blocked = unusable(point, clock.now());
        if (blocked !== null) throw new AppError(409, blocked.code, blocked.message);
        // Counted for each repository, so that nobody can fill the queue for somebody else.
        const open = db
          .prepare(
            `SELECT COUNT(*) AS n FROM replay_attempts a JOIN replay_batches b ON b.id = a.batch_id JOIN jobs j ON j.id = b.job_id
             WHERE a.state IN ('queued', 'launching', 'running') AND j.repo_id = (SELECT repo_id FROM jobs WHERE id = ?)`,
          )
          .get(input.jobId) as { n: number };
        if (open.n + input.count > 40) throw new AppError(429, 'queue_full', 'Too many replays are already waiting.', true);
        if (input.patchId !== null) {
          const patch = db.prepare('SELECT status, job_id FROM patches WHERE id = ?').get(input.patchId) as
            { status: string; job_id: string } | undefined;
          if (patch?.job_id !== input.jobId) throw notFound('The patch');
          if (patch.status !== 'accepted')
            throw new AppError(409, 'patch_rejected', 'This change cannot be replayed. Run the full workflow.');
        }
        const now = clock.now();
        const id = newId('bat');
        db.prepare(
          `INSERT INTO replay_batches (id, job_id, step_id, point_id, patch_id, actor_id, idempotency_key, requested, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        ).run(id, input.jobId, input.stepId, point.id, input.patchId, input.actor, input.key, input.count, now);
        const insert = db.prepare(`INSERT INTO replay_attempts (id, batch_id, ordinal, state, queued_at) VALUES (?, ?, ?, 'queued', ?)`);
        for (let ordinal = 1; ordinal <= input.count; ordinal += 1) insert.run(newId('att'), id, ordinal, now);
        audit(db, clock, { actor: input.actor, action: 'replay.request', target: id, outcome: 'allowed', detail: `n=${input.count}` });
        return id;
      })
      .immediate();
  }

  cancel(batchId: string, actor: string): void {
    const { db, clock } = this.#d;
    const batch = db.prepare('SELECT * FROM replay_batches WHERE id = ?').get(batchId) as BatchRow | undefined;
    if (batch === undefined) throw notFound('The replay');
    if (batch.state !== 'open') return;
    db.transaction(() => {
      for (const attempt of this.#attempts(batchId)) {
        if (['queued', 'launching', 'running'].includes(attempt.state))
          this.#finish(attempt.id, 'canceled', { error_code: 'canceled_by_owner' });
      }
      transition(db, 'batch', batchId, 'canceled', { finished_at: clock.now() });
      audit(db, clock, { actor, action: 'replay.cancel', target: batchId, outcome: 'allowed' });
    }).immediate();
    for (const attempt of this.#attempts(batchId)) this.#running.get(attempt.id)?.abort.abort();
  }

  /** Starts whatever the ledger has room for, oldest first, each repository in its turn. */
  startQueued(): void {
    const { db, clock, ledger, shares, limits } = this.#d;
    const now = clock.now();
    const standing = ledger.standingSince();
    const waiting = db
      .prepare(
        `SELECT a.*, j.repo_id FROM replay_attempts a JOIN replay_batches b ON b.id = a.batch_id JOIN jobs j ON j.id = b.job_id
         WHERE a.state = 'queued' ORDER BY a.queued_at, a.ordinal`,
      )
      .all() as (AttemptRow & { repo_id: string })[];
    for (const attempt of shares.inTurn(waiting)) {
      if (now - Math.max(attempt.queued_at, standing) > limits.queueTtlMs) {
        this.#finish(attempt.id, 'infra_failed', { error_code: 'queue_timeout' });
        this.#settleBatch(attempt.batch_id);
        continue;
      }
      const admission = ledger.reserve(attempt.id, 'replay', LAUNCH_MS + limits.replayTimeoutMs + 60_000);
      if (!admission.admitted) break;
      transition(db, 'attempt', attempt.id, 'launching');
      const abort = new AbortController();
      const done = this.#run(attempt, abort).finally(() => this.#running.delete(attempt.id));
      this.#running.set(attempt.id, { abort, done });
    }
  }

  isActive(attemptId: string): boolean {
    return this.#running.has(attemptId);
  }

  async idle(): Promise<void> {
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  abortAll(): void {
    for (const { abort } of this.#running.values()) abort.abort();
  }

  /** After a restart nobody is watching these. What they did is unknown, so they are neither passed nor failed. */
  recover(): void {
    const rows = this.#d.db.prepare(`SELECT * FROM replay_attempts WHERE state IN ('launching', 'running')`).all() as AttemptRow[];
    for (const row of rows) {
      this.#finish(row.id, 'infra_failed', { error_code: 'controller_restarted' });
      this.#release(row.id);
      this.#settleBatch(row.batch_id);
    }
  }

  async #run(attempt: AttemptRow, abort: AbortController): Promise<void> {
    const { db, clock, forks, port, retention, limits } = this.#d;
    const batch = db.prepare('SELECT * FROM replay_batches WHERE id = ?').get(attempt.batch_id) as BatchRow;
    const step = db.prepare('SELECT ordinal FROM steps WHERE id = ?').get(batch.step_id) as { ordinal: number };
    const began = clock.monotonic();
    try {
      const point = retention.lease(batch.point_id, attempt.id, LAUNCH_MS * 2);
      const launch = AbortSignal.any([abort.signal, AbortSignal.timeout(LAUNCH_MS)]);
      const { machine } = await forks.open(attempt.id, point, launch);
      const argv = [GUEST.replay, '--step', String(step.ordinal), '--timeout', String(Math.ceil(limits.replayTimeoutMs / 1000))];
      if (batch.patch_id !== null) {
        const { diff } = db.prepare('SELECT diff FROM patches WHERE id = ?').get(batch.patch_id) as { diff: string };
        await port.writeFile(machine, PATCH_PATH, diff, { mode: 0o600, user: 'root' });
        argv.push('--patch', PATCH_PATH);
      }
      launch.throwIfAborted();
      const launchMs = Math.round(clock.monotonic() - began);
      if (!this.#advance(attempt.id, 'running', { launch_ms: launchMs })) return;
      measure(db, clock, { metric: 'replay_launch_ms', subject: attempt.id, value: launchMs });

      const result = await Promise.race([
        port.exec(machine, argv, { timeoutMs: limits.replayTimeoutMs + 30_000, user: 'root', maxOutputBytes: LOG_BYTES }),
        rejectOnAbort(abort.signal),
      ]);
      const outcome = parseReplayResult(decode(result.stderr));
      if (outcome === null) {
        this.#advance(attempt.id, 'infra_failed', { error_code: 'replay_helper_failed', finished_at: clock.now() });
        return;
      }
      const state: AttemptState = outcome.timedOut ? 'timed_out' : outcome.exitCode === 0 ? 'passed' : 'command_failed';
      this.#advance(attempt.id, state, {
        exit_code: outcome.exitCode,
        run_ms: outcome.durationMs,
        finished_at: clock.now(),
        log: decode(result.stdout),
        log_truncated: result.truncated ? 1 : 0,
      });
      measure(db, clock, { metric: 'replay_run_ms', subject: attempt.id, value: outcome.durationMs });
    } catch (error) {
      if (!abort.signal.aborted) {
        const code = error instanceof AppError ? error.code : providerCode(error);
        this.#advance(attempt.id, 'infra_failed', { error_code: code, finished_at: clock.now() });
        measure(db, clock, { metric: 'replay_launch_ms', subject: attempt.id, failure: code });
      }
    } finally {
      this.#release(attempt.id);
      this.#settleBatch(batch.id);
    }
  }

  #release(attemptId: string): void {
    this.#d.retention.unlease(attemptId);
    this.#d.forks.close(attemptId);
  }

  #attempts(batchId: string): AttemptRow[] {
    return this.#d.db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ? ORDER BY ordinal').all(batchId) as AttemptRow[];
  }

  /** False when the attempt was settled meanwhile: canceled, or given up by another controller that took over. */
  #advance(id: string, to: AttemptState, set: Record<string, string | number | null>): boolean {
    const { state } = this.#d.db.prepare('SELECT state FROM replay_attempts WHERE id = ?').get(id) as { state: AttemptState };
    if (state !== 'launching' && state !== 'running') return false;
    transition(this.#d.db, 'attempt', id, to, set);
    return true;
  }

  #finish(id: string, to: AttemptState, set: Record<string, string | number | null>): void {
    transition(this.#d.db, 'attempt', id, to, { finished_at: this.#d.clock.now(), ...set });
  }

  #settleBatch(batchId: string): void {
    const { db, clock } = this.#d;
    const batch = db.prepare('SELECT * FROM replay_batches WHERE id = ?').get(batchId) as BatchRow;
    const open = this.#attempts(batchId).some((a) => ['queued', 'launching', 'running'].includes(a.state));
    if (batch.state === 'open' && !open) transition(db, 'batch', batchId, 'completed', { finished_at: clock.now() });
  }
}

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** For a race with something that does not know of the signal. */
export function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const stop = () => reject(new Error('aborted'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

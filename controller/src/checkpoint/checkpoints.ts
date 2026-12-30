import type { CheckpointRequest, CheckpointResponse } from '@midstep/contract';
import type { Limits } from '../config.ts';
import type { Db } from '../db/open.ts';
import { audit, measure, newId, transition, type Clock } from '../domain/core.ts';
import type { Operations } from '../domain/operations.ts';
import type { Resources } from '../domain/resources.ts';
import type { BarrierRow, JobRow, StepRow } from '../domain/rows.ts';
import type { Ledger } from '../queue/ledger.ts';
import type { Shares } from '../queue/shares.ts';
import type { Retention } from '../retention/retention.ts';
import { ProviderError, providerCode, type VirtaxPort } from '../virtax/port.ts';

const hold = (reason: string): CheckpointResponse => ({ verdict: 'hold', reason });
const CAPTURE_TRIES = 3;
/** How long a step waits for the place of a deleted point. With the wait for a point it stays below the shell's own limit of a minute. */
const ROOM_MS = 10_000;

/**
 * The barrier between a CI step and the machine it runs in.
 *
 * A point holds the step's shell in the middle of asking permission to run. Every machine later started from that
 * point wakes up mid-question, so the answer has to depend on who is asking, not on what they ask:
 *
 *  - who is asking comes from the worker (WhoIs), through the broker, and from the role written when the machine was
 *    made. Anything that is not a live original is told to hold, for ever;
 *  - the original is released only by a poll that arrives after the point became ready. The shell is sequential, so
 *    that poll proves it was still blocked when the memory was frozen. That poll is what makes a point usable.
 */
export class Checkpoints {
  readonly #db: Db;
  readonly #port: VirtaxPort;
  readonly #ops: Operations;
  readonly #resources: Resources;
  readonly #retention: Retention;
  readonly #ledger: Ledger;
  readonly #shares: Shares;
  readonly #clock: Clock;
  readonly #limits: Limits;
  readonly #inFlight = new Map<string, Promise<void>>();

  constructor(deps: {
    db: Db;
    port: VirtaxPort;
    ops: Operations;
    resources: Resources;
    retention: Retention;
    ledger: Ledger;
    shares: Shares;
    clock: Clock;
    limits: Limits;
  }) {
    this.#db = deps.db;
    this.#port = deps.port;
    this.#ops = deps.ops;
    this.#resources = deps.resources;
    this.#retention = deps.retention;
    this.#ledger = deps.ledger;
    this.#shares = deps.shares;
    this.#clock = deps.clock;
    this.#limits = deps.limits;
  }

  handle(request: CheckpointRequest): CheckpointResponse {
    const identity = this.#identify(request);
    if ('verdict' in identity) return identity;
    return this.#db.transaction(() => this.#dispatch(request, identity.job)).immediate();
  }

  /** Whether a caller is a live original at all. Used for hints that carry no barrier. */
  isOriginal(machine: string, labelRole: string | undefined): boolean {
    const row = this.#resources.roleOfMachine(machine);
    return row?.role === 'original' && row.state === 'live' && (labelRole === undefined || labelRole === 'original');
  }

  #dispatch(request: CheckpointRequest, job: JobRow): CheckpointResponse {
    switch (request.op) {
      case 'register':
        return this.#register(job, request);
      case 'finish':
        return this.#finish(job, request);
      case 'arm':
      case 'poll':
      case 'abandon': {
        const barrier = this.#db.prepare('SELECT * FROM barriers WHERE id = ?').get(request.barrier) as BarrierRow | undefined;
        if (barrier?.machine_id !== request.machine || barrier.nonce !== request.nonce || barrier.job_id !== job.id) {
          return hold('barrier_mismatch');
        }
        if (request.op === 'arm') return this.#arm(job, barrier);
        if (request.op === 'poll') return this.#poll(job, barrier);
        return this.#abandon(barrier);
      }
    }
  }

  /** Decides who is asking from what we wrote when the machine was made. Doubt means hold. */
  #identify(request: CheckpointRequest): { job: JobRow } | CheckpointResponse {
    const machine = this.#resources.roleOfMachine(request.machine);
    const refuse = (reason: string): CheckpointResponse => {
      audit(this.#db, this.#clock, {
        actor: `machine:${request.machine}`,
        action: `barrier.${request.op}`,
        target: 'barrier' in request ? request.barrier : `ordinal:${request.ordinal}`,
        outcome: 'denied',
        detail: reason,
      });
      return hold(reason);
    };
    if (machine === null) return refuse('unknown_machine');
    if (machine.role !== 'original' || (request.labelRole !== undefined && request.labelRole !== 'original')) return refuse('not_original');
    if (machine.state !== 'live') return refuse('machine_retired');
    const job = this.#db.prepare('SELECT * FROM jobs WHERE machine_id = ?').get(request.machine) as JobRow | undefined;
    if (job === undefined) return refuse('no_job');
    // GitHub says which job a runner took in its in_progress event. Until then the assignment is only a guess.
    if (job.state === 'provisioning') return { verdict: 'wait', reason: 'assignment_unconfirmed' };
    if (job.state !== 'running') return refuse('job_not_running');
    if (request.op === 'register' && request.runId !== undefined && job.github_run_id !== null && request.runId !== job.github_run_id) {
      return refuse('run_mismatch');
    }
    return { job };
  }

  #register(job: JobRow, request: Extract<CheckpointRequest, { op: 'register' }>): CheckpointResponse {
    const now = this.#clock.now();
    let step = this.#step(job.id, request.ordinal);
    if (step === undefined) {
      if (request.kind === 'failure') return { verdict: 'uncaptured', reason: 'step_not_registered' };
      const id = newId('step');
      this.#db
        .prepare(
          `INSERT INTO steps (id, job_id, ordinal, kind, coverage, script_sha256, shim_version, nonce, state)
           VALUES (?, ?, ?, 'run', 'observed', ?, ?, ?, 'blocked')`,
        )
        .run(id, job.id, request.ordinal, request.scriptSha256, request.shimVersion, request.nonce);
      step = this.#step(job.id, request.ordinal)!;
    }
    if (step.nonce !== request.nonce) return { verdict: 'uncaptured', reason: 'ordinal_reused' };

    const existing = this.#db.prepare('SELECT * FROM barriers WHERE step_id = ? AND kind = ?').get(step.id, request.kind) as
      BarrierRow | undefined;
    if (existing !== undefined) return { verdict: 'registered', barrier: existing.id };

    const skipped =
      job.effective_mode === 'disabled'
        ? 'mode_disabled'
        : job.effective_mode === 'failure-only' && request.kind === 'pre'
          ? 'mode_failure_only'
          : request.kind === 'failure' && step.state !== 'failed'
            ? 'step_did_not_fail'
            : null;
    if (skipped !== null) {
      if (request.kind === 'pre') this.#start(step.id, now);
      return { verdict: 'uncaptured', reason: skipped };
    }
    const id = newId('bar');
    this.#db
      .prepare(
        `INSERT INTO barriers (id, job_id, step_id, kind, machine_id, nonce, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'registered', ?)`,
      )
      .run(id, job.id, step.id, request.kind, request.machine, request.nonce, now);
    return { verdict: 'registered', barrier: id };
  }

  /** From here the shell will not go on without being told to, so the machine may be captured. */
  #arm(job: JobRow, barrier: BarrierRow): CheckpointResponse {
    if (barrier.state !== 'registered') return this.#poll(job, barrier);
    const now = this.#clock.now();
    // A before-point never takes the last place: the step it precedes may fail, and that is the point worth having.
    const needed = barrier.kind === 'pre' ? 2 : 1;
    const missing = this.#ledger.livePoints() + needed - this.#limits.points;
    // A guest's repository has a share of its own, and room for it only comes from what it has itself.
    const own = this.#shares.ofGuests(job.repo_id)
      ? { repoId: job.repo_id, places: this.#ledger.livePoints(job.repo_id) + needed - this.#shares.pointsOfGuest }
      : null;
    if (missing > 0 || (own !== null && own.places > 0)) {
      if (this.#retention.makeRoom(missing, own) && now - barrier.created_at <= ROOM_MS) return { verdict: 'wait' };
      this.#settleUncaptured(barrier, 'point_cap');
      return { verdict: 'uncaptured', reason: 'point_cap' };
    }
    const point = newId('pt');
    this.#db
      .prepare(`INSERT INTO points (id, job_id, step_id, role, state, source_machine, requested_at) VALUES (?, ?, ?, ?, 'requested', ?, ?)`)
      .run(point, job.id, barrier.step_id, barrier.kind, barrier.machine_id, now);
    transition(this.#db, 'barrier', barrier.id, 'armed', { armed_at: now, point_id: point });
    return { verdict: 'wait' };
  }

  #poll(job: JobRow, barrier: BarrierRow): CheckpointResponse {
    const now = this.#clock.now();
    switch (barrier.state) {
      // The shell polls only after it has armed, so it is waiting: for room, or because its `arm` never got here.
      case 'registered':
        return this.#arm(job, barrier);
      case 'armed':
        if (now - (barrier.armed_at ?? now) > this.#limits.captureDeadlineMs) {
          this.#settleUncaptured(barrier, 'capture_deadline');
          return { verdict: 'uncaptured', reason: 'capture_deadline' };
        }
        return { verdict: 'wait' };
      case 'releasable':
        transition(this.#db, 'barrier', barrier.id, 'released', { settled_at: now });
        this.#db.prepare('UPDATE points SET barrier_confirmed = 1 WHERE id = ?').run(barrier.point_id);
        if (barrier.point_id !== null) {
          measure(this.#db, this.#clock, { metric: 'step_held_ms', subject: barrier.point_id, value: now - barrier.created_at });
        }
        if (barrier.kind === 'pre') this.#start(barrier.step_id, now);
        return { verdict: 'release' };
      case 'released':
        return { verdict: 'release' };
      case 'uncaptured':
        return { verdict: 'uncaptured', reason: barrier.reason ?? 'capture_failed' };
      case 'abandoned':
        return { verdict: 'uncaptured', reason: 'abandoned' };
    }
  }

  #abandon(barrier: BarrierRow): CheckpointResponse {
    if (['registered', 'armed', 'releasable'].includes(barrier.state)) {
      transition(this.#db, 'barrier', barrier.id, 'abandoned', { settled_at: this.#clock.now(), reason: 'shim_gave_up' });
      if (barrier.kind === 'pre') this.#start(barrier.step_id, this.#clock.now());
    }
    return { verdict: 'ok' };
  }

  #finish(job: JobRow, request: Extract<CheckpointRequest, { op: 'finish' }>): CheckpointResponse {
    const step = this.#step(job.id, request.ordinal);
    if (step === undefined || step.nonce !== request.nonce) return { verdict: 'ok', reason: 'step_not_registered' };
    // The step ran, so whatever the barrier still says, the shell is past it. A point it left behind is not trusted.
    const open = this.#db
      .prepare(`SELECT * FROM barriers WHERE step_id = ? AND kind = 'pre' AND state IN ('registered', 'armed', 'releasable')`)
      .get(step.id) as BarrierRow | undefined;
    if (open !== undefined) this.#abandon(open);
    const current = this.#step(job.id, request.ordinal)!;
    if (current.state === 'blocked') this.#start(step.id, this.#clock.now());
    if (current.state === 'running' || current.state === 'blocked') {
      transition(this.#db, 'step', step.id, request.exitCode === 0 ? 'passed' : 'failed', {
        exit_code: request.exitCode,
        duration_ms: request.durationMs,
        finished_at: this.#clock.now(),
      });
    }
    return { verdict: 'ok' };
  }

  #start(stepId: string, now: number): void {
    const { state } = this.#db.prepare('SELECT state FROM steps WHERE id = ?').get(stepId) as { state: string };
    if (state === 'blocked') transition(this.#db, 'step', stepId, 'running', { started_at: now });
  }

  #step(jobId: string, ordinal: number): StepRow | undefined {
    return this.#db.prepare(`SELECT * FROM steps WHERE job_id = ? AND coverage = 'observed' AND ordinal = ?`).get(jobId, ordinal) as
      StepRow | undefined;
  }

  #settleUncaptured(barrier: BarrierRow, reason: string): void {
    const now = this.#clock.now();
    transition(this.#db, 'barrier', barrier.id, 'uncaptured', { settled_at: now, reason });
    if (barrier.point_id !== null) {
      const { state } = this.#db.prepare('SELECT state FROM points WHERE id = ?').get(barrier.point_id) as { state: string };
      if (state === 'requested' || state === 'capturing') transition(this.#db, 'point', barrier.point_id, 'failed', { reason });
    }
    if (barrier.kind === 'pre') this.#start(barrier.step_id, now);
  }

  /** Starts a capture for every armed barrier that does not have one running. After a restart this resumes them. */
  startCaptures(): void {
    for (const barrier of this.#db.prepare(`SELECT * FROM barriers WHERE state = 'armed'`).all() as BarrierRow[]) {
      if (this.#inFlight.has(barrier.id)) continue;
      const work = this.#capture(barrier).finally(() => this.#inFlight.delete(barrier.id));
      this.#inFlight.set(barrier.id, work);
    }
  }

  async idle(): Promise<void> {
    await Promise.all(this.#inFlight.values());
  }

  async #capture(barrier: BarrierRow): Promise<void> {
    const pointId = barrier.point_id;
    if (pointId === null) return;
    const armed = barrier.armed_at ?? this.#clock.now();
    const left = Math.max(1, armed + this.#limits.captureDeadlineMs - this.#clock.now());
    const signal = AbortSignal.timeout(left);
    const began = this.#clock.monotonic();
    try {
      const providerId = await this.#request(barrier, pointId);
      const acceptMs = Math.round(this.#clock.monotonic() - began);
      const { state } = this.#db.prepare('SELECT state FROM points WHERE id = ?').get(pointId) as { state: string };
      if (state === 'requested') transition(this.#db, 'point', pointId, 'capturing', { provider_id: providerId, accept_ms: acceptMs });
      const facts = await this.#port.untilPointReady(providerId, signal);
      if (facts.failed !== null || !facts.ready || facts.machine !== barrier.machine_id) {
        throw new ProviderError('point_failed', 'point-failed', 'the point cannot be used');
      }
      const readyMs = Math.round(this.#clock.monotonic() - began);
      this.#db
        .transaction(() => {
          const now = this.#row(barrier.id);
          // The shell may have given up while this was running. Then the point stays, unconfirmed, for retention to remove.
          transition(this.#db, 'point', pointId, 'ready', { ready_at: this.#clock.now(), ready_ms: readyMs });
          if (now.state === 'armed') transition(this.#db, 'barrier', barrier.id, 'releasable');
        })
        .immediate();
      measure(this.#db, this.#clock, { metric: 'capture_accept_ms', subject: pointId, value: acceptMs });
      measure(this.#db, this.#clock, { metric: 'capture_ready_ms', subject: pointId, value: readyMs });
    } catch (error) {
      const code = signal.aborted ? 'capture_deadline' : providerCode(error);
      measure(this.#db, this.#clock, { metric: 'capture_ready_ms', subject: pointId, failure: code });
      this.#db
        .transaction(() => {
          const now = this.#row(barrier.id);
          if (now.state === 'armed') this.#settleUncaptured(now, code);
          else {
            const { state } = this.#db.prepare('SELECT state FROM points WHERE id = ?').get(pointId) as { state: string };
            if (state === 'requested' || state === 'capturing') transition(this.#db, 'point', pointId, 'failed', { reason: code });
          }
        })
        .immediate();
    }
  }

  /** A capture can be refused for a moment while a disk is between two owners. Upstream says to ask again. */
  async #request(barrier: BarrierRow, pointId: string): Promise<string> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#ops.create(
          { key: `point:${pointId}:${attempt}`, kind: 'point', role: 'original', holder: barrier.job_id, name: `midstep-${pointId}` },
          (tag) => this.#port.capture({ ...tag, machine: barrier.machine_id }),
        );
      } catch (error) {
        if (!(error instanceof ProviderError && error.kind === 'conflict') || attempt >= CAPTURE_TRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  }

  #row(id: string): BarrierRow {
    return this.#db.prepare('SELECT * FROM barriers WHERE id = ?').get(id) as BarrierRow;
  }
}

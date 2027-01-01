import { randomUUID } from 'node:crypto';
import type { CheckpointRequest, CheckpointResponse } from '@midstep/contract';
import type { Config } from './config.ts';
import type { Db } from './db/open.ts';
import { Capabilities } from './domain/capabilities.ts';
import type { Clock } from './domain/core.ts';
import { Operations } from './domain/operations.ts';
import { Resources } from './domain/resources.ts';
import type { AttemptRow, SessionRow } from './domain/rows.ts';
import { Checkpoints } from './checkpoint/checkpoints.ts';
import { Checks } from './github/checks.ts';
import type { GitHubApi } from './github/client.ts';
import { Deliveries } from './github/deliveries.ts';
import { Jobs } from './queue/jobs.ts';
import { Onset, type OnsetOptions } from './onset/onset.ts';
import { Ledger, type Purpose } from './queue/ledger.ts';
import { Shares } from './queue/shares.ts';
import { Forks } from './replay/forks.ts';
import { Inspections } from './replay/inspect.ts';
import { Replays } from './replay/replays.ts';
import { Visitors } from './replay/visitors.ts';
import { Retention } from './retention/retention.ts';
import type { VirtaxPort } from './virtax/port.ts';

export interface Log {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
  error(data: object, message: string): void;
}
export const silentLog: Log = { info: () => {}, warn: () => {}, error: () => {} };

const LEADER_MS = 15_000;
const RECONCILE_MS = 60_000;
/** Work that can take long, and that a round starts but does not wait for. */
type Lane = 'github' | 'checks' | 'sweep';

/** Builds every part of the controller once and drives them. The cluster and GitHub come in from outside. */
export class Runtime {
  readonly db: Db;
  readonly config: Config;
  readonly clock: Clock;
  readonly port: VirtaxPort;
  readonly github: GitHubApi | null;
  readonly capabilities: Capabilities;
  readonly ledger: Ledger;
  readonly resources: Resources;
  readonly ops: Operations;
  readonly retention: Retention;
  readonly checkpoints: Checkpoints;
  readonly forks: Forks;
  readonly replays: Replays;
  readonly inspections: Inspections;
  readonly visitors: Visitors;
  readonly onset: Onset;
  readonly jobs: Jobs;
  readonly deliveries: Deliveries;
  readonly checks: Checks;
  readonly #log: Log;
  readonly #owner = randomUUID();
  #timers: NodeJS.Timeout[] = [];
  #ticking: Promise<void> | null = null;
  readonly #lanes = new Map<Lane, Promise<void>>();
  #lastReconcile = 0;
  #lastAsked = 0;
  #recovered = false;
  #nudged = false;
  #stopping = false;

  constructor(deps: { db: Db; config: Config; clock: Clock; port: VirtaxPort; github: GitHubApi | null; log?: Log; onset?: OnsetOptions }) {
    const { db, config, clock, port, github } = deps;
    const { limits } = config;
    this.db = db;
    this.config = config;
    this.clock = clock;
    this.port = port;
    this.github = github;
    this.#log = deps.log ?? silentLog;
    this.capabilities = new Capabilities(db, port, clock, config);
    this.ledger = new Ledger(db, clock, limits);
    this.resources = new Resources(db, port, clock);
    this.ops = new Operations(db, port, clock, this.#owner);
    this.retention = new Retention(db, this.resources, clock, config.liveJob);
    this.forks = new Forks(port, this.ops, this.resources);
    const shares = new Shares(db, config);
    const shared = { db, port, clock, limits, shares, ledger: this.ledger, resources: this.resources, retention: this.retention };
    this.checkpoints = new Checkpoints({ ...shared, ops: this.ops });
    this.replays = new Replays({ ...shared, forks: this.forks, capabilities: this.capabilities });
    this.inspections = new Inspections({ ...shared, forks: this.forks, capabilities: this.capabilities });
    this.onset = new Onset({
      ...shared,
      ops: this.ops,
      forks: this.forks,
      capabilities: this.capabilities,
      options: deps.onset ?? {},
    });
    this.visitors = new Visitors({
      db,
      clock,
      capabilities: this.capabilities,
      inspections: this.inspections,
      replays: this.replays,
      liveJob: config.liveJob,
    });
    this.jobs = new Jobs({ ...shared, ops: this.ops, capabilities: this.capabilities, github, config });
    this.deliveries = new Deliveries({ db, clock, jobs: this.jobs, replays: this.replays, github, config });
    this.checks = new Checks({ db, clock, github, publicOrigin: config.publicOrigin });
  }

  /** One round of everything. Each part keeps its own state, so a part that throws does not stop the others. */
  async tick(): Promise<void> {
    if (!this.#lead()) {
      this.#stepDown();
      return;
    }
    if (!this.#recovered) {
      await this.#part('recover', () => this.#recover());
      this.#recovered = true;
    }
    this.#beside('github', () => this.#askGitHub());
    if (this.port.connected) {
      if (this.clock.now() - this.#lastReconcile >= RECONCILE_MS) {
        this.#lastReconcile = this.clock.now();
        await this.#part('capabilities', () => this.capabilities.refresh());
        await this.#part('operations', () => this.ops.recover());
        await this.#part('inventory', () => this.resources.reconcile());
      }
      await this.#part('captures', () => this.checkpoints.startCaptures());
    }
    await this.#part('jobs', () => this.jobs.startQueued());
    if (!this.#stopping) {
      await this.#part('replays', () => this.replays.startQueued());
      await this.#part('sessions', () => this.inspections.startQueued());
      // The last in the round, because it takes only what nobody else wants.
      await this.#part('onset', () => this.onset.startQueued());
    }
    await this.#part('retention', () => this.retention.apply());
    // A machine takes seconds to stop, and nothing else in a round has to wait for that.
    if (this.port.connected) this.#beside('sweep', () => this.#part('sweep', () => this.#sweep()));
    await this.#part('retention', () => this.retention.close());
    await this.#part('settle', () => this.inspections.settle((holder) => this.resources.settled(holder)));
    await this.#part('reservations', () => this.#releaseReservations());
    this.#beside('checks', () => this.#part('checks', () => this.checks.publish()));
    await this.#part('housekeeping', () => this.#housekeeping());
  }

  /** GitHub can take many seconds to answer, or not answer at all. Captures, copies and the lock do not wait for it. */
  async #askGitHub(): Promise<void> {
    await this.#part('deliveries', () => this.deliveries.process());
    // What GitHub said about a job while nobody listened here comes before our own time limits.
    await this.#part('expire', () => this.jobs.expire());
    if (this.#stopping) return;
    // A job that has just come need not wait for the next round.
    await this.#part('jobs', () => this.jobs.startQueued());
    if (!this.port.connected) return;
    if (this.clock.now() - this.#lastAsked >= RECONCILE_MS) {
      this.#lastAsked = this.clock.now();
      await this.#part('github', () => this.jobs.reconcile());
      // What GitHub says about a job comes before what its stopped machine seems to say.
      await this.#part('lost', () => this.jobs.endLost());
    }
    if (this.#nudged) {
      this.#nudged = false;
      await this.#part('github', () => this.jobs.reconcile(0));
    }
  }

  /**
   * Answers the shell of a step. From the moment it has armed, the step stands still, so its capture starts here. The next
   * round would do it too, but only after everything else that round is waiting for.
   */
  checkpoint(request: CheckpointRequest): CheckpointResponse {
    const answer = this.checkpoints.handle(request);
    if (answer.verdict === 'wait' && this.port.connected && this.#recovered && !this.#stopping && this.#leads()) {
      this.checkpoints.startCaptures();
    }
    return answer;
  }

  /** A runner says its job began or ended. That is only a hint, so GitHub is asked; the runner is not believed. */
  nudge(): void {
    this.#nudged = true;
  }

  /** The lock is renewed on a timer of its own, so that a slow round does not lose it. */
  start(intervalMs = 500, renewMs = LEADER_MS / 3): void {
    const round = () => {
      if (this.#ticking !== null || this.#stopping) return;
      this.#ticking = this.tick()
        .catch((error: unknown) => this.#log.error({ error: name(error) }, 'a scheduler round failed'))
        .finally(() => {
          this.#ticking = null;
        });
    };
    round();
    this.#timers = [setInterval(round, intervalMs), setInterval(() => this.#renew(), renewMs)];
  }

  /** Stops taking work, ends what this process was watching, and gives up the leader lock. Nothing is deleted here. */
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#ticking;
    this.replays.abortAll();
    this.inspections.abortAll();
    this.onset.abortAll();
    await this.idle();
    for (const timer of this.#timers) clearInterval(timer);
    this.db.prepare('DELETE FROM leader WHERE owner = ?').run(this.#owner);
  }

  /** Waits for the work already started. */
  async idle(): Promise<void> {
    // GitHub's lane goes first, because it can start a job.
    await this.#lanes.get('github');
    const parts = [this.jobs, this.checkpoints, this.replays, this.inspections, this.onset];
    await Promise.all([...parts.map((part) => part.idle()), ...this.#lanes.values()]);
  }

  /** Starts work next to the round, unless the last of its kind still goes on. */
  #beside(lane: Lane, work: () => Promise<void>): void {
    if (this.#lanes.has(lane)) return;
    this.#lanes.set(
      lane,
      work().finally(() => this.#lanes.delete(lane)),
    );
  }

  async #sweep(): Promise<void> {
    for (const thing of await this.resources.sweep()) {
      this.#log.warn(thing, 'something on the cluster cannot be deleted; it is tried again every few minutes');
    }
  }

  /** Whether this process still holds the lock that it took in its last round. */
  #leads(): boolean {
    return this.db.prepare('SELECT 1 FROM leader WHERE owner = ? AND expires_at > ?').get(this.#owner, this.clock.now()) !== undefined;
  }

  #lead(): boolean {
    const now = this.clock.now();
    const result = this.db
      .prepare(
        `INSERT INTO leader (id, owner, expires_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE leader.owner = excluded.owner OR leader.expires_at <= ?`,
      )
      .run(this.#owner, now + LEADER_MS, now);
    return result.changes === 1;
  }

  /** Keeps the lock while it is ours. One that somebody else has taken is not taken back here. */
  #renew(): void {
    this.db.prepare('UPDATE leader SET expires_at = ? WHERE owner = ?').run(this.clock.now() + LEADER_MS, this.#owner);
  }

  /** This process stood still for so long that another one took the lock. What it was doing is now for that one to settle. */
  #stepDown(): void {
    if (!this.#recovered) return;
    this.#recovered = false;
    this.#log.warn({}, 'another controller holds the lock, so this one has stopped working');
    this.replays.abortAll();
    this.inspections.abortAll();
    this.onset.abortAll();
  }

  /** What the last process left half done. Runs once, before any new work, and only by the leader. */
  async #recover(): Promise<void> {
    this.#lastReconcile = 0;
    this.#lastAsked = 0;
    this.jobs.recover();
    this.replays.recover();
    this.inspections.recover();
    this.onset.recover();
    await this.capabilities.refresh();
  }

  /** Room is given back when the work is over and its machine is really gone, not when we asked for it to go. */
  #releaseReservations(): void {
    const rows = this.db.prepare('SELECT holder, purpose, expires_at FROM reservations WHERE released_at IS NULL').all() as {
      holder: string;
      purpose: Purpose;
      expires_at: number;
    }[];
    for (const row of rows) {
      if (this.#busy(row.holder, row.purpose)) {
        if (row.expires_at > this.clock.now()) continue;
        this.#log.warn({ purpose: row.purpose }, 'a reservation outlived its lease');
      }
      this.resources.releaseHolder(row.holder);
      if (this.resources.settled(row.holder)) this.ledger.release(row.holder);
    }
  }

  #busy(holder: string, purpose: Purpose): boolean {
    switch (purpose) {
      case 'original':
        return this.jobs.isActive(holder);
      case 'replay': {
        // The runs of a search for a moment are copies that run a step too, and have the same purpose in the ledger.
        if (this.replays.isActive(holder) || this.onset.holds(holder)) return true;
        const row = this.db.prepare('SELECT state FROM replay_attempts WHERE id = ?').get(holder) as Pick<AttemptRow, 'state'> | undefined;
        return row !== undefined && ['queued', 'launching', 'running'].includes(row.state);
      }
      case 'inspection': {
        if (this.inspections.isActive(holder)) return true;
        const row = this.db.prepare('SELECT state FROM inspection_sessions WHERE id = ?').get(holder) as
          Pick<SessionRow, 'state'> | undefined;
        return row !== undefined && ['queued', 'opening', 'ready'].includes(row.state);
      }
      // The driver gives its own back. If it dies, the lease runs out.
      case 'driver':
        return true;
    }
  }

  #housekeeping(): void {
    const now = this.clock.now();
    this.db.prepare('DELETE FROM broker_nonces WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM login_attempts WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM terminal_tickets WHERE expires_at <= ?').run(now - 60_000);
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
  }

  /** One piece of work. It is left out if the lock was lost while the piece before it was waiting for something. */
  async #part(part: string, work: () => unknown): Promise<void> {
    try {
      if (!this.#leads()) return;
      await work();
    } catch (error) {
      this.#log.error({ part, error: name(error) }, 'part of a scheduler round failed');
    }
  }
}

/** Error names only. Provider and database messages can quote what a caller sent. */
const name = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

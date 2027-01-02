import type { AttemptState, OnsetVerdict } from '@midstep/contract';
import type { Limits } from '../config.ts';
import type { Db } from '../db/open.ts';
import type { Capabilities } from '../domain/capabilities.ts';
import { AppError, audit, newId, notFound, transition, type Clock } from '../domain/core.ts';
import type { Operations } from '../domain/operations.ts';
import type { Resources } from '../domain/resources.ts';
import type { OnsetCaptureRow, OnsetRow, OnsetRunRow, OnsetStop, PointRow } from '../domain/rows.ts';
import type { Ledger } from '../queue/ledger.ts';
import type { Shares } from '../queue/shares.ts';
import type { Forks } from '../replay/forks.ts';
import { rejectOnAbort } from '../replay/replays.ts';
import { unusable, type Retention } from '../retention/retention.ts';
import { ProviderError, providerCode, type VirtaxPort } from '../virtax/port.ts';
import { TrackedStep, type Look } from './guest.ts';
import { progressOf, THINNED } from './progress.ts';
import { differences, scene } from './scene.ts';
import { CAPTURES_MAX, CAPTURES_OF_A_MACHINE, conclude, finished, intervalFor, next, thinned } from './search.ts';

const LAUNCH_MS = 60_000;
/** With fewer captures than this there is nothing to search in. */
const CAPTURES_MIN = 3;
/** Places for points that stay free for each job that may run: the point of its last step, and both of the next. */
const POINTS_OF_A_JOB = 3;
const CAPTURE_MS = 45_000;
const CAPTURE_TRIES = 3;
/** The longest that one search may take. What holds it up then is not the step. */
const SEARCH_MS = 3 * 3_600_000;
const WAIT_SECONDS = 5;
const OPEN: readonly AttemptState[] = ['launching', 'running'];

export interface OnsetRequest {
  readonly jobId: string;
  readonly stepId: string;
  readonly actor: string;
  readonly key: string;
  readonly copies: number;
  /** For the two ends of the answer, as long as they do not differ clearly. Never fewer than `copies`. */
  readonly copiesMax: number;
  readonly recordings: number;
  /** How often the recorded run is captured. Null: as the time that the step took suggests. */
  readonly intervalMs: number | null;
  readonly settle: 'guest' | 'none';
  readonly stop: OnsetStop;
}

/** What the driver sets, and a controller does not. */
export interface OnsetOptions {
  /** How time goes by between two captures. A pretend machine has a time of its own. */
  readonly pause?: (ms: number) => Promise<void>;
  /** Called with the machine of a failed recording before it is removed. What it finds is for the caller alone. */
  readonly recorded?: (machine: string, runId: string) => Promise<void>;
  /** There are no jobs to keep a place for. */
  readonly alone?: boolean;
}

interface Deps {
  db: Db;
  port: VirtaxPort;
  ops: Operations;
  forks: Forks;
  ledger: Ledger;
  shares: Shares;
  resources: Resources;
  retention: Retention;
  capabilities: Capabilities;
  clock: Clock;
  limits: Limits;
  options: OnsetOptions;
}

/**
 * Finds the moment from which a flaky step could not pass any more. It runs the step in a copy and captures that copy again
 * and again until one such run fails. Copies of the captures then run to their end, and how many of them still pass tells
 * on which side of the moment a capture is.
 *
 * A round looks at what the database says and starts what is missing, so nothing has to be remembered here. After a restart
 * the runs that were going on are lost, and the search goes on without them. There is one search at a time, and it takes a
 * machine only when nobody else waits for one.
 */
export class Onset {
  readonly #d: Deps;
  readonly #pause: (ms: number) => Promise<void>;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(deps: Deps) {
    this.#d = deps;
    this.#pause = deps.options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** The owner's request. Repeating it with the same key gives the same search. */
  request(input: OnsetRequest): string {
    const { db, clock, capabilities, limits } = this.#d;
    capabilities.require('replay');
    const copiesMax = Math.max(input.copies, input.copiesMax);
    return db
      .transaction((): string => {
        const before = db.prepare('SELECT * FROM onset_searches WHERE actor_id = ? AND idempotency_key = ?').get(input.actor, input.key) as
          OnsetRow | undefined;
        if (before !== undefined) {
          const same =
            before.step_id === input.stepId &&
            before.copies === input.copies &&
            before.copies_max === copiesMax &&
            before.settle === input.settle;
          if (!same) throw new AppError(409, 'idempotency_mismatch', 'This key was already used for a different search.');
          return before.id;
        }
        const point = db
          .prepare(`SELECT * FROM points WHERE step_id = ? AND job_id = ? AND role = 'pre'`)
          .get(input.stepId, input.jobId) as PointRow | undefined;
        if (point === undefined) {
          throw new AppError(409, 'no_before_point', 'This step has no before-point, so it cannot be run again.');
        }
        const blocked = unusable(point, clock.now());
        if (blocked !== null) throw new AppError(409, blocked.code, blocked.message);
        const { duration_ms: took } = db.prepare('SELECT duration_ms FROM steps WHERE id = ?').get(input.stepId) as {
          duration_ms: number | null;
        };
        if (took !== null && took > limits.replayTimeoutMs) {
          throw new AppError(409, 'step_too_long', 'This step took longer than a copy may run here, so no run of it could be recorded.');
        }
        // Each search takes many machines one after the other. One that waits is enough for a repository.
        const open = db
          .prepare(
            `SELECT 1 FROM onset_searches s JOIN jobs j ON j.id = s.job_id WHERE s.state IN ('queued', 'recording', 'searching')
             AND j.repo_id = (SELECT repo_id FROM jobs WHERE id = ?)`,
          )
          .get(input.jobId);
        if (open !== undefined)
          throw new AppError(429, 'queue_full', 'A search for a moment is already going on for this repository.', true);
        const id = newId('ons');
        db.prepare(
          `INSERT INTO onset_searches (id, job_id, step_id, point_id, actor_id, idempotency_key, copies, copies_max, max_recordings, interval_ms,
                                       settle, settle_stop, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        ).run(
          id,
          input.jobId,
          input.stepId,
          point.id,
          input.actor,
          input.key,
          input.copies,
          copiesMax,
          input.recordings,
          input.intervalMs,
          input.settle,
          input.stop,
          clock.now(),
        );
        audit(db, clock, { actor: input.actor, action: 'onset.request', target: id, outcome: 'allowed', detail: `n=${input.copies}` });
        return id;
      })
      .immediate();
  }

  cancel(searchId: string, actor: string): void {
    const { db, clock } = this.#d;
    const search = this.#search(searchId);
    if (!['queued', 'recording', 'searching'].includes(search.state)) return;
    this.#end(search, 'canceled', { error_code: 'canceled_by_owner' });
    audit(db, clock, { actor, action: 'onset.cancel', target: searchId, outcome: 'allowed' });
  }

  /** Starts what the search that is going on needs next, as far as there is room. */
  startQueued(): void {
    const { db, clock, shares, ledger, limits } = this.#d;
    this.#tidy();
    const active = db.prepare(`SELECT * FROM onset_searches WHERE state IN ('recording', 'searching') ORDER BY started_at`).get() as
      OnsetRow | undefined;
    if (active !== undefined) {
      this.#advance(active);
      return;
    }
    const waiting = db
      .prepare(`SELECT s.*, j.repo_id FROM onset_searches s JOIN jobs j ON j.id = s.job_id WHERE s.state = 'queued' ORDER BY s.created_at`)
      .all() as (OnsetRow & { repo_id: string })[];
    for (const search of shares.inTurn(waiting)) {
      if (clock.now() - Math.max(search.created_at, ledger.standingSince()) > limits.queueTtlMs) {
        this.#end(search, 'failed', { error_code: 'queue_timeout' });
        continue;
      }
      if (this.#room(search) < CAPTURES_MIN) continue;
      try {
        // Held for the whole search, so that no run of it finds the point gone.
        this.#d.retention.lease(search.point_id, search.id, SEARCH_MS + LAUNCH_MS);
      } catch (error) {
        this.#end(search, 'failed', { error_code: error instanceof AppError ? error.code : 'internal_error' });
        continue;
      }
      transition(db, 'onset', search.id, 'recording', { started_at: clock.now() });
      this.#advance(this.#search(search.id));
      return;
    }
  }

  isActive(runId: string): boolean {
    return this.#running.has(runId);
  }

  /** Whether a place in the ledger is held for a run of ours that still goes on. */
  holds(runId: string): boolean {
    const row = this.#d.db.prepare('SELECT state FROM onset_runs WHERE id = ?').get(runId) as Pick<OnsetRunRow, 'state'> | undefined;
    return this.isActive(runId) || (row !== undefined && OPEN.includes(row.state));
  }

  async idle(): Promise<void> {
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  abortAll(): void {
    for (const { abort } of this.#running.values()) abort.abort();
  }

  /** After a restart nobody is watching the runs of the last process. The next round starts others in their place. */
  recover(): void {
    for (const run of this.#d.db.prepare(`SELECT * FROM onset_runs WHERE state IN ('launching', 'running')`).all() as OnsetRunRow[]) {
      this.#settleRun(run.id, 'infra_failed', { error_code: 'controller_restarted' });
      this.#d.forks.close(run.id);
    }
  }

  #advance(given: OnsetRow): void {
    const { db, clock } = this.#d;
    let search = given;
    if (clock.now() - (search.started_at ?? search.created_at) > SEARCH_MS) {
      this.#end(search, 'failed', { error_code: 'search_timeout' });
      return;
    }
    if (search.state === 'recording' && search.recording_id !== null) {
      transition(db, 'onset', search.id, 'searching');
      search = this.#search(search.id);
    }
    for (;;) {
      const progress = progressOf(db, search);
      for (const id of finished(progress)) this.#giveBack(id);
      const step = next(progress);
      if (step.do === 'wait') return;
      if (step.do === 'end') {
        if (!this.#runs(search.id).some(({ state }) => OPEN.includes(state))) this.#conclude(search, conclude(progress));
        return;
      }
      if (step.do === 'record') {
        // The places of the last run are free again in a moment. With what is left now this one would be seen too rarely.
        if (this.#leaving(search.id)) return;
        const captures = this.#room(search);
        if (captures < CAPTURES_MIN || !this.#start(search, 'recording', null, captures)) return;
      } else if (!this.#start(search, step.do === 'look' ? 'look' : step.of === null ? 'plain' : 'copy', step.of, 0)) return;
    }
  }

  /** False when there is no place for another machine now. */
  #start(search: OnsetRow, kind: OnsetRunRow['kind'], captureId: string | null, captures: number): boolean {
    const { db, clock, ledger, limits } = this.#d;
    if (!this.#mayStart()) return false;
    const id = newId('run');
    // A recorded run also stands still for its captures.
    const ttl = LAUNCH_MS + limits.replayTimeoutMs + (kind === 'recording' ? CAPTURES_OF_A_MACHINE * 5_000 : 0) + 120_000;
    const started = db
      .transaction((): boolean => {
        if (!ledger.reserve(id, 'replay', ttl).admitted) return false;
        const { n } = db.prepare('SELECT COUNT(*) AS n FROM onset_runs WHERE search_id = ?').get(search.id) as { n: number };
        db.prepare(
          `INSERT INTO onset_runs (id, search_id, kind, capture_id, ordinal, state, queued_at) VALUES (?, ?, ?, ?, ?, 'launching', ?)`,
        ).run(id, search.id, kind, captureId, n + 1, clock.now());
        return true;
      })
      .immediate();
    if (!started) return false;
    const abort = new AbortController();
    const done = this.#run(search, this.#runRow(id), captures, abort).finally(() => this.#running.delete(id));
    this.#running.set(id, { abort, done });
    return true;
  }

  /**
   * A search takes many machines, one after the other, for minutes. Everybody else who waits for one goes first, and a
   * place for a job stays free as long as none runs, so that no job ever has to wait for a copy of ours to end.
   */
  #mayStart(): boolean {
    const { db, ledger, limits, options } = this.#d;
    const { waiting } = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM jobs WHERE state = 'queued') + (SELECT COUNT(*) FROM replay_attempts WHERE state = 'queued')
              + (SELECT COUNT(*) FROM inspection_sessions WHERE state = 'queued') AS waiting`,
      )
      .get() as { waiting: number };
    if (waiting > 0) return false;
    const { machines, originals } = ledger.used();
    const kept = options.alone === true ? 0 : Math.max(0, limits.originals - originals);
    // Where there is one place in all, it would otherwise never be ours.
    return machines === 0 || machines + 1 + kept <= limits.machines;
  }

  /** How many captures there is room for now, without a place that a job may need. */
  #room(search: OnsetRow): number {
    const { db, ledger, shares, limits, options } = this.#d;
    const { repo_id: repo } = db.prepare('SELECT repo_id FROM jobs WHERE id = ?').get(search.job_id) as { repo_id: string };
    const kept = options.alone === true ? 0 : POINTS_OF_A_JOB * limits.originals;
    const all = limits.points - ledger.livePoints() - kept;
    const own = shares.ofGuests(repo) ? shares.pointsOfGuest - ledger.livePoints(repo) : all;
    return Math.min(CAPTURES_MAX, all, own);
  }

  async #run(search: OnsetRow, run: OnsetRunRow, captures: number, abort: AbortController): Promise<void> {
    const { clock, forks, limits } = this.#d;
    const began = clock.monotonic();
    const aborted = rejectOnAbort(abort.signal);
    aborted.catch(() => undefined);
    const until = <T>(work: Promise<T>): Promise<T> => Promise.race([work, aborted]);
    try {
      const launch = AbortSignal.any([abort.signal, AbortSignal.timeout(LAUNCH_MS)]);
      const source = this.#sourceOf(search, run);
      let ready: string | null = null;
      const prepare = async (id: string) => {
        // The step goes on from the first moment, so this cannot wait for anything else.
        const step = new TrackedStep(this.#d.port, id);
        if (run.kind === 'look') await until(step.hold());
        else if (search.settle === 'guest') ready = JSON.stringify(await until(step.settle(search.settle_stop)));
      };
      const carried = run.capture_id === null ? {} : { carriesStep: true, first: prepare };
      const { machine } = await forks.open(run.id, source, launch, carried);
      if (!this.#move(run.id, 'running', { launch_ms: Math.round(clock.monotonic() - began), settle_json: ready })) return;
      const step = new TrackedStep(this.#d.port, machine);

      if (run.kind === 'look') {
        const found = await until(step.scene());
        this.#move(run.id, 'passed', { scene_json: JSON.stringify(found), finished_at: clock.now() });
        return;
      }
      if (run.capture_id === null) {
        const { ordinal } = this.#d.db.prepare('SELECT ordinal FROM steps WHERE id = ?').get(search.step_id) as { ordinal: number };
        await until(step.install());
        const start = await until(step.start(ordinal, limits.replayTimeoutMs));
        if (run.kind === 'recording') await this.#record(search, run, step, machine, start, captures, abort.signal);
      }
      // The step ends by itself at its time limit, which is counted in the machine. This one is for a machine that is stuck.
      const deadline = AbortSignal.timeout(limits.replayTimeoutMs + 60_000);
      let look = await until(step.look());
      while (look.ended === null) {
        if (deadline.aborted) throw new ProviderError('timed_out', 'deadline', 'the machine did not end the step at its time limit');
        look = await until(step.wait(WAIT_SECONDS));
      }
      if (look.ended === 'unreadable')
        throw new ProviderError('conflict', 'helper-failed', 'the replay helper did not say how the step ended');
      const { exitCode, timedOut } = look.ended;
      const state: AttemptState = timedOut ? 'timed_out' : exitCode === 0 ? 'passed' : 'command_failed';
      const { text, truncated } = await until(step.output());
      const failed = run.kind === 'recording' && state !== 'passed';
      const scene_json = failed ? JSON.stringify(await until(step.scene())) : null;
      if (failed) await this.#d.options.recorded?.(machine, run.id);
      this.#ended(search, run, state, {
        exit_code: exitCode,
        run_ms: look.atMs,
        log: text,
        log_truncated: truncated ? 1 : 0,
        scene_json,
        finished_at: clock.now(),
      });
    } catch (error) {
      const code = error instanceof AppError ? error.code : providerCode(error);
      if (!abort.signal.aborted) this.#move(run.id, 'infra_failed', { error_code: code, finished_at: clock.now() });
    } finally {
      // A process that is stopping leaves the run as it is, and the next one settles it.
      this.#d.forks.close(run.id);
    }
  }

  /** Writes down how a run ended. With the first recorded one that failed, it is also the one that is searched. */
  #ended(search: OnsetRow, run: OnsetRunRow, state: AttemptState, set: Record<string, string | number | null>): void {
    const { db } = this.#d;
    db.transaction(() => {
      if (!this.#move(run.id, state, set) || run.kind !== 'recording' || state === 'passed') return;
      db.prepare('UPDATE onset_searches SET recording_id = ? WHERE id = ? AND recording_id IS NULL').run(run.id, search.id);
    }).immediate();
  }

  #sourceOf(search: OnsetRow, run: OnsetRunRow): Pick<PointRow, 'provider_id'> {
    const { db } = this.#d;
    return (
      run.capture_id === null
        ? db.prepare('SELECT provider_id FROM points WHERE id = ?').get(search.point_id)
        : db.prepare('SELECT provider_id FROM onset_captures WHERE id = ?').get(run.capture_id)
    ) as Pick<PointRow, 'provider_id'>;
  }

  /**
   * Captures the machine while the step runs in it: once at its start, and then as often as the time it takes allows. Nobody
   * knows how long this run will be. When it outlasts its captures, every second one is given up for later ones.
   */
  async #record(
    search: OnsetRow,
    run: OnsetRunRow,
    step: TrackedStep,
    machine: string,
    start: Look,
    captures: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { db } = this.#d;
    // A copy can be slower than the job was. What an earlier recording took is then the better measure.
    const { took } = db
      .prepare(
        `SELECT MAX(COALESCE((SELECT duration_ms FROM steps WHERE id = @step), 0),
                    COALESCE((SELECT MAX(run_ms) FROM onset_runs WHERE search_id = @search AND kind = 'recording'), 0)) AS took`,
      )
      .get({ step: search.step_id, search: search.id }) as { took: number };
    let interval = search.interval_ms ?? intervalFor(took, captures);
    const say = () => db.prepare('UPDATE onset_runs SET interval_ms = ? WHERE id = ?').run(interval, run.id);
    say();
    let due = 0;
    let ordinal = 1;
    let look = start;
    while (look.ended === null && ordinal <= CAPTURES_OF_A_MACHINE) {
      signal.throwIfAborted();
      if (look.atMs < due) {
        await Promise.race([this.#pause(due - look.atMs), rejectOnAbort(signal)]);
        look = await step.look();
        continue;
      }
      if (this.#held(run.id).length < captures) {
        look = await this.#capture(run.id, ordinal, machine, step, look.atMs, signal);
        ordinal += 1;
        due += interval;
        continue;
      }
      const newest = await this.#thin(run.id);
      // Null when some of the last ones are still being deleted. Then it only waits for their places.
      if (newest !== null) {
        interval *= 2;
        say();
      }
      due = (newest ?? look.atMs) + interval;
      look = await step.look();
    }
  }

  /** Captures of a run that take up a place, oldest first. */
  #held(runId: string): OnsetCaptureRow[] {
    return this.#captures(runId).filter(({ state, provider_id }) => state !== 'deleted' && (state !== 'failed' || provider_id !== null));
  }

  /** Makes room for later captures of a run that goes on. Answers with when the newest one was made, or null if none can go. */
  async #thin(runId: string): Promise<number | null> {
    const held = this.#held(runId);
    if (held.some(({ state }) => state === 'deleting')) return null;
    const ready = held.filter(({ state }) => state === 'ready');
    const unusable = held.filter(({ state }) => state === 'failed');
    const going = [...unusable, ...thinned(ready)];
    for (const { id } of going) this.#giveBack(id, THINNED);
    // The cluster keeps what a later point still needs of an earlier one.
    await Promise.all(going.map(({ provider_id }) => this.#d.resources.removeOne(provider_id!)));
    this.#gone();
    return held.at(-1)!.at_ms;
  }

  /**
   * One capture between two looks at the machine's own clock. The machine goes on as soon as it is captured, and the point
   * can be used when it is ready. One that fails is left out: the run does not wait for a second try.
   */
  async #capture(runId: string, ordinal: number, machine: string, step: TrackedStep, atMs: number, signal: AbortSignal): Promise<Look> {
    const { db, clock, port } = this.#d;
    const id = newId('cap');
    const began = clock.monotonic();
    db.prepare(`INSERT INTO onset_captures (id, run_id, ordinal, state, at_ms, requested_at) VALUES (?, ?, ?, 'requested', ?, ?)`).run(
      id,
      runId,
      ordinal,
      atMs,
      clock.now(),
    );
    try {
      const provider = await this.#request(runId, id, machine);
      transition(db, 'onsetCapture', id, 'capturing', { provider_id: provider });
      const facts = await port.untilPointReady(provider, AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_MS)]));
      if (facts.failed !== null || !facts.ready || facts.machine !== machine) {
        throw new ProviderError('point_failed', 'point-failed', 'the point cannot be used');
      }
      const readyMs = Math.round(clock.monotonic() - began);
      const look = await step.look();
      // A step that has ended meanwhile may have ended before it was captured. Its end is known without that.
      if (look.ended === null) transition(db, 'onsetCapture', id, 'ready', { ready_ms: readyMs, until_ms: look.atMs });
      else transition(db, 'onsetCapture', id, 'failed', { reason: 'step_ended' });
      return look;
    } catch (error) {
      signal.throwIfAborted();
      transition(db, 'onsetCapture', id, 'failed', { reason: providerCode(error) });
      return step.look();
    }
  }

  async #request(runId: string, captureId: string, machine: string): Promise<string> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#d.ops.create(
          { key: `capture:${captureId}:${attempt}`, kind: 'point', role: 'fork', holder: runId, name: `midstep-${captureId}` },
          (tag) => this.#d.port.capture({ ...tag, machine }),
        );
      } catch (error) {
        if (!(error instanceof ProviderError && error.kind === 'conflict') || attempt >= CAPTURE_TRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  }

  #leaving(searchId: string): boolean {
    const { n } = this.#d.db
      .prepare(
        `SELECT COUNT(*) AS n FROM onset_captures c JOIN onset_runs r ON r.id = c.run_id
         WHERE r.search_id = ? AND c.state NOT IN ('deleted', 'failed')`,
      )
      .get(searchId) as { n: number };
    return n > 0;
  }

  #conclude(search: OnsetRow, verdict: OnsetVerdict): void {
    const last = this.#runs(search.id).findLast(({ error_code }) => error_code !== null);
    this.#end(search, 'completed', {
      verdict_json: JSON.stringify(verdict),
      differences_json: this.#differences(search, verdict),
      // What kept it from an answer, if something did.
      error_code: verdict.kind === 'undecided' ? (last?.error_code ?? 'no_captures') : null,
    });
  }

  /** Between the two sides of the answer. With no capture behind the last pass, the other side is the end of the run. */
  #differences(search: OnsetRow, { last, first }: OnsetVerdict): string | null {
    if (last === null || search.recording_id === null) return null;
    const runs = this.#runs(search.id);
    const captures = this.#captures(search.recording_id);
    const of = (ordinal: number) => {
      const id = captures.find((capture) => capture.ordinal === ordinal)?.id;
      return runs.find((run) => run.kind === 'look' && run.capture_id === id && run.scene_json !== null)?.scene_json;
    };
    const before = of(last.ordinal);
    const after = first === null ? runs.find(({ id }) => id === search.recording_id)?.scene_json : of(first.ordinal);
    if (before == null || after == null) return null;
    return JSON.stringify(differences(scene.parse(JSON.parse(before)), scene.parse(JSON.parse(after))));
  }

  #end(search: OnsetRow, state: 'completed' | 'canceled' | 'failed', set: Record<string, string | null>): void {
    const { db, clock, retention } = this.#d;
    const runs = this.#runs(search.id).filter((run) => OPEN.includes(run.state));
    db.transaction(() => {
      for (const run of runs) this.#settleRun(run.id, 'canceled', { error_code: set['error_code'] ?? null });
      transition(db, 'onset', search.id, state, { finished_at: clock.now(), ...set });
      retention.unlease(search.id);
    }).immediate();
    for (const { id } of runs) this.#running.get(id)?.abort.abort();
    this.#tidy();
  }

  /**
   * Removes the captures that nothing will be started from: those of a recorded run that passed or was lost, and all of them
   * once the search is over. It goes by what is in the database, so it also finds what a dead process has left.
   */
  #tidy(): void {
    const { db } = this.#d;
    const rows = db
      .prepare(
        `SELECT c.id, c.run_id FROM onset_captures c JOIN onset_runs r ON r.id = c.run_id JOIN onset_searches s ON s.id = r.search_id
         WHERE c.state IN ('requested', 'capturing', 'ready', 'failed') AND (c.state <> 'failed' OR c.provider_id IS NOT NULL)
           AND (s.state NOT IN ('recording', 'searching') OR (s.recording_id IS NOT r.id AND r.state NOT IN ('launching', 'running'))
                OR c.state = 'failed')`,
      )
      .all() as Pick<OnsetCaptureRow, 'id' | 'run_id'>[];
    // While the run is being ended its last capture may still be on its way.
    for (const { id, run_id } of rows) if (!this.isActive(run_id)) this.#giveBack(id);
    this.#gone();
  }

  /** Writes down which captures are not on the cluster any more. */
  #gone(): void {
    const { db } = this.#d;
    for (const { id } of db
      .prepare(
        `SELECT c.id FROM onset_captures c JOIN resources r ON r.provider_id = c.provider_id WHERE c.state = 'deleting' AND r.state = 'deleted'`,
      )
      .all() as { id: string }[]) {
      transition(db, 'onsetCapture', id, 'deleted');
    }
  }

  #giveBack(captureId: string, reason: string | null = null): void {
    const { db, resources } = this.#d;
    db.transaction(() => {
      const capture = db.prepare('SELECT * FROM onset_captures WHERE id = ?').get(captureId) as OnsetCaptureRow;
      if (capture.state === 'deleting' || capture.state === 'deleted') return;
      if (capture.state === 'requested' || capture.state === 'capturing') {
        transition(db, 'onsetCapture', captureId, 'failed', { reason: 'abandoned' });
      }
      if (capture.provider_id === null) return;
      transition(db, 'onsetCapture', captureId, 'deleting', capture.state === 'ready' && reason !== null ? { reason } : {});
      resources.releaseOne(capture.provider_id);
    }).immediate();
  }

  /** False when the run was settled meanwhile: canceled, or given up by another controller that took over. */
  #move(id: string, to: AttemptState, set: Record<string, string | number | null>): boolean {
    if (!OPEN.includes(this.#runRow(id).state)) return false;
    transition(this.#d.db, 'onsetRun', id, to, set);
    return true;
  }

  #settleRun(id: string, to: AttemptState, set: Record<string, string | number | null>): void {
    transition(this.#d.db, 'onsetRun', id, to, { finished_at: this.#d.clock.now(), ...set });
  }

  #search(id: string): OnsetRow {
    const row = this.#d.db.prepare('SELECT * FROM onset_searches WHERE id = ?').get(id) as OnsetRow | undefined;
    if (row === undefined) throw notFound('The search');
    return row;
  }

  #runRow(id: string): OnsetRunRow {
    return this.#d.db.prepare('SELECT * FROM onset_runs WHERE id = ?').get(id) as OnsetRunRow;
  }

  #runs(searchId: string): OnsetRunRow[] {
    return this.#d.db.prepare('SELECT * FROM onset_runs WHERE search_id = ? ORDER BY ordinal').all(searchId) as OnsetRunRow[];
  }

  #captures(runId: string): OnsetCaptureRow[] {
    return this.#d.db.prepare('SELECT * FROM onset_captures WHERE run_id = ? ORDER BY ordinal').all(runId) as OnsetCaptureRow[];
  }
}

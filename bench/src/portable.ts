import { newId, sha256 } from '../../controller/src/domain/core.ts';
import type { PointRow, StepRow } from '../../controller/src/domain/rows.ts';
import { GUEST } from '../../controller/src/replay/forks.ts';
import { parseReplayResult } from '../../controller/src/replay/outcome.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError, providerCode } from '../../controller/src/virtax/port.ts';
import { CheckFailed, expect } from './checks.ts';
import { DriverGuest, STATE, type Facts } from './guest.ts';
import type { CopySeen, Lost, Route, State } from './portable-words.ts';
import { Stage } from './stage.ts';
import { pace, until } from './wait.ts';

const LAUNCH_MS = 180_000;
const REPLAY_S = 120;
const FAILING = './fixtures/demo/assert-order.sh\n';
/** How often the failed step is run in a copy, to see that nobody else gets the rows that it writes. */
const WRITES = 3;

export interface PortableRun {
  readonly image: string;
  /** From the worker where the step fails to the one where the copies have to be. */
  readonly routes: readonly { from: string; to: string }[];
  /** Copies on each of the two workers, for each route. Each has its memory and its database looked at, and another one the step run in it. */
  readonly copies: number;
  /** Takes the worker of the original away, and gives it back. Done at the end, for a failure that nothing was copied of yet. */
  readonly lose?: { readonly away: () => Promise<void>; readonly back: () => Promise<void> };
  readonly patienceMs?: number;
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
}

/**
 * Whether a failed machine can be opened, and its step run again, on another worker than the one where it failed. The step
 * fails on one worker between two points. Copies of those points are then started on the other worker, and as many on the
 * same one, which shows what the change of worker costs. The cluster is told where each copy goes. One that is anywhere
 * else is refused before anything runs in it, and the whole test ends there: it would say nothing about a second worker.
 */
export async function findPortable(runtime: Runtime, options: PortableRun): Promise<{ routes: Route[]; clean: boolean }> {
  const test = new Portable(runtime, options);
  let routes: Route[];
  let clean: boolean;
  try {
    routes = await test.run();
  } finally {
    clean = await test.clean();
    if (!clean) options.log('something is left on the cluster; look with cleanup-plan, remove with cleanup-owned');
  }
  return { routes, clean };
}

interface Opened {
  readonly guest: DriverGuest;
  readonly on: string;
  readonly runningMs: number;
  readonly firstCommandMs: number;
  /** Since the copy was asked for. */
  readonly since: () => number;
}
interface Original {
  readonly from: string;
  readonly guest: DriverGuest;
  readonly user: string;
  readonly step: StepRow;
  readonly before: PointRow;
  readonly after: PointRow;
  readonly state: State;
  readonly code: number;
  readonly output: string;
  readonly address: string;
}

class Portable {
  readonly #r: Runtime;
  readonly #o: PortableRun;
  readonly #stage: Stage;
  readonly #patience: number;
  readonly #jobs: string[] = [];
  readonly #holders = new Set<string>();

  constructor(runtime: Runtime, options: PortableRun) {
    this.#r = runtime;
    this.#o = options;
    this.#stage = new Stage(runtime);
    this.#patience = options.patienceMs ?? 90_000;
  }

  async run(): Promise<Route[]> {
    await this.#r.capabilities.refresh();
    await this.#r.tick();
    this.#r.start(pace.roundMs);
    const routes: Route[] = [];
    for (const [i, { from, to }] of this.#o.routes.entries()) {
      const original = await this.#fail(from);
      const copies: CopySeen[] = [];
      for (let round = 1; round <= this.#o.copies; round += 1) {
        // In turn, so that something that gets slower or faster with time does not count for one worker only.
        for (const on of round % 2 === 1 ? [to, from] : [from, to]) copies.push(await this.#copy(original, on, round));
      }
      const apart = await this.#apart(original, to);
      await this.#finish();
      const lost = i === this.#o.routes.length - 1 && this.#o.lose !== undefined ? await this.#loseWorker(from, to) : null;
      routes.push({
        from,
        to,
        capture: { beforeReadyMs: original.before.ready_ms, afterReadyMs: original.after.ready_ms },
        original: { exitCode: original.code, outputSha256: sha256(original.output) },
        copies,
        apart,
        lost,
      });
    }
    return routes;
  }

  /** A job on the given worker, up to the end of the step that fails, with a point from before it and one from after it. */
  async #fail(from: string): Promise<Original> {
    this.#stopped();
    const { jobs, port, db } = this.#r;
    this.#o.log(`starting a machine on ${from}, with Postgres and a value that is only in memory`);
    const job = await jobs.drive(this.#stage.repo(), 'portable', {
      image: this.#o.image,
      command: ['/bin/sleep'],
      args: ['infinity'],
      on: from,
    });
    this.#jobs.push(job.id);
    const guest = new DriverGuest(port, job.machine_id!);
    const facts = await port.machine(guest.machine);
    expect(facts.on === from, `the original was asked for on ${from}, and it is on ${facts.on}`);
    const user = await guest.install(false, { git: false });
    await guest.must(['/bin/bash', '-c', 'cd /work && exec ./fixtures/demo/setup.sh'], { user, timeoutMs: 90_000 });
    await guest.startRunner();
    // Linux makes this up when it is first read, so that has to be before the capture.
    const boot = await bootOf(guest);

    const pump = this.#stage.answerQuestions(guest);
    let code: number;
    try {
      ({ code } = await this.#stage.step(guest, user, 'assert', FAILING));
    } finally {
      await pump.stop();
    }
    const output = await guest.must(['/bin/cat', `${STATE}/driver/assert.out`]);
    expect(code !== 0, 'the step that should fail did not');
    const step = db.prepare('SELECT * FROM steps WHERE job_id = ? AND script_sha256 = ?').get(job.id, sha256(FAILING)) as StepRow;
    const points = db.prepare(`SELECT * FROM points WHERE step_id = ? AND state = 'ready'`).all(step.id) as PointRow[];
    const [before, after] = [points.find((p) => p.role === 'pre'), points.find((p) => p.role === 'failure')];
    if (before === undefined || after === undefined) throw new CheckFailed('the step has no two points that can be used');
    const state = { facts: await guest.facts(), boot };
    this.#o.log(`the step failed on ${from} with exit code ${code}`);
    return { from, guest, user, step, before, after, code, output, state, address: facts.nets[0]?.ip ?? '' };
  }

  /** One copy of the failure, to compare its state, and one from before the step, to run that step again. */
  async #copy(original: Original, on: string, round: number): Promise<CopySeen> {
    const asked = { asked: on, round };
    try {
      const seen = await this.#inCopy(original.after, on, async (copy) => {
        const facts = await copy.guest.facts();
        const answeredMs = copy.since();
        const first = { facts, boot: await bootOf(copy.guest) };
        const later = await copy.guest.facts();
        const { on: still } = await this.#r.port.machine(copy.guest.machine);
        return { ...copy, on: still, answeredMs, same: compare(original.state, first, later) };
      });
      const replay = await this.#inCopy(original.before, on, async (copy) => {
        const argv = [GUEST.replay, '--step', String(original.step.ordinal), '--timeout', String(REPLAY_S)];
        const ran = await copy.guest.exec(argv, { timeoutMs: (REPLAY_S + 30) * 1000 });
        const end = parseReplayResult(new TextDecoder().decode(ran.stderr));
        if (end === null) throw new CheckFailed('the step could not be run in a copy');
        const output = new TextDecoder().decode(ran.stdout);
        return {
          on: copy.on,
          exitCode: end.exitCode,
          sameExit: !end.timedOut && end.exitCode === original.code,
          sameOutput: output === original.output,
          runningMs: copy.runningMs,
          firstCommandMs: copy.firstCommandMs,
          stepMs: end.durationMs,
        };
      });
      const { same, runningMs, firstCommandMs, answeredMs } = seen;
      return { ...asked, on: seen.on, state: same, ms: { running: runningMs, firstCommand: firstCommandMs, answered: answeredMs }, replay };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      // On the wrong worker nothing of this can be shown. Anything else that the cluster could not do counts against it.
      expect(error.code !== 'wrong-worker', `${error.message}. So this shows nothing about a second worker.`);
      return { ...asked, problem: providerCode(error) };
    }
  }

  /** With the original still there and able to reach the internet, a copy on the other worker reaches nothing and changes nothing of it. */
  async #apart(original: Original, to: string): Promise<Route['apart']> {
    const control = await original.guest.reach();
    expect(control.reached.includes('ipv4'), 'the original has no internet, so a copy without it shows nothing');
    const extra = original.address === '' ? [] : [`original=${original.address}:22`, `original-any=${original.address}:8080`];
    return this.#inCopy(original.after, to, async ({ guest }) => {
      const { reached, tried } = await guest.reach(extra);
      const write = `cd /work; for i in $(seq ${WRITES}); do fixtures/demo/assert-order.sh >/dev/null; done; true`;
      await guest.must(['/bin/bash', '-c', write], { user: original.user });
      const [there, here] = [(await original.guest.facts()).checkRuns, (await guest.facts()).checkRuns];
      const was = original.state.facts.checkRuns;
      return { tried, reached, writesSeenInCopy: here - was, writesSeenInOriginal: there - was };
    });
  }

  /**
   * A step fails once more, and then its worker is taken away with the machine on it. No copy of that failure was opened
   * before, so the other worker has nothing of it. What is left are the points, in the storage that the workers share.
   */
  async #loseWorker(from: string, to: string): Promise<Lost> {
    const { port } = this.#r;
    const original = await this.#fail(from);
    this.#o.log(`taking ${from} away`);
    const began = performance.now();
    const gone = async () => (await port.cluster()).nodes.every((node) => node.name !== from || !node.open);
    try {
      await this.#o.lose!.away();
      await until(`the loss of ${from}`, 5 * this.#patience, gone);
      const seenMs = Math.round(performance.now() - began);
      this.#o.log(`the cluster has lost ${from}; starting copies on ${to}`);
      const copy = await this.#copy(original, to, 1);
      // Should it have come back by itself in the meantime, then this was no copy without it.
      expect(await gone(), `${from} was back before the copies were done`);
      return { worker: from, seenMs, copy };
    } finally {
      this.#o.log(`giving ${from} back`);
      await this.#o.lose!.back();
      await until(`the return of ${from}`, 10 * this.#patience, async () => !(await gone().catch(() => true)));
    }
  }

  async #inCopy<T>(point: PointRow, on: string, work: (copy: Opened) => Promise<T>): Promise<T> {
    this.#stopped();
    const { ledger, forks, resources, port } = this.#r;
    const holder = newId('ses');
    await until('room for a copy', this.#patience, () => ledger.reserve(holder, 'driver', 15 * 60_000).admitted);
    this.#holders.add(holder);
    const asked = performance.now();
    const since = () => Math.round(performance.now() - asked);
    const ms = { runningMs: 0, firstCommandMs: 0 };
    try {
      const { machine } = await forks.open(holder, point, AbortSignal.timeout(LAUNCH_MS), {
        on,
        first: async (id) => {
          ms.runningMs = since();
          await new DriverGuest(port, id).must(['/bin/true']);
          ms.firstCommandMs = since();
        },
      });
      return await work({ guest: new DriverGuest(port, machine), on, since, ...ms });
    } finally {
      forks.close(holder);
      await until('the end of a copy', this.#patience, () => resources.settled(holder));
      ledger.release(holder);
      this.#holders.delete(holder);
    }
  }

  async #finish(): Promise<void> {
    this.#letGo();
    await until('the end of the original', this.#patience, () => this.#r.ledger.used().machines === 0);
  }

  #letGo(): void {
    const { jobs, db, clock } = this.#r;
    for (const id of this.#jobs.splice(0)) {
      jobs.finish(id, 'failed', null, clock.now());
      db.prepare('UPDATE points SET expires_at = 0 WHERE job_id = ?').run(id);
    }
  }

  #stopped(): void {
    expect(this.#o.signal?.aborted !== true, 'stopped');
  }

  async clean(): Promise<boolean> {
    const { resources, ledger, forks, port } = this.#r;
    this.#letGo();
    for (const holder of this.#holders) {
      forks.close(holder);
      ledger.release(holder);
    }
    resources.releaseHolder(`img_${sha256(this.#o.image).slice(0, 24)}`);
    const empty = async () => (await port.inventory().catch(() => [null])).length === 0;
    const clean = await until('an empty inventory', 3 * this.#patience, empty).catch(() => false as const);
    await this.#r.stop();
    return clean;
  }
}

const bootOf = async (guest: DriverGuest): Promise<string> => (await guest.must(['/bin/cat', '/proc/sys/kernel/random/boot_id'])).trim();

function compare(original: State, copy: State, later: Facts): NonNullable<CopySeen['state']> {
  const { facts: a } = original;
  const { facts: b } = copy;
  return {
    sameMemory: /^[0-9a-f]{32}$/.test(a.nonce) && b.nonce === a.nonce,
    sameProcess: a.keeper !== '' && b.keeper === a.keeper,
    stillRuns: later.count > b.count,
    sameBoot: original.boot !== '' && copy.boot === original.boot,
    samePostgres: a.postgresStarted !== '' && b.postgresStarted === a.postgresStarted,
    sameRows: a.orders.length > 0 && b.orders.join() === a.orders.join() && b.checkRuns === a.checkRuns,
  };
}

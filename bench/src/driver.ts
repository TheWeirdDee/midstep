import { answerLine, readQuestion, type CheckpointResponse } from '@midstep/contract';
import { AppError, measure, newId, sha256 } from '../../controller/src/domain/core.ts';
import type { AttemptRow, PointRow, RepoRow, StepRow } from '../../controller/src/domain/rows.ts';
import type { Purpose } from '../../controller/src/queue/ledger.ts';
import { Patches } from '../../controller/src/replay/patches.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import { providerCode } from '../../controller/src/virtax/port.ts';
import { CheckFailed, CHECKS, Checks, expect, LIFECYCLE, ON_THE_SERVER, SHOWN_BY, type Check, type CheckId } from './checks.ts';
import { DriverGuest, readRepoFile, STATE, type Facts } from './guest.ts';
import { lifecycle } from './lifecycle.ts';
import { PacketWatch, type Traffic } from './packets.ts';
import { pace, sleep, until } from './wait.ts';

export interface DriveOptions {
  readonly image: string;
  readonly replays: number;
  /** Extra captures of a step that does nothing, to have more than a handful of timings. */
  readonly captures: number;
  /** Pairs of the same step with and without capture. */
  readonly pairs: number;
  /** The image is a runner's, and its step shell asks through the host broker. A server has to be listening for that. */
  readonly broker: boolean;
  /** Also the checks of limits, retention and refusals, on a second machine. */
  readonly lifecycle: boolean;
  /** Also watch the server's network devices. Only the server that runs virtax can. */
  readonly packets: boolean;
  /** How long the cluster may take to let go of something. */
  readonly patienceMs?: number;
  /** Called after the checks, with everything still there: the failed run, its points, and somebody who may use them. */
  readonly hold?: (jobId: string) => Promise<void>;
  readonly commit: string | null;
  readonly log: (line: string) => void;
}
export interface DriveResult {
  readonly checks: Check[];
  readonly jobId: string | null;
}

/**
 * Runs the whole mechanism on a real cluster, with no GitHub in it. It is the product's own code: the same step shell
 * in the machine, and the same controller for barriers, points, forks, replays and clean-up. Two things differ from a
 * GitHub job. The driver starts the steps itself. And the step shell's questions travel over the management channel
 * instead of the host broker, because a borrowed cluster has no Midstep service on it, unless `broker` says it has one.
 */
export async function drive(runtime: Runtime, options: DriveOptions): Promise<DriveResult> {
  const driver = new Driver(runtime, options);
  try {
    await driver.run();
    if (driver.jobId !== null && options.hold !== undefined && driver.checks.passed('replay.same')) {
      driver.admitOperator();
      await options.hold(driver.jobId);
    }
  } finally {
    await driver.cleanUp();
  }
  return { checks: driver.checks.list(), jobId: driver.jobId };
}

/** Addresses that a job may not send to: one of each private range, and a public one on the port for mail. */
const CLOSED = {
  'private-10': '10.20.30.40',
  'private-172': '172.20.30.40',
  'private-192': '192.168.30.40',
  shared: '100.64.30.40',
  mail: '9.9.9.9',
} as const;

class Driver {
  readonly checks: Checks;
  jobId: string | null = null;
  readonly #r: Runtime;
  readonly #o: DriveOptions;
  readonly #forks = new Set<string>();
  #pump: { stop: () => Promise<void> } | null = null;
  #user = '';
  readonly #patience: number;
  /** The job of the limits, which comes after the one that is shown. */
  #second: string | null = null;

  constructor(runtime: Runtime, options: DriveOptions) {
    this.#r = runtime;
    this.#o = options;
    this.#patience = options.patienceMs ?? 60_000;
    const planned = (Object.keys(CHECKS) as CheckId[]).filter(
      (id) => (options.lifecycle || !LIFECYCLE.has(id)) && (options.packets || !ON_THE_SERVER.has(id)),
    );
    this.checks = new Checks(planned, options.log);
  }

  async run(): Promise<void> {
    const { checks } = this;
    const { capabilities, jobs, port, db } = this.#r;
    await capabilities.refresh();
    // The first round tidies up after a run that died. It has to be over before there is anything new to mistake for that.
    await this.#r.tick();
    this.#r.start(pace.roundMs);

    let original!: DriverGuest;
    let before!: Facts;
    const booted = await checks.run('boot.machine', async () => {
      const job = await jobs.drive(this.#repo(), 'fixture', this.#image());
      this.jobId = job.id;
      original = new DriverGuest(port, job.machine_id!);
      this.#user = await original.install(this.#o.broker);
      const kernel = (await original.must(['/bin/uname', '-r'])).trim();
      return `running, guest kernel ${kernel}, steps run as ${this.#user}`;
    });
    if (!booted) return;
    capabilities.record('machine.boot', 'live_verified', 'The driver booted one from an OCI image and ran commands in it.');

    const ready = await checks.run('boot.fixture', async () => {
      await original.must(['/bin/bash', '-c', 'cd /work && exec ./fixtures/demo/setup.sh'], { user: this.#user, timeoutMs: 90_000 });
      await original.startRunner();
      before = await original.facts();
      expect(/^[0-9a-f]{32}$/.test(before.nonce), 'the keeper has no value');
      expect(before.checkRuns === 0 && before.orders.includes('4|refund|-1250'), 'the database is not as it was seeded');
      return `${before.orders.length} orders, one of them bad on purpose`;
    });
    if (!ready) return;

    if (!this.#o.broker) this.#pump = this.#answerQuestions(original);
    await this.#samples(original);

    // The step that fails, between its two points.
    await this.#step(original, 'prepare', 'echo preparing\n');
    const failing = await this.#step(original, 'assert', './fixtures/demo/assert-order.sh\n');
    let failed!: StepRow;
    let points!: { pre: PointRow; failure: PointRow };
    let after!: Facts;
    const captured = await checks.run('capture.points', async () => {
      failed = db
        .prepare(`SELECT * FROM steps WHERE job_id = ? AND script_sha256 = ?`)
        .get(this.jobId, sha256('./fixtures/demo/assert-order.sh\n')) as StepRow;
      const rows = db.prepare('SELECT * FROM points WHERE step_id = ?').all(failed.id) as PointRow[];
      const usable = (role: string) => rows.find((p) => p.role === role && p.state === 'ready' && p.barrier_confirmed === 1);
      const [pre, failure] = [usable('pre'), usable('failure')];
      if (pre === undefined || failure === undefined) {
        throw new CheckFailed(`points: ${rows.map((p) => `${p.role} ${p.state} ${p.reason ?? ''}`).join(', ') || 'none'}`);
      }
      points = { pre, failure };
      return `${this.#o.broker ? 'asked for through the host broker, ' : ''}ready after ${pre.ready_ms} ms and ${failure.ready_ms} ms`;
    });
    await checks.run('capture.once', async () => {
      after = await original.facts();
      expect(failing.code === 1, `the step ended with ${failing.code}, not 1`);
      expect(after.checkRuns === 1, `the step ran ${after.checkRuns} times`);
      expect(failed.exit_code === 1, 'the controller recorded another exit code');
      return 'one run, exit code 1';
    });
    if (!captured || !checks.passed('capture.once')) return;
    capabilities.record('point.ready', 'live_verified', 'Two points were captured around a step and became ready.');

    await this.#survival(original, points, after);
    await this.#copiedShell(points.pre);
    await checks.run('fork.cleanup', async () => {
      const left = (await port.inventory()).filter((thing) => thing.role === 'fork');
      expect(left.length === 0, `${left.length} things of closed forks are left`);
      return 'nothing of the closed forks is left';
    });
    this.#recordForks();

    await this.#pump?.stop();
    this.#pump = null;
    await this.#product(points, failed, after);
    if (this.#o.lifecycle) await this.#lifecycle();
  }

  #image() {
    return { image: this.#o.image, command: ['/bin/sleep'], args: ['infinity'] };
  }

  async #lifecycle(): Promise<void> {
    const { jobs, port, db } = this.#r;
    const before = db.prepare('SELECT coalesce(max(id), 0) AS last FROM measurements').get() as { last: number };
    try {
      const job = await jobs.drive(this.#repo(), 'limits', this.#image());
      this.#second = job.id;
      const guest = new DriverGuest(port, job.machine_id!);
      await guest.install(this.#o.broker, { git: false });
      if (!this.#o.broker) this.#pump = this.#answerQuestions(guest);
      await lifecycle({
        runtime: this.#r,
        checks: this.checks,
        jobId: job.id,
        actor: this.#actor(),
        patienceMs: this.#patience,
        step: async (name, script) => (await this.#step(guest, name, script)).code,
      });
    } catch (error) {
      // Whatever went wrong, the checks that were made still have to end up in the report.
      const why = error instanceof CheckFailed || error instanceof AppError ? error.message : providerCode(error);
      this.#o.log(`      the rest of these checks was left out: ${why}`);
    }
    // Made to go wrong on purpose, or several at a time, these say nothing about how long a thing takes.
    db.prepare('DELETE FROM measurements WHERE id > ?').run(before.last);
  }

  /** Two forks of the failure point side by side, while the original is still running. */
  async #survival(original: DriverGuest, points: { pre: PointRow; failure: PointRow }, after: Facts): Promise<void> {
    const { checks } = this;
    const { port } = this.#r;
    const originalIp = (await port.machine(original.machine)).nets[0]?.ip ?? '';
    const a = await this.#fork(points.failure);
    const b = await this.#fork(points.failure);
    await checks.run('survival.memory', async () => {
      const [first, second] = [await a.guest.facts(), await b.guest.facts()];
      for (const copy of [first, second]) {
        expect(copy.nonce === after.nonce, 'the value in memory is not the same');
        expect(copy.keeper === after.keeper, 'the process was started again');
      }
      const later = await a.guest.facts();
      expect(later.count > first.count, 'the process is not running');
      return `two forks: same value, same process, still counting (${first.count} then ${later.count})`;
    });
    await checks.run('survival.postgres', async () => {
      const copy = await a.guest.facts();
      expect(copy.postgresStarted === after.postgresStarted, 'Postgres was started again');
      expect(copy.checkRuns === 1, `the fork has ${copy.checkRuns} check runs, not 1`);
      expect(copy.orders.includes('4|refund|-1250'), 'the bad row is not there');
      return `server start time unchanged, bad row present`;
    });
    await checks.run('fork.divergence', async () => {
      const insert = 'fixtures/demo/assert-order.sh >/dev/null';
      const run = (guest: DriverGuest, times: number) =>
        guest.exec(['/bin/bash', '-c', `cd /work; for i in $(seq ${times}); do ${insert}; done; true`], { user: this.#user });
      await run(a.guest, 1);
      await run(b.guest, 3);
      const seen = [(await original.facts()).checkRuns, (await a.guest.facts()).checkRuns, (await b.guest.facts()).checkRuns];
      expect(seen.join() === '1,2,4', `check runs in the original and two forks are ${seen.join(', ')}, not 1, 2, 4`);
      const disks = await Promise.all(
        [original, a.guest, b.guest].map(async (g) => (await port.machine(g.machine)).blocks.map((block) => block.disk)),
      );
      expect(new Set(disks.flat()).size === disks.flat().length, 'two machines have the same disk');
      return 'check runs: original 1, first fork 2, second fork 4; no disk is shared';
    });
    const addresses = await Promise.all([original, a.guest, b.guest].map(async (g) => (await port.machine(g.machine)).nets[0]?.ip ?? ''));
    const watch = this.#o.packets
      ? await PacketWatch.start(
          addresses.filter((ip) => ip !== ''),
          Object.values(CLOSED),
        )
      : null;
    let ofOriginal: Traffic | null = null;
    await checks.run('original.network', async () => {
      const open = await original.reach();
      expect(open.reached.includes('ipv4'), 'it has no internet, so this shows nothing');
      await watch?.since();
      const places = Object.entries(CLOSED).map(([name, ip]) => `${name}=${ip}:${name === 'mail' ? 25 : 443}`);
      const { reached } = await original.reach(places);
      const wrong = reached.filter((name) => name in CLOSED || name === 'metadata');
      expect(wrong.length === 0, `it reached ${wrong.join(', ')}`);
      const said = `it reached ${open.reached.join(', ')}, and none of ${Object.keys(CLOSED).join(', ')} or the metadata address`;
      const traffic = await watch?.since(Object.values(CLOSED));
      if (traffic === undefined) return said;
      expect(traffic.tried > 0, 'it sent nothing to them, so this shows nothing');
      expect(traffic.left === 0, `${traffic.left} packets to them left the server`);
      return `${said}; of ${traffic.tried} packets that it sent to them, none left the server`;
    });
    await checks.run('fork.isolation', async () => {
      // The control. If the original cannot reach anything either, a fork that cannot shows nothing.
      const control = await original.reach();
      expect(control.reached.includes('ipv4'), 'the original has no internet either, so this shows nothing');
      const extra = originalIp === '' ? [] : [`original=${originalIp}:22`, `original-any=${originalIp}:8080`];
      ofOriginal = (await watch?.since()) ?? null;
      let tried = 0;
      for (const copy of [a, b]) {
        const test = await copy.guest.reach(extra);
        expect(test.reached.length === 0, `a fork reached ${test.reached.join(', ')}`);
        tried += test.tried;
      }
      return `the original reached ${control.reached.join(', ')}; two forks tried ${tried} ways out and reached nothing`;
    });
    if (this.#o.packets) {
      await checks.run('fork.packets', async () => {
        expect(watch !== null, 'packets cannot be captured here; this needs the server that runs virtax, tcpdump and the right to use it');
        const ofForks = await watch!.since();
        expect(ofOriginal !== null && ofOriginal.left > 0, 'nothing of the original was seen to leave either, so this shows nothing');
        expect(ofForks.tried > 0, 'the forks sent nothing, so this shows nothing');
        expect(ofForks.left === 0, `${ofForks.left} packets of the forks left the server`);
        return `${ofOriginal!.left} packets left on behalf of the original; of ${ofForks.tried} that the forks sent, none got past the server`;
      });
      watch?.stop();
    }
    await checks.run('survival.network', async () => {
      const step = ['/bin/bash', '-c', 'cd /work && ./fixtures/negative/network-step.sh'];
      expect((await original.exec(step, { user: this.#user })).code === 0, 'the step does not work in the original either');
      const { code } = await a.guest.exec(step, { user: this.#user });
      expect(code !== 0, 'the step worked in a fork, so the fork is not isolated');
      return `the original passed, the fork ended with ${code}`;
    });
    await checks.run('fork.terminal', async () => {
      const terminal = await port.openTerminal(a.guest.machine, { columns: 80, rows: 24 });
      try {
        await terminal.write('echo midstep-$((6 * 7))\n');
        let text = '';
        const reading = (async () => {
          for await (const chunk of terminal.output) {
            text += new TextDecoder().decode(chunk);
            if (text.includes('midstep-42')) return true;
          }
          return false;
        })().catch(() => false);
        expect(await Promise.race([reading, sleep(10_000).then(() => false)]), 'the terminal did not answer');
        return 'a command typed into it was run';
      } finally {
        await terminal.close().catch(() => undefined);
      }
    });
    await a.close();
    await b.close();
  }

  /** A fork of the before-point wakes up with the step shell in the middle of its question. It must never get to run. */
  async #copiedShell(point: PointRow): Promise<void> {
    const { checks } = this;
    let verdicts: CheckpointResponse[] = [];
    let log = '';
    let runs = -1;
    let runners = -1;
    const read = (guest: DriverGuest) => guest.must(['/usr/bin/tail', '-n', '20', `${STATE}/shim.log`]);
    const copy = await this.#fork(point, async (guest) => {
      runners = await guest.runnersAlive();
      if (this.#o.broker) {
        // Nobody helps here. The copy asks the broker by itself, from a machine that has no other way out.
        log = await until('the copied shell’s answer', 60_000, async () => (await read(guest)).includes('hold: ') && read(guest));
        verdicts = [{ verdict: 'hold', reason: /hold: (\S+)/.exec(log)![1]! }];
        await sleep(pace.settleMs);
        runs = (await guest.facts()).checkRuns;
        return;
      }
      const question = await until('the copied shell’s question', 30_000, async () => (await guest.questions())[0]);
      // Asked twice: with the role the cluster has on record, and as if somebody had managed to change that.
      for (const labelRole of ['original', 'fork']) verdicts.push(this.#decide(guest.machine, labelRole, question.fields));
      await guest.answer(question.id, answerLine(verdicts.at(-1)!));
      await sleep(pace.settleMs);
      log = await read(guest);
      runs = (await guest.facts()).checkRuns;
    }).catch((error: unknown) => {
      verdicts = [];
      return error;
    });
    await checks.run('fork.role', async () => {
      if (copy instanceof Error) throw copy;
      expect(
        verdicts.length === (this.#o.broker ? 1 : 2) && verdicts.every((v) => v.verdict === 'hold'),
        `the copy was told: ${verdicts.map((v) => answerLine(v)).join(', ')}`,
      );
      expect(log.includes('hold: '), 'the copied shell did not stop');
      expect(runs === 0, `the step ran ${runs} times in the copy`);
      expect(runners === 2, `the copy woke up with ${runners} of the 2 runner programs`);
      const left = isFork(copy) ? await copy.guest.runnersAlive() : -1;
      expect(left === 0, `${left} runner programs were still alive in the copy`);
      return `the copy asked${this.#o.broker ? ' the host broker' : ''}, was told to hold, and ran nothing; its runner was ended`;
    });
    if (copy instanceof Error || !isFork(copy)) return;
    await checks.run('survival.before', async () => {
      const facts = await copy.guest.facts();
      expect(facts.checkRuns === 0, `the fork has ${facts.checkRuns} check runs, not 0`);
      return 'no trace of the step: check runs 0';
    });
    await copy.close();
  }

  /** What an owner does, through the same calls the web app makes, after the original machine is gone. */
  async #product(points: { failure: PointRow }, failed: StepRow, after: Facts): Promise<void> {
    const { checks } = this;
    const { capabilities, inspections, jobs, replays, port, db, clock } = this.#r;
    const actor = this.#actor();
    jobs.finish(this.jobId!, 'failed', null, clock.now());
    const enabled = capabilities
      .features()
      .filter((f) => f.enabled)
      .map((f) => f.key);

    await checks.run('replay.original_gone', async () => {
      expect(enabled.includes('inspect'), 'inspection is still switched off, because an earlier check failed');
      await until('the end of the original machine', this.#patience, async () =>
        (await port.inventory()).every((t) => t.kind !== 'machine'),
      );
      const id = inspections.request({ jobId: this.jobId!, stepId: failed.id, actor, key: newId('op') });
      const machine = await until('the inspection', 90_000, () => {
        const row = db.prepare('SELECT state, machine_id, error_code FROM inspection_sessions WHERE id = ?').get(id) as {
          state: string;
          machine_id: string | null;
          error_code: string | null;
        };
        expect(!['failed', 'closing', 'closed'].includes(row.state), `the session failed: ${row.error_code}`);
        return row.state === 'ready' && row.machine_id;
      });
      const facts = await new DriverGuest(port, machine).facts();
      const shown = await inspections.probe(id, 'orders', actor);
      inspections.close(id, actor);
      expect(facts.nonce === after.nonce && shown.output.includes('order=4|refund|-1250'), 'the state is not the one that was captured');
      return `point ${points.failure.ready_ms === null ? '' : `captured in ${points.failure.ready_ms} ms, `}opened with the same value in memory`;
    });
    const batch = async (count: number, patchId: string | null): Promise<AttemptRow[]> => {
      const id = replays.request({ jobId: this.jobId!, stepId: failed.id, count, patchId, actor, key: newId('op') });
      await until('the end of the replays', (3 + count) * this.#patience, () => {
        const { state } = db.prepare('SELECT state FROM replay_batches WHERE id = ?').get(id) as { state: string };
        return state !== 'open';
      });
      return db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ? ORDER BY ordinal').all(id) as AttemptRow[];
    };
    const outcome = (attempts: AttemptRow[]) =>
      Object.entries(Object.groupBy(attempts, (a) => a.state))
        .map(([state, rows]) => `${rows.length} ${state}`)
        .join(', ');
    let same: AttemptRow[] = [];
    await checks.run('replay.same', async () => {
      expect(enabled.includes('replay'), 'replay is still switched off, because an earlier check failed');
      same = await batch(this.#o.replays, null);
      expect(
        same.every((a) => a.state === 'command_failed' && a.exit_code === 1),
        `of ${same.length}: ${outcome(same)}`,
      );
      expect(
        same.every((a) => a.log?.includes('4|refund|-1250') === true),
        'a replay failed for another reason',
      );
      return `${same.length} of ${same.length} replays ended with exit code 1`;
    });
    await checks.run('replay.patch', async () => {
      expect(enabled.includes('replay'), 'replay is still switched off, because an earlier check failed');
      const patch = new Patches(db, clock, null).record({ id: actor }, jobs.get(this.jobId!), {
        source: this.#o.commit ?? 'working tree',
        target: 'fixtures/demo/fix.patch',
        diff: readRepoFile('fixtures/demo/fix.patch'),
      });
      const [attempt] = await batch(1, patch);
      if (attempt?.error_code === 'replay_helper_failed') expect(false, 'the change could not be applied');
      expect(attempt?.state === 'passed', `the replay ended as ${attempt?.state} ${attempt?.error_code ?? ''}`);
      return 'exit code 0 with the change, from the same before-point';
    });
  }

  /** Timings only: a step that does nothing, captured or not. */
  async #samples(original: DriverGuest): Promise<void> {
    const { jobs, db, clock } = this.#r;
    if (this.#o.captures + this.#o.pairs === 0) return;
    this.#o.log(`      timing ${this.#o.captures} captures and ${this.#o.pairs} pairs`);
    const timed = async (mode: 'rolling' | 'disabled', name: string) => {
      jobs.setMode(this.jobId!, mode);
      const { ms } = await this.#step(original, name, `echo ${name}\n`);
      measure(db, clock, { metric: `step_wall_ms:${mode}`, subject: `${this.jobId}:${name}`, value: ms });
    };
    for (let i = 1; i <= this.#o.captures; i += 1) await this.#step(original, `sample-${i}`, `echo sample ${i}\n`);
    for (let i = 1; i <= this.#o.pairs; i += 1) {
      // The order changes from pair to pair, so that a slow drift does not count for one side only.
      const order = i % 2 === 0 ? (['rolling', 'disabled'] as const) : (['disabled', 'rolling'] as const);
      for (const mode of order) await timed(mode, `pair-${i}-${mode}`);
    }
    jobs.setMode(this.jobId!, 'rolling');
  }

  async #step(guest: DriverGuest, name: string, script: string): Promise<{ code: number; ms: number }> {
    const file = `${STATE}/driver/${name}.sh`;
    await guest.write(file, script, { mode: 0o644, user: this.#user });
    await guest.must(['/opt/midstep/fixture/run-step', name, file], { user: this.#user });
    const read = async (kind: string) => (await guest.exec(['/bin/cat', `${STATE}/driver/${name}.${kind}`])).text.trim();
    const code = await until(`the end of step ${name}`, 180_000, async () => {
      const text = await read('code');
      return /^\d+$/.test(text) && text;
    });
    return { code: Number(code), ms: Number(await read('ms')) };
  }

  /** Stands where the host broker stands. Which machine is asking is known, because it is the one being read. */
  #answerQuestions(guest: DriverGuest): { stop: () => Promise<void> } {
    const state = { stopped: false };
    const loop = (async () => {
      while (!state.stopped) {
        try {
          const role = (await this.#r.port.machine(guest.machine)).role ?? '';
          for (const { id, fields } of await guest.questions())
            await guest.answer(id, answerLine(this.#decide(guest.machine, role, fields)));
        } catch {
          // The machine or the cluster did not answer. The shell asks again, and so do we.
        }
        await sleep(pace.lookMs);
      }
    })();
    return {
      stop: async () => {
        state.stopped = true;
        await loop;
      },
    };
  }

  #decide(machine: string, labelRole: string, fields: Map<string, string>): CheckpointResponse {
    const question = readQuestion(fields, { machine, labelRole });
    return question === null ? { verdict: 'uncaptured', reason: 'not_understood' } : this.#r.checkpoint(question);
  }

  async #fork(
    point: PointRow,
    beforeQuarantine?: (guest: DriverGuest) => Promise<void>,
  ): Promise<{ guest: DriverGuest; close: () => Promise<void> }> {
    const { ledger, forks, port, resources } = this.#r;
    const holder = newId('ses');
    const purpose: Purpose = 'driver';
    await until('room for a fork', this.#patience, () => ledger.reserve(holder, purpose, 15 * 60_000).admitted);
    this.#forks.add(holder);
    const close = async () => {
      forks.close(holder);
      const gone = await until('the end of a fork', this.#patience, () => resources.settled(holder)).catch(() => false);
      // One that stays keeps its room, and is found by the check that nothing of the closed forks is left.
      if (!gone) return;
      ledger.release(holder);
      this.#forks.delete(holder);
    };
    try {
      const { machine } = await forks.open(holder, point, AbortSignal.timeout(120_000), async (id) =>
        beforeQuarantine?.(new DriverGuest(port, id)),
      );
      return { guest: new DriverGuest(port, machine), close };
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }

  /** Switches forks on for this build only if everything they rest on was just seen to hold. */
  #recordForks(): void {
    const record = (key: keyof typeof SHOWN_BY, detail: string) => {
      const failed = SHOWN_BY[key].filter((id) => !this.checks.passed(id));
      this.#r.capabilities.record(
        key,
        failed.length === 0 ? 'live_verified' : 'failed',
        failed.length === 0 ? detail : `The driver's check failed: ${failed.join(', ')}.`,
      );
    };
    record('state.survival', 'Memory, processes and Postgres were the same in two forks.');
    record('fork.isolation', 'Two forks could reach nothing that the original could, seen from inside them.');
    record(
      'fork.role',
      `A copied step shell asked for permission${this.#o.broker ? ' through the host broker' : ''}, was held and ran nothing.${
        this.#o.broker ? '' : ' It asked through a file, not through the host broker.'
      }`,
    );
    record('cleanup.owned', 'Closed forks left nothing behind.');
    record('terminal.channel', 'A command typed into a terminal in a fork was run.');
  }

  async cleanUp(): Promise<void> {
    const { jobs, resources, ledger, forks, port, db, clock } = this.#r;
    await this.#pump?.stop();
    const began = clock.monotonic();
    await this.checks.run('cleanup.all', async () => {
      for (const id of [this.jobId, this.#second]) {
        if (id === null) continue;
        jobs.finish(id, 'infra_error', 'driver_stopped', clock.now());
        db.prepare('UPDATE points SET expires_at = 0 WHERE job_id = ?').run(id);
      }
      for (const holder of this.#forks) {
        forks.close(holder);
        ledger.release(holder);
      }
      resources.releaseHolder(`img_${sha256(this.#o.image).slice(0, 24)}`);
      let left = -1;
      await until('an empty inventory', 3 * this.#patience, async () => {
        left = (await port.inventory()).length;
        return left === 0;
      }).catch(() => expect(false, `${left} things are left; run the cleanup-owned command`));
      const ms = Math.round(clock.monotonic() - began);
      measure(db, clock, { metric: 'cleanup_ms', subject: this.jobId ?? 'none', value: ms });
      return `empty after ${(ms / 1000).toFixed(1)} s`;
    });
    await this.#r.stop();
  }

  #repo(): RepoRow {
    const { db, clock } = this.#r;
    const now = clock.now();
    db.prepare(
      `INSERT INTO repos (id, github_repo_id, full_name, trusted_ref, trusted_workflow, eligibility, eligibility_reason, capture_mode,
                          retention_hours, created_at, updated_at)
       VALUES (?, 0, 'midstep/driver', 'none', 'none', 'blocked', 'driver_only', 'rolling', 1, ?, ?) ON CONFLICT (github_repo_id) DO NOTHING`,
    ).run(newId('repo'), now, now);
    return db.prepare('SELECT * FROM repos WHERE github_repo_id = 0').get() as RepoRow;
  }

  /** Lets the person who signs in on this computer see the driver's run, as the owner of a repository sees theirs. */
  admitOperator(): void {
    this.#r.db.prepare('INSERT OR IGNORE INTO repo_members (repo_id, user_id) VALUES (?, ?)').run(this.#repo().id, this.#actor());
  }

  #actor(): string {
    const { db, clock } = this.#r;
    const found = db.prepare(`SELECT id FROM users WHERE kind = 'local-operator'`).get() as { id: string } | undefined;
    if (found !== undefined) return found.id;
    const id = newId('usr');
    db.prepare(`INSERT INTO users (id, kind, login, created_at) VALUES (?, 'local-operator', 'driver', ?)`).run(id, clock.now());
    return id;
  }
}

const isFork = (value: unknown): value is { guest: DriverGuest; close: () => Promise<void> } =>
  typeof value === 'object' && value !== null && 'guest' in value;

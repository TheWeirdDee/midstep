import { AppError, newId } from '../../controller/src/domain/core.ts';
import type { AttemptRow, PointRow, StepRow } from '../../controller/src/domain/rows.ts';
import { Forks } from '../../controller/src/replay/forks.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError } from '../../controller/src/virtax/port.ts';
import { CheckFailed, expect, type Checks } from './checks.ts';
import { pace, sleep, until } from './wait.ts';

export interface LifecycleDeps {
  readonly runtime: Runtime;
  readonly checks: Checks;
  /** The job that these checks may use up. Its machine is running and its step shells are being answered. */
  readonly jobId: string;
  readonly actor: string;
  /** Runs a step in the job's machine and gives back its exit code. */
  readonly step: (name: string, script: string) => Promise<number>;
  /** How long the cluster may take to let go of something. */
  readonly patienceMs: number;
}

/** Fails in the original at once, and in a copy, which has no network, never ends. */
const NEVER_ENDS = './fixtures/negative/wait-for-network.sh\n';
/** More memory than any server has. */
const TOO_MUCH_MIB = 16 * 1024 * 1024;

/**
 * What happens around the mechanism: which points are kept, what ends by itself, what is refused, and what is found
 * again after something was lost. It runs on a job of its own, after the checks that matter most.
 */
export async function lifecycle(deps: LifecycleDeps): Promise<void> {
  await retention(deps);
  const { jobs, clock, port } = deps.runtime;
  const failed = await neverEndingStep(deps);
  jobs.finish(deps.jobId, 'failed', null, clock.now());
  await until('the end of the second machine', deps.patienceMs, async () => (await port.inventory()).every((t) => t.kind !== 'machine'));
  await limits(deps, failed);
  await lost(deps, failed);
  await refusals(deps, failed);
}

async function retention({ runtime, checks, jobId, step, actor, patienceMs }: LifecycleDeps): Promise<void> {
  const { db, jobs, replays, port, ledger } = runtime;
  const cap = runtime.config.limits.points;
  const point = (name: string, role: 'pre' | 'failure') =>
    db
      .prepare(
        `SELECT p.* FROM points p JOIN steps s ON s.id = p.step_id WHERE s.job_id = ? AND s.ordinal = ? AND p.role = ? ORDER BY p.requested_at DESC`,
      )
      .get(jobId, ordinals.get(name), role) as PointRow | undefined;
  const ordinals = new Map<string, number>();
  const run = async (name: string, script = `echo ${name}\n`) => {
    ordinals.set(name, ordinals.size + 1);
    return step(name, script);
  };
  const onCluster = async () => new Set((await port.inventory()).filter((t) => t.kind === 'point').map((t) => t.id));

  await checks.run('retention.failure_only', async () => {
    jobs.setMode(jobId, 'failure-only', 'check');
    expect((await run('after-only', NEVER_ENDS)) === 1, 'the step did not fail');
    const { id } = stepAt(runtime, jobId, 1);
    expect(point('after-only', 'pre') === undefined, 'there is a point from before the step');
    expect(point('after-only', 'failure')?.state === 'ready', 'there is no point from after the step');
    const refused = refusal(() => replays.request({ jobId, stepId: id, count: 1, patchId: null, actor, key: newId('op') }));
    expect(refused === 'no_before_point', `a replay was ${refused ?? 'accepted'}`);
    return 'a point after the failure only; a replay was refused because there is none from before';
  });

  await checks.run('retention.rolling', async () => {
    jobs.setMode(jobId, 'rolling', 'check');
    for (const name of ['roll-1', 'roll-2', 'roll-3']) await run(name);
    const old = ['roll-1', 'roll-2'];
    await until('the end of the replaced points', patienceMs, () => old.every((name) => point(name, 'pre')?.state === 'deleted'));
    const there = await onCluster();
    for (const name of old) {
      const gone = point(name, 'pre')!;
      expect(gone.reason === 'rolled_forward', `the note says ${gone.reason}`);
      expect(!there.has(gone.provider_id!), 'the cluster still has a replaced point');
    }
    const newest = point('roll-3', 'pre');
    expect(newest?.state === 'ready' && there.has(newest.provider_id!), 'the newest point is not there');
    expect(there.has(point('after-only', 'failure')?.provider_id ?? ''), 'the point of the failed step went too');
    return 'of three points two were replaced and are gone from the cluster; the newest and the failed step’s are there';
  });

  await checks.run('retention.full', async () => {
    jobs.setMode(jobId, 'full-history', 'check');
    const gaveWay = () =>
      db.prepare(`SELECT count(*) AS n, max(requested_at) AS latest FROM points WHERE reason = 'made_room'`).get() as {
        n: number;
        latest: number;
      };
    let [most, ran] = [0, 0];
    // One step after another, until two of them could only have a point because an older one went.
    while (gaveWay().n < 2) {
      expect(ran <= cap + 2, `after ${ran} steps there was still room`);
      ran += 1;
      expect((await run(`keep-${ran}`)) === 0, `step ${ran} failed`);
      expect(point(`keep-${ran}`, 'pre')?.state === 'ready', `step ${ran} has no point`);
      most = Math.max(most, (await onCluster()).size, ledger.livePoints());
    }
    expect(most <= cap, `there were ${most} points, and the limit is ${cap}`);
    const { n, latest } = gaveWay();
    const { oldest } = db
      .prepare(
        `SELECT min(p.requested_at) AS oldest FROM points p JOIN steps s ON s.id = p.step_id
         WHERE p.state = 'ready' AND p.role = 'pre' AND s.state = 'passed'`,
      )
      .get() as { oldest: number };
    expect(latest < oldest, 'a newer point went before an older one');
    const { waited } = db.prepare('SELECT max(armed_at - created_at) AS waited FROM barriers WHERE job_id = ?').get(jobId) as {
      waited: number;
    };
    return `${ran} steps, each with its point, and never more than ${most} points at once with a limit of ${cap}; when it was full the ${n} oldest gave way, and a step waited at most ${waited} ms for the place`;
  });
  // Back in rolling mode, all but the newest make room for the two points that the next step needs.
  jobs.setMode(jobId, 'rolling', 'check over');
  await until('room for points', patienceMs, () => ledger.livePoints() + 3 <= cap);
}

/** A failed step with both its points, whose replay will not end by itself. */
async function neverEndingStep({ runtime, jobId, step }: LifecycleDeps): Promise<StepRow> {
  expect((await step('never-ends', NEVER_ENDS)) === 1, 'the step did not fail');
  const { n } = runtime.db.prepare('SELECT max(ordinal) AS n FROM steps WHERE job_id = ?').get(jobId) as { n: number };
  return stepAt(runtime, jobId, n);
}

async function limits({ runtime, checks, jobId, actor, patienceMs }: LifecycleDeps, failed: StepRow): Promise<void> {
  const { db, port, replays, inspections, ledger, config, clock } = runtime;
  const { machines: cap, replayTimeoutMs } = config.limits;
  const request = (count: number) => replays.request({ jobId, stepId: failed.id, count, patchId: null, actor, key: newId('op') });
  const attempts = (batch: string) => db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ?').all(batch) as AttemptRow[];
  const noCopies = () =>
    until('the end of the copies', patienceMs, async () => !(await port.inventory()).some((thing) => thing.role === 'fork'));

  await checks.run('limits.timeout', async () => {
    const batch = request(1);
    const done = await until('the end of the replay', replayTimeoutMs + patienceMs + 30_000, () =>
      attempts(batch).find((a) => !['queued', 'launching', 'running'].includes(a.state)),
    );
    expect(done.state === 'timed_out', `the replay ended as ${done.state} ${done.error_code ?? ''}`);
    expect((done.run_ms ?? 0) >= replayTimeoutMs - 50, `it was stopped after ${done.run_ms} ms`);
    await noCopies();
    return `stopped after ${((done.run_ms ?? 0) / 1000).toFixed(1)} s with a limit of ${replayTimeoutMs / 1000} s, reported as out of time and not as failed`;
  });

  let batch = '';
  await checks.run('limits.machines', async () => {
    batch = request(cap + 2);
    let [most, waiting] = [0, 0];
    const look = async () => {
      const now = attempts(batch);
      most = Math.max(most, (await port.inventory()).filter((t) => t.kind === 'machine').length);
      waiting = Math.max(waiting, most === cap ? now.filter((a) => a.state === 'queued').length : 0);
      return now.filter((a) => a.state === 'running').length;
    };
    await until(`${cap} running copies`, patienceMs, async () => (await look()) === cap || most > cap);
    const end = performance.now() + Math.min(3000, replayTimeoutMs / 4);
    while (performance.now() < end) {
      await look();
      await sleep(50);
    }
    expect(most <= cap, `there were ${most} machines, and the limit is ${cap}`);
    expect(waiting === 2, `${waiting} replays waited, not 2`);
    return `${cap + 2} asked for: ${cap} ran, 2 waited, never more than ${most} machines on the cluster`;
  });

  await checks.run('limits.cancel', async () => {
    expect(batch !== '', 'there is nothing to cancel');
    replays.cancel(batch, actor);
    const began = performance.now();
    const states = attempts(batch).map((a) => a.state);
    expect(!states.some((s) => ['queued', 'launching', 'running'].includes(s)), `after canceling: ${states.join(', ')}`);
    expect(states.includes('canceled'), 'nothing was canceled');
    await noCopies();
    await until('the room', patienceMs, () => ledger.used().machines === 0);
    return `${states.filter((s) => s === 'canceled').length} of ${states.length} canceled; the copies were gone and their room free after ${((performance.now() - began) / 1000).toFixed(1)} s`;
  });

  await checks.run('limits.session', async () => {
    const id = inspections.request({ jobId, stepId: failed.id, actor, key: newId('op') });
    const state = () => (db.prepare('SELECT state FROM inspection_sessions WHERE id = ?').get(id) as { state: string }).state;
    await until('the copy', patienceMs + 30_000, () => {
      expect(!['failed', 'closed'].includes(state()), 'the copy did not open');
      return state() === 'ready';
    });
    // Its time is moved, because ten minutes is long to wait.
    db.prepare('UPDATE inspection_sessions SET expires_at = ? WHERE id = ?').run(clock.now(), id);
    await until('the end of the session', patienceMs, () => state() === 'expired');
    await noCopies();
    const refused = await inspections.probe(id, 'processes', actor).then(
      () => null,
      (error: unknown) => (error instanceof AppError ? error.code : 'error'),
    );
    expect(refused === 'session_not_ready', 'it still answered');
    return 'closed as expired, its machine is gone, and it answers no more questions';
  });
}

async function lost({ runtime, checks, patienceMs }: LifecycleDeps, failed: StepRow): Promise<void> {
  const { db, port, ops, resources, ledger } = runtime;
  await checks.run('cleanup.lost', async () => {
    const holder = newId('ses');
    const ofHolder = async () => (await port.inventory()).filter((t) => t.holder === holder);
    await until('room', patienceMs, () => ledger.reserve(holder, 'driver', 5 * 60_000).admitted);
    // The machine is made, and the answer to that never arrives.
    const deaf = {
      ...port,
      startFork: async (spec: Parameters<typeof port.startFork>[0]) => {
        await port.startFork(spec);
        throw new ProviderError('outcome_unknown', 'answer-lost', 'the answer was thrown away by the check');
      },
    };
    const point = db.prepare(`SELECT * FROM points WHERE step_id = ? AND role = 'failure'`).get(failed.id) as PointRow;
    await new Forks(deaf, ops, resources).open(holder, point, AbortSignal.timeout(60_000));
    const made = await ofHolder();
    expect(made.filter((t) => t.kind === 'machine').length === 1, 'the machine was made more than once, or not found');
    // And now as if the program had died before it wrote any of them down.
    db.prepare('DELETE FROM resources WHERE holder = ?').run(holder);
    ledger.release(holder);
    const { orphansAdopted } = await resources.reconcile();
    await until('the end of the lost copy', patienceMs, async () => (await ofHolder()).length === 0);
    return `found by its label and not made twice; with its record gone too, all ${orphansAdopted} things of it were found and removed`;
  });

  await checks.run('cleanup.foreign', async () => {
    const id = await port.createNetwork({ name: 'midstep-foreign', operationId: newId('op'), role: 'fork', holder: newId('ses') });
    try {
      const { quarantined } = await resources.reconcile();
      expect(quarantined === 1, `${quarantined} things were set aside`);
      // Several rounds of the clean-up go by.
      await sleep(Math.min(pace.settleMs, patienceMs));
      expect(
        (await port.inventory()).some((t) => t.id === id),
        'it was deleted',
      );
      return 'a network with our label that no record explains was set aside and still there after the next clean-ups';
    } finally {
      await port.remove('network', id, AbortSignal.timeout(30_000));
    }
  });
}

async function refusals({ runtime, checks, jobId, actor, patienceMs }: LifecycleDeps, failed: StepRow): Promise<void> {
  const { db, port, ops, forks, resources, replays, config } = runtime;
  const { guest } = config.limits;
  await checks.run('refusal.no_room', async () => {
    const holder = newId('ses');
    const made = (key: string, kind: 'network' | 'disk' | 'machine') =>
      ({ key, kind, role: 'fork', holder, name: `midstep-${holder}-${key}` }) as const;
    const template = db.prepare(`SELECT provider_id FROM resources WHERE kind = 'disk' AND role = 'template' AND state = 'live'`).get() as
      { provider_id: string } | undefined;
    expect(template !== undefined, 'there is no disk to start from');
    let code = '';
    try {
      const network = await ops.create(made('network', 'network'), (tag) => port.createNetwork(tag));
      const disk = await ops.create(made('disk', 'disk'), (tag) =>
        port.copyDisk({ ...tag, disk: template!.provider_id }, AbortSignal.timeout(60_000)),
      );
      await ops.create(made('machine', 'machine'), (tag) =>
        port.bootMachine({ ...tag, disk, network, cpus: guest.cpus, memoryMiB: TOO_MUCH_MIB, egress: 'none' }),
      );
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      code = error.kind;
    } finally {
      forks.close(holder);
    }
    expect(['exhausted', 'invalid'].includes(code), code === '' ? 'the machine was made' : `the refusal was understood as ${code}`);
    await until('the end of what was made for it', patienceMs, () => resources.settled(holder));
    expect(!(await port.inventory()).some((t) => t.holder === holder), 'something of it is left');
    return `refused as ${code === 'exhausted' ? 'no room' : 'not possible'}, and its network and disk were removed`;
  });

  await checks.run('refusal.point_gone', async () => {
    const point = db.prepare(`SELECT * FROM points WHERE step_id = ? AND role = 'pre'`).get(failed.id) as PointRow;
    await port.remove('point', point.provider_id!, AbortSignal.timeout(60_000));
    const batch = replays.request({ jobId, stepId: failed.id, count: 1, patchId: null, actor, key: newId('op') });
    const done = await until('the end of the replay', patienceMs + 30_000, () => {
      const row = db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ?').get(batch) as AttemptRow;
      return ['queued', 'launching', 'running'].includes(row.state) ? null : row;
    });
    expect(
      done.state === 'infra_failed' && done.error_code === 'provider_missing' && done.exit_code === null,
      `it ended as ${done.state} ${done.error_code ?? ''}`,
    );
    await until('the end of the copy', patienceMs, async () => !(await port.inventory()).some((t) => t.holder === done.id));
    return 'reported as missing from the cluster, with no exit code, and nothing is left of the try';
  });
}

function stepAt({ db }: Runtime, jobId: string, ordinal: number): StepRow {
  const row = db.prepare('SELECT * FROM steps WHERE job_id = ? AND ordinal = ?').get(jobId, ordinal) as StepRow | undefined;
  if (row === undefined) throw new CheckFailed('the controller has no record of the step');
  return row;
}

function refusal(work: () => unknown): string | null {
  try {
    work();
    return null;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
}

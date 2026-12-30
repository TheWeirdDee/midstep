import { afterEach, describe, expect, test } from 'vitest';
import type { BatchView, JobDetail, SessionView } from '@midstep/contract';
import { Evidence } from '../src/evidence/evidence.ts';
import { ProviderError, type VirtaxPort } from '../src/virtax/port.ts';
import type { JobRow } from '../src/domain/rows.ts';
import { Harness, OWNER } from './harness.ts';

/**
 * The controller as a whole: signed events in, the real SDK client out to upstream's own fake cluster. This shows that
 * the logic holds together. It says nothing about real machines, memory or packets.
 */
let h: Harness;
afterEach(() => h.stop());

const machines = async () => (await h.port.inventory()).filter((thing) => thing.kind === 'machine');
const owned = async () =>
  (await h.port.inventory()).filter((thing) => thing.role !== 'template').map((thing) => `${thing.kind}:${thing.role}`);

describe('a job from demand to evidence', () => {
  test('a failing step ends with two confirmed points, and nothing else is left', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    expect(await h.step(machine, 1, 0)).toEqual(['release', 'ok']);
    expect(await h.step(machine, 2, 1)).toEqual(['release', 'ok', 'release']);
    expect((await h.completed('failure')).statusCode).toBe(202);
    await h.rounds();
    expect(h.job()).toMatchObject({ state: 'failed', conclusion: 'failure' });
    const points = h.points();
    // The first step passed, so rolling mode gave its point up. The failed step keeps both of its own.
    expect(points.map((p) => [p.role, p.state, p.reason])).toEqual([
      ['pre', 'deleted', 'rolled_forward'],
      ['pre', 'ready', null],
      ['failure', 'ready', null],
    ]);
    expect(points.slice(1).every((p) => p.barrier_confirmed === 1 && p.expires_at !== null)).toBe(true);
    expect(await owned()).toEqual(['point:original', 'point:original']);
    expect(h.runtime.ledger.used().machines).toBe(0);
  });

  test('a passing job leaves nothing behind', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    await h.completed('success');
    await h.rounds();
    expect(h.job().state).toBe('passed');
    expect(await owned()).toEqual([]);
  });

  test('the registration goes to the machine once, by file, and is never stored', async () => {
    h = await Harness.start();
    await h.running();
    const jit = 'dGVzdC1vbmx5LWppdA==';
    const dump = JSON.stringify(
      (h.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) =>
        h.db.prepare(`SELECT * FROM "${t.name}"`).all(),
      ),
    );
    expect(dump).not.toContain(jit);
    expect(h.github.runners).toHaveLength(1);
  });

  test('steps GitHub ran that were not instrumented are listed as not covered', async () => {
    h = await Harness.start();
    const { machine, job } = await h.running();
    await h.step(machine, 1, 0);
    const at = (offset: number) => new Date(h.clock.now() + offset).toISOString();
    await h.completed('success', [
      { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success', started_at: at(-90_000), completed_at: at(-80_000) },
      { number: 2, name: 'Run tests', status: 'completed', conclusion: 'success', started_at: at(-5000), completed_at: at(1000) },
    ]);
    await h.rounds();
    const { steps } = (await h.get(`/api/jobs/${job.id}`)).json<JobDetail>();
    expect(steps.map((s) => [s.name, s.coverage, s.unsupportedReason])).toEqual([
      ['Set up job', 'unsupported', 'not_instrumented'],
      ['Run tests', 'observed', null],
    ]);
    // What an owner publishes has the same order, without the names.
    expect(new Evidence(h.db, h.clock, 'none').document(job.id).steps.map((s) => s.coverage)).toEqual(['unsupported', 'observed']);
  });

  // The times are those of a real job, run 52857043297 of TheWeirdDee/shop-example, as far apart as they were there.
  test('short steps next to each other keep their names, also with a skipped one in the same second', async () => {
    h = await Harness.start();
    const { machine, job } = await h.running();
    await h.step(machine, 1, 0);
    await h.step(machine, 2, 1);
    const second = Math.floor(h.clock.now() / 1000) * 1000;
    const seen = h.db.prepare('UPDATE steps SET started_at = ?, finished_at = ? WHERE job_id = ? AND ordinal = ?');
    seen.run(second - 4048, second - 1962, job.id, 1);
    seen.run(second - 1550, second - 170, job.id, 2);
    const listed = (number: number, name: string, conclusion: string, from: number, to: number) => ({
      number,
      name,
      status: 'completed',
      conclusion,
      started_at: new Date(second + from * 1000).toISOString(),
      completed_at: new Date(second + to * 1000).toISOString(),
    });
    await h.completed('failure', [
      listed(3, 'Run actions/checkout@v7', 'success', -21, -19),
      listed(4, 'Run actions/setup-node@v7', 'success', -19, -6),
      listed(5, 'Start the service', 'success', -6, -2),
      listed(6, 'Test', 'failure', -2, 0),
      listed(10, 'Post Run actions/setup-node@v7', 'skipped', 0, 0),
      listed(11, 'Post Run actions/checkout@v7', 'success', 0, 1),
    ]);
    await h.rounds();
    const { steps } = (await h.get(`/api/jobs/${job.id}`)).json<JobDetail>();
    expect(steps.filter((s) => s.coverage === 'observed').map((s) => s.name)).toEqual(['Start the service', 'Test']);
    expect(steps.map((s) => s.unsupportedReason)).not.toContain('match_ambiguous');
  });

  test('when GitHub gives the runner to another job, the work follows the runner', async () => {
    h = await Harness.start();
    await h.enroll();
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id: 1 }) });
    await h.rounds(2);
    const { runner_name, machine_id } = h.job();
    await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ id: 2, runner_name, runner_id: 500 }) });
    await h.rounds(1);
    const rows = h.db.prepare('SELECT github_job_id, state, machine_id FROM jobs ORDER BY github_job_id').all();
    expect(rows).toEqual([
      { github_job_id: 1, state: 'queued', machine_id: null },
      { github_job_id: 2, state: 'running', machine_id },
    ]);
  });
});

describe('capture modes', () => {
  test('failure-only takes no before-point, so there is nothing to replay', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob({ captureMode: 'failure-only' });
    expect(h.points().map((p) => p.role)).toEqual(['failure']);
    const refused = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    expect([refused.statusCode, refused.json()]).toMatchObject([409, { error: { code: 'no_before_point' } }]);
  });

  test('disabled takes none', async () => {
    h = await Harness.start();
    await h.failedJob({ captureMode: 'disabled' });
    expect(h.points()).toEqual([]);
    expect(h.steps().map((s) => s.state)).toEqual(['passed', 'failed']);
  });

  test('a point that somebody removed from the cluster is not offered any more', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    const [, pre, failure] = h.points();
    await h.port.remove('point', pre!.provider_id!, AbortSignal.timeout(5000));
    // One look at the cluster is not enough to give a point up.
    for (let i = 0; i < 2; i += 1) {
      h.clock.advance(120_000);
      await h.rounds();
    }
    expect(h.points().slice(1)).toMatchObject([
      { state: 'deleted', reason: 'vanished' },
      { id: failure!.id, state: 'ready' },
    ]);
    const refused = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    expect([refused.statusCode, refused.json()]).toMatchObject([
      409,
      { error: { code: 'point_evicted', message: 'It is no longer on the cluster.' } },
    ]);
    expect(h.runtime.ledger.livePoints()).toBe(1);
  });

  test('full history keeps every point of a failed job until it expires', async () => {
    h = await Harness.start();
    await h.failedJob({ captureMode: 'full-history', retentionHours: 2 });
    expect(h.points().map((p) => p.state)).toEqual(['ready', 'ready', 'ready']);
    h.clock.advance(2 * 3_600_000 + 1000);
    await h.rounds();
    expect(h.points().map((p) => [p.state, p.reason])).toEqual(Array(3).fill(['deleted', 'expired']));
    expect(await owned()).toEqual([]);
  });

  describe('when there is no more room', () => {
    const kept = () => h.points().map((p) => [p.role, p.state, p.reason]);
    const reasons = () => h.db.prepare('SELECT reason FROM barriers ORDER BY rowid').all() as { reason: string | null }[];
    /** A job whose second step failed, and a second job that has just begun. */
    const second = async (options: Parameters<typeof Harness.start>[0], mode = 'full-history') => {
      h = await Harness.start(options);
      await h.failedJob({ captureMode: mode });
      h.githubJob += 1;
      return (await h.begin()).machine;
    };

    test('a step waits for the place of the oldest point that is not needed, and the failed step gets both of its own', async () => {
      h = await Harness.start({ env: { MIDSTEP_MAX_POINTS: '2' } });
      const { machine } = await h.running({ captureMode: 'full-history' });
      expect(await h.step(machine, 1, 0)).toEqual(['release', 'ok']);
      expect(await h.step(machine, 2, 1)).toEqual(['release', 'ok', 'release']);
      expect(kept()).toEqual([
        ['pre', 'deleted', 'made_room'],
        ['pre', 'ready', null],
        ['failure', 'ready', null],
      ]);
    });

    test('the points of earlier jobs make room too, but not those of a failed step', async () => {
      const machine = await second({ env: { MIDSTEP_MAX_POINTS: '4' } });
      expect(await h.step(machine, 1, 1)).toEqual(['release', 'ok', 'release']);
      expect(kept()).toEqual([
        ['pre', 'deleted', 'made_room'],
        ['pre', 'ready', null],
        ['failure', 'ready', null],
        ['pre', 'ready', null],
        ['failure', 'ready', null],
      ]);
    });

    test('a before-point never takes the last place, which is kept for the failure', async () => {
      const machine = await second({ env: { MIDSTEP_MAX_POINTS: '3' } }, 'rolling');
      expect(await h.step(machine, 1, 1)).toEqual(['uncaptured', 'ok', 'release']);
      expect(reasons().slice(-2)).toEqual([{ reason: 'point_cap' }, { reason: null }]);
      expect(h.runtime.ledger.livePoints()).toBe(3);
    });

    test('a step does not wait when nothing can be given up', async () => {
      const machine = await second({ env: { MIDSTEP_MAX_POINTS: '2' } }, 'rolling');
      const nonce = 'nonce-0000000000000001';
      const asked = await h.ask({
        op: 'register',
        machine,
        kind: 'pre',
        ordinal: 1,
        nonce,
        scriptSha256: 'b'.repeat(64),
        shimVersion: '1',
      });
      expect(await h.ask({ op: 'arm', machine, barrier: asked.barrier, nonce })).toMatchObject({
        verdict: 'uncaptured',
        reason: 'point_cap',
      });
    });

    test('a step does not wait for ever for a point that will not go', async () => {
      const machine = await second({
        env: { MIDSTEP_MAX_POINTS: '4' },
        wrapPort: (port) => ({
          ...port,
          remove: (kind, id, signal) =>
            kind === 'point' ? Promise.reject(new ProviderError('conflict', 'in-use', 'x')) : port.remove(kind, id, signal),
        }),
      });
      const { verdict, barrier } = await h.barrier(machine, 'pre', 1, 'nonce-0000000000000001');
      expect(verdict).toBe('wait');
      expect(h.points().map((p) => p.state)).toEqual(['deleting', 'ready', 'ready']);
      h.clock.advance(10_000);
      const poll = { op: 'poll', machine, barrier, nonce: 'nonce-0000000000000001' };
      expect(await h.ask(poll)).toMatchObject({ verdict: 'uncaptured', reason: 'point_cap' });
      expect(h.db.prepare('SELECT state FROM steps ORDER BY rowid DESC LIMIT 1').get()).toEqual({ state: 'running' });
    });
  });
});

describe('the barrier', () => {
  const nonce = 'nonce-0000000000000001';
  const register = (machine: string, extra = {}) =>
    h.ask({ op: 'register', machine, kind: 'pre', ordinal: 1, nonce, scriptSha256: 'b'.repeat(64), shimVersion: '1', ...extra });

  test('is not released when the capture is accepted, only when the point is ready', async () => {
    let ready: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (ready = resolve));
    h = await Harness.start({
      wrapPort: (port) => ({ ...port, untilPointReady: async (id, signal) => (await gate, port.untilPointReady(id, signal)) }),
    });
    const { machine } = await h.running();
    const { barrier } = await register(machine);
    await h.ask({ op: 'arm', machine, barrier, nonce });
    await h.runtime.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.points()[0]!.state).toBe('capturing');
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('wait');
    expect(h.steps()[0]!.state).toBe('blocked');
    ready();
    await h.runtime.idle();
    expect(h.points()[0]).toMatchObject({ state: 'ready', barrier_confirmed: 0 });
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('release');
    expect(h.points()[0]!.barrier_confirmed).toBe(1);
  });

  test('does not wait for the clean-up of other machines', async () => {
    let gone: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (gone = resolve));
    let removing = 0;
    h = await Harness.start({
      env: { MIDSTEP_MAX_ORIGINALS: '2' },
      wrapPort: (port) => ({
        ...port,
        remove: async (kind, id, signal) => {
          removing += 1;
          await slow;
          return port.remove(kind, id, signal);
        },
      }),
    });
    await h.running();
    await h.completed('success');
    await h.runtime.tick();
    expect(removing).toBe(1);

    // The machine of the first job is still being stopped. A second job comes, and its first step asks.
    h.githubJob += 1;
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await h.runtime.tick();
    await until(() => h.job().runner_name !== null && h.job().machine_id !== null);
    const { runner_name, machine_id: machine } = h.job();
    await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ runner_name, runner_id: 501 }) });
    await h.runtime.tick();
    const { barrier } = await register(machine!);
    await h.ask({ op: 'arm', machine, barrier, nonce });
    // No further round: the question itself starts the capture.
    await until(() => h.points()[0]?.state === 'ready');
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('release');
    expect(removing).toBe(1);
    expect(h.count(`SELECT count(*) AS n FROM measurements WHERE metric = 'step_held_ms' AND value >= 0`)).toBe(1);
    gone();
    await h.rounds();
  });

  test('starts no capture for a controller that has lost its lock', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    const { barrier } = await register(machine);
    h.db.prepare(`UPDATE leader SET owner = 'another'`).run();
    await h.ask({ op: 'arm', machine, barrier, nonce });
    await h.runtime.idle();
    expect(h.points()).toMatchObject([{ state: 'requested', provider_id: null }]);
  });

  test('a lost `arm` is made good by the next poll, which only a waiting shell sends', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    const { barrier } = await register(machine);
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('wait');
    await h.rounds(1);
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('release');
    expect(h.points()).toMatchObject([{ state: 'ready', barrier_confirmed: 1 }]);
  });

  test('holds a fork that repeats the original’s own question', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`);
    await h.runtime.tick();
    await h.runtime.idle();
    const fork = (await machines())[0]!;
    expect(fork.role).toBe('fork');
    const row = h.db.prepare(`SELECT * FROM barriers WHERE kind = 'pre' ORDER BY rowid DESC`).get() as { id: string; nonce: string };
    for (const labelRole of ['fork', 'original', undefined]) {
      for (const op of ['arm', 'poll', 'abandon']) {
        const answer = await h.ask({ op, machine: fork.id, labelRole, barrier: row.id, nonce: row.nonce });
        expect(answer).toEqual({ verdict: 'hold', reason: 'not_original' });
      }
      expect((await register(fork.id, { labelRole })).verdict).toBe('hold');
    }
  });

  test('holds unknown machines, wrong nonces, other runs and machines whose job is over', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    expect(await register('mch_unknown')).toEqual({ verdict: 'hold', reason: 'unknown_machine' });
    expect(await register(machine, { runId: 1 })).toEqual({ verdict: 'hold', reason: 'run_mismatch' });
    const { barrier } = await register(machine);
    expect((await h.ask({ op: 'arm', machine, barrier, nonce: 'nonce-9999999999999999' })).verdict).toBe('hold');
    await h.completed('cancelled');
    await h.runtime.tick();
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('hold');
  });

  test('makes a runner wait while GitHub has not said which job it took', async () => {
    h = await Harness.start();
    await h.enroll();
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    await h.rounds(2);
    expect(await register(h.job().machine_id!)).toEqual({ verdict: 'wait', reason: 'assignment_unconfirmed' });
  });

  test('a capture that fails or takes too long lets the original go on, and says why', async () => {
    h = await Harness.start({
      wrapPort: (port) => ({ ...port, untilPointReady: () => Promise.reject(new ProviderError('point_failed', 'point-failed', 'x')) }),
    });
    const { machine } = await h.running();
    expect(await h.step(machine, 1, 0)).toEqual(['uncaptured', 'ok']);
    await h.rounds(2);
    expect(h.points()[0]).toMatchObject({ state: 'failed', reason: 'provider_point_failed' });
    expect(h.steps()[0]!.state).toBe('passed');
    expect((await owned()).filter((thing) => thing.startsWith('point'))).toEqual([]);
  });

  test('a point whose step shell never came back is not offered', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    const { barrier } = await register(machine);
    await h.ask({ op: 'arm', machine, barrier, nonce });
    await h.rounds(1);
    // The shell gives up instead of asking again, so nothing proves that it was still waiting at the capture.
    await h.ask({ op: 'abandon', machine, barrier, nonce });
    await h.rounds();
    expect(h.points()[0]).toMatchObject({ state: 'deleted', reason: 'barrier_not_confirmed' });
  });

  test('asking twice changes nothing', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    const first = await register(machine);
    expect(await register(machine)).toEqual(first);
    await h.ask({ op: 'arm', machine, barrier: first.barrier, nonce });
    await h.ask({ op: 'arm', machine, barrier: first.barrier, nonce });
    await h.rounds(1);
    expect(h.points()).toHaveLength(1);
    expect((await register(machine, { nonce: 'nonce-other-0000000001' })).verdict).toBe('uncaptured');
  });
});

describe('a point whose time is up', () => {
  test('starts nothing any more, also before it is swept away', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.clock.advance(24 * 3_600_000 + 1000);
    await h.signIn();
    for (const [path, body] of [
      ['inspect', undefined],
      ['replays', { count: 1 }],
    ] as const) {
      const answer = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/${path}`, body);
      expect(answer.statusCode).toBe(409);
      expect(answer.json()).toMatchObject({ error: { code: 'point_evicted', message: 'The retention period ended.' } });
    }
    expect(h.points().map(({ role, state }) => `${role} ${state}`)).toEqual(['pre deleted', 'pre ready', 'failure ready']);
    await h.rounds();
    expect(h.points().every((point) => point.state === 'deleted')).toBe(true);
    expect(await owned()).toEqual([]);
    expect(h.count('SELECT COUNT(*) AS n FROM reservations WHERE released_at IS NULL')).toBe(0);
    // What was recorded about the job stays.
    expect((await h.get(`/api/jobs/${job.id}`)).json<JobDetail>().steps.find((step) => step.id === failed.id)?.state).toBe('failed');
  });

  test('is not taken away from a replay that has already started', async () => {
    let go: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (go = resolve));
    h = await Harness.start({
      wrapPort: (port) => ({ ...port, startFork: async (spec) => (await gate, port.startFork(spec)) }),
    });
    const { job, failed } = await h.failedJob();
    // One minute before the end.
    h.clock.advance(24 * 3_600_000 - 60_000);
    await h.signIn();
    expect((await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 })).statusCode).toBe(202);
    await h.runtime.tick();
    h.clock.advance(61_000);
    await h.runtime.tick();
    const pre = () => h.points().findLast((point) => point.role === 'pre')!;
    expect(pre().state).toBe('ready');
    expect((await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 })).statusCode).toBe(409);
    go();
    await h.runtime.idle();
    expect(h.db.prepare('SELECT state, exit_code FROM replay_attempts').all()).toEqual([{ state: 'command_failed', exit_code: 1 }]);
    await h.rounds();
    expect(pre().state).toBe('deleted');
    expect(await owned()).toEqual([]);
  });
});

describe('two jobs at once', () => {
  const nonce = (machine: string, ordinal: number) => `nonce-${machine}-${ordinal}`.padEnd(20, '0');

  test('each has its own machine, steps and points, and cannot use what belongs to the other', async () => {
    h = await Harness.start({ env: { MIDSTEP_MAX_ORIGINALS: '2', MIDSTEP_MAX_MACHINES: '4' } });
    await h.enroll();
    for (const id of [1, 2]) await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id }) });
    await h.rounds(2);
    const jobOf = (id: number) => h.db.prepare('SELECT * FROM jobs WHERE github_job_id = ?').get(id) as JobRow;
    for (const id of [1, 2]) {
      const { runner_name } = jobOf(id);
      await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ id, runner_name, runner_id: 500 + id }) });
    }
    await h.rounds(1);
    const [one, two] = [jobOf(1).machine_id!, jobOf(2).machine_id!];
    expect(new Set([one, two]).size).toBe(2);

    const [first, second] = await Promise.all([one, two].map((machine) => h.barrier(machine, 'pre', 1, nonce(machine, 1))));
    expect([first!.verdict, second!.verdict]).toEqual(['release', 'release']);
    for (const op of ['arm', 'poll', 'abandon']) {
      expect(await h.ask({ op, machine: two, barrier: first!.barrier, nonce: nonce(one, 1) })).toEqual({
        verdict: 'hold',
        reason: 'barrier_mismatch',
      });
    }
    await h.ask({ op: 'finish', machine: one, ordinal: 1, nonce: nonce(one, 1), exitCode: 1, durationMs: 1 });
    // The other machine says that the step of the first one passed. That changes nothing.
    await h.ask({ op: 'finish', machine: two, ordinal: 1, nonce: nonce(one, 1), exitCode: 0, durationMs: 1 });
    await h.ask({ op: 'finish', machine: two, ordinal: 1, nonce: nonce(two, 1), exitCode: 0, durationMs: 1 });
    expect((await h.barrier(one, 'failure', 1, nonce(one, 1))).verdict).toBe('release');
    for (const [id, conclusion] of [
      [1, 'failure'],
      [2, 'success'],
    ] as const) {
      const { runner_name } = jobOf(id);
      await h.webhook('workflow_job', { action: 'completed', workflow_job: h.workflowJob({ id, runner_name, conclusion }) });
    }
    await h.rounds();
    const left = h.db
      .prepare(
        `SELECT j.github_job_id AS id, p.role, p.source_machine AS machine FROM points p JOIN jobs j ON j.id = p.job_id WHERE p.state = 'ready' ORDER BY p.role`,
      )
      .all();
    expect(left).toEqual([
      { id: 1, role: 'failure', machine: one },
      { id: 1, role: 'pre', machine: one },
    ]);
    expect([jobOf(1).state, jobOf(2).state]).toEqual(['failed', 'passed']);
    expect(await machines()).toEqual([]);
  });

  test('the second waits when there is room for one', async () => {
    h = await Harness.start();
    await h.enroll();
    for (const id of [1, 2]) await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id }) });
    await h.rounds(2);
    const states = () => (h.db.prepare('SELECT state FROM jobs ORDER BY github_job_id').all() as { state: string }[]).map((j) => j.state);
    expect(states()).toEqual(['provisioning', 'queued']);
    await h.webhook('workflow_job', { action: 'completed', workflow_job: h.workflowJob({ id: 1, conclusion: 'cancelled' }) });
    await h.rounds(3);
    expect(states()).toEqual(['canceled', 'provisioning']);
  });
});

describe('when there is no space left', () => {
  test('on the cluster, the step runs without a point and the job goes on', async () => {
    h = await Harness.start({
      wrapPort: (port) => ({ ...port, capture: () => Promise.reject(new ProviderError('exhausted', 'no-space', 'x')) }),
    });
    const { machine } = await h.running();
    expect(await h.step(machine, 1, 0)).toEqual(['uncaptured', 'ok']);
    expect(await h.step(machine, 2, 1)).toEqual(['uncaptured', 'ok', 'uncaptured']);
    await h.completed('failure');
    await h.rounds();
    const { job, steps } = { job: h.job(), steps: h.steps() };
    expect(job.state).toBe('failed');
    expect(h.points().map(({ state, reason }) => `${state} ${reason}`)).toEqual(Array(3).fill('failed provider_exhausted'));
    const refused = await h.write('POST', `/api/jobs/${job.id}/steps/${steps[1]!.id}/replays`, { count: 1 });
    expect(refused.json()).toMatchObject({ error: { code: 'point_failed' } });
    expect(await owned()).toEqual([]);
  });

  test('for the database, nothing is acknowledged that was not written down, and work goes on afterwards', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    const pages = h.db.pragma('page_count', { simple: true }) as number;
    h.db.pragma(`max_page_count = ${pages}`);
    const refused = async () => {
      const answers = [];
      for (let i = 0; i < 40; i += 1) {
        answers.push((await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id: 9100 + i }) })).statusCode);
      }
      return answers;
    };
    const codes = await refused();
    // GitHub shows these as failed, so they can be sent again.
    expect(codes).toContain(500);
    expect(h.count('SELECT COUNT(*) AS n FROM webhook_deliveries')).toBe(2 + codes.filter((code) => code === 202).length);
    h.db.pragma('max_page_count = 1073741823');
    expect(await h.step(machine, 1, 0)).toEqual(['release', 'ok']);
    await h.completed('success');
    await h.rounds();
    expect(h.db.prepare('SELECT state FROM jobs WHERE github_job_id = 9001').get()).toEqual({ state: 'passed' });
  });
});

describe('replays', () => {
  test('each attempt has a fork of its own, and the count says what happened to all of them', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.replayResults.push({ exit: 1 }, { exit: 0 }, { exit: 143, timeout: true }, { exit: 1 });
    const forks = new Set<string>();
    h.onExec = (exec) => {
      if (exec.command[0]!.endsWith('replay')) forks.add(exec.machine);
      return undefined;
    };
    const asked = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 4 });
    expect(asked.statusCode).toBe(202);
    await h.rounds(8);
    const batch = (await h.get(`/api/replays/${asked.json<BatchView>().id}`)).json<BatchView>();
    expect(batch.state).toBe('completed');
    expect(batch.counts).toEqual({
      requested: 4,
      launched: 4,
      completed: 3,
      passed: 1,
      commandFailed: 2,
      timedOut: 1,
      infraFailed: 0,
      canceled: 0,
      pending: 0,
    });
    expect(batch.summary).toBe('Mixed outcomes: 2 of 3 completed replays failed. 4 requested: 1 timed out.');
    expect(forks.size).toBe(4);
    expect(
      h
        .commands()
        .filter((c) => /quarantine|replay/.test(c))
        .slice(0, 2),
    ).toEqual(['midstep-quarantine', expect.stringMatching(/midstep-(quarantine|replay)/)]);
    expect(await owned()).toEqual(['point:original', 'point:original']);
    expect(h.runtime.ledger.used().machines).toBe(0);
  });

  test('the cap on machines is never passed', async () => {
    h = await Harness.start({ env: { MIDSTEP_MAX_MACHINES: '2' } });
    const { job, failed } = await h.failedJob();
    let most = 0;
    h.onExec = () => void (most = Math.max(most, h.runtime.ledger.used().machines));
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 5 });
    await h.rounds(8);
    expect(most).toBe(2);
    expect(h.count(`SELECT COUNT(*) AS n FROM replay_attempts WHERE state = 'command_failed'`)).toBe(5);
  });

  test('a repeated request is the same batch, and a reused key for something else is refused', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    const url = `/api/jobs/${job.id}/steps/${failed.id}/replays`;
    const key = { 'idempotency-key': 'same-key-0001' };
    const first = (await h.write('POST', url, { count: 1 }, key)).json<BatchView>().id;
    expect((await h.write('POST', url, { count: 1 }, key)).json<BatchView>().id).toBe(first);
    expect((await h.write('POST', url, { count: 2 }, key)).json()).toMatchObject({ error: { code: 'idempotency_mismatch' } });
  });

  test('cancel stops what is waiting and what is running, and cleans up', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    const id = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 5 })).json<BatchView>().id;
    await h.runtime.tick();
    const canceled = (await h.write('POST', `/api/replays/${id}/cancel`)).json<BatchView>();
    expect([canceled.state, canceled.counts.canceled]).toEqual(['canceled', 5]);
    await h.rounds();
    expect(await machines()).toEqual([]);
    expect(h.runtime.ledger.used().machines).toBe(0);
  });

  test('a fork that is not what was asked for is torn down before anything runs in it', async () => {
    h = await Harness.start({
      wrapPort: (port) => ({
        ...port,
        machine: async (id) => {
          const facts = await port.machine(id);
          if (facts.role !== 'fork') return facts;
          return { ...facts, nets: facts.nets.map((net) => ({ ...net, egress: 'all' as const })) };
        },
      }),
    });
    const { job, failed } = await h.failedJob();
    h.execs.length = 0;
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    await h.rounds();
    expect(h.commands()).toEqual([]);
    expect(h.db.prepare('SELECT state, error_code FROM replay_attempts').all()).toEqual([
      { state: 'infra_failed', error_code: 'isolation_unverified' },
    ]);
    expect(await machines()).toEqual([]);
  });

  test('a machine whose network is not what was asked for never gets a runner', async () => {
    h = await Harness.start({
      wrapPort: (port) => ({
        ...port,
        machine: async (id) => {
          const facts = await port.machine(id);
          return { ...facts, nets: facts.nets.map((net) => ({ ...net, egress: 'all' as const })) };
        },
      }),
    });
    await h.enroll();
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    await h.rounds();
    expect(h.job()).toMatchObject({ state: 'infra_error', error_code: 'isolation_unverified' });
    expect(h.github.runners).toEqual([]);
    expect(await machines()).toEqual([]);
  });

  test('a copied runner that cannot be stopped means no replay', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.onExec = (exec) => (exec.command[0]!.endsWith('quarantine') ? { code: 1 } : undefined);
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    await h.rounds();
    expect(h.commands().filter((c) => c.startsWith('midstep-replay'))).toEqual([]);
    expect(h.db.prepare('SELECT state, error_code FROM replay_attempts').all()).toEqual([
      { state: 'infra_failed', error_code: 'quarantine_failed' },
    ]);
  });

  test('an answer of the replay helper that says nothing is an ended attempt without a result', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.onExec = (exec) => (exec.command[0]!.endsWith('replay') ? { code: 1, errors: 'no such file' } : undefined);
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    await h.rounds();
    expect(h.db.prepare('SELECT state, error_code, finished_at FROM replay_attempts').all()).toEqual([
      { state: 'infra_failed', error_code: 'replay_helper_failed', finished_at: expect.any(Number) },
    ]);
  });
});

describe('inspection', () => {
  const open = async (): Promise<SessionView> => {
    const { job, failed } = await h.failedJob();
    const asked = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`);
    expect(asked.statusCode).toBe(202);
    await h.runtime.tick();
    await h.runtime.idle();
    return (await h.get(`/api/sessions/${asked.json<SessionView>().id}`)).json<SessionView>();
  };

  test('opens the failure point, answers the fixed questions, and ends with the machine', async () => {
    h = await Harness.start();
    const session = await open();
    expect(session.state).toBe('ready');
    const probe = await h.write('POST', `/api/sessions/${session.id}/probe`, { probe: 'processes' });
    expect(probe.json()).toMatchObject({ probe: 'processes', exitCode: 0, output: 'answer to processes\n' });
    expect((await h.write('POST', `/api/sessions/${session.id}/probe`, { probe: 'processes; id' })).statusCode).toBe(400);
    expect((await h.write('POST', `/api/sessions/${session.id}/close`)).json<SessionView>().state).toBe('closing');
    await h.rounds();
    expect((await h.get(`/api/sessions/${session.id}`)).json<SessionView>().state).toBe('closed');
    expect(await machines()).toEqual([]);
  });

  test('expires by itself', async () => {
    h = await Harness.start();
    const session = await open();
    h.clock.advance(10 * 60_000 + 1000);
    await h.rounds();
    expect((await h.get(`/api/sessions/${session.id}`)).json<SessionView>().state).toBe('expired');
    expect((await h.write('POST', `/api/sessions/${session.id}/probe`, { probe: 'processes' })).statusCode).toBe(409);
    expect(await machines()).toEqual([]);
  });

  test('has its whole time from when it opens, however long it waited for room', async () => {
    h = await Harness.start({ env: { MIDSTEP_MAX_MACHINES: '1' } });
    const { job, failed } = await h.failedJob();
    const url = `/api/jobs/${job.id}/steps/${failed.id}/inspect`;
    const first = (await h.write('POST', url)).json<SessionView>().id;
    await h.rounds(1);
    const second = (await h.write('POST', url)).json<SessionView>().id;
    const look = async () => (await h.get(`/api/sessions/${second}`)).json<SessionView>();
    h.clock.advance(9 * 60_000);
    await h.rounds(1);
    expect((await look()).state).toBe('queued');
    await h.write('POST', `/api/sessions/${first}/close`);
    await h.rounds();
    const session = await look();
    expect(session.state).toBe('ready');
    expect(Date.parse(session.expiresAt) - h.clock.now()).toBeGreaterThan(9.9 * 60_000);
    h.clock.advance(9 * 60_000);
    await h.rounds(1);
    expect((await look()).state).toBe('ready');
    h.clock.advance(2 * 60_000);
    await h.rounds();
    expect((await look()).state).toBe('expired');
  });

  test('is given up when no room comes free, and never has a machine', async () => {
    h = await Harness.start({ env: { MIDSTEP_MAX_MACHINES: '1' } });
    const { job, failed } = await h.failedJob();
    h.runtime.ledger.reserve('somebody', 'driver', 60 * 60_000);
    const id = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`)).json<SessionView>().id;
    await h.rounds(1);
    h.clock.advance(10 * 60_000 + 1000);
    await h.rounds(1);
    expect((await h.get(`/api/sessions/${id}`)).json<SessionView>().state).toBe('expired');
    expect(await machines()).toEqual([]);
  });

  test('a repeated request is the same copy, and a reused key for another step is refused', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    const key = { 'idempotency-key': 'same-key-0002' };
    const ask = (step: string) => h.write('POST', `/api/jobs/${job.id}/steps/${step}/inspect`, undefined, key);
    const first = (await ask(failed.id)).json<SessionView>().id;
    expect((await ask(failed.id)).json<SessionView>().id).toBe(first);
    const { id: other } = h.db.prepare('SELECT id FROM steps WHERE id != ?').get(failed.id) as { id: string };
    expect((await ask(other)).json()).toMatchObject({ error: { code: 'idempotency_mismatch' } });
  });
});

describe('when things go wrong', () => {
  test('a restart in the middle of provisioning makes no second machine and leaves none', async () => {
    let hang = true;
    h = await Harness.start({
      wrapPort: (port): VirtaxPort => ({
        ...port,
        // The machine is made, but this process never hears of it.
        bootMachine: async (spec) => {
          const id = await port.bootMachine(spec);
          return hang ? new Promise(() => undefined) : id;
        },
      }),
    });
    await h.enroll();
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    await h.runtime.tick();
    while ((await machines()).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    hang = false;
    await h.crash();
    h.clock.advance(180_000);
    await h.rounds(3);
    // The disk is still being let go of by its machine at the first try. The place stays taken until it is really gone.
    h.clock.advance(10_000);
    await h.rounds(2);
    expect(h.job()).toMatchObject({ state: 'infra_error', error_code: 'controller_restarted' });
    expect(await machines()).toEqual([]);
    expect(h.runtime.ledger.used().machines).toBe(0);
  });

  test('a machine whose answer was lost is found by its label and used, not made again', async () => {
    let asked = 0;
    h = await Harness.start({
      wrapPort: (port): VirtaxPort => ({
        ...port,
        bootMachine: async (spec) => {
          asked += 1;
          await port.bootMachine(spec);
          throw new ProviderError('outcome_unknown', 'deadline', 'the answer did not arrive');
        },
      }),
    });
    const { machine } = await h.running();
    expect((await machines()).map(({ id }) => id)).toEqual([machine]);
    expect(asked).toBe(1);
    expect(h.job().state).toBe('running');
  });

  test('a restart in the middle of a capture resumes it, with one point', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    const nonce = 'nonce-0000000000000001';
    const { barrier } = await h.ask({
      op: 'register',
      machine,
      kind: 'pre',
      ordinal: 1,
      nonce,
      scriptSha256: 'b'.repeat(64),
      shimVersion: '1',
    });
    await h.ask({ op: 'arm', machine, barrier, nonce });
    await h.crash();
    await h.rounds(2);
    expect((await h.ask({ op: 'poll', machine, barrier, nonce })).verdict).toBe('release');
    expect(h.points()).toHaveLength(1);
  });

  test('a restart during a replay does not guess how it ended', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    h.db.prepare(`UPDATE replay_attempts SET state = 'running'`).run();
    await h.crash();
    await h.rounds();
    expect(h.db.prepare('SELECT state, error_code FROM replay_attempts').all()).toEqual([
      { state: 'infra_failed', error_code: 'controller_restarted' },
    ]);
  });

  test('a delete that fails is tried again, and the place is not free until it worked', async () => {
    let refuse = true;
    h = await Harness.start({
      wrapPort: (port) => ({
        ...port,
        remove: (kind, id, signal) =>
          refuse && kind === 'machine' ? Promise.reject(new ProviderError('unavailable', 'down', 'x')) : port.remove(kind, id, signal),
      }),
    });
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    await h.completed('success');
    await h.rounds(2);
    expect(h.runtime.ledger.used().machines).toBe(1);
    refuse = false;
    h.clock.advance(10_000);
    await h.rounds();
    expect(h.runtime.ledger.used().machines).toBe(0);
    expect(await owned()).toEqual([]);
  });

  test('something with our label that we never made is set aside, not deleted', async () => {
    h = await Harness.start();
    const stranger = await h.port.createNetwork({ name: 'x', operationId: 'op_someone_else', role: 'fork', holder: 'ses_x' });
    h.clock.advance(120_000);
    await h.rounds(3);
    expect((await h.port.inventory()).map((thing) => thing.id)).toContain(stranger);
    expect(h.db.prepare('SELECT state, error_code FROM resources WHERE provider_id = ?').get(stranger)).toEqual({
      state: 'quarantined',
      error_code: 'unknown_ownership',
    });
  });

  test('comparing the ledger with the cluster leaves the disks of a kept point alone', async () => {
    h = await Harness.start();
    await h.failedJob();
    const frozen = async () => (await h.client.disk.list()).filter((disk) => disk.frozen).map((disk) => disk.id);
    const before = await frozen();
    expect(before).toHaveLength(2);
    h.clock.advance(120_000);
    await h.rounds();
    expect(await frozen()).toEqual(before);
    expect(h.count(`SELECT COUNT(*) AS n FROM resources WHERE state IN ('deleting', 'quarantined')`)).toBe(0);
  });

  test('two controllers on one database do not both work', async () => {
    h = await Harness.start();
    const { Runtime } = await import('../src/runtime.ts');
    await h.enroll();
    await h.runtime.tick();
    const second = new Runtime({ db: h.db, config: h.config, clock: h.clock, port: h.port, github: h.github });
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    await second.tick();
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(0);
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });

  test('a job nobody hears from again is found by asking GitHub', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    h.github.jobs.set(9001, { status: 'completed', job: h.workflowJob({ conclusion: 'success' }) });
    await h.broker('/internal/job-event', { machine, labelRole: 'original', event: 'job-completed' });
    await h.rounds(2);
    expect(h.job().state).toBe('passed');
  });

  test('a job whose machine stopped is ended, and the next one gets the place', async () => {
    h = await Harness.start();
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id: 9002 }) });
    const states = () =>
      (
        h.db.prepare('SELECT state, error_code FROM jobs ORDER BY github_job_id').all() as { state: string; error_code: string | null }[]
      ).map((j) => `${j.state} ${j.error_code}`);
    // The server was restarted: the machine is there, and stopped. GitHub still says that the job is running.
    h.github.jobs.set(9001, { status: 'in_progress', job: h.workflowJob({ runner_name: h.job().runner_name }) });
    h.github.jobs.set(9002, { status: 'queued', job: h.workflowJob({ id: 9002 }) });
    await h.client.machine.stop(machine as never, { force: true, wait: true });
    h.clock.advance(60_000);
    await h.rounds(1);
    // It can also have stopped because the job has just ended.
    expect(states()).toEqual(['running null', 'queued null']);
    h.clock.advance(60_000);
    await h.rounds(4);
    expect(states()).toEqual(['infra_error machine_lost', 'provisioning null']);
    expect((await machines()).map((m) => m.id)).not.toContain(machine);
    // GitHub notices later. That changes nothing.
    await h.webhook('workflow_job', { action: 'completed', workflow_job: h.workflowJob({ conclusion: 'failure' }) });
    await h.rounds(1);
    expect(states()[0]).toBe('infra_error machine_lost');
  });

  test('a job that runs for ever is ended here', async () => {
    h = await Harness.start();
    await h.running();
    h.clock.advance(31 * 60_000);
    await h.rounds();
    expect(h.job()).toMatchObject({ state: 'infra_error', error_code: 'job_ttl' });
    expect(await machines()).toEqual([]);
  });
});

describe('a job that did not get its machine', () => {
  const queued = (id: number) => h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id }) });
  const states = () =>
    h.db.prepare('SELECT github_job_id AS id, state, error_code AS code FROM jobs ORDER BY rowid').all() as {
      id: number;
      state: string;
      code: string | null;
    }[];
  const templates = async () => (await h.port.inventory()).filter((thing) => thing.role === 'template').map((thing) => thing.id);

  test('an image that somebody removed from the cluster is imported again', async () => {
    h = await Harness.start();
    await h.running();
    await h.completed('success');
    await h.rounds();
    const [first] = await templates();
    await h.port.remove('disk', first!, AbortSignal.timeout(5000));
    await queued(2);
    await h.rounds(2);
    expect(states()).toMatchObject([{ state: 'passed' }, { state: 'provisioning', code: null }]);
    expect(h.job().machine_id).not.toBeNull();
    const again = await templates();
    expect(again).toHaveLength(1);
    expect(again).not.toEqual([first]);
    // The record of the first one says what became of it, and the next job uses the second.
    expect(h.db.prepare('SELECT state, error_code FROM resources WHERE provider_id = ?').get(first)).toEqual({
      state: 'deleted',
      error_code: 'vanished',
    });
    await queued(3);
    await h.rounds(2);
    expect(await templates()).toEqual(again);
  });

  test('two first jobs share one import', async () => {
    h = await Harness.start({ env: { MIDSTEP_MAX_ORIGINALS: '2' } });
    await h.enroll();
    await queued(1);
    await queued(2);
    await h.rounds(2);
    expect(states().map((job) => job.state)).toEqual(['provisioning', 'provisioning']);
    expect(await templates()).toHaveLength(1);
  });

  test('a registry that was down for a while does not stop every later job', async () => {
    let down = true;
    h = await Harness.start({
      wrapPort: (port) => ({
        ...port,
        importImage: (spec, signal) =>
          down ? Promise.reject(new ProviderError('invalid', 'image-not-found', 'x')) : port.importImage(spec, signal),
      }),
    });
    await h.enroll();
    for (const id of [1, 2, 3, 4]) {
      await queued(id);
      await h.rounds(2);
    }
    expect(states().map((job) => job.state)).toEqual(Array(4).fill('infra_error'));
    down = false;
    h.clock.advance(11 * 60_000);
    await queued(5);
    await h.rounds(2);
    expect(states().at(-1)).toMatchObject({ state: 'provisioning' });
  });

  describe('still waits at GitHub, and takes the next runner', () => {
    /** Job 1 got no machine and was given up. Job 2 then gets one, with a runner. */
    const start = async () => {
      let broken = true;
      h = await Harness.start({
        wrapPort: (port) => ({
          ...port,
          createNetwork: (spec) => (broken ? Promise.reject(new ProviderError('exhausted', 'no-room', 'x')) : port.createNetwork(spec)),
        }),
      });
      await h.enroll();
      await queued(1);
      await h.rounds(2);
      expect(states()).toMatchObject([{ id: 1, state: 'infra_error', code: 'provider_exhausted' }]);
      broken = false;
      await queued(2);
      await h.rounds(2);
      const { machine_id: machine, runner_name } = h.job();
      return { machine: machine!, runner_name };
    };

    test('it is followed again, and the other job gets a new runner', async () => {
      const { machine, runner_name } = await start();
      await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ id: 1, runner_name, runner_id: 500 }) });
      await h.rounds(1);
      expect(states()).toMatchObject([{ state: 'running', code: null }, { state: 'queued' }]);
      expect(await h.step(machine, 1, 1)).toEqual(['release', 'ok', 'release']);
      await h.webhook('workflow_job', {
        action: 'completed',
        workflow_job: h.workflowJob({ id: 1, runner_name, runner_id: 500, conclusion: 'failure' }),
      });
      await h.rounds();
      expect(states()).toMatchObject([{ state: 'failed', code: null }, { state: 'provisioning' }]);
      expect(h.job().runner_name).not.toBe(runner_name);
      expect(h.points().map((p) => p.state)).toEqual(['ready', 'ready']);
    });

    test('also when only the event of its end arrives', async () => {
      const { machine, runner_name } = await start();
      await h.webhook('workflow_job', {
        action: 'completed',
        workflow_job: h.workflowJob({ id: 1, runner_name, runner_id: 500, conclusion: 'success' }),
      });
      await h.rounds();
      expect(states()).toMatchObject([{ state: 'passed', code: null }, { state: 'provisioning' }]);
      expect((await machines()).map((thing) => thing.id)).not.toContain(machine);
      // An event that comes after the end changes nothing any more.
      await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ id: 1, runner_name, runner_id: 500 }) });
      await h.rounds(1);
      expect(states()[0]).toMatchObject({ state: 'passed' });
    });

    test('if it is canceled there instead, nothing changes here', async () => {
      await start();
      await h.webhook('workflow_job', { action: 'completed', workflow_job: h.workflowJob({ id: 1, conclusion: 'cancelled' }) });
      await h.rounds();
      expect(states()).toMatchObject([{ state: 'infra_error', code: 'provider_exhausted' }, { state: 'provisioning' }]);
    });
  });
});

describe('switched off until proven', () => {
  test('without live evidence nothing is captured, inspected or replayed', async () => {
    h = await Harness.start({ proven: 'none' });
    await h.enroll();
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    await h.rounds(2);
    expect(h.job().state).toBe('queued');
    expect(await h.port.inventory()).toEqual([]);
    const { features } = (await h.app.inject('/api/status')).json<{
      features: { key: string; enabled: boolean; blockers: { code: string }[] }[];
    }>();
    expect(features.filter((f) => f.enabled).map((f) => f.key)).toEqual(['auth']);
    expect(features.find((f) => f.key === 'replay')!.blockers.map((b) => b.code)).toContain('unproven:fork.isolation');
  });

  test('a real job is let through before it has shown what only a real job can show, and then counts as having shown it', async () => {
    h = await Harness.start({ proven: ['machine.boot', 'point.ready'] });
    const evidence = () =>
      Object.fromEntries(
        h.runtime.capabilities
          .list()
          .filter((c) => ['github.jit', 'runner.shim'].includes(c.key))
          .map((c) => [c.key, c.status]),
      );
    expect(h.runtime.capabilities.features().find((f) => f.key === 'github')).toMatchObject({ enabled: true });
    expect(evidence()).toEqual({ 'github.jit': 'documented', 'runner.shim': 'contract_tested' });
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    const at = (offset: number) => new Date(h.clock.now() + offset).toISOString();
    await h.completed('success', [
      { number: 1, name: 'Run tests', status: 'completed', conclusion: 'success', started_at: at(-5000), completed_at: at(1000) },
    ]);
    await h.rounds();
    expect(evidence()).toEqual({ 'github.jit': 'live_verified', 'runner.shim': 'live_verified' });
  });

  test('says so when no runner image is named', async () => {
    h = await Harness.start({ env: { MIDSTEP_RUNNER_IMAGE: '' } });
    const github = h.runtime.capabilities.features().find((f) => f.key === 'github')!;
    expect([github.enabled, github.blockers.map((b) => b.code)]).toEqual([false, ['runner_image_missing']]);
  });

  test('evidence from one cluster build does not count for the next', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.db.prepare(`UPDATE capabilities SET build = 'an older build'`).run();
    const refused = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    expect([refused.statusCode, refused.json<{ error: { code: string } }>().error.code]).toEqual([503, 'unproven:state.survival']);
  });

  test('with no cluster every call says so', async () => {
    h = await Harness.start({ connected: false, env: { LIVE_INFRA_APPROVED: 'false' } });
    await h.enroll();
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    await h.rounds(2);
    expect(h.job().state).toBe('queued');
    const status = (await h.app.inject('/api/status')).json<{ infrastructure: object }>();
    expect(status.infrastructure).toMatchObject({ connected: false, code: 'infra_not_approved' });
    await expect(h.port.inventory()).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('the evidence check on GitHub', () => {
  test('is neutral, made once, and its button works only for an owner', async () => {
    h = await Harness.start();
    const { job } = await h.failedJob();
    expect(h.github.checks).toHaveLength(1);
    const { check } = h.github.checks[0]!;
    expect(check.actions.map((a) => a.identifier)).toEqual(['midstep.replay', 'midstep.replay-5']);
    for (const action of check.actions) {
      expect(action.label.length).toBeLessThanOrEqual(20);
      expect(action.identifier.length).toBeLessThanOrEqual(20);
      expect(action.description.length).toBeLessThanOrEqual(40);
    }
    const press = (sender: number) =>
      h.webhook('check_run', {
        action: 'requested_action',
        check_run: { id: h.job().check_run_id, external_id: job.id },
        requested_action: { identifier: 'midstep.replay' },
        sender: { id: sender },
      });
    await press(OWNER + 1);
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM replay_batches')).toBe(0);
    await press(OWNER);
    await h.rounds();
    expect(h.count('SELECT COUNT(*) AS n FROM replay_batches')).toBe(1);
  });
});

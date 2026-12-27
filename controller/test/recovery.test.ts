import { afterEach, describe, expect, test } from 'vitest';
import type { SessionView } from '@midstep/contract';
import { ProviderError, type VirtaxPort } from '../src/virtax/port.ts';
import { GitHubError } from '../src/github/client.ts';
import { Runtime } from '../src/runtime.ts';
import { FakeGitHub, Harness } from './harness.ts';

/** What is left after the cluster, GitHub or this process was away for longer than a moment. */
let h: Harness;
afterEach(() => h.stop());

const MINUTE = 60_000;
const until = async (what: string, done: () => boolean) => {
  for (let i = 0; i < 1000; i += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`${what} did not happen`);
};
/** A promise, and the way to settle it later. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}
const owned = async () => (await h.port.inventory()).filter((thing) => thing.role !== 'template').map((thing) => thing.kind);
const place = () => h.runtime.ledger.used().machines;

describe('after a long outage of the cluster', () => {
  const outage = async (kind: 'unavailable' | 'forbidden', minutes: number) => {
    let refuse = true;
    let calls = 0;
    h = await Harness.start({
      wrapPort: (port): VirtaxPort => ({
        ...port,
        remove: (thing, id, signal) => {
          calls += 1;
          return refuse ? Promise.reject(new ProviderError(kind, 'down', 'x')) : port.remove(thing, id, signal);
        },
      }),
    });
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    await h.completed('success');
    for (let i = 0; i < minutes; i += 1) {
      h.clock.advance(MINUTE);
      await h.rounds(1);
    }
    return { calls, end: () => (refuse = false) };
  };

  test.each(['unavailable', 'forbidden'] as const)('the place of a machine that could not be removed (%s) comes back', async (kind) => {
    const { calls, end } = await outage(kind, 60);
    // Never given back while the machine may still be there, and never asked for so often that it hurts.
    expect(place()).toBe(1);
    expect(calls).toBeLessThan(60);
    const stuck = h.runtime.resources.cleanup();
    expect(stuck.map((item) => [item.kind, item.state])).toContainEqual(['machine', 'quarantined']);
    for (const item of stuck) expect(item.next_attempt_at - h.clock.now()).toBeLessThanOrEqual(5 * MINUTE);
    end();
    h.clock.advance(5 * MINUTE);
    await h.rounds(4);
    expect(place()).toBe(0);
    expect(await owned()).toEqual([]);
    expect(h.runtime.resources.cleanup()).toEqual([]);
  });

  test('one list without a point in it does not throw the point away', async () => {
    let blind = false;
    h = await Harness.start({
      wrapPort: (port): VirtaxPort => ({
        ...port,
        inventory: async () => (await port.inventory()).filter((thing) => !blind || thing.kind !== 'point'),
      }),
    });
    await h.failedJob();
    const usable = () => h.points().filter((point) => point.state === 'ready').length;
    expect(usable()).toBe(2);
    blind = true;
    h.clock.advance(2 * MINUTE);
    await h.rounds(1);
    blind = false;
    h.clock.advance(2 * MINUTE);
    await h.rounds(2);
    expect(usable()).toBe(2);
    expect(await owned()).toEqual(['point', 'point']);
  });
});

describe('while GitHub does not answer', () => {
  test('the controller keeps its lock, and no second one starts to work', async () => {
    h = await Harness.start();
    await h.enroll();
    const stall = gate();
    const answer = h.github.run.bind(h.github);
    h.github.run = async (repo, id) => {
      await stall.wait;
      return answer(repo, id);
    };
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    h.runtime.start(5, 5);
    const second = new Runtime({ db: h.db, config: h.config, clock: h.clock, port: h.port, github: h.github });
    const owner = () => (h.db.prepare('SELECT owner FROM leader').get() as { owner: string } | undefined)?.owner;
    await until('the first round', () => owner() !== undefined);
    const first = owner();
    for (let stalled = 0; stalled < 2 * MINUTE; stalled += 10_000) {
      h.clock.advance(10_000);
      await until('a renewal', () => h.count('SELECT expires_at AS n FROM leader') > h.clock.now() + 10_000);
      await second.tick();
      expect(owner()).toBe(first);
    }
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(0);
    stall.open();
    await until('the job', () => h.count('SELECT COUNT(*) AS n FROM jobs') === 1);
    await h.runtime.stop();
    expect(owner()).toBeUndefined();
  });

  test('a copy of an earlier failure still opens', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    const stall = gate();
    h.github.run = async () => {
      await stall.wait;
      throw new GitHubError(0, null);
    };
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id: 9002, run_id: 8002 }) });
    const asked = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`);
    const { id } = asked.json<SessionView>();
    const state = () => (h.db.prepare('SELECT state FROM inspection_sessions WHERE id = ?').get(id) as { state: string }).state;
    h.runtime.start(5, 5);
    await until('the copy', () => state() === 'ready');
    expect(state()).toBe('ready');
    stall.open();
    await h.runtime.stop();
  });

  test('a job that came in the meantime is not lost', async () => {
    h = await Harness.start();
    await h.enroll();
    h.github.failure = new GitHubError(503, null);
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
    for (let i = 0; i < 20; i += 1) {
      await h.rounds(1);
      h.clock.advance(MINUTE);
    }
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(0);
    h.github.failure = null;
    await h.rounds(2);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });
});

test('a controller that stood still and lost its lock leaves the work to the new one', async () => {
  h = await Harness.start();
  await h.enroll();
  await h.runtime.tick();
  await h.runtime.idle();
  const stall = gate();
  const answer = h.github.run.bind(h.github);
  h.github.run = async (repo, id) => {
    await stall.wait;
    return answer(repo, id);
  };
  await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob() });
  // The whole process was held still, as when its computer sleeps: its lock ran out and nothing renewed it.
  const round = h.runtime.tick().then(() => h.runtime.idle());
  h.clock.advance(20_000);
  const second = new Runtime({ db: h.db, config: h.config, clock: h.clock, port: h.port, github: new FakeGitHub() });
  const others = h.db.prepare('SELECT owner FROM leader').get();
  h.db.prepare('DELETE FROM webhook_deliveries').run();
  await second.tick();
  await second.idle();
  expect(h.db.prepare('SELECT owner FROM leader').get()).not.toEqual(others);
  stall.open();
  await round;
  for (let i = 0; i < 3; i += 1) {
    await h.runtime.tick();
    await h.runtime.idle();
  }
  // The first one wrote down what it was asked before, and then started nothing.
  expect(h.count('SELECT COUNT(*) AS n FROM reservations')).toBe(0);
  expect(h.github.runners).toEqual([]);
});

describe('the end of a job', () => {
  const kept = () => h.points().map((point) => [point.role, point.state, point.expires_at !== null]);
  const BOTH = [
    ['pre', 'deleted', false],
    ['pre', 'ready', true],
    ['failure', 'ready', true],
  ];
  const toTheFailure = async () => {
    const { machine } = await h.running();
    await h.step(machine, 1, 0);
    await h.step(machine, 2, 1);
    return machine;
  };

  test('is written down whole or not at all', async () => {
    h = await Harness.start();
    await toTheFailure();
    const real = h.runtime.retention.expireAfterFailure.bind(h.runtime.retention);
    h.runtime.retention.expireAfterFailure = () => {
      throw new Error('the process ends here');
    };
    await h.completed('failure');
    await h.rounds(1);
    expect(h.job()).toMatchObject({ state: 'running', conclusion: null });
    h.runtime.retention.expireAfterFailure = real;
    // Nobody sends the event again. GitHub is asked.
    h.github.jobs.set(9001, { status: 'completed', job: h.workflowJob({ conclusion: 'failure', runner_name: h.job().runner_name }) });
    await h.crash();
    h.clock.advance(2 * MINUTE);
    await h.rounds();
    expect(h.job()).toMatchObject({ state: 'failed', conclusion: 'failure' });
    expect(kept()).toEqual(BOTH);
  });

  test('left half done by an earlier version is finished, with its points', async () => {
    h = await Harness.start();
    await toTheFailure();
    h.db.prepare(`UPDATE jobs SET state = 'finishing', conclusion = 'failure'`).run();
    await h.crash();
    h.clock.advance(60 * MINUTE);
    await h.rounds();
    expect(h.job()).toMatchObject({ state: 'failed', conclusion: 'failure' });
    expect(kept()).toEqual(BOTH);
    expect(place()).toBe(0);
  });

  test('that is not heard of keeps the points of the step that failed, and the event makes it good', async () => {
    h = await Harness.start();
    const machine = await toTheFailure();
    h.github.failure = new GitHubError(503, null);
    await h.client.machine.stop(machine as never, { force: true, wait: true });
    for (let i = 0; i < 4; i += 1) {
      h.clock.advance(MINUTE);
      await h.rounds(2);
    }
    expect(h.job()).toMatchObject({ state: 'infra_error', error_code: 'machine_lost' });
    expect(kept()).toEqual(BOTH);
    expect(place()).toBe(0);
    h.github.failure = null;
    await h.completed('failure');
    await h.rounds(2);
    expect(h.job()).toMatchObject({ state: 'failed', error_code: null });
    expect(kept()).toEqual(BOTH);
  });
});

describe('the queue', () => {
  const queued = (id: number) => h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id, name: `round ${id}` }) });
  const states = () => (h.db.prepare('SELECT state FROM jobs ORDER BY github_job_id').all() as { state: string }[]).map((job) => job.state);
  const work = async (id: number, minutes: number) => {
    const { runner_name } = h.db.prepare('SELECT runner_name FROM jobs WHERE github_job_id = ?').get(id) as { runner_name: string };
    const job = { id, name: `round ${id}`, runner_name, runner_id: 500 + id };
    await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob(job) });
    for (let i = 0; i < minutes; i += 5) {
      await h.rounds(1);
      h.clock.advance(5 * MINUTE);
    }
    await h.webhook('workflow_job', { action: 'completed', workflow_job: h.workflowJob({ ...job, conclusion: 'success' }) });
    await h.rounds(3);
  };

  test('a job does not run out of time behind others that run, as twelve of a long matrix once did', async () => {
    h = await Harness.start();
    await h.enroll();
    h.github.job = async (_repo, id) => ({ status: 'queued', job: h.workflowJob({ id }) });
    for (const id of [1, 2, 3, 4]) await queued(id);
    await h.rounds(2);
    // The limit is 30 minutes, and the last one waits for 60.
    for (const id of [1, 2, 3]) await work(id, 20);
    expect(states()).toEqual(['passed', 'passed', 'passed', 'provisioning']);
    await work(4, 5);
    expect(states()[3]).toBe('passed');
  });

  test('a queue that stands still ends', async () => {
    h = await Harness.start();
    await h.enroll();
    h.github.job = async (_repo, id) => ({ status: 'queued', job: h.workflowJob({ id }) });
    await queued(1);
    await h.rounds(2);
    // The first machine never gets its job, and the limit of its place passes too.
    await queued(2);
    for (let i = 0; i < 30; i += 1) {
      h.clock.advance(5 * MINUTE);
      await h.rounds(1);
    }
    expect(states()).not.toContain('queued');
  });
});

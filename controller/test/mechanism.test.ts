import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { BatchView } from '@midstep/contract';
import { createBroker, type Caller } from '../../services/host/src/broker.ts';
import { Guest, until } from '../../shim/test/guest.ts';
import { Harness, SECRET } from './harness.ts';

/**
 * Every part of Midstep joined up: the step shell that runs in the guest, the broker that runs on the host, and the
 * controller with the real SDK client. Three things stand in for a cluster: upstream's fake control plane, a `whoIs`
 * that answers from a variable, and a directory instead of a machine. So this shows that the parts agree with each
 * other. It cannot show that memory survives a capture.
 */
let h: Harness;
let broker: Server;
let guest: Guest;
let caller: Caller | undefined;
let rounds: NodeJS.Timeout | undefined;
let work: string;

beforeEach(async () => {
  h = await Harness.start();
  await h.app.listen({ port: 0, host: '127.0.0.1' });
  const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
  broker = createBroker({
    whoIs: async () => caller,
    controller: `http://127.0.0.1:${port(h.app.server)}`,
    secret: SECRET.broker,
    namespace: 'midstep-test',
  });
  await new Promise<void>((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const { machine } = await h.running();
  caller = { id: machine, labels: { 'midstep.ns': 'midstep-test', 'midstep.role': 'original' } };
  guest = new Guest(`http://127.0.0.1:${port(broker)}`);
  work = join(guest.dir, 'work');
  mkdirSync(work);
});
afterEach(async () => {
  clearInterval(rounds);
  guest.remove();
  broker.closeAllConnections();
  broker.close();
  await h.stop();
});

const schedule = () => {
  let busy = false;
  rounds = setInterval(() => {
    if (busy) return;
    busy = true;
    void h.runtime.tick().finally(() => (busy = false));
  }, 50);
};
const step = (text: string) =>
  guest.start(`${guest.bin('midstep-shell')} ${guest.script(`s${Math.random()}.sh`, text)}; exit $?`, {
    cwd: work,
    env: { GITHUB_RUN_ID: '8001', GITHUB_RUN_ATTEMPT: '1' },
  });

test('a failing step runs once, between two confirmed points, and is replayed from the first', async () => {
  schedule();
  expect(await step('echo ready >state\n').ended).toMatchObject({ code: 0 });
  const ran = await step('echo out; echo problem >&2; echo x >>count; cat state; exit 7\n').ended;
  // What GitHub sees is what the step printed, and its own exit code.
  expect(ran).toEqual({ code: 7, stdout: 'out\nready\n', stderr: 'problem\n' });
  expect((await guest.run('cat count', { cwd: work })).stdout).toBe('x\n');
  expect(h.steps().map((s) => [s.ordinal, s.state, s.exit_code])).toEqual([
    [1, 'passed', 0],
    [2, 'failed', 7],
  ]);
  await until(() => h.points().filter((p) => p.state === 'ready').length === 2);
  expect(
    h
      .points()
      .filter((p) => p.state === 'ready')
      .map((p) => [p.role, p.barrier_confirmed]),
  ).toEqual([
    ['pre', 1],
    ['failure', 1],
  ]);
  clearInterval(rounds);

  await h.completed('failure');
  await h.rounds();
  h.replayResults.push({ exit: 7 });
  const asked = await h.write('POST', `/api/jobs/${h.job().id}/steps/${h.steps()[1]!.id}/replays`, { count: 1 });
  await h.rounds();
  const { counts, summary } = (await h.get(`/api/replays/${asked.json<BatchView>().id}`)).json<BatchView>();
  expect(counts).toMatchObject({ completed: 1, commandFailed: 1 });
  expect(summary).not.toMatch(/deterministic/i);
});

/** Keeps every point from becoming ready until it is told to. */
const holdPoints = (): (() => void) => {
  let ready: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (ready = resolve));
  const port = { ...h.port };
  h.port.untilPointReady = async (id, signal) => (await gate, port.untilPointReady(id, signal));
  return ready;
};

test('the step does not start while its point is being made', async () => {
  const ready = holdPoints();
  const running = step('echo ran >mark\n');
  await until(() => h.count(`SELECT COUNT(*) AS n FROM barriers WHERE state = 'armed'`) === 1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect((await guest.run('cat mark 2>/dev/null', { cwd: work })).stdout).toBe('');
  ready();
  expect((await running.ended).code).toBe(0);
  expect((await guest.run('cat mark', { cwd: work })).stdout).toBe('ran\n');
});

test('a copy of the waiting shell is held by the broker, whatever it still believes', async () => {
  const ready = holdPoints();
  const waiting = step('echo ran >mark\n');
  await until(() => h.count(`SELECT COUNT(*) AS n FROM barriers WHERE state = 'armed'`) === 1);
  // The same process with the same nonce and barrier, now asking from an address the worker knows as a fork.
  caller = { id: 'mch_fork', labels: { 'midstep.ns': 'midstep-test', 'midstep.role': 'fork' } };
  await until(() => guest.read('shim.log').includes('hold: not_original'));
  ready();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await guest.run('cat mark 2>/dev/null', { cwd: work })).stdout).toBe('');
  waiting.kill();
  expect(h.points().every((p) => p.barrier_confirmed === 0)).toBe(true);
});

test('with the controller gone the step still runs, without a point', async () => {
  await h.app.close();
  expect(await step('echo fine\n').ended).toMatchObject({ code: 0, stdout: 'fine\n' });
  expect(h.points()).toEqual([]);
});

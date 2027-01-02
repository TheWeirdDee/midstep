import { connect } from 'virtax';
import { control } from 'virtax/testing';
import { describe, expect, test, vi } from 'vitest';
import { loadConfig } from '../../controller/src/config.ts';
import { openDatabase } from '../../controller/src/db/open.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError, type VirtaxPort } from '../../controller/src/virtax/port.ts';
import { sdkPort } from '../../controller/src/virtax/sdk.ts';
import { judge, table, wrong, type CopySeen } from '../src/portable-words.ts';
import { findPortable, type PortableRun } from '../src/portable.ts';
import { pace } from '../src/wait.ts';
import { simulateGuests, type Faults } from './simulated-guest.ts';

vi.setConfig({ testTimeout: 120_000 });
Object.assign(pace, { lookMs: 5, settleMs: 100, roundMs: 10 });

const [A, B] = ['worker-1', 'worker-2'];
const WAYS = [
  { from: A, to: B },
  { from: B, to: A },
];

/** Against upstream's pretend control plane, which has two workers. What is tested is whether a bad cluster is noticed. */
async function attempt({
  faults = {},
  wrap = (port) => port,
  ...asked
}: Partial<PortableRun> & { faults?: Faults; wrap?: (port: VirtaxPort) => VirtaxPort } = {}) {
  const cluster = await control();
  const client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
  const config = loadConfig({
    LIVE_INFRA_APPROVED: 'true',
    LIVE_INFRA_TARGET: 'x',
    VIRTAX_API: 'x',
    VIRTAX_API_KEY: 'x',
    MIDSTEP_NAMESPACE: 'midstep-port',
    MIDSTEP_MAX_MACHINES: '2',
  });
  const real = sdkPort(client, 'midstep-port');
  const forks: (string | undefined)[] = [];
  const simulated = simulateGuests(real, faults);
  const port = wrap({
    ...simulated,
    startFork: async (spec) => {
      forks.push(spec.on);
      return simulated.startFork(spec);
    },
  });
  const db = openDatabase(':memory:');
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
  const ended = await findPortable(runtime, {
    image: 'registry.example/postgres:test',
    routes: WAYS,
    copies: 2,
    patienceMs: 5000,
    log: () => undefined,
    ...asked,
  }).then(
    (found) => ({ ...found, error: null }),
    (error: unknown) => ({ routes: [], clean: null, error: error instanceof Error ? error.message : 'unknown' }),
  );
  const left = await real.inventory();
  await client.close();
  await cluster.close();
  return { ...ended, forks, left };
}

test('on two workers that do what they say, every copy is where it was asked for and is like the original', async () => {
  const { routes, clean, forks, left, error } = await attempt();
  expect(error).toBeNull();
  const answer = judge(routes);
  expect(answer).toMatchObject({ holds: true, problems: [] });
  expect(answer.headline).toContain('on another one 4 of 4 times');
  expect(routes.map(({ from, to }) => `${from} ${to}`)).toEqual([`${A} ${B}`, `${B} ${A}`]);
  // For each round one copy of the failure and one of the moment before, and the order of the workers changes.
  expect(forks).toEqual([B, B, A, A, A, A, B, B, B, A, A, B, B, B, B, A, A, A]);
  for (const route of routes) {
    expect(route.copies.map((copy) => copy.on)).toEqual(route.copies.map((copy) => copy.asked));
    expect(route.apart).toMatchObject({ reached: [], writesSeenInCopy: 3, writesSeenInOriginal: 0 });
    expect(route.original.exitCode).toBe(1);
  }
  const text = table(routes, answer).join('\n');
  expect(text).toMatch(/on the other worker, median +2\/2/);
  expect([clean, left]).toEqual([true, []]);
});

describe('a cluster that does not hold to it is noticed', () => {
  test('a copy on the worker of the original ends the test', async () => {
    const { error, left } = await attempt({
      wrap: (port) => ({ ...port, startFork: async (spec) => port.startFork({ ...spec, on: A }) }),
    });
    expect(error).toBe('the copy was asked for on worker-2, and it is on worker-1. So this shows nothing about a second worker.');
    expect(left).toEqual([]);
  });

  test('so does an original that is not where it should be', async () => {
    const { error, left } = await attempt({
      routes: [{ from: B, to: A }],
      wrap: (port) => ({ ...port, bootMachine: async (spec) => port.bootMachine({ ...spec, on: A }) }),
    });
    expect(error).toBe('the original was asked for on worker-2, and it is on worker-1');
    expect(left).toEqual([]);
  });

  test.each([
    ['memory does not come along', { memoryLost: true }, 'it had another value in memory'],
    ['Postgres is started again', { postgresRestarted: true }, 'it had a Postgres that was started again'],
    ['a copy has a network', { forkHasNetwork: true }, 'a copy reached ipv4, dns'],
    ['the database is shared', { sharedDatabase: true }, 'the original saw the writes of a copy'],
  ] as [string, Faults, string][])('%s', async (_, faults, said) => {
    const { routes, left } = await attempt({ faults, copies: 1, routes: [{ from: A, to: B }] });
    const { holds, headline, problems } = judge(routes);
    expect(holds).toBe(false);
    expect(headline).toContain('It did not hold');
    expect(problems.join('\n')).toContain(said);
    expect(left).toEqual([]);
  });

  test('a copy that the other worker cannot start counts against it', async () => {
    const { routes } = await attempt({
      copies: 1,
      routes: [{ from: A, to: B }],
      wrap: (port) => {
        let asked = 0;
        return {
          ...port,
          startFork: async (spec) => {
            asked += 1;
            if (asked === 1) throw new ProviderError('exhausted', 'no-room', 'no room');
            return port.startFork(spec);
          },
        };
      },
    });
    expect(judge(routes).problems).toEqual(['worker-1 to worker-2, copy 1 on worker-2: it could not be used (provider_exhausted)']);
  });
});

test('with the worker of the original gone, a copy opens on the one that is left', async () => {
  const seen: string[] = [];
  let away = false;
  const { routes, clean } = await attempt({
    copies: 1,
    routes: [{ from: B, to: A }],
    lose: {
      away: async () => void (seen.push('away'), (away = true)),
      back: async () => void (seen.push('back'), (away = false)),
    },
    wrap: (port) => ({
      ...port,
      cluster: async () => {
        const info = await port.cluster();
        return { ...info, nodes: info.nodes.map((node) => (node.name === B && away ? { ...node, open: false } : node)) };
      },
    }),
  });
  expect(seen).toEqual(['away', 'back']);
  const [route] = routes;
  expect(route!.lost).toMatchObject({ worker: B, copy: { asked: A, on: A } });
  expect(wrong(route!.lost!.copy)).toEqual([]);
  const answer = judge(routes);
  expect(answer.holds).toBe(true);
  expect(table(routes, answer).join('\n')).toContain(
    'Then worker-2 was taken away after one more failure, before anything was copied. That machine opened on worker-1',
  );
  expect(clean).toBe(true);
});

test('what was wrong with a copy is said in words', () => {
  const good: CopySeen = {
    asked: B,
    on: B,
    round: 1,
    state: { sameMemory: true, sameProcess: true, stillRuns: true, sameBoot: true, samePostgres: true, sameRows: true },
    ms: { running: 1, firstCommand: 2, answered: 3 },
    replay: { on: B, exitCode: 1, sameExit: true, sameOutput: true, runningMs: 1, firstCommandMs: 2, stepMs: 3 },
  };
  expect(wrong(good)).toEqual([]);
  expect(wrong({ ...good, on: A })).toEqual(['it was on the wrong worker']);
  expect(wrong({ ...good, replay: { ...good.replay!, exitCode: 0, sameExit: false, sameOutput: false } })).toEqual([
    'the step ended with 0',
    'the step printed something else',
  ]);
  expect(wrong({ asked: B, round: 1 })).toEqual(['it was not looked at']);
});

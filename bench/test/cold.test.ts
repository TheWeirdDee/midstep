import { connect } from 'virtax';
import { control } from 'virtax/testing';
import { describe, expect, test, vi } from 'vitest';
import { loadConfig } from '../../controller/src/config.ts';
import { openDatabase } from '../../controller/src/db/open.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError, type VirtaxPort } from '../../controller/src/virtax/port.ts';
import { sdkPort } from '../../controller/src/virtax/sdk.ts';
import { fisher, judge, table, type Compared, type Race, type TouchTable } from '../src/cold-words.ts';
import { findCold, type ColdRun } from '../src/cold.ts';
import { pace } from '../src/wait.ts';

vi.setConfig({ testTimeout: 60_000 });
Object.assign(pace, { lookMs: 5, settleMs: 100, roundMs: 10 });

const races = (kept: number, of: number, offsetUs: number, tookUs: number): Race[] =>
  Array.from({ length: of }, (_, i) => ({ kept: i < kept, firstUs: tookUs, secondUs: offsetUs + tookUs }));
const compared = (offsetUs: number, [a, ofA]: number[], [b, ofB]: number[], took: number, tookInCopy: number): Compared => ({
  offsetUs,
  uncaptured: races(a!, ofA!, offsetUs, took),
  copies: races(b!, ofB!, offsetUs, tookInCopy),
});
const touch = (read: number, write: number) => [
  { what: 'first read', mean: read, median: read, worst: 9 * read },
  { what: 'first write, already read', mean: write, median: write, worst: 9 * write },
];

describe('the words', () => {
  test('a cluster whose copies start with cold memory', () => {
    const all = [compared(200, [4, 24], [0, 24], 800, 90_000), compared(3000, [12, 12], [7, 24], 800, 90_000)];
    const cold: TouchTable = { original: touch(1, 1), copy: touch(38, 110) };
    const answer = judge(all, cold);
    expect(answer.verdict).toBe('copies_fail_more');
    expect(answer.headline).toContain('is decided by its memory, and not by the program');
    expect(answer.notes[0]).toBe('A worker took 90 ms in a copy, and 0.8 ms where nothing was captured (median).');
    // Without having seen that the memory is slow, it is not blamed.
    expect(judge(all, null).headline).toContain('something about the copy');
    const shown = table(all, cold, answer).join('\n');
    expect(shown).toMatch(/^3000 us +not captured +12 of 12 +0\.8 ms \/ 0\.8 ms +3\.8 ms \/ 3\.8 ms$/m);
    expect(shown).toMatch(/copies +7 of 24/);
    expect(shown).toContain('do not take one for the cost of a page');
  });

  test('a cluster whose copies have their memory in place', () => {
    const all = [compared(200, [4, 24], [5, 24], 800, 800), compared(3000, [12, 12], [24, 24], 800, 800)];
    const { verdict, headline, notes } = judge(all, { original: touch(1, 1), copy: touch(1, 1) });
    expect([verdict, headline]).toEqual(['alike', 'Copies behave like the original.']);
    expect(notes).toEqual(['Only a difference that is large enough to show in this many copies is ruled out.']);
  });

  test('copies that are slow and lucky are not called like the original', () => {
    const all = [compared(3000, [12, 12], [24, 24], 800, 2900)];
    expect(judge(all, null).verdict).toBe('copies_slower');
  });

  test('a machine that is disturbed already says so', () => {
    const all = [compared(3000, [5, 12], [10, 24], 800, 800)];
    expect(judge(all, null).notes.join(' ')).toContain('only 5 of 12 passed with the wide gap');
  });

  test('the exact test gives what is in the books', () => {
    expect(fisher(3, 4, 1, 4)).toBeCloseTo(0.4857, 4);
    expect(fisher(4, 24, 0, 24)).toBeCloseTo(0.1092, 3);
    expect(fisher(12, 12, 7, 24)).toBeLessThan(0.001);
    expect(fisher(0, 12, 0, 24)).toBe(1);
    expect(fisher(7, 24, 12, 12)).toBeCloseTo(fisher(12, 12, 7, 24), 10);
  });
});

/** Machines in which the race is pretended: it ends at its time, and in a copy as the cluster that is played makes it. */
async function attempt(options: Partial<ColdRun> & { machines?: number; wrap?: (port: VirtaxPort) => VirtaxPort; noTouch?: boolean } = {}) {
  const { machines = 3, wrap = (port: VirtaxPort) => port, noTouch = false, ...asked } = options;
  const cluster = await control();
  const client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
  const config = loadConfig({
    LIVE_INFRA_APPROVED: 'true',
    LIVE_INFRA_TARGET: 'x',
    VIRTAX_API: 'x',
    VIRTAX_API_KEY: 'x',
    MIDSTEP_NAMESPACE: 'midstep-cold',
    MIDSTEP_MAX_MACHINES: String(machines),
  });
  const db = openDatabase(':memory:');
  const real = sdkPort(client, 'midstep-cold');
  interface State {
    offset: number;
    endsAt: number;
    filled: boolean;
    go: boolean;
  }
  const states = new Map<string, State>();
  const points = new Map<string, State>();
  const copies = new Set<string>();
  const seen = { most: 0, together: 0 };
  const port = wrap({
    ...real,
    writeFile: async () => undefined,
    capture: async (spec) => {
      const id = await real.capture(spec);
      points.set(id, { ...states.get(spec.machine)! });
      return id;
    },
    startFork: async (spec) => {
      const id = await real.startFork(spec);
      states.set(id, { ...points.get(spec.point)! });
      copies.add(id);
      seen.together += 1;
      seen.most = Math.max(seen.most, seen.together);
      return id;
    },
    remove: async (kind, id, signal) => {
      await real.remove(kind, id, signal);
      if (kind === 'machine' && copies.delete(id)) seen.together -= 1;
    },
    exec: async (machine, command) => {
      const state = states.get(machine) ?? { offset: 0, endsAt: 0, filled: false, go: false };
      states.set(machine, state);
      const line = command.join(' ');
      const answer = (code: number, text = '') => ({
        code,
        stdout: new TextEncoder().encode(text),
        stderr: new Uint8Array(),
        truncated: false,
      });
      const copy = copies.has(machine);
      const started = /\/race (\d+) (\d+) /.exec(line);
      if (started !== null) Object.assign(state, { offset: Number(started[1]), endsAt: performance.now() + Number(started[2]) });
      else if (line.includes('/touch 8192')) Object.assign(state, { filled: !noTouch, go: false });
      else if (line.endsWith('/go')) state.go = true;
      else if (line.endsWith('test -e /run/midstep-cold/result')) return answer(performance.now() >= state.endsAt ? 0 : 1);
      else if (line.endsWith('test -e /run/midstep-cold/ready')) return answer(state.filled ? 0 : 1);
      else if (line.includes('/touched')) return state.go ? answer(0, `first read\t${copy ? 40 : 1}\t1\t9\n`) : answer(1);
      else if (line.includes('/result') && performance.now() >= state.endsAt) {
        const took = copy ? 90_000 : 800;
        return answer(1, `kept=${copy ? 0 : 1} first_us=${took} second_us=${took + state.offset}\n`);
      } else if (line.includes('/result')) return answer(1);
      return answer(0);
    },
  });
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
  const found = await findCold(runtime, {
    image: 'registry.example/postgres:test',
    offsetsUs: [200, 3000],
    runs: 4,
    copies: 6,
    atOnce: 3,
    raceMs: 300,
    captureAtMs: 60,
    patienceMs: 1500,
    log: () => undefined,
    ...asked,
  }).then(
    (result) => ({ ...result, error: null }),
    (error: unknown) => ({ findings: null, clean: null, error }),
  );
  const left = await real.inventory();
  const places = runtime.ledger.used().machines;
  await client.close();
  await cluster.close();
  return { ...found, left, places, most: seen.most };
}

describe('the command', () => {
  test('runs both races alone and then in copies of one point each, and leaves nothing', async () => {
    const { findings, clean, left, most, error } = await attempt();
    expect(error).toBeNull();
    expect([clean, left]).toEqual([true, []]);
    expect(findings!.races.map((r) => [r.offsetUs, r.uncaptured.length, r.copies.length, r.lost])).toEqual([
      [200, 4, 6, []],
      [3000, 4, 6, []],
    ]);
    expect(findings!.touched).toMatchObject({ original: [{ mean: 1 }], copy: [{ what: 'first read', mean: 40 }] });
    expect(judge(findings!.races, findings!.touched).verdict).toBe('copies_fail_more');
    // The source has one of the three places.
    expect([most, findings!.atOnce]).toEqual([2, 2]);
  });

  test('makes a copy that the cluster lost again, and counts it for neither side', async () => {
    let turn = 0;
    const { findings, left } = await attempt({
      wrap: (port) => ({
        ...port,
        startFork: async (spec) => {
          if ((turn += 1) % 5 === 0) throw new ProviderError('exhausted', 'no-room', 'no worker has room');
          return port.startFork(spec);
        },
      }),
    });
    expect(findings!.races.map(({ copies }) => copies.length)).toEqual([6, 6]);
    expect(findings!.races.flatMap(({ lost }) => lost)).toContain('provider_exhausted');
    expect(left).toEqual([]);
  });

  test('says that it could not measure when no copy starts, or the capture comes too late, and leaves nothing', async () => {
    const never = await attempt({
      wrap: (port) => ({
        ...port,
        startFork: async () => {
          throw new ProviderError('exhausted', 'no-room', 'no worker has room');
        },
      }),
    });
    expect(String(never.error)).toContain('only 0 of 6 copies could be run (provider_exhausted)');
    const late = await attempt({ captureAtMs: 400 });
    expect(String(late.error)).toContain('the capture took longer than the race');
    expect([never.left, late.left]).toEqual([[], []]);
  });

  test('does without the table of touched pages when that does not work', async () => {
    const { findings, left } = await attempt({ noTouch: true });
    expect(findings).toMatchObject({ touched: null, touchedProblem: expect.stringContaining('memory to be filled') as string });
    expect(findings!.races).toHaveLength(2);
    expect(left).toEqual([]);
  });

  test('stopping it removes everything', async () => {
    const stop = new AbortController();
    const { error, left } = await attempt({
      signal: stop.signal,
      log: (line) => {
        if (line.startsWith('captured once')) stop.abort();
      },
    });
    expect(String(error)).toContain('stopped');
    expect(left).toEqual([]);
  });
});

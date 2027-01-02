import { connect } from 'virtax';
import { control } from 'virtax/testing';
import { expect, test, vi } from 'vitest';
import { loadConfig } from '../../controller/src/config.ts';
import { openDatabase } from '../../controller/src/db/open.ts';
import type { CapabilityKey } from '../../controller/src/domain/capabilities.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError, type VirtaxPort } from '../../controller/src/virtax/port.ts';
import { sdkPort } from '../../controller/src/virtax/sdk.ts';
import { PretendSteps, type Plan } from '../../controller/test/pretend-steps.ts';
import { findOnset, timeline, TruthReader, type OnsetRun } from '../src/onset.ts';
import { pace } from '../src/wait.ts';
import { simulateGuests } from './simulated-guest.ts';

vi.setConfig({ testTimeout: 60_000 });
Object.assign(pace, { lookMs: 5, settleMs: 100, roundMs: 10 });

/** The command against a pretend cluster, whose machines carry one step that is captured while it runs. */
async function attempt(plan: Plan, options: Partial<OnsetRun> = {}, wrap: (port: VirtaxPort) => VirtaxPort = (port) => port) {
  const cluster = await control();
  const client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
  const db = openDatabase(':memory:');
  const config = loadConfig({
    LIVE_INFRA_APPROVED: 'true',
    LIVE_INFRA_TARGET: 'x',
    VIRTAX_API: 'x',
    VIRTAX_API_KEY: 'x',
    MIDSTEP_NAMESPACE: 'midstep-onset',
    MIDSTEP_MAX_POINTS: '24',
  });
  const steps = new PretendSteps(plan);
  const real = sdkPort(client, 'midstep-onset');
  const guests = simulateGuests(real);
  const text = new TextEncoder();
  const port = wrap(
    steps.carry({
      ...guests,
      exec: async (machine, command, spec) => {
        const answer = await steps.exec(machine, command);
        if (answer === undefined) return guests.exec(machine, command, spec);
        return { code: answer.code, stdout: text.encode(answer.output ?? ''), stderr: new Uint8Array(), truncated: false };
      },
    }),
  );
  const truth = new TruthReader();
  const onset = { alone: true, pause: steps.pause, recorded: truth.read(() => port) };
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null, onset });
  await runtime.capabilities.refresh();
  for (const { key } of runtime.capabilities.list()) runtime.capabilities.record(key as CapabilityKey, 'live_verified', 'for this test');
  const lines: string[] = [];
  const found = findOnset(runtime, {
    image: 'registry.example/postgres:test',
    name: 'draw',
    script: '#!/bin/bash\n',
    copies: 8,
    copiesMax: 8,
    recordings: 4,
    intervalMs: 500,
    settle: 'guest',
    stop: 'write',
    truth,
    patienceMs: 5000,
    log: (line) => lines.push(line),
    ...options,
  });
  const ended = await found.then(
    (result) => ({ ...result, error: null }),
    (error: unknown) => ({ findings: null, clean: null, error }),
  );
  const left = await real.inventory();
  await client.close();
  await cluster.close();
  return { ...ended, left, lines, steps };
}

/** Drawn at 4.1 s. The second run fails, and after that every other copy that is open to it. */
const flaky = (): Plan => {
  let turn = 0;
  return { endMs: 8000, lostAt: () => 4100, passes: () => (turn += 1) % 2 === 1 };
};

test('a step that decides by chance is bracketed around the moment that it noted itself', async () => {
  const { findings, clean, left, lines } = await attempt(flaky());
  expect([clean, left]).toEqual([true, []]);
  expect(findings).toMatchObject({
    state: 'completed',
    verdict: { kind: 'between', first: { passed: 0, failed: 8 } },
    truth: { atMs: 4100, inside: true },
  });
  // Every single outcome is in the record, and none of the cluster's names.
  const copies = findings!.runs.filter(({ kind }) => kind === 'copy');
  const { last, first } = findings!.verdict!;
  expect(copies.filter(({ capture }) => capture === last!.ordinal)).toHaveLength(8);
  expect(copies.filter(({ capture }) => capture === first!.ordinal).map(({ exitCode }) => exitCode)).toEqual(Array<number>(8).fill(7));
  expect(copies[0]!.settle).toMatchObject({ mode: 'write', stoppedMs: 2.5 });
  expect(JSON.stringify(findings)).not.toMatch(/\b(mch|pnt|dsk|net|slot|ses|run|cap|ons)_[a-z0-9]{6}/);

  const shown = timeline(findings!).join('\n');
  expect(shown).toContain(findings!.words!.headline);
  expect(shown).toMatch(/^┌ #\d+ .*█.* of 8 passed$/m);
  expect(shown).toMatch(/^└ #\d+ .*░{20} {2}0 of 8 passed$/m);
  expect(shown).toContain('+ process reporter');
  expect(shown).toContain('4.10 s, which is inside the answer');
  expect(lines.some((line) => line.startsWith('recording run'))).toBe(true);
});

test('a step that never fails is told as one, and nothing is left', async () => {
  const { findings, left } = await attempt({ endMs: 3000, lostAt: () => 1000, passes: () => true }, { recordings: 2, copies: 3 });
  expect(findings).toMatchObject({ verdict: { kind: 'did_not_return', recorded: 2, control: { passed: 3 } }, truth: null });
  expect(timeline(findings!).join('\n')).toContain('The failure did not come back.');
  expect(left).toEqual([]);
});

test('stopping it in the middle removes everything', async () => {
  const stop = new AbortController();
  const { findings, clean, left } = await attempt(flaky(), {
    signal: stop.signal,
    log: (line) => {
      if (line.startsWith('of 16 captures')) stop.abort();
    },
  });
  expect(findings).toMatchObject({ state: 'canceled', verdict: null, recordings: [{}, {}] });
  expect([clean, left]).toEqual([true, []]);
});

test('a machine that does not take the step is given back as well', async () => {
  const { error, left } = await attempt(flaky(), {}, (port) => ({
    ...port,
    writeFile: async () => {
      throw new ProviderError('unavailable', 'busy', 'not now');
    },
  }));
  expect(error).toBeInstanceOf(ProviderError);
  expect(left).toEqual([]);
});

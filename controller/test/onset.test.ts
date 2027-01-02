import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobDetail } from '@midstep/contract';
import { onsetDifferences, onsetVerdict, onsetView, type OnsetVerdict, type OnsetView } from '@midstep/contract/onset';
import { afterEach, describe, expect, test } from 'vitest';
import { openDatabase } from '../src/db/open.ts';
import { AppError } from '../src/domain/core.ts';
import { ProviderError } from '../src/virtax/port.ts';
import type { JobRow, OnsetCaptureRow, OnsetRow, OnsetRunRow, StepRow } from '../src/domain/rows.ts';
import type { OnsetRequest } from '../src/onset/onset.ts';
import { differences, parseScene } from '../src/onset/scene.ts';
import { Harness, OWNER, type Options } from './harness.ts';
import { PretendSteps, type Plan } from './pretend-steps.ts';

let h: Harness;
let steps: PretendSteps;
afterEach(() => h.stop());

/** Drawn at 4.1 s, and lost in the runs that are named. What comes after those passes. */
const flaky = (lost: readonly boolean[] = [true], chance = 0.5): Plan => {
  const left = [...lost];
  let turn = 0;
  return {
    endMs: 8000,
    lostAt: () => 4100,
    // The first ones as asked for, and then in turn, so that the numbers are the same in every run of the tests.
    passes: () => (left.length > 0 ? !left.shift()! : (turn += 1) % Math.round(1 / chance) === 0),
  };
};

/** A failed job, whose second step took eight seconds. */
async function begin(plan: Plan, options: Options = {}): Promise<{ job: JobRow; failed: StepRow }> {
  steps = new PretendSteps(plan);
  h = await Harness.start({ steps, ...options, env: { MIDSTEP_MAX_POINTS: '24', ...options.env } });
  const found = await h.failedJob();
  h.db.prepare('UPDATE steps SET duration_ms = 8000 WHERE id = ?').run(found.failed.id);
  return found;
}
const ask = ({ job, failed }: { job: JobRow; failed: StepRow }, more: Partial<OnsetRequest> = {}): string => {
  const { user_id: actor } = h.db.prepare('SELECT user_id FROM repo_members LIMIT 1').get() as { user_id: string };
  return h.runtime.onset.request({
    jobId: job.id,
    stepId: failed.id,
    actor,
    key: `key-${Math.random()}`,
    copies: 6,
    copiesMax: 6,
    recordings: 5,
    intervalMs: null,
    settle: 'guest',
    stop: 'write',
    ...more,
  });
};
const search = (id: string) => h.db.prepare('SELECT * FROM onset_searches WHERE id = ?').get(id) as OnsetRow;
const runs = (id: string) => h.db.prepare('SELECT * FROM onset_runs WHERE search_id = ? ORDER BY ordinal').all(id) as OnsetRunRow[];
const captures = () => h.db.prepare('SELECT * FROM onset_captures ORDER BY rowid').all() as OnsetCaptureRow[];
const verdictOf = (id: string): OnsetVerdict => onsetVerdict.parse(JSON.parse(search(id).verdict_json!));
const over = (id: string) => !['queued', 'recording', 'searching'].includes(search(id).state);

async function finish(id: string, each: () => unknown = () => undefined): Promise<OnsetRow> {
  for (let i = 0; i < 300 && !over(id); i += 1) {
    await h.rounds(1);
    await each();
  }
  expect(over(id)).toBe(true);
  await h.rounds(4);
  return search(id);
}

/** Ticks without waiting for what they start, until a run of this kind is going on that will not end by itself. */
async function stuckIn(id: string, kind: OnsetRunRow['kind']): Promise<void> {
  if (kind !== 'recording') while (search(id).state !== 'searching') await h.rounds(1);
  steps.gate = new Promise(() => undefined);
  const going = () => runs(id).some((run) => run.kind === kind && run.state === 'running');
  for (let i = 0; i < 400 && !going(); i += 1) {
    await h.runtime.tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(going()).toBe(true);
}

/** Nothing of a search is left on the cluster or in the ledger. The two points of the failed step are the job's. */
async function expectClean(): Promise<void> {
  const left = await h.port.inventory();
  expect(left.filter(({ role }) => role === 'fork')).toEqual([]);
  expect(left.filter(({ kind }) => kind === 'point')).toHaveLength(2);
  expect(h.runtime.ledger.used().machines).toBe(0);
  expect(h.runtime.ledger.livePoints()).toBe(2);
  expect(captures().filter(({ state }) => !['deleted', 'failed'].includes(state))).toEqual([]);
  expect(h.count('SELECT COUNT(*) AS n FROM point_leases')).toBe(0);
}

describe('a flaky step', () => {
  test('is recorded until a run fails, and its pass is lost between the two captures around the draw', async () => {
    const found = await begin(flaky([false, false, true]));
    const id = ask(found);
    expect(await finish(id)).toMatchObject({ state: 'completed', error_code: null });
    const verdict = verdictOf(id);
    expect(verdict).toMatchObject({ kind: 'between', recorded: 3, endMs: 8000, earlier: [], first: { passed: 0, failed: 6 } });
    expect(verdict.last!.atMs).toBeLessThan(4100);
    expect(verdict.first!.untilMs).toBeGreaterThanOrEqual(4100);
    expect(verdict.first!.ordinal - verdict.last!.ordinal).toBe(1);
    // Every half second, as the eight seconds of the step and sixteen captures make it.
    expect(verdict.first!.atMs - verdict.last!.atMs).toBe(500);
    expect(verdict.last!.passed).toBeGreaterThan(0);
    expect(verdict.last!.passed + verdict.last!.failed).toBe(6);
    expect(verdict.control.passed + verdict.control.failed).toBe(6);
    await expectClean();
  });

  test('shows what the later of the two captures has and the earlier one has not', async () => {
    const id = ask(await begin(flaky()));
    await finish(id);
    const found = onsetDifferences.parse(JSON.parse(search(id).differences_json!));
    expect(found.processes).toEqual({ started: ['reporter'], ended: [] });
    expect(found.files).toEqual([
      { path: '/tmp/lock', change: 'created', directory: true, before: null, after: null },
      { path: '/work/counter', change: 'changed', directory: false, before: '0\n', after: '1\n' },
    ]);
  });

  test('takes no more machines or points than there are, and leaves a place for a job', async () => {
    const found = await begin(flaky([false, true]));
    const most = { machines: 0, points: 0 };
    steps.refuse = () => {
      most.machines = Math.max(most.machines, h.runtime.ledger.used().machines);
      most.points = Math.max(most.points, h.runtime.ledger.livePoints());
      return false;
    };
    await finish(ask(found));
    // Two of three machines. The two points of the failed step and sixteen captures, which leaves three places and more.
    expect(most).toEqual({ machines: 2, points: 18 });
  });

  test('keeps no capture of a run that passed, and has room for as many in the next one', async () => {
    const found = await begin(flaky([false, true]));
    const live: number[] = [];
    let id = '';
    steps.refuse = () => {
      if (search(id).state === 'recording') live.push(h.runtime.ledger.livePoints());
      return false;
    };
    id = ask(found);
    await finish(id);
    expect(live).toEqual([2, 2]);
    const recordings = runs(id).filter(({ kind }) => kind === 'recording');
    expect(recordings.map((run) => captures().filter(({ run_id }) => run_id === run.id).length)).toEqual([16, 16]);
  });

  test('never runs in a machine with a network or with a disk of somebody else', async () => {
    const made: Promise<void>[] = [];
    const seen = { machines: 0, disks: new Set<string>() };
    const found = await begin(flaky(), {
      wrapPort: (port) => ({
        ...port,
        startFork: async (spec) => {
          const id = await port.startFork(spec);
          made.push(
            port.machine(id).then(({ role, nets, blocks }) => {
              expect([role, nets.map(({ egress }) => egress)]).toEqual(['fork', ['none']]);
              for (const { disk } of blocks) {
                expect(seen.disks.has(disk)).toBe(false);
                seen.disks.add(disk);
              }
              seen.machines += 1;
            }),
          );
          return id;
        },
      }),
    });
    const id = ask(found);
    await finish(id);
    await Promise.all(made);
    expect(seen.machines).toBe(runs(id).length);
  });
});

test('the step in a copy of a capture is not ended by what ends a runner, and the copy is checked all the same', async () => {
  const id = ask(await begin(flaky()));
  await finish(id);
  const own = (kind: OnsetRunRow['kind']) => runs(id).filter((run) => run.kind === kind).length;
  const asked = (program: string) => h.execs.filter(({ command }) => command[0]!.endsWith(program)).length;
  expect(asked('midstep-quarantine')).toBe(own('recording') + own('plain'));
  expect(asked('/test')).toBe(own('copy') + own('look'));
  expect(runs(id).some(({ exit_code }) => exit_code === 137)).toBe(false);
});

describe('a run that takes longer than the job did', () => {
  /** Forty seconds instead of eight, and drawn long after sixteen captures at the interval for eight. */
  const long: Plan = { ...flaky(), endMs: 40_000, lostAt: () => 31_000 };

  test('gives up every second capture for later ones, and is covered to its end', async () => {
    const found = await begin(long);
    let most = 0;
    h.onExec = () => {
      most = Math.max(most, h.runtime.ledger.livePoints());
      return undefined;
    };
    const id = ask(found);
    await finish(id);
    const given = captures().filter(({ reason }) => reason === 'thinned');
    const kept = captures().filter(({ reason }) => reason === null);
    // Sixteen in places for sixteen, and the two points of the failed step.
    expect(most).toBe(18);
    expect(given.length).toBeGreaterThan(14);
    expect(kept.length).toBeGreaterThanOrEqual(8);
    expect(kept.length).toBeLessThanOrEqual(16);
    expect(kept[0]).toMatchObject({ ordinal: 1, at_ms: 0 });
    const { interval_ms: interval } = runs(id).find(({ kind }) => kind === 'recording')!;
    expect(interval).toBe(4000);
    const times = [...kept.map(({ at_ms }) => at_ms), 40_000];
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeLessThanOrEqual(interval! + 100);
    // No copy was asked of a capture that is gone.
    expect(runs(id).some(({ capture_id }) => given.some((capture) => capture.id === capture_id))).toBe(false);
    expect(runs(id).some(({ state }) => state === 'infra_failed')).toBe(false);
    const verdict = verdictOf(id);
    expect(verdict.kind).toBe('between');
    expect(verdict.last!.atMs).toBeLessThan(31_000);
    expect(verdict.first!.untilMs).toBeGreaterThanOrEqual(31_000);
    await expectClean();
  });

  test('goes on with the captures that it has when the cluster does not delete any', async () => {
    let stuck = false;
    const found = await begin(long, {
      wrapPort: (port) => ({
        ...port,
        remove: async (kind, id, signal) => {
          if (stuck && kind === 'point') throw new ProviderError('unavailable', 'busy', 'not now');
          await port.remove(kind, id, signal);
        },
      }),
    });
    stuck = true;
    const id = ask(found);
    await h.rounds(1);
    expect(captures()).toHaveLength(16);
    expect(h.runtime.ledger.livePoints()).toBe(18);
    stuck = false;
    h.clock.advance(60_000);
    await finish(id);
    // After its last capture there is only the end of the run.
    expect(verdictOf(id)).toMatchObject({ kind: 'between', first: null, endMs: 40_000 });
    await expectClean();
  });
});

describe('a step that is not flaky', () => {
  test('and always fails is told after few copies', async () => {
    const id = ask(await begin(flaky([], 0.0001)));
    await finish(id);
    expect(verdictOf(id)).toMatchObject({ kind: 'never', last: null, first: { ordinal: 1 }, control: { passed: 0, failed: 6 } });
    expect(runs(id)).toHaveLength(1 + 6 + 6 + 6);
    expect(search(id).differences_json).toBeNull();
    await expectClean();
  });

  test('and always passes ends the search after the recordings that were asked for', async () => {
    const id = ask(await begin(flaky([], 1)), { recordings: 3 });
    await finish(id);
    expect(verdictOf(id)).toMatchObject({ kind: 'did_not_return', recorded: 3, endMs: null, control: { passed: 6 } });
    await expectClean();
  });
});

describe('the memory of a copy', () => {
  test('is made ready before anything else happens in it, and what that did is kept', async () => {
    const id = ask(await begin(flaky()));
    await finish(id);
    const copies = runs(id).filter(({ kind }) => kind === 'copy');
    for (const run of copies) {
      expect(JSON.parse(run.settle_json!)).toMatchObject({ mode: 'write', read: 900, written: 400, stoppedMs: 2.5 });
    }
    expect(steps.settled).toHaveLength(copies.length);
    for (const machine of steps.settled) {
      const first = h.execs.find((exec) => exec.machine === machine)!;
      expect(first.command.slice(1)).toEqual(['--stop', 'write']);
    }
    // A plain replay starts the step itself, so there is nothing of it in memory yet.
    for (const run of runs(id).filter(({ kind }) => kind === 'plain')) expect(run.settle_json).toBeNull();
  });

  test('is left alone when that is asked for, and the search says so', async () => {
    const id = ask(await begin(flaky()), { settle: 'none' });
    await finish(id);
    expect([steps.settled, search(id).settle]).toEqual([[], 'none']);
    expect(runs(id).every(({ settle_json }) => settle_json === null)).toBe(true);
  });

  test('may not have been written while the step moved: such a copy counts for nothing', async () => {
    const found = await begin(flaky());
    let turn = 0;
    steps.disturbed = () => (turn += 1) % 3 === 0;
    const id = ask(found);
    await finish(id);
    const spoiled = runs(id).filter(({ error_code }) => error_code === 'settle_disturbed');
    expect(spoiled.length).toBeGreaterThan(0);
    expect(spoiled.every(({ state, exit_code }) => state === 'infra_failed' && exit_code === null)).toBe(true);
    const { last, first } = verdictOf(id);
    expect(last!.infra + first!.infra).toBeGreaterThan(0);
    expect(first!.passed + first!.failed).toBe(6);
  });
});

describe('when something goes wrong', () => {
  test('copies that the cluster refused are counted apart and made again', async () => {
    const found = await begin(flaky());
    let turn = 0;
    steps.refuse = () => (turn += 1) % 4 === 0;
    const id = ask(found);
    await finish(id);
    expect(runs(id).filter(({ state }) => state === 'infra_failed').length).toBeGreaterThan(3);
    const verdict = verdictOf(id);
    expect(verdict.kind).toBe('between');
    expect(verdict.first!.failed).toBe(6);
    await expectClean();
  });

  test('a cluster that starts nothing leaves the question open', async () => {
    const found = await begin(flaky());
    steps.refuse = () => true;
    const id = ask(found);
    await finish(id);
    expect([verdictOf(id).kind, search(id).error_code]).toEqual(['undecided', 'provider_exhausted']);
    await expectClean();
  });

  test('a machine that is held still for its capture is asked again', async () => {
    const found = await begin(flaky());
    steps.heldFor = 2;
    const id = ask(found);
    await finish(id);
    expect(verdictOf(id).kind).toBe('between');
    expect(runs(id).every(({ state }) => state !== 'infra_failed')).toBe(true);
  });

  test('a cancel ends the copies that run, and nothing stays', async () => {
    const found = await begin(flaky());
    const id = ask(found);
    await stuckIn(id, 'copy');
    h.runtime.onset.cancel(id, found.job.id);
    expect(search(id)).toMatchObject({ state: 'canceled', error_code: 'canceled_by_owner' });
    steps.gate = null;
    await h.rounds(4);
    expect(runs(id).some(({ state }) => ['launching', 'running'].includes(state))).toBe(false);
    expect(runs(id).some(({ state }) => state === 'canceled')).toBe(true);
    await expectClean();
    // Asked twice it stays as it is.
    h.runtime.onset.cancel(id, found.job.id);
    expect(search(id).state).toBe('canceled');
  });

  test('a cancel in the middle of a recording removes the captures that it has already', async () => {
    const found = await begin(flaky());
    const id = ask(found);
    let reached: () => void = () => undefined;
    const captured = new Promise<void>((resolve) => (reached = resolve));
    let looks = 0;
    steps.gate = new Promise(() => undefined);
    h.onExec = (exec) => {
      if (exec.command[1] === 'look' && (looks += 1) === 5) reached();
      return undefined;
    };
    await h.runtime.tick();
    await captured;
    h.runtime.onset.cancel(id, found.job.id);
    steps.gate = null;
    await h.rounds(4);
    expect(captures().length).toBeGreaterThan(0);
    await expectClean();
  });

  test.each(['recording', 'copy'] as const)('a restart in the middle of a %s loses that run, and not the search', async (kind) => {
    const found = await begin(flaky([true, true]));
    const id = ask(found);
    await stuckIn(id, kind);
    // The process is gone, and with it everything that it was waiting for.
    h.runtime.onset.abortAll();
    await h.crash();
    steps.gate = null;
    await finish(id);
    expect(runs(id).some(({ error_code }) => error_code === 'controller_restarted')).toBe(true);
    expect(verdictOf(id)).toMatchObject({ kind: 'between' });
    await expectClean();
  });
});

describe('next to everything else', () => {
  test('a job goes first, and a search waits until it has its machine', async () => {
    const found = await begin(flaky());
    const id = ask(found);
    while (search(id).state !== 'searching') await h.rounds(1);
    h.githubJob += 1;
    await h.begin();
    // It got one at once, although the search goes on.
    expect(h.job().state).toBe('running');
    h.db.prepare(`UPDATE jobs SET state = 'queued', slot = NULL WHERE id = ?`).run(h.job().id);
    h.github.failure = null;
    const before = runs(id).length;
    h.db.prepare(`UPDATE repos SET eligibility = 'eligible'`).run();
    const queued = h.count(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued'`);
    expect(queued).toBe(1);
    h.runtime.onset.startQueued();
    expect(runs(id).length).toBe(before);
  });

  test('a search waits for room for its points, and gives up when its time is over', async () => {
    const found = await begin(flaky(), { env: { MIDSTEP_MAX_POINTS: '7' } });
    const id = ask(found);
    await h.rounds(3);
    // Two are taken and three are kept for a job, which leaves too few to search in.
    expect([search(id).state, runs(id).length]).toEqual(['queued', 0]);
    h.clock.advance(31 * 60_000);
    await h.rounds(1);
    expect(search(id)).toMatchObject({ state: 'failed', error_code: 'queue_timeout' });
  });

  test('is refused for a step that cannot be run again, and the same key starts one search', async () => {
    const found = await begin(flaky());
    const code = (more: Partial<OnsetRequest>) => {
      try {
        return ask(found, more);
      } catch (error) {
        return (error as AppError).code;
      }
    };
    expect(code({ jobId: 'job_of_somebody_else' })).toBe('no_before_point');
    h.db.prepare('UPDATE steps SET duration_ms = 9000000 WHERE id = ?').run(found.failed.id);
    expect(code({})).toBe('step_too_long');
    h.db.prepare('UPDATE steps SET duration_ms = 8000 WHERE id = ?').run(found.failed.id);
    const id = ask(found, { key: 'the-same' });
    expect(ask(found, { key: 'the-same' })).toBe(id);
    expect(code({ key: 'the-same', copies: 7 })).toBe('idempotency_mismatch');
    expect(code({ key: 'another' })).toBe('queue_full');
  });
});

describe('over HTTP', () => {
  const key = { 'idempotency-key': 'a-key-of-sixteen-characters' };

  test('an owner asks for a search, follows it, and finds it with the run', async () => {
    const { job, failed } = await begin(flaky([false, true]));
    const url = `/api/jobs/${job.id}/steps/${failed.id}/onsets`;
    const asked = await h.write('POST', url, { copies: 6, copiesMax: 6, recordings: 5 }, key);
    expect(asked.statusCode).toBe(202);
    const { id, ...rest } = onsetView.parse(asked.json());
    expect(rest).toMatchObject({ state: 'queued', copies: 6, moments: [], verdict: null, settled: null, settle: 'guest' });
    // Pressed twice, it is still one search.
    expect((await h.write('POST', url, { copies: 6, copiesMax: 6, recordings: 5 }, key)).json<OnsetView>().id).toBe(id);
    await finish(id);
    const answer = await h.get(`/api/onsets/${id}`);
    const view = onsetView.parse(answer.json());
    expect(view).toMatchObject({
      state: 'completed',
      endMs: 8000,
      verdict: { kind: 'between' },
      recordings: [{ state: 'passed' }, { exitCode: 7 }],
    });
    expect(view.moments).toHaveLength(16);
    expect(view.settled).toMatchObject({ stoppedMs: 2.5, partial: 0 });
    expect(view.differences!.processes.started).toEqual(['reporter']);
    const { onsets } = jobDetail.parse((await h.get(`/api/jobs/${job.id}`)).json());
    expect(onsets).toMatchObject([{ id, stepId: failed.id, state: 'completed', kind: 'between' }]);
    expect(onsets[0]!.headline).toMatch(/^The pass was lost between 4\.00 s and 4\.\d\d s\.$/);
    for (const { provider_id } of captures()) expect(answer.body).not.toContain(provider_id);
  });

  test('it can be canceled, and its numbers have limits', async () => {
    const { job, failed } = await begin(flaky());
    const url = `/api/jobs/${job.id}/steps/${failed.id}/onsets`;
    for (const body of [{ copies: 0 }, { copies: 41 }, { copiesMax: 41 }, { recordings: 13 }, { settle: 'twice' }, { interval: 1 }]) {
      expect((await h.write('POST', url, body, key)).statusCode).toBe(400);
    }
    const { id } = (await h.write('POST', url, {}, key)).json<OnsetView>();
    expect((await h.write('POST', `/api/onsets/${id}/cancel`)).json()).toMatchObject({ state: 'canceled', errorCode: 'canceled_by_owner' });
    await h.rounds();
    await expectClean();
  });

  test('somebody else’s search looks like one that does not exist', async () => {
    const found = await begin(flaky(), { env: { MIDSTEP_OWNER_GITHUB_IDS: `${OWNER},7` } });
    const id = ask(found);
    h.identity.who = { githubUserId: 7, login: 'second', repositories: null };
    await h.signIn();
    expect((await h.get(`/api/onsets/${id}`)).statusCode).toBe(404);
    expect((await h.write('POST', `/api/onsets/${id}/cancel`)).statusCode).toBe(404);
    expect((await h.write('POST', `/api/jobs/${found.job.id}/steps/${found.failed.id}/onsets`, {}, key)).statusCode).toBe(404);
    expect(search(id).state).toBe('queued');
  });
});

test('what differs between two scenes leaves out what only looks changed', () => {
  const text = (value: string) => Buffer.from(value).toString('base64');
  const answer = (records: string[][]) => parseScene(records.map((fields) => `${fields.join('\t')}\0`).join(''));
  const before = answer([
    ['process', '7', '100', text('bash')],
    ['process', '9', '140', text('sleep')],
    ['process', '5', '90', text('runuser')],
    ['process', '6', '91', text('midstep-replay')],
    ['file', 'f', '9', '12.0', '11.0', '', text('/etc/hosts')],
    ['output', '4', text('one\n')],
    ['file', 'f', '3', '12.0', '11.0', text('old'), text('/work/same\tname')],
    ['file', 'f', '9', '12.0', '11.0', '', text('/work/gone')],
    ['end', '10.0'],
  ])!;
  const after = answer([
    ['process', '7', '100', text('bash')],
    ['process', '11', '180', text('sleep')],
    ['process', '12', '181', text('sleep')],
    ['file', 'f', '9', '14.0', '13.0', '', text('/etc/hosts')],
    ['file', 'f', '9', '14.0', '13.0', '', text('/etc/hostname')],
    ['output', '8', text('one\ntwo\n')],
    ['file', 'f', '3', '12.0', '11.0', text('old'), text('/work/same\tname')],
    ['file', 'f', '5', '14.0', '2.0', '', text('/work/there-before')],
    ['file', 'd', '4096', '14.0', '2.0', '', text('/work')],
    ['end', '10.0'],
  ])!;
  expect(differences(before, after)).toEqual({
    processes: { started: ['sleep ×2'], ended: ['sleep'] },
    machineFiles: 2,
    files: [
      { path: '/work/gone', change: 'removed', directory: false, before: null, after: null },
      { path: '/work/there-before', change: 'changed', directory: false, before: null, after: null },
    ],
    output: 'two\n',
    partial: false,
  });
  // A disk that was too large to look through: what is missing from the list can still be there.
  const cut = answer([['file', 'f', '5', '14.0', '2.0', '', text('/work/there-before')], ['cut'], ['end', '10.0']])!;
  expect(differences(before, cut)).toMatchObject({ files: [{ path: '/work/there-before', change: 'changed' }], partial: true });
  // An answer that was cut off is not compared.
  expect(parseScene('process\t7\t100\tYg==\0')).toBeNull();
});

test('a database from before this opens with everything that was in it', async () => {
  await begin(flaky());
  const dir = mkdtempSync(join(tmpdir(), 'midstep-onset-'));
  try {
    const all = fileURLToPath(new URL('../migrations', import.meta.url));
    mkdirSync(join(dir, 'old'));
    cpSync(join(all, '0001_init.sql'), join(dir, 'old', '0001_init.sql'));
    const old = openDatabase(join(dir, 'm.db'), join(dir, 'old'));
    old.prepare(`INSERT INTO users (id, kind, login, created_at) VALUES ('usr_1', 'github', 'somebody', 1)`).run();
    old.close();
    const now = openDatabase(join(dir, 'm.db'), all);
    expect(now.prepare('SELECT login FROM users').all()).toEqual([{ login: 'somebody' }]);
    expect(now.prepare('SELECT COUNT(*) AS n FROM onset_searches').get()).toEqual({ n: 0 });
    now.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

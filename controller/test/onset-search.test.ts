import { completedOf, describeOnset, upperLimit } from '@midstep/contract/moment';
import { onsetVerdict, type OnsetVerdict } from '@midstep/contract/onset';
import { describe, expect, test } from 'vitest';
import {
  byChance,
  CAPTURES_MAX,
  conclude,
  finished,
  intervalFor,
  thinned,
  LOST_MAX,
  looksAt,
  next,
  type Moment,
  type Progress,
  type Tally,
} from '../src/onset/search.ts';

/** Numbers that look random and are the same in every run of the tests. */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Count = { -readonly [K in keyof Tally]: Tally[K] };
const none = (): Count => ({ passed: 0, failed: 0, infra: 0, open: 0 });

interface Step {
  /** The chance to pass that a copy has from a moment of the run, and that a plain replay has. */
  readonly chance: (atMs: number) => number;
  readonly plain: number;
}
interface Seen {
  readonly verdict: OnsetVerdict;
  readonly started: number;
  readonly perMoment: readonly number[];
  readonly looked: readonly number[];
  /** Copies that were asked for from a capture that had been given back already. */
  readonly tooLate: number;
}

/** A search from start to end on a pretend step, with up to three copies at once that end in any order. */
function play(
  step: Step,
  options: { copies?: number; copiesMax?: number; captures?: number; lost?: number; seed?: number; maxRecordings?: number } = {},
): Seen {
  const { copies = 12, copiesMax = copies, captures = CAPTURES_MAX, lost = 0, seed = 1, maxRecordings = 12 } = options;
  const roll = dice(seed);
  const recordings = none();
  const control = none();
  const moments: { id: string; ordinal: number; atMs: number; untilMs: number; tally: Count; looked: boolean }[] = [];
  let endMs: number | null = null;
  const now = (): Progress => ({ copies, copiesMax, maxRecordings, recordings, endMs, moments, control });
  const running: (() => void)[] = [];
  const gone = new Set<string>();
  let [started, tooLate] = [0, 0];
  const perMoment = new Map<string, number>();

  const run = (tally: Count, chance: number, then: (passed: boolean) => void = () => undefined) => {
    started += 1;
    tally.open += 1;
    running.push(() => {
      tally.open -= 1;
      if (roll() < lost) {
        tally.infra += 1;
        return;
      }
      const passed = roll() < chance;
      tally[passed ? 'passed' : 'failed'] += 1;
      then(passed);
    });
  };
  for (let turns = 0; turns < 5000; turns += 1) {
    for (const id of finished(now())) gone.add(id);
    const step_ = next(now());
    if (step_.do === 'end' && running.length === 0) {
      return {
        verdict: onsetVerdict.parse(conclude(now())),
        started,
        perMoment: moments.map(({ id }) => perMoment.get(id) ?? 0),
        looked: moments.filter((m) => m.looked).map((m) => m.ordinal),
        tooLate,
      };
    }
    if (step_.do === 'wait' || step_.do === 'end' || running.length === 3) {
      const [done] = running.splice(Math.floor(roll() * running.length), 1);
      if (done === undefined) throw new Error('it waits, and nothing runs');
      done();
      continue;
    }
    if (step_.do === 'record') {
      run(recordings, step.plain, (passed) => {
        if (passed) return;
        endMs = captures * 500;
        for (let i = 0; i < captures; i += 1) {
          moments.push({ id: `m${i}`, ordinal: i + 1, atMs: i * 500, untilMs: i * 500 + 60, tally: none(), looked: false });
        }
      });
      continue;
    }
    if (step_.of !== null && gone.has(step_.of)) tooLate += 1;
    const moment = moments.find(({ id }) => id === step_.of);
    if (step_.do === 'look') moment!.looked = true;
    else {
      if (moment !== undefined) perMoment.set(moment.id, (perMoment.get(moment.id) ?? 0) + 1);
      run(moment?.tally ?? control, moment === undefined ? step.plain : step.chance(moment.atMs));
    }
  }
  throw new Error('the search does not end');
}

/** Open until `lostAt`, and lost from then on. */
const flaky = (lostAt: number, chance: number): Step => ({ chance: (atMs) => (atMs < lostAt ? chance : 0), plain: chance });
const seeds = Array.from({ length: 150 }, (_, i) => i + 1);

describe('a step whose pass is lost at one moment', () => {
  test('is found between two captures next to each other, wherever the moment is', () => {
    const missed: number[] = [];
    for (const seed of seeds) {
      const lostAt = 1 + Math.floor(dice(seed)() * 7999);
      const { verdict, looked } = play(flaky(lostAt, 0.55), { seed });
      if (verdict.kind === 'did_not_return') continue;
      const { last, first } = verdict;
      // A pass shows that it was still open, so this side is never wrong.
      expect(last!.atMs).toBeLessThan(lostAt);
      if (lostAt > 7500) {
        expect(first).toBeNull();
        expect(looked).toEqual([16]);
      } else if (verdict.kind !== 'between' || first!.atMs < lostAt) missed.push(seed);
      else {
        expect([first!.ordinal - last!.ordinal, looked]).toEqual([1, [last!.ordinal, first!.ordinal]]);
        expect(completedOf(first!)).toBe(12);
        expect(completedOf(last!)).toBeGreaterThanOrEqual(12);
      }
    }
    // Twelve copies that all fail although each could pass: seven in a hundred thousand.
    expect(missed).toEqual([]);
  });

  test('with a small chance to pass, the answer may come too early in the run but never too late', () => {
    for (const seed of seeds) {
      const { verdict } = play(flaky(4000, 0.1), { seed });
      if (verdict.last !== null) expect(verdict.last.atMs).toBeLessThan(4000);
    }
  });

  test('takes few copies', () => {
    for (const seed of seeds) {
      const { started, tooLate } = play(flaky(4000, 0.55), { seed, maxRecordings: 12 });
      // Recordings, the plain replays, both sides of the moment, the one behind, and what the halving needs at most.
      expect(started).toBeLessThanOrEqual(12 + 12 + 3 * 14 + 4 * 14);
      expect(tooLate).toBe(0);
    }
  });

  test('is found also when one copy in five is lost to the cluster, and those are counted apart', () => {
    let found = 0;
    let infra = 0;
    for (const seed of seeds) {
      const { verdict } = play(flaky(4000, 0.55), { seed, lost: 0.2 });
      if (verdict.last !== null) expect(verdict.last.atMs).toBeLessThan(4000);
      if (verdict.kind === 'between' && verdict.last?.ordinal === 8 && verdict.first?.ordinal === 9) found += 1;
      infra += verdict.control.infra;
    }
    expect(found).toBeGreaterThan(120);
    expect(infra).toBeGreaterThan(0);
  });
});

describe('the two ends of the answer', () => {
  const moment = (ordinal: number, passed: number, failed: number, open = 0): Moment => ({
    id: `m${ordinal}`,
    ordinal,
    atMs: ordinal * 500,
    untilMs: ordinal * 500 + 60,
    tally: { passed, failed, infra: 0, open },
    looked: true,
  });
  const at = (...moments: Moment[]): Progress => ({
    copies: 12,
    copiesMax: 30,
    maxRecordings: 12,
    recordings: { passed: 0, failed: 1, infra: 0, open: 0 },
    endMs: 3000,
    moments,
    control: { passed: 6, failed: 6, infra: 0, open: 0 },
  });

  test('get more copies while chance explains the difference, in steps that are fixed before', () => {
    expect(looksAt({ copies: 12, copiesMax: 30 })).toEqual([12, 18, 24, 30]);
    expect(looksAt({ copies: 20, copiesMax: 30 })).toEqual([20, 26, 30]);
    expect(looksAt({ copies: 12, copiesMax: 12 })).toEqual([12]);
    expect(next(at(moment(1, 1, 11), moment(2, 0, 12)))).toEqual({ do: 'copy', of: 'm1' });
    expect(next(at(moment(1, 1, 11, 6), moment(2, 0, 12)))).toEqual({ do: 'copy', of: 'm2' });
    expect(next(at(moment(1, 1, 11, 6), moment(2, 0, 12, 6)))).toEqual({ do: 'wait' });
    // It would be clear by now, but the next look is only at eighteen.
    expect(next(at(moment(1, 7, 10), moment(2, 0, 12)))).toEqual({ do: 'copy', of: 'm1' });
    expect(next(at(moment(1, 7, 11), moment(2, 0, 18)))).toEqual({ do: 'end' });
    expect(next(at(moment(1, 8, 4), moment(2, 0, 12)))).toEqual({ do: 'end' });
    expect(next(at(moment(1, 1, 29), moment(2, 0, 30)))).toEqual({ do: 'end' });
  });

  test('a pass at the later one moves the answer on', () => {
    expect(next(at(moment(1, 1, 11), moment(2, 1, 12), moment(3, 0, 12), moment(4, 0, 0)))).toEqual({ do: 'copy', of: 'm4' });
  });

  test('all copies of both sides are compared as well, and the words keep the two apart', () => {
    // What a race on a live cluster gave.
    const seen = at(moment(9, 3, 0), moment(11, 2, 0), moment(12, 2, 15), moment(13, 0, 12), moment(14, 0, 12));
    const verdict = conclude({ ...seen, copiesMax: 12 });
    expect(verdict.pooled).toMatchObject({ before: { passed: 7, failed: 15 }, after: { passed: 0, failed: 24 } });
    expect(verdict.pooled!.byChance).toBeLessThan(0.01);
    const words = describeOnset(conclude(seen)).notes.join(' ');
    expect(words).toContain('which allows for up to 4 looks at them');
    expect(words).toContain('7 of 22 passed up to 6.00 s, and 0 of 24 from 6.50 s on');
    expect(words).toContain('Neither figure allows for the search having chosen its moments');
  });

  test('make a small chance clear more often than twelve copies do, and are seldom called different when nothing changed', () => {
    const clear = (step: Step, copiesMax: number) =>
      seeds.filter((seed) => {
        const { kind, byChance: chance, looks } = play(step, { seed, copiesMax }).verdict;
        return kind === 'between' && chance !== null && chance * looks < 0.05;
      }).length;
    const small = flaky(4000, 0.25);
    expect(clear(small, 30)).toBeGreaterThan(1.5 * clear(small, 12));
    // The same small chance at every moment, so that any moment that is named is a wrong one.
    expect(clear({ chance: () => 0.1, plain: 0.1 }, 30)).toBeLessThanOrEqual(0.05 * seeds.length);
  });
});

describe('a step without such a moment', () => {
  test('that always fails is known for one after the first two captures', () => {
    const { verdict, started, perMoment } = play({ chance: () => 0, plain: 0 });
    expect(verdict).toMatchObject({ kind: 'never', last: null, first: { ordinal: 1, passed: 0, failed: 12 } });
    expect(perMoment.slice(0, 3)).toEqual([12, 12, 0]);
    expect(started).toBe(1 + 12 + 12 + 12);
    expect(describeOnset(verdict).headline).toBe('No copy passed, from any moment. This step does not look flaky from here on.');
  });

  test('that always passes is not recorded for ever', () => {
    const { verdict, started } = play({ chance: () => 1, plain: 1 }, { maxRecordings: 5 });
    expect(verdict).toMatchObject({ kind: 'did_not_return', endMs: null, recorded: 5, control: { passed: 12 } });
    expect(started).toBe(5 + 12);
    expect(describeOnset(verdict)).toMatchObject({ headline: 'The failure did not come back.' });
  });

  test('whose copies all pass although the recorded run failed did not fail again either', () => {
    const { verdict } = play({ chance: () => 1, plain: 0 });
    expect(verdict).toMatchObject({ kind: 'did_not_return', endMs: 8000, last: { ordinal: 16, failed: 0 } });
    expect(describeOnset(verdict).notes[0]).toContain('every copy passed');
  });

  test('that passes plainly but never in a copy is not called steady', () => {
    const { verdict } = play({ chance: () => 0, plain: 0.5 }, { seed: 4 });
    expect(verdict.kind).toBe('never');
    expect(verdict.control.passed).toBeGreaterThan(0);
    const { headline, notes } = describeOnset(verdict);
    expect(headline).not.toContain('does not look flaky');
    expect(notes.join(' ')).toContain('being copied while it runs changes how it ends');
  });
});

describe('outcomes that are not monotone', () => {
  // Nothing passes from the captures at 2.0 to 3.5 s, and later ones pass again.
  const gap: Step = { chance: (atMs) => (atMs >= 2000 && atMs < 4000 ? 0 : atMs < 6000 ? 0.8 : 0), plain: 0.8 };

  test('a pass behind a capture without one moves the search on, and the result says so', () => {
    const moment = (ordinal: number, passed: number, failed: number): Moment => ({
      id: `m${ordinal}`,
      ordinal,
      atMs: ordinal * 500,
      untilMs: ordinal * 500 + 60,
      tally: { passed, failed, infra: 0, open: 0 },
      looked: true,
    });
    const control = { passed: 6, failed: 6, infra: 0, open: 0 };
    const recordings = { passed: 0, failed: 1, infra: 0, open: 0 };
    const at = (moments: Moment[]): Progress => ({
      copies: 12,
      copiesMax: 12,
      maxRecordings: 12,
      recordings,
      endMs: 3000,
      moments,
      control,
    });
    // The one behind the bracket is looked at too.
    expect(next(at([moment(1, 8, 4), moment(2, 0, 12), moment(3, 0, 0), moment(4, 0, 0)]))).toEqual({ do: 'copy', of: 'm3' });
    // It passed once. The place is now behind it.
    expect(next(at([moment(1, 8, 4), moment(2, 0, 12), moment(3, 1, 11), moment(4, 0, 0)]))).toEqual({ do: 'copy', of: 'm4' });
    const verdict = conclude(at([moment(1, 8, 4), moment(2, 0, 12), moment(3, 1, 11), moment(4, 0, 12)]));
    expect(verdict).toMatchObject({ kind: 'not_monotone', last: { ordinal: 3 }, first: { ordinal: 4 }, earlier: [{ ordinal: 2 }] });
    const { headline, notes } = describeOnset(verdict);
    expect(headline).toBe('There is no one moment. The last capture from which a copy passed is at 1.50 s.');
    expect(notes.join(' ')).toContain('From 1.00 s, earlier in the run, none did.');
  });

  test('never name a moment between two captures when an earlier one is known to have had no pass', () => {
    for (const seed of seeds) {
      const { verdict } = play(gap, { seed });
      if (verdict.kind === 'between') expect(verdict.earlier).toEqual([]);
      if (verdict.earlier.length > 0) expect(verdict.kind).toBe('not_monotone');
    }
  });
});

describe('copies that the cluster lost', () => {
  const at = (moments: Moment[]): Progress => ({
    copies: 4,
    copiesMax: 4,
    maxRecordings: 3,
    recordings: { passed: 0, failed: 1, infra: 0, open: 0 },
    endMs: 1000,
    moments,
    control: { passed: 2, failed: 2, infra: 0, open: 0 },
  });
  const moment = (id: string, tally: Partial<Tally>): Moment => ({
    id,
    ordinal: 1,
    atMs: 0,
    untilMs: 9,
    tally: { ...none(), ...tally },
    looked: true,
  });

  test('are started again, up to a limit, and say nothing about the step', () => {
    expect(next(at([moment('a', { infra: LOST_MAX - 1 })]))).toEqual({ do: 'copy', of: 'a' });
    // Given up: the run is searched as if this capture were not there.
    expect(next(at([moment('a', { infra: LOST_MAX }), moment('b', {})]))).toEqual({ do: 'copy', of: 'b' });
    expect(conclude(at([moment('a', { infra: LOST_MAX })])).kind).toBe('undecided');
  });

  test('do not take away what the others have shown', () => {
    const verdict = conclude(at([moment('a', { passed: 3, failed: 1 }), moment('b', { failed: 3, infra: LOST_MAX })]));
    expect(verdict).toMatchObject({ kind: 'between', first: { failed: 3, infra: LOST_MAX } });
    // The limit is the one of three copies, not of the four that were asked for.
    expect(verdict.atMost).toBeCloseTo(1 - 0.05 ** (1 / 3));
  });

  test('a recording that is lost again and again ends the search', () => {
    const lost: Progress = { ...at([]), endMs: null, recordings: { passed: 0, failed: 0, infra: LOST_MAX, open: 0 } };
    expect([next(lost), conclude(lost).kind]).toEqual([{ do: 'end' }, 'undecided']);
  });
});

test('while a run is recorded nothing else is started', () => {
  const recording: Progress = {
    copies: 4,
    copiesMax: 4,
    maxRecordings: 3,
    recordings: { passed: 1, failed: 0, infra: 0, open: 1 },
    endMs: null,
    moments: [],
    control: none(),
  };
  expect(next(recording)).toEqual({ do: 'wait' });
});

test('captures are given back as soon as no copy can come from them', () => {
  const moment = (id: string, ordinal: number, tally: Partial<Tally>): Moment => ({
    id,
    ordinal,
    atMs: ordinal,
    untilMs: ordinal,
    tally: { ...none(), ...tally },
    looked: false,
  });
  const progress: Progress = {
    copies: 4,
    copiesMax: 4,
    maxRecordings: 3,
    recordings: { passed: 0, failed: 1, infra: 0, open: 0 },
    endMs: 1000,
    moments: [moment('a', 1, { passed: 1 }), moment('b', 2, { open: 1 }), moment('c', 3, { passed: 1 }), moment('d', 4, {})],
    control: none(),
  };
  // The second still has a copy that starts from it.
  expect(finished(progress)).toEqual(['a']);
  const over = { ...progress, moments: progress.moments.map((m) => ({ ...m, looked: true, tally: { ...none(), failed: 4 } })) };
  expect(finished({ ...over, control: { ...none(), failed: 4 } })).toEqual(['a', 'b', 'c', 'd']);
});

test('what the numbers say', () => {
  expect(upperLimit(18)).toBeCloseTo(0.153, 3);
  expect(upperLimit(0)).toBeNull();
  // One pass against none is a coin: it lies on either side as often.
  expect(byChance({ passed: 1, failed: 11, infra: 0 }, { passed: 0, failed: 12, infra: 0 })).toBe(0.5);
  expect(byChance({ passed: 9, failed: 9, infra: 0 }, { passed: 0, failed: 18, infra: 0 })).toBeLessThan(0.001);
  const moment = { ordinal: 1, infra: 0 };
  const weak: OnsetVerdict = {
    kind: 'between',
    last: { ...moment, atMs: 4000, untilMs: 4060, passed: 1, failed: 11 },
    first: { ...moment, atMs: 4500, untilMs: 4560, passed: 0, failed: 12 },
    endMs: 8000,
    earlier: [],
    control: { passed: 6, failed: 6, infra: 0 },
    atMost: upperLimit(12),
    byChance: 0.5,
    looks: 1,
    pooled: null,
    recorded: 1,
  };
  const { headline, notes } = describeOnset(weak);
  expect(headline).toBe('The pass was lost between 4.00 s and 4.56 s.');
  expect(notes).toEqual([
    'From 4.00 s, 1 of 12 copies still passed. From 4.50 s on, 0 of 12.',
    '0 of 12 rules out a chance to pass above 22% (at 95%).',
    'These two alone: chance would show such a difference in up to 50% of cases. So these two do not settle it. More copies would make this firmer.',
    'A plain replay, with no capture while it ran, passed 6 of 12.',
  ]);
  expect([headline, ...notes].join(' ')).not.toMatch(/cause/);
});

test('captures are spread over the time that the step took, and never come closer than the machine can bear', () => {
  expect(intervalFor(8000, 16)).toBe(500);
  expect(intervalFor(40, 16)).toBe(100);
  expect(intervalFor(0, 16)).toBe(100);
});

test('captures that make room are every second one, and never the first or the newest', () => {
  const row = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  expect(thinned(row(16))).toEqual([2, 4, 6, 8, 10, 12, 14]);
  expect(thinned(row(3))).toEqual([2]);
  expect([thinned(row(2)), thinned(row(1)), thinned(row(0))]).toEqual([[], [], []]);
  // Without an end to it, there is always room again, and what is left stays spread over the whole run.
  let kept: number[] = [];
  let [at, interval] = [0, 1];
  for (let i = 0; i < 56; i += 1) {
    if (kept.length === 16) {
      const gone = thinned(kept);
      kept = kept.filter((t) => !gone.includes(t));
      interval *= 2;
      at = kept.at(-1)! + interval;
    }
    kept.push(at);
    at += interval;
    expect(kept[0]).toBe(0);
    for (let j = 1; j < kept.length; j += 1) expect(kept[j]! - kept[j - 1]!).toBeLessThanOrEqual(interval);
  }
  expect(kept.at(-1)).toBeGreaterThan(400);
});

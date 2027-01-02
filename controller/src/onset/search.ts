import { BY_CHANCE, completedOf, corrected, upperLimit } from '@midstep/contract/moment';
import type { OnsetMoment, OnsetTally, OnsetVerdict } from '@midstep/contract/onset';

/**
 * Which copy to start next, and what may be said at the end. There is no I/O here and nothing is remembered: both are worked
 * out from what has been seen so far, so a controller that was restarted goes on where the last one stopped.
 */

/** So many copies of one moment may be lost to the cluster before it is given up. The step is not to blame for those. */
export const LOST_MAX = 4;
/** So many more copies the two ends of the answer get each time that they do not differ clearly yet. */
export const FIRMER_BY = 6;

/** What became of the runs of one moment. `open` are those that have not ended yet. */
export interface Tally extends OnsetTally {
  readonly open: number;
}
/** One usable capture of the failed recording, oldest first. */
export interface Moment {
  readonly id: string;
  readonly ordinal: number;
  readonly atMs: number;
  readonly untilMs: number;
  readonly tally: Tally;
  /** Whether a copy of it was looked into for what differs. True as well when that was tried and did not work. */
  readonly looked: boolean;
}
export interface Progress {
  /** How many copies each moment that matters gets. */
  readonly copies: number;
  /** So many at most, for the two at the ends of the answer. */
  readonly copiesMax: number;
  readonly maxRecordings: number;
  /** Recorded runs. With the first that fails the recording is over. */
  readonly recordings: Tally;
  /** How long the failed one took. */
  readonly endMs: number | null;
  readonly moments: readonly Moment[];
  readonly control: Tally;
}

export type Next =
  | { readonly do: 'record' }
  /** One more copy of a moment, or, with null, of the point before the step: a plain replay. */
  | { readonly do: 'copy'; readonly of: string | null }
  | { readonly do: 'look'; readonly of: string }
  | { readonly do: 'wait' }
  | { readonly do: 'end' };

const WAIT: Next = { do: 'wait' };

const spent = (tally: Tally): boolean => tally.infra >= LOST_MAX;
/** Nothing will ever be known about it. It counts as if it had not been captured. */
const unknown = (tally: Tally): boolean => spent(tally) && completedOf(tally) === 0 && tally.open === 0;
const complete = (tally: Tally, copies: number): boolean => completedOf(tally) >= copies || (spent(tally) && tally.open === 0);

/** Null when this moment has had all its copies, and a wait while the last of them still run. */
function fill(of: string | null, tally: Tally, copies: number): Next | null {
  if (complete(tally, copies)) return null;
  return !spent(tally) && completedOf(tally) + tally.open < copies ? { do: 'copy', of } : WAIT;
}

interface Bracket {
  readonly known: readonly Moment[];
  /** The last moment from which a copy passed, or -1: the point before the step. */
  readonly last: number;
  /** The first after that from which none did, once it had all its copies. `known.length` stands for the end of the run. */
  readonly first: number;
}
function bracket({ moments, copies }: Progress): Bracket {
  const known = moments.filter(({ tally }) => !unknown(tally));
  const last = known.findLastIndex(({ tally }) => tally.passed > 0);
  const first = known.findIndex(({ tally }, index) => index > last && tally.passed === 0 && complete(tally, copies));
  return { known, last, first: first === -1 ? known.length : first };
}

/**
 * The first capture comes first: if nothing passes from there, nothing is to be found later, and a step that always fails is
 * known for one after few copies. Then it halves the run until two captures are left next to each other. One pass is enough to
 * go on behind a capture, and only all copies without one to go back before it. The two at the end get all their copies. So
 * does the one behind them: a chance that is small, but still there, would show itself in it, and the search then goes on
 * from there.
 */
function search(progress: Progress): Next | null {
  const { known, last, first } = bracket(progress);
  const { copies } = progress;
  const start = known[0];
  if (last === -1 && start !== undefined) {
    const missing = fill(start.id, start.tally, copies);
    if (missing !== null) return missing;
  }
  if (first - last > 1) {
    const middle = known[Math.floor((last + first) / 2)]!;
    return fill(middle.id, middle.tally, copies) ?? WAIT;
  }
  for (const moment of [known[last], known[first], known[first + 1]]) {
    const missing = moment === undefined ? null : fill(moment.id, moment.tally, copies);
    if (missing !== null) return missing;
  }
  if (last === -1) return null;
  const more = firmer(progress, known[last]!, known[first]);
  if (more !== null) return more;
  for (const moment of [known[last], known[first]]) if (moment?.looked === false) return { do: 'look', of: moment.id };
  return null;
}

/** After how many copies of each end the two are compared. It is fixed before the first look, so that it can be allowed for. */
export function looksAt({ copies, copiesMax }: Pick<Progress, 'copies' | 'copiesMax'>): number[] {
  const at = [copies];
  while (at.at(-1)! < copiesMax) at.push(Math.min(copiesMax, at.at(-1)! + FIRMER_BY));
  return at;
}

/**
 * More copies of the two ends, until they differ by more than chance would explain. They are only compared when both have as
 * many as was planned, and not after every copy: whoever looks all the time sees a difference sooner or later. A pass at the
 * later end moves the answer, and the search goes on from there.
 */
function firmer(progress: Progress, before: Moment, after: Moment | undefined): Next | null {
  // Where no single moment is named there is nothing to make firmer.
  if (after === undefined || earlierWithout(progress).length > 0) return null;
  const looks = looksAt(progress);
  const begun = Math.max(...[before, after].map(({ tally }) => completedOf(tally) + tally.open));
  for (const copies of looks) {
    const missing = [before, after].map(({ id, tally }) => fill(id, tally, copies)).filter((step) => step !== null);
    if (missing.length > 0) return missing.find((step) => step.do === 'copy') ?? WAIT;
    if (begun > copies) continue; // That look is over, and it was not clear.
    const chance = byChance(before.tally, after.tally);
    if (chance === null || corrected(chance, looks.length) < BY_CHANCE) return null;
  }
  return null;
}

/** Moments before the last pass from which none of all their copies passed. */
function earlierWithout(progress: Progress): Moment[] {
  const { known, last } = bracket(progress);
  return known.slice(0, Math.max(0, last)).filter(({ tally }) => tally.passed === 0 && complete(tally, progress.copies));
}

export function next(progress: Progress): Next {
  const { recordings, maxRecordings, control, copies } = progress;
  const replays = fill(null, control, copies);
  if (progress.endMs === null) {
    // One at a time and alone, so that no copy of ours takes processor time from the run that is recorded.
    if (recordings.open > 0) return WAIT;
    if (!spent(recordings) && recordings.passed < maxRecordings) return { do: 'record' };
    return completedOf(recordings) === 0 ? { do: 'end' } : (replays ?? { do: 'end' });
  }
  const step = search(progress);
  // While the last copies of a moment run there can be room for a plain replay.
  return step === null || step.do === 'wait' ? (replays ?? step ?? { do: 'end' }) : step;
}

/** Captures that no copy will be started from any more. A point takes up disk, and a place that a job may need. */
export function finished(progress: Progress): string[] {
  if (progress.endMs === null) return [];
  const { known, last } = bracket(progress);
  const done = next(progress).do === 'end';
  const kept = new Set(done ? [] : known.slice(Math.max(0, last)).map(({ id }) => id));
  return progress.moments.filter(({ id, tally }) => !kept.has(id) && (done || tally.open === 0)).map(({ id }) => id);
}

/**
 * How often chance alone puts every pass on the one side: of all ways to spread so many passes over the copies of both
 * sides, the share that leaves the second without any.
 */
export function byChance(last: OnsetTally, first: OnsetTally): number | null {
  const [a, b] = [completedOf(last), completedOf(first)];
  if (a === 0 || b === 0) return null;
  let share = 1;
  for (let i = 0; i < last.passed; i += 1) share *= (a - i) / (a + b - i);
  return share;
}

const sum = (moments: readonly Moment[]): OnsetTally =>
  moments.reduce(
    (all, { tally }) => ({ passed: all.passed + tally.passed, failed: all.failed + tally.failed, infra: all.infra + tally.infra }),
    { passed: 0, failed: 0, infra: 0 },
  );

const plain = ({ passed, failed, infra }: Tally): OnsetTally => ({ passed, failed, infra });
const seen = ({ ordinal, atMs, untilMs, tally }: Moment): OnsetMoment => ({ ordinal, atMs, untilMs, ...plain(tally) });

export function conclude(progress: Progress): OnsetVerdict {
  const { endMs, recordings, control } = progress;
  const { known, last, first } = bracket(progress);
  const [before, after] = [known[last], known[first]];
  const earlier = earlierWithout(progress);
  const sides = before === undefined || after === undefined ? null : ([sum(known.slice(0, last + 1)), sum(known.slice(first))] as const);
  const tested = known.filter(({ tally }) => completedOf(tally) > 0);
  const verdict = {
    last: before === undefined ? null : seen(before),
    first: after === undefined ? null : seen(after),
    endMs,
    earlier: earlier.map(seen),
    control: plain(control),
    atMost: after === undefined ? null : upperLimit(completedOf(after.tally)),
    byChance: before === undefined || after === undefined ? null : byChance(before.tally, after.tally),
    looks: looksAt(progress).length,
    pooled: sides === null ? null : { before: sides[0], after: sides[1], byChance: byChance(...sides) ?? 1 },
    recorded: completedOf(recordings),
  };
  const kind = (): OnsetVerdict['kind'] => {
    if (endMs === null) return recordings.passed > 0 && !spent(recordings) ? 'did_not_return' : 'undecided';
    if (tested.length === 0) return 'undecided';
    if (before === undefined) return 'never';
    if (earlier.length > 0) return 'not_monotone';
    return tested.every(({ tally }) => tally.failed === 0) ? 'did_not_return' : 'between';
  };
  return { kind: kind(), ...verdict };
}

/** So many captures of a run are kept at a time. Each takes up disk, and a place that a job may need. */
export const CAPTURES_MAX = 16;
/** So often a machine is captured at most. The cluster allows some sixty in the life of one. */
export const CAPTURES_OF_A_MACHINE = 56;
/** A machine stands still for about 60 ms when it is captured. More often than this, the run would be another one. */
export const INTERVAL_MIN_MS = 100;

/** One capture at the start of the step and the rest spread over the time that it took in the job. */
export function intervalFor(durationMs: number, captures: number): number {
  return Math.max(INTERVAL_MIN_MS, Math.ceil(durationMs / Math.max(1, captures)));
}

/**
 * Which captures go when there is no place for another one and the run still goes on: every second, but never the first, which
 * tells a step that always fails, and never the newest. With twice the interval from there on, any run is covered evenly.
 */
export function thinned<T>(captures: readonly T[]): T[] {
  return captures.filter((_, index) => index % 2 === 1 && index < captures.length - 1);
}

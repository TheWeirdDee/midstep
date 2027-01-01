import type { OnsetTally, OnsetVerdict } from './onset.ts';

/** Words and numbers about a search for a moment. Without the schemas, because the web app takes this in as well. */
export const completedOf = ({ passed, failed }: OnsetTally): number => passed + failed;

/** With none of `n` passing, a true share above this would have shown a pass in 95 of 100 cases. */
export const upperLimit = (n: number): number | null => (n === 0 ? null : 1 - 0.05 ** (1 / n));

/** Seconds of the run's own time, as precise as the question is. */
export const atSeconds = (ms: number): string => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
const percent = (share: number): string => `${share < 0.01 ? '<1' : Math.round(share * 100)}%`;
/** A difference that chance alone brings about more often than this is not called one. */
export const BY_CHANCE = 0.05;

/** The answer in words. It says between which moments a pass was lost, and never what the cause is. */
export function describeOnset(verdict: OnsetVerdict): { headline: string; notes: string[] } {
  const { kind, last, first, endMs, earlier, control, atMost, byChance, recorded } = verdict;
  const share = (tally: OnsetTally) => `${tally.passed} of ${completedOf(tally)}`;
  const notes: string[] = [];
  const end = endMs === null ? 'its end' : `its end at ${atSeconds(endMs)}`;
  const plain = `A plain replay, with no capture while it ran, passed ${share(control)}.`;
  const limit = first === null || atMost === null ? [] : [`${share(first)} rules out a chance to pass above ${percent(atMost)} (at 95%).`];

  switch (kind) {
    case 'between': {
      const until = first === null ? end : atSeconds(first.untilMs);
      const then = first === null ? 'The recorded run failed.' : `From ${atSeconds(first.atMs)} on, ${share(first)}.`;
      notes.push(`From ${atSeconds(last!.atMs)}, ${share(last!)} copies still passed. ${then}`, ...limit);
      if (byChance !== null && byChance > BY_CHANCE) {
        notes.push(`Chance alone would show such a difference in ${percent(byChance)} of cases. More copies would make this firmer.`);
      }
      notes.push(plain);
      return { headline: `The pass was lost between ${atSeconds(last!.atMs)} and ${until}.`, notes };
    }
    case 'not_monotone':
      notes.push(
        `From ${atSeconds(last!.atMs)}, ${share(last!)} copies still passed.`,
        `From ${earlier.map((m) => atSeconds(m.atMs)).join(', ')}, earlier in the run, none did.`,
        'So chance, or something outside the machine such as the time, still decides after the captures, and no single moment is named.',
        plain,
      );
      return { headline: `There is no one moment. The last capture from which a copy passed is at ${atSeconds(last!.atMs)}.`, notes };
    case 'never':
      notes.push(...limit, plain);
      if (control.passed > 0) {
        notes.push('So the step can pass. Either it was lost before the first capture, or being copied while it runs changes how it ends.');
        return { headline: 'No copy passed, from any moment of the recorded run.', notes };
      }
      return { headline: 'No copy passed, from any moment. This step does not look flaky from here on.', notes };
    case 'did_not_return':
      notes.push(
        endMs === null
          ? `${recorded} recorded ${recorded === 1 ? 'run' : 'runs'} passed, and none failed.`
          : `A recorded run failed, but every copy passed, also from its last capture at ${atSeconds(last!.atMs)}.`,
        plain,
      );
      return { headline: 'The failure did not come back.', notes };
    case 'undecided':
      return { headline: 'Too little was seen to say when the pass was lost.', notes: completedOf(control) > 0 ? [plain] : [] };
  }
}

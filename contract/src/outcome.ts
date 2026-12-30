import type { BatchCounts } from './api.ts';

/** Says what was observed and over how many completed commands. It does not say why, and does not call anything flaky. */
export function summarize(counts: BatchCounts): string {
  const { requested, completed, passed, commandFailed, timedOut, infraFailed, canceled, pending } = counts;
  const missing = [
    timedOut > 0 ? `${timedOut} timed out` : null,
    infraFailed > 0 ? `${infraFailed} could not be launched or observed` : null,
    canceled > 0 ? `${canceled} canceled` : null,
    pending > 0 ? `${pending} still pending` : null,
  ].filter((part) => part !== null);
  const tail = missing.length > 0 ? ` ${requested} requested: ${missing.join(', ')}.` : '';
  if (completed === 0) return `No replay has completed.${tail}`;
  const all = { 1: 'the only completed replay', 2: 'both completed replays' }[completed] ?? `all ${completed} completed replays`;
  if (passed === 0) return `The failure was reproduced in ${all}.${tail}`;
  if (commandFailed === 0) return `The step passed in ${all}.${tail}`;
  return `Mixed outcomes: ${commandFailed} of ${completed} completed replays failed.${tail}`;
}

/** Several batches of the same step, with the same change or none, as if they were one. */
export function together(all: readonly BatchCounts[]): BatchCounts {
  const sum = (key: keyof BatchCounts) => all.reduce((n, counts) => n + counts[key], 0);
  return {
    requested: sum('requested'),
    launched: sum('launched'),
    completed: sum('completed'),
    passed: sum('passed'),
    commandFailed: sum('commandFailed'),
    timedOut: sum('timedOut'),
    infraFailed: sum('infraFailed'),
    canceled: sum('canceled'),
    pending: sum('pending'),
  };
}

export type Verdict = 'open' | 'nothing' | 'mixed' | 'reproduced' | 'not_reproduced' | 'fixed' | 'still_fails' | 'passes' | 'breaks';

/**
 * What the attempts say about the code. One that Midstep could not carry out says nothing about it and is not counted.
 * `failed` is how the step ended in the job, and `changed` whether the attempts had a source change in them.
 */
export function verdict(counts: BatchCounts, { failed, changed }: { failed: boolean; changed: boolean }): Verdict {
  const bad = counts.commandFailed + counts.timedOut;
  if (bad + counts.passed === 0) return counts.pending > 0 ? 'open' : 'nothing';
  if (bad > 0 && counts.passed > 0) return 'mixed';
  if (!failed) return bad > 0 ? 'breaks' : 'passes';
  if (changed) return bad > 0 ? 'still_fails' : 'fixed';
  return bad > 0 ? 'reproduced' : 'not_reproduced';
}

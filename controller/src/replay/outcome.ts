import type { AttemptState, BatchCounts } from '@midstep/contract';

export interface ReplayResult {
  readonly exitCode: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

/**
 * The replay helper reports on stderr in one fixed line, apart from the step's own output, so a step that prints
 * something similar cannot change its recorded result.
 */
export function parseReplayResult(stderr: string): ReplayResult | null {
  const lines = stderr.trimEnd().split('\n');
  const match = /^midstep-replay-result exit=(\d{1,3}) ms=(\d{1,10}) timeout=([01])$/.exec(lines.at(-1) ?? '');
  if (match === null) return null;
  return { exitCode: Number(match[1]), durationMs: Number(match[2]), timedOut: match[3] === '1' };
}

export function countAttempts(states: readonly { state: AttemptState; launched: boolean }[]): BatchCounts {
  const count = (state: AttemptState) => states.filter((s) => s.state === state).length;
  const passed = count('passed');
  const commandFailed = count('command_failed');
  return {
    requested: states.length,
    launched: states.filter((s) => s.launched).length,
    completed: passed + commandFailed,
    passed,
    commandFailed,
    timedOut: count('timed_out'),
    infraFailed: count('infra_failed'),
    canceled: count('canceled'),
    pending: count('queued') + count('launching') + count('running'),
  };
}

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
  const noun = completed === 1 ? 'completed replay' : 'completed replays';
  if (passed === 0) return `The failure was reproduced in all ${completed} ${noun}.${tail}`;
  if (commandFailed === 0) return `The step passed in all ${completed} ${noun}.${tail}`;
  return `Mixed outcomes: ${commandFailed} of ${completed} ${noun} failed.${tail}`;
}

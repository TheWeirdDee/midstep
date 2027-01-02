import { z } from 'zod';
import { ATTEMPT_STATES, ONSET_STATES } from './states.ts';

/**
 * "Find the moment": what was seen of the copies that were started while a recorded run of a step went on, and what may be
 * said about it. A copy that Midstep could not start or watch to its end says nothing about the step. It is in `infra`.
 */
export const onsetTally = z.strictObject({ passed: z.number(), failed: z.number(), infra: z.number() });
export type OnsetTally = z.infer<typeof onsetTally>;

/** One capture of the recorded run. The machine was held still at some moment between `atMs` and `untilMs`, its own time. */
export const onsetMoment = z.strictObject({ ordinal: z.number(), atMs: z.number(), untilMs: z.number(), ...onsetTally.shape });
export type OnsetMoment = z.infer<typeof onsetMoment>;

export const ONSET_KINDS = [
  /** Some copy still passed from one capture, and none from the next, or from the next on the run was over. */
  'between',
  /** A later capture passed after an earlier one had not. There is no single moment to name. */
  'not_monotone',
  /** No copy passed from any capture, not even the first. */
  'never',
  /** Every recorded run passed, or every copy did. */
  'did_not_return',
  /** Too little was seen to say anything. */
  'undecided',
] as const;

export const onsetVerdict = z.strictObject({
  kind: z.enum(ONSET_KINDS),
  /** The last capture from which a copy passed. */
  last: onsetMoment.nullable(),
  /** The first capture after that from which none did. Null when that is the end of the run itself. */
  first: onsetMoment.nullable(),
  /** How long the recorded run took. Null when no recorded run failed. */
  endMs: z.number().nullable(),
  /** Captures before `last` from which no copy passed, which is what makes a result not monotone. */
  earlier: z.array(onsetMoment),
  /** The step run again from the point before it, with no capture while it ran. */
  control: onsetTally,
  /** With no pass in `first`: a chance to pass above this is ruled out, at 95%. */
  atMost: z.number().nullable(),
  /** How often the difference between `last` and `first` would come about if nothing had changed between them. */
  byChance: z.number().nullable(),
  /** How often that could be looked at, with more copies each time. `byChance` is for one look and does not allow for it. */
  looks: z.number(),
  /** All copies of the captures up to `last` against all from `first` on. `byChance`: if the chance had been the same all along. */
  pooled: z.strictObject({ before: onsetTally, after: onsetTally, byChance: z.number() }).nullable(),
  /** Runs that were recorded until one failed, or until there were enough of them. */
  recorded: z.number(),
});
export type OnsetVerdict = z.infer<typeof onsetVerdict>;

const onsetText = z.string().nullable();
/** What one capture of a run has that an earlier one has not, seen from inside a copy of each. */
export const onsetDifferences = z.strictObject({
  /** Names of programs. Arguments are left out, because one can be a credential. */
  processes: z.strictObject({ started: z.array(z.string()), ended: z.array(z.string()) }),
  files: z.array(
    z.strictObject({
      path: z.string(),
      change: z.enum(['created', 'changed', 'removed']),
      directory: z.boolean(),
      /** What was in it, if that was short. */
      before: onsetText,
      after: onsetText,
    }),
  ),
  /** Files that give the machine its name and address. Every copy has its own, so they are only counted. */
  machineFiles: z.number(),
  /** What the step printed between the two, or the end of it. */
  output: z.string(),
  /** More files were written than are compared, or more was printed than is shown. */
  partial: z.boolean(),
});
export type OnsetDifferences = z.infer<typeof onsetDifferences>;

/** What an owner asks for. How often the run is captured is worked out from the time that the step took. */
export const onsetRequest = z.strictObject({
  copies: z.number().int().min(1).max(40).default(12),
  /** So many at most for the two at the ends of the answer, as long as they do not differ clearly. */
  copiesMax: z.number().int().min(1).max(40).default(30),
  recordings: z.number().int().min(1).max(12).default(12),
  /** Whether the memory of a copy is made ready from inside it before its step counts. */
  settle: z.enum(['guest', 'none']).default('guest'),
});
export type OnsetRequest = z.input<typeof onsetRequest>;

const running = { running: z.number() };
export const onsetView = z.strictObject({
  id: z.string(),
  jobId: z.string(),
  stepId: z.string(),
  state: z.enum(ONSET_STATES),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  copies: z.number(),
  copiesMax: z.number(),
  maxRecordings: z.number(),
  settle: z.enum(['guest', 'none']),
  /** Runs that were captured while they went on, oldest first. The last one is searched if it failed. */
  recordings: z.array(z.strictObject({ state: z.enum(ATTEMPT_STATES), exitCode: z.number().nullable(), runMs: z.number().nullable() })),
  /** The captures of the run that failed. Empty until there is one. */
  moments: z.array(
    onsetMoment.extend({
      ...running,
      /** From asking for the capture until the point was ready. The machine was held still for a part of this. */
      readyMs: z.number(),
    }),
  ),
  control: onsetTally.extend(running),
  /** How long the run that failed took. */
  endMs: z.number().nullable(),
  /** What making their memory ready meant for the copies. Null when none was made ready yet, or that is not asked for. */
  settled: z.strictObject({ copies: z.number(), stoppedMs: z.number(), stoppedMsMax: z.number(), partial: z.number() }).nullable(),
  verdict: onsetVerdict.nullable(),
  differences: onsetDifferences.nullable(),
});
export type OnsetView = z.infer<typeof onsetView>;
export const onsetSummary = onsetView
  .pick({ id: true, stepId: true, state: true, createdAt: true })
  .extend({ kind: z.enum(ONSET_KINDS).nullable(), headline: z.string().nullable() });
export type OnsetSummary = z.infer<typeof onsetSummary>;

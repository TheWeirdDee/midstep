import { z } from 'zod';

/**
 * What the host broker sends the controller. The guest never names itself: `machine` is filled in by the
 * broker from the worker's WhoIs answer for the caller's address, never copied from the guest's request.
 */
const machineId = z.string().regex(/^mch_[A-Za-z0-9]{1,64}$/);
const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const checkpointRequest = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('register'),
    machine: machineId,
    labelRole: z.string().max(32).optional(),
    kind: z.enum(['pre', 'failure']),
    ordinal: z.number().int().min(1).max(1000),
    nonce: token,
    scriptSha256: digest,
    shimVersion: z.string().max(32),
    runId: z.number().int().positive().optional(),
    runAttempt: z.number().int().positive().optional(),
    exitCode: z.number().int().min(0).max(255).optional(),
  }),
  z.strictObject({
    op: z.enum(['arm', 'poll', 'abandon']),
    machine: machineId,
    labelRole: z.string().max(32).optional(),
    barrier: z.string().max(64),
    nonce: token,
  }),
  z.strictObject({
    op: z.literal('finish'),
    machine: machineId,
    labelRole: z.string().max(32).optional(),
    ordinal: z.number().int().min(1).max(1000),
    nonce: token,
    exitCode: z.number().int().min(0).max(255),
    durationMs: z.number().int().min(0),
  }),
]);
export type CheckpointRequest = z.infer<typeof checkpointRequest>;

/**
 * `release`   the original may run the step (or return its exit code)
 * `wait`      keep blocking and ask again
 * `hold`      this caller is not the original: block for ever, run nothing
 * `uncaptured` go on without a point; the reason is recorded against the step
 */
export const VERDICTS = ['registered', 'release', 'wait', 'hold', 'uncaptured', 'ok'] as const;
export type Verdict = (typeof VERDICTS)[number];
export const checkpointResponse = z.strictObject({
  verdict: z.enum(VERDICTS),
  barrier: z.string().optional(),
  reason: z.string().optional(),
});
export type CheckpointResponse = z.infer<typeof checkpointResponse>;

export const jobEventRequest = z.strictObject({
  machine: machineId,
  labelRole: z.string().max(32).optional(),
  event: z.enum(['job-started', 'job-completed']),
  runId: z.number().int().positive().optional(),
  runAttempt: z.number().int().positive().optional(),
});
export type JobEventRequest = z.infer<typeof jobEventRequest>;

export const BROKER_HEADERS = {
  timestamp: 'x-midstep-timestamp',
  nonce: 'x-midstep-nonce',
  signature: 'x-midstep-signature',
} as const;

/** The exact bytes both sides sign: method, path and body digest are bound so a signature cannot be reused elsewhere. */
export function brokerSigningInput(parts: { timestamp: string; nonce: string; method: string; path: string; bodySha256: string }): string {
  return ['midstep-broker-v1', parts.timestamp, parts.nonce, parts.method.toUpperCase(), parts.path, parts.bodySha256].join('\n');
}

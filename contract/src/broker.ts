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

/**
 * Reads the flat fields a step shell sends. `who` comes from whoever knows which machine is asking, never from the
 * fields. Null when they are not what a step shell sends.
 */
export function readQuestion(
  fields: { get(name: string): string | null | undefined },
  who: { machine: string; labelRole: string },
): CheckpointRequest | null {
  const parsed = checkpointRequest.safeParse(shape(fields, who));
  return parsed.success ? parsed.data : null;
}

export function readJobEvent(
  fields: { get(name: string): string | null | undefined },
  who: { machine: string; labelRole: string },
): JobEventRequest | null {
  const parsed = jobEventRequest.safeParse({
    ...who,
    event: fields.get('event'),
    ...optional(fields, { run: 'runId', attempt: 'runAttempt' }),
  });
  return parsed.success ? parsed.data : null;
}

/** The one line a step shell reads. */
export const answerLine = (answer: CheckpointResponse): string =>
  [answer.verdict, answer.barrier ?? answer.reason].filter((part) => part !== undefined).join(' ');

type Fields = Parameters<typeof readQuestion>[0];
const number = (fields: Fields, name: string): number | undefined => {
  const value = fields.get(name);
  return value != null && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
};
const optional = (fields: Fields, names: Record<string, string>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(names).flatMap(([name, field]) => {
      const value = number(fields, name);
      return value === undefined ? [] : [[field, value]];
    }),
  );

function shape(fields: Fields, who: { machine: string; labelRole: string }): unknown {
  const op = fields.get('op');
  if (op === 'register') {
    return {
      op,
      ...who,
      kind: fields.get('kind'),
      ordinal: number(fields, 'ordinal'),
      nonce: fields.get('nonce'),
      scriptSha256: fields.get('script'),
      shimVersion: fields.get('shim'),
      ...optional(fields, { run: 'runId', attempt: 'runAttempt', exit: 'exitCode' }),
    };
  }
  if (op === 'finish') {
    return {
      op,
      ...who,
      ordinal: number(fields, 'ordinal'),
      nonce: fields.get('nonce'),
      exitCode: number(fields, 'exit'),
      durationMs: number(fields, 'ms'),
    };
  }
  return { op, ...who, barrier: fields.get('barrier'), nonce: fields.get('nonce') };
}

export const BROKER_HEADERS = {
  timestamp: 'x-midstep-timestamp',
  nonce: 'x-midstep-nonce',
  signature: 'x-midstep-signature',
} as const;

/** The exact bytes both sides sign: method, path and body digest are bound so a signature cannot be reused elsewhere. */
export function brokerSigningInput(parts: { timestamp: string; nonce: string; method: string; path: string; bodySha256: string }): string {
  return ['midstep-broker-v1', parts.timestamp, parts.nonce, parts.method.toUpperCase(), parts.path, parts.bodySha256].join('\n');
}

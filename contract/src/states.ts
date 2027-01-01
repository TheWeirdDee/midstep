/**
 * Every lifecycle in Midstep is a closed set of states with explicit edges. A transition that is not
 * listed here is a bug, and `assertTransition` turns it into one instead of letting it reach the database.
 */
export const JOB_STATES = [
  'queued',
  'provisioning',
  'running',
  'finishing',
  'passed',
  'failed',
  'canceled',
  'expired',
  'infra_error',
] as const;
export type JobState = (typeof JOB_STATES)[number];

export const ACTIVE_JOB_STATES = ['queued', 'provisioning', 'running', 'finishing'] as const satisfies readonly JobState[];
/** Whether a job is over. This is not `isTerminal`: GitHub can still give a runner to a job that Midstep gave up on. */
export const jobEnded = (state: JobState): boolean => !(ACTIVE_JOB_STATES as readonly JobState[]).includes(state);

export const STEP_STATES = ['blocked', 'running', 'passed', 'failed', 'canceled', 'unknown'] as const;
export type StepState = (typeof STEP_STATES)[number];

/** `capturing` means the cluster accepted the capture. Only `ready` means the machine state is durable and usable. */
export const POINT_STATES = ['requested', 'capturing', 'ready', 'failed', 'evicted', 'deleting', 'deleted'] as const;
export type PointState = (typeof POINT_STATES)[number];

export const POINT_ROLES = ['pre', 'failure'] as const;
export type PointRole = (typeof POINT_ROLES)[number];

export const CAPTURE_MODES = ['full-history', 'rolling', 'failure-only', 'disabled'] as const;
export type CaptureMode = (typeof CAPTURE_MODES)[number];

export const BARRIER_STATES = ['registered', 'armed', 'releasable', 'released', 'uncaptured', 'abandoned'] as const;
export type BarrierState = (typeof BARRIER_STATES)[number];

export const ATTEMPT_STATES = [
  'queued',
  'launching',
  'running',
  'passed',
  'command_failed',
  'timed_out',
  'infra_failed',
  'canceled',
] as const;
export type AttemptState = (typeof ATTEMPT_STATES)[number];

export const BATCH_STATES = ['open', 'completed', 'canceled'] as const;
export type BatchState = (typeof BATCH_STATES)[number];

export const SESSION_STATES = ['queued', 'opening', 'ready', 'closing', 'closed', 'expired', 'canceled', 'failed'] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/** A search for the moment at which a flaky step was lost: first a run is recorded until one fails, then copies of it are tried. */
export const ONSET_STATES = ['queued', 'recording', 'searching', 'completed', 'canceled', 'failed'] as const;
export type OnsetState = (typeof ONSET_STATES)[number];

/** How a whole workflow run stands: `incomplete` is one that has jobs which neither passed nor failed. */
export const RUN_OUTCOMES = ['active', 'failed', 'incomplete', 'passed'] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export const RESOURCE_KINDS = ['network', 'disk', 'machine', 'point'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export const RESOURCE_STATES = ['live', 'deleting', 'deleted', 'quarantined'] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];

export const MACHINE_ROLES = ['original', 'fork', 'template', 'driver'] as const;
export type MachineRole = (typeof MACHINE_ROLES)[number];

type Edges<S extends string> = Readonly<Record<S, readonly S[]>>;

export const JOB_EDGES: Edges<JobState> = {
  queued: ['provisioning', 'running', 'canceled', 'expired', 'infra_error', 'finishing'],
  // Back to queued when GitHub gives this job's runner to another job.
  provisioning: ['running', 'queued', 'canceled', 'expired', 'infra_error', 'finishing'],
  running: ['finishing', 'canceled', 'infra_error'],
  finishing: ['passed', 'failed', 'canceled', 'infra_error'],
  passed: [],
  failed: [],
  canceled: [],
  // Midstep gave up, but the job still waits at GitHub, which can give it a runner that was made for another job.
  expired: ['running', 'finishing'],
  infra_error: ['running', 'finishing'],
};

export const STEP_EDGES: Edges<StepState> = {
  blocked: ['running', 'canceled', 'unknown'],
  running: ['passed', 'failed', 'canceled', 'unknown'],
  passed: [],
  failed: [],
  canceled: [],
  unknown: [],
};

export const POINT_EDGES: Edges<PointState> = {
  requested: ['capturing', 'failed'],
  capturing: ['ready', 'failed'],
  ready: ['evicted', 'deleting'],
  failed: ['deleting', 'deleted'],
  evicted: ['deleting'],
  deleting: ['deleted'],
  deleted: [],
};

export const BARRIER_EDGES: Edges<BarrierState> = {
  registered: ['armed', 'uncaptured', 'abandoned'],
  armed: ['releasable', 'uncaptured', 'abandoned'],
  releasable: ['released', 'abandoned'],
  released: [],
  uncaptured: [],
  abandoned: [],
};

export const ATTEMPT_EDGES: Edges<AttemptState> = {
  queued: ['launching', 'canceled', 'infra_failed'],
  launching: ['running', 'canceled', 'infra_failed'],
  running: ['passed', 'command_failed', 'timed_out', 'infra_failed', 'canceled'],
  passed: [],
  command_failed: [],
  timed_out: [],
  infra_failed: [],
  canceled: [],
};

export const BATCH_EDGES: Edges<BatchState> = { open: ['completed', 'canceled'], completed: [], canceled: [] };

export const SESSION_EDGES: Edges<SessionState> = {
  queued: ['opening', 'canceled', 'expired', 'failed'],
  opening: ['ready', 'closing', 'failed'],
  ready: ['closing'],
  closing: ['closed', 'expired', 'canceled', 'failed'],
  closed: [],
  expired: [],
  canceled: [],
  failed: [],
};

export const ONSET_EDGES: Edges<OnsetState> = {
  queued: ['recording', 'canceled', 'failed'],
  // Straight to its end when no recorded run failed.
  recording: ['searching', 'completed', 'canceled', 'failed'],
  searching: ['completed', 'canceled', 'failed'],
  completed: [],
  canceled: [],
  failed: [],
};

export const RESOURCE_EDGES: Edges<ResourceState> = {
  live: ['deleting', 'quarantined'],
  deleting: ['deleted', 'quarantined'],
  // Deleting it did not work so far. It is still tried, now and then.
  quarantined: ['deleted'],
  deleted: [],
};

export const EDGES = {
  job: JOB_EDGES,
  step: STEP_EDGES,
  point: POINT_EDGES,
  barrier: BARRIER_EDGES,
  attempt: ATTEMPT_EDGES,
  batch: BATCH_EDGES,
  session: SESSION_EDGES,
  resource: RESOURCE_EDGES,
  onset: ONSET_EDGES,
  // A run of a search goes the way of an attempt, and a capture of it the way of a point.
  onsetRun: ATTEMPT_EDGES,
  onsetCapture: POINT_EDGES,
} as const;
export type Machine = keyof typeof EDGES;

export class InvalidTransition extends Error {
  readonly machine: Machine;
  readonly from: string;
  readonly to: string;
  constructor(machine: Machine, from: string, to: string) {
    super(`${machine} cannot go from ${from} to ${to}`);
    this.name = 'InvalidTransition';
    this.machine = machine;
    this.from = from;
    this.to = to;
  }
}

export function canTransition(machine: Machine, from: string, to: string): boolean {
  const edges = EDGES[machine] as Readonly<Record<string, readonly string[]>>;
  return edges[from]?.includes(to) ?? false;
}

export function assertTransition(machine: Machine, from: string, to: string): void {
  if (!canTransition(machine, from, to)) throw new InvalidTransition(machine, from, to);
}

export function isTerminal(machine: Machine, state: string): boolean {
  const edges = EDGES[machine] as Readonly<Record<string, readonly string[]>>;
  return edges[state]?.length === 0;
}

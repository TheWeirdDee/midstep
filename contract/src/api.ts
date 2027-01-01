import { z } from 'zod';
import { onsetSummary } from './onset.ts';
import {
  ATTEMPT_STATES,
  BATCH_STATES,
  CAPTURE_MODES,
  JOB_STATES,
  POINT_ROLES,
  POINT_STATES,
  RESOURCE_KINDS,
  RUN_OUTCOMES,
  SESSION_STATES,
  STEP_STATES,
} from './states.ts';

export const errorBody = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    correlationId: z.string(),
    retryable: z.boolean(),
  }),
});
export type ErrorBody = z.infer<typeof errorBody>;

/** Evidence levels, weakest to strongest. `contract_tested` ran against the SDK's own fake, never a cluster. */
export const CAPABILITY_STATUSES = [
  'not_tested',
  'documented',
  'compile_verified',
  'contract_tested',
  'live_verified',
  'failed',
  'unavailable',
] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

export const capability = z.strictObject({
  key: z.string(),
  title: z.string(),
  status: z.enum(CAPABILITY_STATUSES),
  requiredFor: z.array(z.string()),
  detail: z.string(),
  build: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
export type Capability = z.infer<typeof capability>;

/** A thing the UI may offer. When it is off, `blockers` says exactly why. */
export const feature = z.strictObject({
  key: z.enum(['capture', 'inspect', 'replay', 'terminal', 'github', 'auth']),
  enabled: z.boolean(),
  blockers: z.array(z.strictObject({ code: z.string(), message: z.string() })),
});
export type Feature = z.infer<typeof feature>;

export const statusResponse = z.strictObject({
  version: z.string(),
  /** The commit this installation runs. Null when it was not started from a Git checkout. */
  commit: z.string().nullable(),
  infrastructure: z.strictObject({
    connected: z.boolean(),
    code: z.string(),
    message: z.string(),
    build: z.string().nullable(),
  }),
  signIn: z.enum(['github', 'local', 'none']),
  /** Whether a failed machine is open to everybody, without signing in. */
  live: z.boolean(),
  features: z.array(feature),
  capabilities: z.array(capability),
});
export type StatusResponse = z.infer<typeof statusResponse>;

export const pointView = z.strictObject({
  id: z.string(),
  role: z.enum(POINT_ROLES),
  state: z.enum(POINT_STATES),
  requestedAt: z.string(),
  readyAt: z.string().nullable(),
  acceptMs: z.number().nullable(),
  readyMs: z.number().nullable(),
  expiresAt: z.string().nullable(),
  reason: z.string().nullable(),
  usable: z.boolean(),
  unusableReason: z.string().nullable(),
});
export type PointView = z.infer<typeof pointView>;

export const stepView = z.strictObject({
  id: z.string(),
  ordinal: z.number(),
  name: z.string().nullable(),
  kind: z.string(),
  coverage: z.enum(['observed', 'unsupported']),
  unsupportedReason: z.string().nullable(),
  state: z.enum(STEP_STATES),
  exitCode: z.number().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  points: z.array(pointView),
});
export type StepView = z.infer<typeof stepView>;

export const jobSummary = z.strictObject({
  id: z.string(),
  source: z.enum(['github', 'driver']),
  repo: z.string(),
  name: z.string(),
  ref: z.string().nullable(),
  headSha: z.string().nullable(),
  runUrl: z.string().nullable(),
  state: z.enum(JOB_STATES),
  errorCode: z.string().nullable(),
  effectiveMode: z.enum(CAPTURE_MODES),
  /** Steps that used the Midstep shell. An ended job with none captured nothing, whatever its mode was. */
  coveredSteps: z.number(),
  /** Of the workflow that Midstep is shown with, or of the driver. Both fail on purpose. */
  demo: z.boolean(),
  /** Points that a copy can start from now, and when the first of them is deleted. */
  kept: z.strictObject({ points: z.number(), until: z.string().nullable() }),
  queuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type JobSummary = z.infer<typeof jobSummary>;

export const attemptView = z.strictObject({
  id: z.string(),
  ordinal: z.number(),
  state: z.enum(ATTEMPT_STATES),
  exitCode: z.number().nullable(),
  errorCode: z.string().nullable(),
  launchMs: z.number().nullable(),
  runMs: z.number().nullable(),
  log: z.string().nullable(),
  logTruncated: z.boolean(),
});
export type AttemptView = z.infer<typeof attemptView>;

export const batchCounts = z.strictObject({
  requested: z.number(),
  launched: z.number(),
  completed: z.number(),
  passed: z.number(),
  commandFailed: z.number(),
  timedOut: z.number(),
  infraFailed: z.number(),
  canceled: z.number(),
  pending: z.number(),
});
export type BatchCounts = z.infer<typeof batchCounts>;

export const batchView = z.strictObject({
  id: z.string(),
  jobId: z.string(),
  stepId: z.string(),
  pointId: z.string(),
  state: z.enum(BATCH_STATES),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  patch: z.strictObject({ id: z.string(), sourceSha: z.string(), targetSha: z.string(), files: z.array(z.string()) }).nullable(),
  counts: batchCounts,
  summary: z.string(),
  attempts: z.array(attemptView),
});
export type BatchView = z.infer<typeof batchView>;

export const sessionView = z.strictObject({
  id: z.string(),
  jobId: z.string(),
  pointId: z.string(),
  state: z.enum(SESSION_STATES),
  createdAt: z.string(),
  expiresAt: z.string(),
  errorCode: z.string().nullable(),
  probes: z.array(z.strictObject({ key: z.string(), title: z.string() })),
});
export type SessionView = z.infer<typeof sessionView>;

export const jobDetail = z.strictObject({
  job: jobSummary,
  steps: z.array(stepView),
  batches: z.array(batchView),
  sessions: z.array(sessionView),
  onsets: z.array(onsetSummary),
  published: z.boolean(),
});
export type JobDetail = z.infer<typeof jobDetail>;

export const repoView = z.strictObject({
  id: z.string(),
  fullName: z.string(),
  trustedRef: z.string(),
  trustedWorkflow: z.string(),
  eligibility: z.enum(['pending', 'eligible', 'blocked']),
  eligibilityReason: z.string().nullable(),
  captureMode: z.enum(CAPTURE_MODES),
  retentionHours: z.number(),
  policyVersion: z.number(),
});
export type RepoView = z.infer<typeof repoView>;

export const meResponse = z.strictObject({
  user: z.strictObject({
    id: z.string(),
    login: z.string(),
    kind: z.enum(['github', 'local-operator']),
    /** An owner runs this installation. A guest may use it for their own repositories, and nothing else. */
    role: z.enum(['owner', 'guest']),
  }),
  csrfToken: z.string(),
  expiresAt: z.string(),
});
export type MeResponse = z.infer<typeof meResponse>;

export const limitsView = z.strictObject({
  machines: z.strictObject({ used: z.number(), cap: z.number() }),
  cpus: z.strictObject({ used: z.number(), cap: z.number() }),
  memoryMiB: z.strictObject({ used: z.number(), cap: z.number() }),
  points: z.strictObject({ used: z.number(), cap: z.number() }),
  queued: z.number(),
  /** The longest that each of these may take before it is ended. */
  minutes: z.strictObject({ job: z.number(), queue: z.number(), session: z.number(), replay: z.number() }),
});
export type LimitsView = z.infer<typeof limitsView>;

/** The jobs that one workflow run on GitHub sent here. A matrix of forty jobs is one of these. */
export const runView = z.strictObject({
  key: z.string(),
  outcome: z.enum(RUN_OUTCOMES),
  jobs: z.number(),
  states: z.partialRecord(z.enum(JOB_STATES), z.number()),
  /** The job that stands for the run: the first that failed, or else the first. */
  job: jobSummary,
  /** When the first of its jobs came, and when the last one ended. */
  queuedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type RunView = z.infer<typeof runView>;

export const runsQuery = z.strictObject({
  outcome: z.enum(RUN_OUTCOMES).optional(),
  q: z.string().max(100).default(''),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
});
export const runsResponse = z.strictObject({
  runs: z.array(runView),
  page: z.number(),
  pages: z.number(),
  /** What the search found, before one outcome was chosen. */
  counts: z.strictObject({ all: z.number(), active: z.number(), failed: z.number(), incomplete: z.number(), passed: z.number() }),
});
export type RunsResponse = z.infer<typeof runsResponse>;
export const jobsResponse = z.strictObject({ jobs: z.array(jobSummary) });
export type JobsResponse = z.infer<typeof jobsResponse>;

/** A failed job with the step it failed at, when Midstep saw that step. */
export const failureView = z.strictObject({ job: jobSummary, step: stepView.nullable() });
export type FailureView = z.infer<typeof failureView>;

/** What was marked for deletion and is still there. `foreign` carries our label but was not made here, and is left alone. */
export const cleanupView = z.strictObject({
  kind: z.enum(RESOURCE_KINDS),
  state: z.enum(['going', 'stuck', 'foreign']),
  since: z.string(),
  attempts: z.number(),
  nextAttemptAt: z.string().nullable(),
  reason: z.string().nullable(),
});
export type CleanupView = z.infer<typeof cleanupView>;

export const overviewResponse = z.strictObject({
  limits: limitsView,
  /** Failed jobs with a point that a copy can still start from. When there are none, the last one that failed. */
  failures: z.array(failureView),
  recent: z.array(runView),
  cleanup: z.strictObject({ going: z.number(), stuck: z.number(), foreign: z.number() }),
});
export type OverviewResponse = z.infer<typeof overviewResponse>;

export const clusterResponse = z.strictObject({
  limits: limitsView,
  machines: z.array(
    z.strictObject({
      purpose: z.enum(['original', 'inspection', 'replay', 'driver']),
      since: z.string(),
      endsBy: z.string(),
      cpus: z.number(),
      memoryMiB: z.number(),
      /** Null when the job is not one of this owner's. */
      job: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
    }),
  ),
  cleanup: z.array(cleanupView),
});
export type ClusterResponse = z.infer<typeof clusterResponse>;

export const pointsResponse = z.strictObject({
  points: z.array(
    z.strictObject({
      point: pointView,
      job: jobSummary,
      step: z.strictObject({ id: z.string(), ordinal: z.number(), name: z.string().nullable(), state: z.enum(STEP_STATES) }),
    }),
  ),
});
export type PointsResponse = z.infer<typeof pointsResponse>;
export const reposResponse = z.strictObject({ repos: z.array(repoView) });
export type ReposResponse = z.infer<typeof reposResponse>;

const trustedRef = z.string().regex(/^refs\/heads\/[A-Za-z0-9_./-]{1,200}$/);
const trustedWorkflow = z.string().regex(/^\.github\/workflows\/[A-Za-z0-9_.-]{1,100}\.ya?ml$/);
export const repoName = z.string().regex(/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/);

/** The repository is chosen by its number alone. Its name and the App's installation come from GitHub, not from the browser. */
export const enrollRequest = z.strictObject({
  githubRepoId: z.number().int().positive(),
  trustedRef,
  trustedWorkflow,
  captureMode: z.enum(CAPTURE_MODES).default('rolling'),
  retentionHours: z.number().int().min(1).max(72).default(24),
  /** Midstep cannot see whether a workflow uses secrets, so the owner has to say that this one does not. */
  confirmsNoSecrets: z.literal(true),
});
export type EnrollRequest = z.input<typeof enrollRequest>;

export const updateRepoRequest = z.strictObject({
  /** Off: its jobs are refused, and everything recorded stays. */
  active: z.boolean(),
  trustedRef,
  trustedWorkflow,
  captureMode: z.enum(CAPTURE_MODES),
  retentionHours: z.number().int().min(1).max(72),
  policyVersion: z.number().int().positive(),
});
export type UpdateRepoRequest = z.infer<typeof updateRepoRequest>;

/** The GitHub App of this installation. Null while there is none, or while GitHub does not answer. */
export const appView = z.strictObject({ name: z.string(), installUrl: z.string() });
/** Where a repository could be connected from: GitHub says that this person administers it, and the App is installed on it. */
export const githubResponse = z.strictObject({
  app: appView.nullable(),
  repositories: z.array(
    z.strictObject({
      githubRepoId: z.number(),
      fullName: z.string(),
      defaultBranch: z.string(),
      private: z.boolean(),
      /** `mine` is connected by this person, `taken` by somebody else. */
      connected: z.enum(['no', 'mine', 'taken']),
    }),
  ),
  /** When GitHub said so. Null when it has not been asked since the controller started, or did not answer. */
  readAt: z.string().nullable(),
});
export type GitHubResponse = z.infer<typeof githubResponse>;

export const workflowsQuery = z.strictObject({ branch: z.string().regex(/^[A-Za-z0-9_./-]{1,200}$/) });
export const workflowsResponse = z.strictObject({
  /** False when GitHub knows no such branch. */
  branchFound: z.boolean(),
  files: z.array(z.string()),
});
export type WorkflowsResponse = z.infer<typeof workflowsResponse>;

/** `problem`: the job is not taken, or nothing is captured. `note`: it works, and this is worth knowing. */
export const finding = z.strictObject({ level: z.enum(['problem', 'note']), line: z.number().nullable(), message: z.string() });
export type Finding = z.infer<typeof finding>;

/** Everything between a repository and its first captured job, as GitHub and the controller see it now. */
export const setupResponse = z.strictObject({
  repo: repoView,
  /** What is wrong with the App on this repository. Null when GitHub could not be asked. */
  app: z.strictObject({ findings: z.array(finding) }).nullable(),
  /** The workflow file as it is on the trusted branch. Null when GitHub could not be asked. */
  workflow: z
    .strictObject({
      found: z.boolean(),
      findings: z.array(finding),
      jobs: z.array(z.strictObject({ name: z.string(), covered: z.number(), steps: z.number() })),
    })
    .nullable(),
  /** What GitHub last told us about jobs for this repository that ask for a Midstep runner, and what became of it. */
  events: z.array(
    z.strictObject({
      at: z.string(),
      job: z.string(),
      action: z.string(),
      outcome: z.enum(['taken', 'refused', 'waiting']),
      reason: z.string().nullable(),
    }),
  ),
  lastJob: jobSummary.nullable(),
});
export type SetupResponse = z.infer<typeof setupResponse>;

/** Commits of the trusted branch that came after the one a job ran, newest first. */
export const commitsResponse = z.strictObject({
  commits: z.array(z.strictObject({ sha: z.string(), message: z.string(), author: z.string(), at: z.string() })),
  branch: z.string(),
  more: z.boolean(),
});
export type CommitsResponse = z.infer<typeof commitsResponse>;

export const replayRequest = z.strictObject({
  count: z.number().int().min(1).max(20),
  patchId: z.string().max(64).nullable().default(null),
});

const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const patchRequest = z.strictObject({ targetSha: sha });
export const patchView = z.strictObject({
  id: z.string(),
  status: z.enum(['accepted', 'rejected']),
  sourceSha: z.string(),
  targetSha: z.string(),
  files: z.array(z.string()),
  /** Kept only for a change that was accepted. */
  diff: z.string().nullable(),
  reasons: z.array(z.strictObject({ code: z.string(), path: z.string().nullable(), message: z.string() })),
});
export type PatchView = z.infer<typeof patchView>;

export const probeRequest = z.strictObject({ probe: z.string().max(64) });
export const probeResult = z.strictObject({
  probe: z.string(),
  exitCode: z.number(),
  output: z.string(),
  truncated: z.boolean(),
  durationMs: z.number(),
});
export type ProbeResult = z.infer<typeof probeResult>;

/** The one failed job that everybody may look into. What a visitor can ask for is in these, and nothing else. */
export const liveView = z.strictObject({
  open: z.boolean(),
  job: z
    .strictObject({
      repo: z.string(),
      step: z.string().nullable(),
      exitCode: z.number().nullable(),
      headSha: z.string().nullable(),
      runUrl: z.string().nullable(),
      startedAt: z.string().nullable(),
      finishedAt: z.string().nullable(),
      /** A later commit that the owner had checked, so that the step can be tried with it. */
      change: z.strictObject({ targetSha: z.string(), diff: z.string() }).nullable(),
      questions: z.array(z.strictObject({ key: z.string(), title: z.string() })),
      /** How many copies one press of the unchanged replay starts. */
      attempts: z.number(),
    })
    .nullable(),
});
export type LiveView = z.infer<typeof liveView>;

export const liveCopy = z.strictObject({
  id: z.string(),
  state: z.enum(SESSION_STATES),
  createdAt: z.string(),
  expiresAt: z.string(),
  errorCode: z.string().nullable(),
});
export type LiveCopy = z.infer<typeof liveCopy>;

export const liveReplayRequest = z.strictObject({ changed: z.boolean() });
export const liveReplay = z.strictObject({
  id: z.string(),
  changed: z.boolean(),
  done: z.boolean(),
  attempts: z.array(
    z.strictObject({
      state: z.enum(ATTEMPT_STATES),
      exitCode: z.number().nullable(),
      launchMs: z.number().nullable(),
      runMs: z.number().nullable(),
      log: z.string().nullable(),
    }),
  ),
});
export type LiveReplay = z.infer<typeof liveReplay>;

export const terminalTicket = z.strictObject({ ticket: z.string(), expiresAt: z.string() });

/** Sanitised, owner-published evidence. Provider ids and anything the guest wrote are never part of it. */
export const publicRun = z.strictObject({
  id: z.string(),
  mode: z.enum(['github', 'driver']),
  publishedAt: z.string(),
  startedAt: z.string().nullable(),
  outcome: z.enum(['passed', 'failed', 'canceled', 'infra_error', 'expired']),
  captureMode: z.enum(CAPTURE_MODES),
  runUrl: z.string().nullable(),
  headSha: z.string().nullable(),
  steps: z.array(
    z.strictObject({
      ordinal: z.number(),
      coverage: z.enum(['observed', 'unsupported']),
      state: z.enum(STEP_STATES),
      exitCode: z.number().nullable(),
      durationMs: z.number().nullable(),
      points: z.array(
        z.strictObject({
          role: z.enum(POINT_ROLES),
          state: z.enum(POINT_STATES),
          acceptMs: z.number().nullable(),
          readyMs: z.number().nullable(),
          /** When its retention ends. Older records do not say. */
          expiresAt: z.string().nullable().default(null),
        }),
      ),
    }),
  ),
  replays: z.array(z.strictObject({ stepOrdinal: z.number(), patched: z.boolean(), counts: batchCounts, summary: z.string() })),
});
export type PublicRun = z.infer<typeof publicRun>;

export const stat = z.strictObject({
  metric: z.string(),
  title: z.string(),
  unit: z.enum(['ms', 'bytes', 'count']),
  n: z.number(),
  failures: z.number(),
  median: z.number().nullable(),
  p95: z.number().nullable(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  method: z.string(),
  notMeasured: z.string().nullable(),
});
export type Stat = z.infer<typeof stat>;

export const evidenceReport = z.strictObject({
  schema: z.literal('midstep.evidence.v1'),
  generatedAt: z.string(),
  gitSha: z.string().nullable(),
  mode: z.enum(['none', 'driver', 'github']),
  /** How the step shell's questions reached the controller: over the management channel, or through the host broker. */
  channel: z.enum(['management', 'broker']).nullable(),
  host: z
    .strictObject({
      virtaxBuild: z.string(),
      sdkVersion: z.string(),
      architecture: z.string(),
      /** Servers that run machines. One server also runs the control plane and the ingress. */
      workers: z.number(),
      virtualization: z.enum(['bare-metal', 'nested', 'unknown']),
      /** How far the controller was from the cluster: the median of a few empty questions. It is part of every timing. */
      apiMs: z.number(),
    })
    .nullable(),
  /** The job on GitHub that was looked at. */
  job: z.strictObject({ url: z.string(), sha: z.string(), attempt: z.number(), seconds: z.number() }).nullable().default(null),
  notMeasured: z.string().nullable(),
  stats: z.array(stat),
  checks: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      result: z.enum(['pass', 'fail', 'not_run']),
      detail: z.string(),
    }),
  ),
});
export type EvidenceReport = z.infer<typeof evidenceReport>;

/**
 * What there was to see in the job of the demo workflow, for everybody who cannot open a copy of it: its log on GitHub,
 * the inside of a copy of its machine, and what the step printed when it ran again.
 */
export const SCENES = [
  'log.start',
  'log.failed',
  'copy.processes',
  'copy.memory',
  'copy.postgres',
  'copy.step',
  'copy.workspace',
  'copy.network',
  'replay.unchanged',
  'replay.change',
  'replay.changed',
] as const;
export type Scene = (typeof SCENES)[number];

export const walkthrough = z.strictObject({
  schema: z.literal('midstep.walkthrough.v1'),
  recordedAt: z.string(),
  job: z.strictObject({ url: z.string(), sha: z.string() }),
  scenes: z.partialRecord(z.enum(SCENES), z.string()),
});
export type Walkthrough = z.infer<typeof walkthrough>;

/** The same work on GitHub with and without points. The file has every single job too, which this leaves out. */
export const comparison = z.object({
  schema: z.literal('midstep.comparison.v1'),
  generatedAt: z.string(),
  run: z.strictObject({ url: z.string(), sha: z.string() }),
  stats: z.array(stat),
});
export type Comparison = z.infer<typeof comparison>;

/** One recorded run of the checks: when it was, of what, on what, and how it went. Its files are in `results/` under `folder`. */
export const evidenceRecord = z.strictObject({
  folder: z.string(),
  mode: z.enum(['driver', 'github']),
  channel: z.enum(['management', 'broker']).nullable(),
  generatedAt: z.string(),
  gitSha: z.string().nullable(),
  virtaxBuild: z.string().nullable(),
  sdkVersion: z.string().nullable(),
  jobUrl: z.string().nullable(),
  passed: z.number(),
  failed: z.number(),
  notRun: z.number(),
  /** The report shows its numbers in full. The others are kept in `results/history` as they were written. */
  current: z.boolean(),
});
export type EvidenceRecord = z.infer<typeof evidenceRecord>;

/** `github`, `walkthrough` and `comparison` are null until somebody has recorded them. */
export const publicResults = z.strictObject({
  report: evidenceReport,
  github: evidenceReport.nullable(),
  walkthrough: walkthrough.nullable(),
  comparison: comparison.nullable(),
  /** Every recorded run of the checks, newest first. */
  records: z.array(evidenceRecord),
  runs: z.array(publicRun),
  /** Which of the runs still have points here that a copy could start from. The rest are records and nothing more. */
  kept: z.array(z.strictObject({ runId: z.string(), points: z.number(), until: z.string() })),
});
export type PublicResults = z.infer<typeof publicResults>;

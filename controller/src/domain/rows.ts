import type {
  AttemptState,
  BarrierState,
  BatchState,
  CaptureMode,
  JobState,
  MachineRole,
  OnsetState,
  PointRole,
  PointState,
  ResourceKind,
  ResourceState,
  SessionState,
  StepState,
} from '@midstep/contract';

export interface RepoRow {
  id: string;
  github_repo_id: number;
  installation_id: number | null;
  full_name: string;
  trusted_ref: string;
  trusted_workflow: string;
  eligibility: 'pending' | 'eligible' | 'blocked';
  eligibility_reason: string | null;
  capture_mode: CaptureMode;
  retention_hours: number;
  policy_version: number;
}

export interface JobRow {
  id: string;
  repo_id: string;
  source: 'github' | 'driver';
  github_job_id: number | null;
  github_run_id: number | null;
  run_attempt: number;
  name: string;
  ref: string | null;
  head_sha: string | null;
  run_url: string | null;
  runner_name: string | null;
  runner_id: number | null;
  slot: string | null;
  machine_id: string | null;
  check_run_id: number | null;
  state: JobState;
  conclusion: string | null;
  error_code: string | null;
  effective_mode: CaptureMode;
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface StepRow {
  id: string;
  job_id: string;
  ordinal: number;
  kind: string;
  coverage: 'observed' | 'unsupported';
  unsupported_reason: string | null;
  name: string | null;
  script_sha256: string | null;
  nonce: string | null;
  state: StepState;
  exit_code: number | null;
  duration_ms: number | null;
  started_at: number | null;
  finished_at: number | null;
}

export interface PointRow {
  id: string;
  job_id: string;
  step_id: string;
  role: PointRole;
  state: PointState;
  provider_id: string | null;
  source_machine: string;
  barrier_confirmed: 0 | 1;
  requested_at: number;
  ready_at: number | null;
  accept_ms: number | null;
  ready_ms: number | null;
  expires_at: number | null;
  reason: string | null;
}

export interface BarrierRow {
  id: string;
  job_id: string;
  step_id: string;
  kind: PointRole;
  machine_id: string;
  nonce: string;
  state: BarrierState;
  point_id: string | null;
  reason: string | null;
  created_at: number;
  armed_at: number | null;
}

export interface ResourceRow {
  provider_id: string;
  kind: ResourceKind;
  role: MachineRole;
  operation_id: string | null;
  holder: string;
  state: ResourceState;
  attempts: number;
  next_attempt_at: number;
  error_code: string | null;
  created_at: number;
}

export interface BatchRow {
  id: string;
  job_id: string;
  step_id: string;
  point_id: string;
  patch_id: string | null;
  actor_id: string;
  requested: number;
  state: BatchState;
  created_at: number;
  finished_at: number | null;
}

export interface AttemptRow {
  id: string;
  batch_id: string;
  ordinal: number;
  state: AttemptState;
  exit_code: number | null;
  error_code: string | null;
  queued_at: number;
  launch_ms: number | null;
  run_ms: number | null;
  log: string | null;
  log_truncated: 0 | 1;
}

export interface SessionRow {
  id: string;
  job_id: string;
  point_id: string;
  actor_id: string;
  machine_id: string | null;
  state: SessionState;
  closing_as: 'closed' | 'expired' | 'canceled' | 'failed' | null;
  error_code: string | null;
  created_at: number;
  expires_at: number;
}

export type OnsetStop = 'never' | 'write' | 'all';
export interface OnsetRow {
  id: string;
  job_id: string;
  step_id: string;
  point_id: string;
  actor_id: string;
  copies: number;
  copies_max: number;
  max_recordings: number;
  interval_ms: number | null;
  settle: 'guest' | 'none';
  settle_stop: OnsetStop;
  state: OnsetState;
  recording_id: string | null;
  verdict_json: string | null;
  differences_json: string | null;
  error_code: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface OnsetRunRow {
  id: string;
  search_id: string;
  kind: 'recording' | 'copy' | 'plain' | 'look';
  capture_id: string | null;
  ordinal: number;
  state: AttemptState;
  exit_code: number | null;
  error_code: string | null;
  queued_at: number;
  launch_ms: number | null;
  run_ms: number | null;
  finished_at: number | null;
  interval_ms: number | null;
  settle_json: string | null;
  scene_json: string | null;
  log: string | null;
  log_truncated: 0 | 1;
}

export interface OnsetCaptureRow {
  id: string;
  run_id: string;
  ordinal: number;
  state: PointState;
  provider_id: string | null;
  at_ms: number;
  until_ms: number | null;
  requested_at: number;
  ready_ms: number | null;
  reason: string | null;
}

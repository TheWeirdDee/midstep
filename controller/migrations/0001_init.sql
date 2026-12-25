-- Midstep controller schema. Timestamps are UTC epoch milliseconds. No secret and no snapshot byte is stored here.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'local-operator')),
  github_user_id INTEGER UNIQUE,
  login TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE web_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE TABLE login_attempts (
  state_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('oauth', 'local')),
  code_verifier TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;

CREATE TABLE repos (
  id TEXT PRIMARY KEY,
  github_repo_id INTEGER NOT NULL UNIQUE,
  installation_id INTEGER,
  full_name TEXT NOT NULL UNIQUE,
  trusted_ref TEXT NOT NULL,
  trusted_workflow TEXT NOT NULL,
  eligibility TEXT NOT NULL CHECK (eligibility IN ('pending', 'eligible', 'blocked')),
  eligibility_reason TEXT,
  capture_mode TEXT NOT NULL CHECK (capture_mode IN ('full-history', 'rolling', 'failure-only', 'disabled')),
  retention_hours INTEGER NOT NULL CHECK (retention_hours BETWEEN 1 AND 72),
  policy_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE repo_members (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY (repo_id, user_id)
) STRICT;

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id),
  source TEXT NOT NULL CHECK (source IN ('github', 'driver')),
  github_job_id INTEGER,
  github_run_id INTEGER,
  run_attempt INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  ref TEXT,
  head_sha TEXT,
  run_url TEXT,
  runner_name TEXT,
  runner_id INTEGER,
  -- The set of resources the job runs on. It is not the job's id, because GitHub decides which job a runner takes.
  slot TEXT,
  machine_id TEXT,
  check_run_id INTEGER,
  state TEXT NOT NULL,
  conclusion TEXT,
  error_code TEXT,
  requested_mode TEXT NOT NULL,
  effective_mode TEXT NOT NULL,
  mode_reason TEXT,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (repo_id, github_job_id, run_attempt)
) STRICT;
CREATE INDEX jobs_state ON jobs(state);
CREATE UNIQUE INDEX jobs_machine ON jobs(machine_id) WHERE machine_id IS NOT NULL;

CREATE TABLE steps (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  coverage TEXT NOT NULL CHECK (coverage IN ('observed', 'unsupported')),
  unsupported_reason TEXT,
  name TEXT,
  github_number INTEGER,
  script_sha256 TEXT,
  shim_version TEXT,
  nonce TEXT,
  state TEXT NOT NULL,
  exit_code INTEGER,
  duration_ms INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (job_id, coverage, ordinal)
) STRICT;

CREATE TABLE points (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  step_id TEXT NOT NULL REFERENCES steps(id),
  role TEXT NOT NULL CHECK (role IN ('pre', 'failure')),
  state TEXT NOT NULL,
  provider_id TEXT UNIQUE,
  source_machine TEXT NOT NULL,
  -- 1 only after the original polled again once the point was ready, which proves it was still blocked at capture.
  barrier_confirmed INTEGER NOT NULL DEFAULT 0,
  requested_at INTEGER NOT NULL,
  ready_at INTEGER,
  accept_ms INTEGER,
  ready_ms INTEGER,
  expires_at INTEGER,
  reason TEXT,
  UNIQUE (step_id, role)
) STRICT;
CREATE INDEX points_state ON points(state);

CREATE TABLE point_leases (
  id TEXT PRIMARY KEY,
  point_id TEXT NOT NULL REFERENCES points(id),
  holder TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE barriers (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  step_id TEXT NOT NULL REFERENCES steps(id),
  kind TEXT NOT NULL CHECK (kind IN ('pre', 'failure')),
  machine_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  state TEXT NOT NULL,
  point_id TEXT REFERENCES points(id),
  reason TEXT,
  created_at INTEGER NOT NULL,
  armed_at INTEGER,
  settled_at INTEGER,
  UNIQUE (step_id, kind)
) STRICT;

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('intent', 'in_flight', 'unknown', 'succeeded', 'failed')),
  provider_id TEXT,
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE resources (
  provider_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('network', 'disk', 'machine', 'point')),
  role TEXT NOT NULL CHECK (role IN ('original', 'fork', 'template', 'driver')),
  operation_id TEXT REFERENCES operations(id),
  holder TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
) STRICT;
CREATE INDEX resources_holder ON resources(holder);
CREATE INDEX resources_state ON resources(state);

CREATE TABLE reservations (
  holder TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('original', 'inspection', 'replay', 'template', 'driver')),
  cpus INTEGER NOT NULL,
  memory_mib INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER
) STRICT;

CREATE TABLE patches (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  source_sha TEXT NOT NULL,
  target_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
  diff TEXT,
  files_json TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE replay_batches (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  step_id TEXT NOT NULL REFERENCES steps(id),
  point_id TEXT NOT NULL REFERENCES points(id),
  patch_id TEXT REFERENCES patches(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL,
  requested INTEGER NOT NULL CHECK (requested BETWEEN 1 AND 20),
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (actor_id, idempotency_key)
) STRICT;

CREATE TABLE replay_attempts (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES replay_batches(id),
  ordinal INTEGER NOT NULL,
  state TEXT NOT NULL,
  exit_code INTEGER,
  error_code TEXT,
  queued_at INTEGER NOT NULL,
  launch_ms INTEGER,
  run_ms INTEGER,
  finished_at INTEGER,
  log TEXT,
  log_truncated INTEGER NOT NULL DEFAULT 0,
  UNIQUE (batch_id, ordinal)
) STRICT;
CREATE INDEX replay_attempts_state ON replay_attempts(state);

CREATE TABLE inspection_sessions (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  point_id TEXT NOT NULL REFERENCES points(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL,
  machine_id TEXT,
  state TEXT NOT NULL,
  -- Why a closing session closes, which decides the terminal state it settles in.
  closing_as TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (actor_id, idempotency_key)
) STRICT;

CREATE TABLE terminal_tickets (
  ticket_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES inspection_sessions(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;

CREATE TABLE webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received', 'processed', 'ignored', 'failed')),
  -- The allowlisted fields of the event, never the raw body.
  payload_json TEXT NOT NULL,
  outcome TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,
  processed_at INTEGER
) STRICT;
CREATE INDEX webhook_state ON webhook_deliveries(state, next_attempt_at);

CREATE TABLE broker_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'failed')),
  detail TEXT
) STRICT;

CREATE TABLE capabilities (
  key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  build TEXT,
  checked_at INTEGER NOT NULL
) STRICT;

CREATE TABLE measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  metric TEXT NOT NULL,
  subject TEXT NOT NULL,
  value REAL,
  failure TEXT,
  recorded_at INTEGER NOT NULL
) STRICT;

CREATE TABLE published_runs (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id),
  document_json TEXT NOT NULL,
  published_by TEXT NOT NULL REFERENCES users(id),
  published_at INTEGER NOT NULL
) STRICT;

CREATE TABLE leader (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

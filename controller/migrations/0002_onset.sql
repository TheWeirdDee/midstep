-- "Find the moment": a step is run again in a copy that is captured while it runs, and copies of those captures are run
-- to their end. Only new tables, so that an existing database keeps every row as it is.
CREATE TABLE onset_searches (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  step_id TEXT NOT NULL REFERENCES steps(id),
  -- The point before the step. Every recording and every plain replay starts from it.
  point_id TEXT NOT NULL REFERENCES points(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL,
  copies INTEGER NOT NULL CHECK (copies BETWEEN 1 AND 40),
  max_recordings INTEGER NOT NULL CHECK (max_recordings BETWEEN 1 AND 12),
  -- Null: worked out from the time that the step took, and from how many points there is room for.
  interval_ms INTEGER CHECK (interval_ms >= 100),
  settle TEXT NOT NULL CHECK (settle IN ('guest', 'none')),
  settle_stop TEXT NOT NULL CHECK (settle_stop IN ('never', 'write', 'all')),
  state TEXT NOT NULL,
  -- The recorded run that failed, once there is one.
  recording_id TEXT REFERENCES onset_runs(id),
  verdict_json TEXT,
  differences_json TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (actor_id, idempotency_key)
) STRICT;
CREATE INDEX onset_searches_state ON onset_searches(state);

-- One machine each, used once. It starts from the point before the step or, if it has a capture, from that.
CREATE TABLE onset_runs (
  id TEXT PRIMARY KEY,
  search_id TEXT NOT NULL REFERENCES onset_searches(id),
  kind TEXT NOT NULL CHECK (kind IN ('recording', 'copy', 'plain', 'look')),
  capture_id TEXT REFERENCES onset_captures(id),
  ordinal INTEGER NOT NULL,
  state TEXT NOT NULL,
  exit_code INTEGER,
  error_code TEXT,
  queued_at INTEGER NOT NULL,
  launch_ms INTEGER,
  -- How long the step took, in the machine's own time and from its very start, also in a copy.
  run_ms INTEGER,
  finished_at INTEGER,
  -- Of a recording: how often it is captured. Of a copy: what was done to its memory before it counted.
  interval_ms INTEGER,
  settle_json TEXT,
  -- Processes, files and output: of a look, and of a recorded run at its end.
  scene_json TEXT,
  log TEXT,
  log_truncated INTEGER NOT NULL DEFAULT 0,
  UNIQUE (search_id, ordinal)
) STRICT;
CREATE INDEX onset_runs_state ON onset_runs(state);

-- Points of a recording. They have a table of their own because those of a job belong to a step, before or after it, and
-- are kept or given up by rules that have nothing to do with these. A capture lives no longer than its search.
CREATE TABLE onset_captures (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES onset_runs(id),
  ordinal INTEGER NOT NULL,
  state TEXT NOT NULL,
  provider_id TEXT UNIQUE,
  -- The machine was held still at some moment between these two, counted from the start of the step in its own time.
  at_ms INTEGER NOT NULL,
  until_ms INTEGER,
  requested_at INTEGER NOT NULL,
  ready_ms INTEGER,
  reason TEXT,
  UNIQUE (run_id, ordinal)
) STRICT;
CREATE INDEX onset_captures_state ON onset_captures(state);

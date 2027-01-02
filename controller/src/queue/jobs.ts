import type { CaptureMode, JobState } from '@midstep/contract';
import { RUNNER_LABELS } from '@midstep/contract/workflow';
import type { Config } from '../config.ts';
import type { Db } from '../db/open.ts';
import type { Capabilities } from '../domain/capabilities.ts';
import { AppError, measure, newId, sha256, transition, type Clock } from '../domain/core.ts';
import type { Operations } from '../domain/operations.ts';
import type { Resources } from '../domain/resources.ts';
import type { BarrierRow, JobRow, RepoRow, StepRow } from '../domain/rows.ts';
import type { GitHubApi, RepoRef } from '../github/client.ts';
import { GitHubError } from '../github/client.ts';
import type { WorkflowJob } from '../github/webhook.ts';
import type { Retention } from '../retention/retention.ts';
import { providerCode, ProviderError, type BootSpec, type VirtaxPort } from '../virtax/port.ts';
import type { Ledger } from './ledger.ts';
import type { Shares } from './shares.ts';

export const JIT_PATH = '/run/midstep/jit.b64';
const BOOT_MS = 180_000;
/** A machine also stops when its job has ended, a moment before GitHub says so. */
const LOST_MS = 45_000;
const TERMINAL = ['passed', 'failed', 'canceled', 'expired', 'infra_error'] as const satisfies readonly JobState[];
type Ended = (typeof TERMINAL)[number];
const isOver = (job: Pick<JobRow, 'state'>): boolean => (TERMINAL as readonly JobState[]).includes(job.state);

/** What GitHub's word for the end of a job means here. */
function endOf(conclusion: string | null): Ended {
  switch (conclusion) {
    case 'success':
    case 'neutral':
      return 'passed';
    case 'failure':
    case 'timed_out':
      return 'failed';
    case 'cancelled':
    case 'skipped':
      return 'canceled';
    default:
      return 'infra_error';
  }
}

/** We stopped trying, but the job never started. At GitHub it still waits, and takes the next runner that fits. */
const givenUp = (job: JobRow): boolean => (job.state === 'expired' || job.state === 'infra_error') && job.started_at === null;

interface Deps {
  db: Db;
  port: VirtaxPort;
  ops: Operations;
  ledger: Ledger;
  shares: Shares;
  resources: Resources;
  retention: Retention;
  capabilities: Capabilities;
  github: GitHubApi | null;
  clock: Clock;
  config: Config;
}

/** A job from the moment GitHub says it wants a runner until its machine is gone. */
export class Jobs {
  readonly #d: Deps;
  readonly #running = new Map<string, Promise<void>>();
  /** When a running job's machine was first seen not to run. */
  readonly #stopped = new Map<string, number>();

  constructor(deps: Deps) {
    this.#d = deps;
  }

  /** A queued event is demand for a runner. It does not say which runner will take the job. */
  demand(repo: RepoRow, job: WorkflowJob, source: 'github' | 'driver' = 'github'): JobRow {
    const { db, clock } = this.#d;
    db.prepare(
      `INSERT INTO jobs (id, repo_id, source, github_job_id, github_run_id, run_attempt, name, ref, head_sha, run_url,
                         state, requested_mode, effective_mode, queued_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
       ON CONFLICT (repo_id, github_job_id, run_attempt) DO NOTHING`,
    ).run(
      newId('job'),
      repo.id,
      source,
      job.id,
      job.run_id,
      job.run_attempt,
      job.name,
      job.head_branch,
      job.head_sha,
      job.html_url,
      repo.capture_mode,
      repo.capture_mode,
      clock.now(),
    );
    return this.#find(repo.id, job)!;
  }

  /** GitHub names the runner a job really went to. If that is not the one made for it, the two jobs swap machines. */
  assigned(repo: RepoRow, job: WorkflowJob): string {
    const { db, clock, capabilities } = this.#d;
    return db
      .transaction((): string => {
        const row = this.demand(repo, job);
        const late = givenUp(row);
        if (!late && row.state !== 'queued' && row.state !== 'provisioning') return 'already_past';
        const host = this.#host(repo, job.runner_name);
        if (late && !this.#borrowed(host, row)) return 'already_past';
        if (host === undefined) {
          transition(db, 'job', row.id, 'canceled', { error_code: 'ran_elsewhere', finished_at: clock.now() });
          this.#release(row);
          return 'ran_elsewhere';
        }
        if (host.id !== row.id) this.#swap(host, row);
        transition(db, 'job', row.id, 'running', {
          started_at: clock.now(),
          runner_id: job.runner_id,
          finished_at: null,
          error_code: null,
        });
        if (row.source === 'github') capabilities.witness('github.jit', 'GitHub gave a job to a runner registered for it.');
        return host.id === row.id ? 'running' : 'running_reassigned';
      })
      .immediate();
  }

  #host(repo: RepoRow, runnerName: string | null): JobRow | undefined {
    return this.#d.db.prepare('SELECT * FROM jobs WHERE runner_name = ? AND repo_id = ?').get(runnerName ?? '', repo.id) as
      JobRow | undefined;
  }

  /** Whether the job is on a runner that was made for another job, which is still waiting for it. */
  #borrowed(host: JobRow | undefined, row: JobRow): host is JobRow {
    return host !== undefined && host.id !== row.id && host.state === 'provisioning';
  }

  #swap(host: JobRow, job: JobRow): void {
    const { db } = this.#d;
    // What was made for a job that was given up is gone already, so there is nothing to give in return.
    const row = givenUp(job) ? { ...job, slot: null, machine_id: null, runner_name: null, runner_id: null } : job;
    const give = db.prepare('UPDATE jobs SET slot = ?, machine_id = ?, runner_name = ?, runner_id = ? WHERE id = ?');
    give.run(null, null, null, null, host.id);
    give.run(host.slot, host.machine_id, host.runner_name, host.runner_id, row.id);
    give.run(row.slot, row.machine_id, row.runner_name, row.runner_id, host.id);
    if (row.slot === null && host.state === 'provisioning') transition(db, 'job', host.id, 'queued');
  }

  /** All of it is written down at once. An end that is only half there would cost the job its points after a crash. */
  completed(repo: RepoRow, job: WorkflowJob): string {
    const { db, clock } = this.#d;
    return db
      .transaction((): string => {
        const row = this.demand(repo, job);
        const late = givenUp(row);
        const state = endOf(job.conclusion);
        if (!late && isOver(row) && !this.#corrects(state, row)) return 'already_past';
        // The event that said which runner took the job can be missing, or can still be on its way.
        const host = this.#host(repo, job.runner_name);
        const borrowed = row.started_at === null && this.#borrowed(host, row);
        if (late && !borrowed) return 'already_past';
        if (borrowed) this.#swap(host, row);
        transition(db, 'job', row.id, 'finishing', { conclusion: job.conclusion, finished_at: null, error_code: null });
        this.#recordGitHubSteps(row.id, job);
        this.finish(row.id, state, null, row.finished_at ?? clock.now());
        return state;
      })
      .immediate();
  }

  /**
   * Whether GitHub's word about a job that we had lost sight of says more than we know. That it failed does not: GitHub
   * says so of every job whose runner went away. It does if we saw a step fail ourselves.
   */
  #corrects(state: Ended, job: JobRow): boolean {
    if (job.state !== 'infra_error' || job.started_at === null) return false;
    if (state !== 'failed') return state === 'passed';
    return (
      this.#d.db.prepare(`SELECT 1 FROM steps WHERE job_id = ? AND coverage = 'observed' AND state = 'failed'`).get(job.id) !== undefined
    );
  }

  /** Ends a job once. Its machine goes, its failure points start to age, and the rest is left to retention. */
  finish(id: string, state: Ended, errorCode: string | null, at: number): void {
    const { db, retention, clock } = this.#d;
    db.transaction(() => {
      const job = this.get(id);
      if (isOver(job)) return;
      // Nothing will poll these again. What they captured was never confirmed, so it will not be offered.
      for (const barrier of db
        .prepare(`SELECT * FROM barriers WHERE job_id = ? AND state IN ('registered', 'armed', 'releasable')`)
        .all(id) as BarrierRow[]) {
        transition(db, 'barrier', barrier.id, 'abandoned', { settled_at: at, reason: 'job_ended' });
      }
      for (const step of db.prepare(`SELECT * FROM steps WHERE job_id = ? AND state IN ('blocked', 'running')`).all(id) as StepRow[]) {
        transition(db, 'step', step.id, state === 'canceled' ? 'canceled' : 'unknown', { finished_at: at });
      }
      // A driver job has no completed event, so it has not been through `finishing`.
      if (job.state === 'running' && ['passed', 'failed'].includes(state)) transition(db, 'job', id, 'finishing');
      transition(db, 'job', id, state, { finished_at: at, error_code: errorCode });
      if (state === 'failed' || state === 'infra_error') {
        const repo = db.prepare('SELECT retention_hours FROM repos WHERE id = ?').get(job.repo_id) as { retention_hours: number };
        retention.expireAfterFailure(id, repo.retention_hours);
      }
      // Of a job that we lost sight of we do not know when it ended.
      if (job.started_at !== null && state !== 'infra_error') {
        measure(db, clock, { metric: `job_wall_ms:${job.effective_mode}`, subject: id, value: at - job.started_at });
      }
      this.#release(job);
    }).immediate();
  }

  /**
   * GitHub gave one of our runners to a job we do not trust. The machine goes at once, whatever that job is doing, and
   * the job it was made for waits for another. Says whether the runner was ours.
   */
  evict(repo: RepoRow, runnerName: string | null): boolean {
    const { db } = this.#d;
    const host = this.#host(repo, runnerName);
    if (host === undefined || host.slot === null) return false;
    db.transaction(() => {
      this.#release(host);
      if (host.state === 'provisioning') {
        transition(db, 'job', host.id, 'queued', { slot: null, machine_id: null, runner_name: null, runner_id: null });
      }
    }).immediate();
    return true;
  }

  #release(job: JobRow): void {
    if (job.slot === null) return;
    this.#d.resources.releaseHolder(job.slot);
    // A runner that never got a job stays on GitHub's list until it is taken off. One that did removes itself.
    if (job.runner_id !== null && job.started_at === null && job.source === 'github' && this.#d.github !== null) {
      void this.#d.github.removeRunner(refOf(this.#repo(job)), job.runner_id).catch(() => undefined);
    }
  }

  /**
   * A job with no GitHub behind it: the driver boots the machine and runs the steps in it itself. Everything after the
   * boot, from the barrier to the clean-up, is what a GitHub job goes through.
   */
  async drive(repo: RepoRow, name: string, spec: OriginalSpec): Promise<JobRow> {
    const { db, ledger, port, ops, config, clock } = this.#d;
    const id = newId('job');
    const slot = newId('slot');
    db.transaction(() => {
      const admission = ledger.reserve(slot, 'original', config.limits.jobTtlMs + BOOT_MS + 60_000);
      if (!admission.admitted) throw new AppError(409, admission.code, 'There is no room for the driver’s machine.');
      db.prepare(
        `INSERT INTO jobs (id, repo_id, source, name, state, slot, requested_mode, effective_mode, queued_at)
         VALUES (?, ?, 'driver', ?, 'provisioning', ?, ?, ?, ?)`,
      ).run(id, repo.id, name, slot, repo.capture_mode, repo.capture_mode, clock.now());
    }).immediate();
    const began = clock.monotonic();
    try {
      const signal = AbortSignal.timeout(BOOT_MS);
      const machine = await bootOriginal({ ops, port, config }, slot, spec, signal);
      await port.untilRunning(machine, signal);
      measure(db, clock, { metric: 'driver_cold_start_ms', subject: slot, value: Math.round(clock.monotonic() - began) });
      transition(db, 'job', id, 'running', { machine_id: machine, started_at: clock.now() });
      return this.get(id);
    } catch (error) {
      this.finish(id, 'infra_error', providerCode(error), clock.now());
      throw error;
    }
  }

  startQueued(): void {
    const { db, ledger, shares, capabilities, github, config, clock } = this.#d;
    const { infra, limits } = config;
    const now = clock.now();
    const standing = ledger.standingSince();
    const waiting = db.prepare(`SELECT * FROM jobs WHERE state = 'queued' ORDER BY queued_at`).all() as JobRow[];
    for (const job of shares.inTurn(waiting)) {
      if (now - Math.max(job.queued_at, standing) > limits.queueTtlMs) {
        this.finish(job.id, 'expired', 'queue_timeout', now);
        continue;
      }
      if (github === null || infra.state !== 'approved' || infra.runnerImage === null) continue;
      if (!capabilities.features().find((f) => f.key === 'capture')?.enabled) continue;
      const repo = this.#repo(job);
      if (repo.eligibility !== 'eligible' || repo.installation_id === null) {
        this.finish(job.id, 'infra_error', 'repo_not_eligible', now);
        continue;
      }
      const slot = newId('slot');
      if (!ledger.reserve(slot, 'original', limits.jobTtlMs + BOOT_MS + 60_000).admitted) break;
      transition(db, 'job', job.id, 'provisioning', { slot, runner_name: `midstep-${slot.slice(5, 17)}` });
      const work = this.#provision(slot, repo, infra.runnerImage, github).finally(() => this.#running.delete(slot));
      this.#running.set(slot, work);
    }
  }

  async #provision(slot: string, repo: RepoRow, image: string, github: GitHubApi): Promise<void> {
    const { db, ops, port, config, clock } = this.#d;
    const began = clock.monotonic();
    const signal = AbortSignal.timeout(BOOT_MS);
    try {
      const machine = await bootOriginal({ ops, port, config }, slot, { image }, signal);
      db.prepare('UPDATE jobs SET machine_id = ? WHERE slot = ?').run(machine, slot);
      await port.untilRunning(machine, signal);
      const { runner_name } = db.prepare('SELECT runner_name FROM jobs WHERE slot = ?').get(slot) as { runner_name: string };
      const jit = await github.jitConfig(refOf(repo), { name: runner_name, labels: RUNNER_LABELS });
      db.prepare('UPDATE jobs SET runner_id = ? WHERE slot = ?').run(jit.runnerId, slot);
      // The image's entrypoint waits for this file, reads it once and deletes it before the runner starts. The newline
      // tells it that the file is complete.
      await port.writeFile(machine, JIT_PATH, `${jit.encoded}\n`, { mode: 0o600, user: 'runner' });
      measure(db, clock, { metric: 'runner_cold_start_ms', subject: slot, value: Math.round(clock.monotonic() - began) });
    } catch (error) {
      const code = error instanceof GitHubError ? 'github_error' : providerCode(error);
      measure(db, clock, { metric: 'runner_cold_start_ms', subject: slot, failure: code });
      const row = db.prepare('SELECT * FROM jobs WHERE slot = ?').get(slot) as JobRow | undefined;
      if (row !== undefined && !isOver(row)) this.finish(row.id, 'infra_error', code, clock.now());
      this.#d.resources.releaseHolder(slot);
    }
  }

  /** Jobs that outlived their welcome, counted from their start, and machines that waited as long for a job to start. */
  expire(): void {
    const { db, clock, config } = this.#d;
    const now = clock.now();
    for (const job of db
      .prepare(
        `SELECT j.id, COALESCE(j.started_at, r.created_at + ?, j.queued_at) AS since
         FROM jobs j LEFT JOIN reservations r ON r.holder = j.slot WHERE j.state IN ('provisioning', 'running')`,
      )
      .all(BOOT_MS) as { id: string; since: number }[]) {
      if (now - job.since > config.limits.jobTtlMs) this.finish(job.id, 'infra_error', 'job_ttl', now);
    }
  }

  /**
   * Ends the jobs whose machine has stopped, as after a restart of the server. Nothing more will be heard from them, and
   * GitHub takes many minutes to notice. Until then they would keep the place of a job that could run.
   */
  async endLost(): Promise<void> {
    const { db, port, clock } = this.#d;
    const running = db
      .prepare(`SELECT * FROM jobs WHERE state = 'running' AND source = 'github' AND machine_id IS NOT NULL`)
      .all() as JobRow[];
    for (const id of this.#stopped.keys()) if (!running.some((job) => job.id === id)) this.#stopped.delete(id);
    for (const job of running) {
      const alive = await port.machine(job.machine_id!).then(
        ({ phase }) => phase !== 'stopped',
        (error: unknown) => {
          if (error instanceof ProviderError && error.kind === 'missing') return false;
          throw error;
        },
      );
      if (alive) {
        this.#stopped.delete(job.id);
        continue;
      }
      const since = this.#stopped.get(job.id) ?? clock.now();
      this.#stopped.set(job.id, since);
      if (clock.now() - since >= LOST_MS && this.get(job.id).state === 'running') {
        this.finish(job.id, 'infra_error', 'machine_lost', clock.now());
      }
    }
  }

  /** Ends what the last process left in between: an end that it had begun to write down, and machines it was making. */
  recover(): void {
    for (const job of this.#d.db.prepare(`SELECT * FROM jobs WHERE state = 'finishing'`).all() as JobRow[]) {
      this.finish(job.id, endOf(job.conclusion), null, this.#d.clock.now());
    }
    for (const job of this.#d.db.prepare(`SELECT * FROM jobs WHERE state = 'provisioning' AND runner_id IS NULL`).all() as JobRow[]) {
      this.finish(job.id, 'infra_error', 'controller_restarted', this.#d.clock.now());
    }
  }

  /** Asks GitHub about jobs we may have missed an event for, and handles the answer as if the event had come. */
  async reconcile(minAgeMs = 60_000): Promise<void> {
    const { db, github, clock } = this.#d;
    if (github === null) return;
    const rows = db
      .prepare(`SELECT * FROM jobs WHERE state IN ('queued', 'provisioning', 'running') AND source = 'github' AND queued_at < ?`)
      .all(clock.now() - minAgeMs + 1) as JobRow[];
    for (const row of rows) {
      const repo = this.#repo(row);
      if (repo.installation_id === null || row.github_job_id === null) continue;
      try {
        const { status, job } = await github.job(refOf(repo), row.github_job_id);
        if (status === 'completed') this.completed(repo, job);
        else if (status === 'in_progress' && row.state !== 'running') this.assigned(repo, job);
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        if (error.status === 404) this.finish(row.id, 'canceled', 'job_gone', clock.now());
        if (error.status === 0) return;
      }
    }
  }

  /** The driver shows every mode on one job. A job of GitHub keeps the mode that its repository had when it came. */
  setMode(jobId: string, mode: CaptureMode): void {
    this.#d.db.prepare('UPDATE jobs SET effective_mode = ? WHERE id = ?').run(mode, jobId);
  }

  isActive(slot: string): boolean {
    if (this.#running.has(slot)) return true;
    const row = this.#d.db.prepare('SELECT state FROM jobs WHERE slot = ?').get(slot) as { state: JobState } | undefined;
    return row !== undefined && !isOver(row);
  }

  async idle(): Promise<void> {
    await Promise.all(this.#running.values());
  }

  get(id: string): JobRow {
    return this.#d.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow;
  }

  #repo(job: JobRow): RepoRow {
    return this.#d.db.prepare('SELECT * FROM repos WHERE id = ?').get(job.repo_id) as RepoRow;
  }

  #find(repoId: string, job: WorkflowJob): JobRow | undefined {
    return this.#d.db
      .prepare('SELECT * FROM jobs WHERE repo_id = ? AND github_job_id = ? AND run_attempt = ?')
      .get(repoId, job.id, job.run_attempt) as JobRow | undefined;
  }

  /**
   * GitHub lists every step by name; the shim sees only the ones that opted in, by position. They are matched by time,
   * and only when exactly one candidate fits. GitHub's times are whole seconds, cut off, so short steps next to each other
   * overlap as soon as a difference between two clocks is allowed for. That is why it is tried without one first.
   * Whatever is left is shown as a step Midstep did not cover.
   */
  #recordGitHubSteps(jobId: string, job: WorkflowJob): void {
    const { db, capabilities } = this.#d;
    const observed = db.prepare(`SELECT * FROM steps WHERE job_id = ? AND coverage = 'observed' ORDER BY ordinal`).all(jobId) as StepRow[];
    const matched = new Set<number>();
    for (const step of observed) {
      if (step.started_at === null || step.finished_at === null) continue;
      const middle = (step.started_at + step.finished_at) / 2;
      const fitting = (slack: number) =>
        job.steps.filter((s) => {
          // A step that GitHub skipped never ran, so the shell cannot have seen it.
          if (matched.has(s.number) || s.conclusion === 'skipped' || !s.started_at || !s.completed_at) return false;
          const agrees = step.state === 'failed' ? s.conclusion !== 'success' : s.conclusion === 'success';
          return agrees && Date.parse(s.started_at) - slack <= middle && middle < Date.parse(s.completed_at) + 1000 + slack;
        });
      const exact = fitting(0);
      const candidates = exact.length > 0 ? exact : fitting(1000);
      const only = candidates.length === 1 ? candidates[0] : undefined;
      if (only === undefined) continue;
      matched.add(only.number);
      db.prepare('UPDATE steps SET name = ?, github_number = ? WHERE id = ?').run(only.name, only.number, step.id);
    }
    const ambiguous = observed.some(
      (s) => (db.prepare('SELECT name FROM steps WHERE id = ?').get(s.id) as { name: string | null }).name === null,
    );
    if (observed.length > 0 && !ambiguous) {
      capabilities.witness(
        'runner.shim',
        'In a real job, GitHub’s result for each covered step agreed with the exit code the shell recorded.',
      );
    }
    const insert = db.prepare(
      `INSERT INTO steps (id, job_id, ordinal, kind, coverage, unsupported_reason, name, github_number, state, started_at, finished_at)
       VALUES (?, ?, ?, 'github', 'unsupported', ?, ?, ?, ?, ?, ?) ON CONFLICT (job_id, coverage, ordinal) DO NOTHING`,
    );
    for (const s of job.steps) {
      if (matched.has(s.number)) continue;
      const state =
        s.conclusion === 'success'
          ? 'passed'
          : s.conclusion === 'failure'
            ? 'failed'
            : s.conclusion === 'cancelled'
              ? 'canceled'
              : 'unknown';
      const time = (value: string | null | undefined) => (value ? Date.parse(value) : null);
      insert.run(
        newId('step'),
        jobId,
        s.number,
        ambiguous ? 'match_ambiguous' : 'not_instrumented',
        s.name,
        s.number,
        state,
        time(s.started_at),
        time(s.completed_at),
      );
    }
  }
}

export type OriginalSpec = { readonly image: string } & Pick<BootSpec, 'command' | 'args' | 'env' | 'on'>;

/** Boots one original machine from an image. Everything it needs is made under `slot` and goes when `slot` is released. */
export async function bootOriginal(
  { ops, port, config }: Pick<Deps, 'ops' | 'port' | 'config'>,
  slot: string,
  spec: OriginalSpec,
  signal: AbortSignal,
): Promise<string> {
  const { image, ...rest } = spec;
  const made = (key: string, kind: 'network' | 'disk' | 'machine') =>
    ({ key, kind, role: 'original', holder: slot, name: `midstep-${slot}-${key}` }) as const;
  const imported = () =>
    ops.create({ key: 'disk', kind: 'disk', role: 'template', holder: `img_${sha256(image).slice(0, 24)}`, name: 'midstep-image' }, (tag) =>
      port.importImage({ ...tag, reference: image }, signal),
    );
  const copyOf = (template: string) => ops.create(made('disk', 'disk'), (tag) => port.copyDisk({ ...tag, disk: template }, signal));
  const template = await imported();
  const network = await ops.create(made('network', 'network'), (tag) => port.createNetwork(tag));
  const disk = await copyOf(template).catch(async (error: unknown) => {
    if (!(error instanceof ProviderError) || error.kind !== 'missing') throw error;
    // The imported image was removed from the cluster, as `cleanup-owned` does. It is imported once more.
    ops.forget(template);
    return copyOf(await imported());
  });
  const machine = await ops.create(made('machine', 'machine'), (tag) =>
    port.bootMachine({ ...tag, ...rest, disk, network, ...config.limits.guest, egress: config.jobNetwork }),
  );
  // Nothing of a job is in it yet. If the cluster made something else than was asked for, nothing ever will be.
  const { nets } = await port.machine(machine);
  if (nets.length === 0 || nets.some((net) => net.egress !== config.jobNetwork || net.network !== network)) {
    throw new ProviderError('conflict', 'isolation-unverified', 'the network of the machine is not what was asked for');
  }
  return machine;
}

export function refOf(repo: RepoRow): RepoRef {
  if (repo.installation_id === null) throw new Error('the repository has no installation');
  return { fullName: repo.full_name, githubRepoId: repo.github_repo_id, installationId: repo.installation_id };
}
